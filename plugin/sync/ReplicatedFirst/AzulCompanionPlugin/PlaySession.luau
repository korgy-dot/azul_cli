--!strict
--[[
	PlaySession - Lightweight daemon connection from a running playtest.

	Loaded instead of SyncSession when the plugin wakes up inside a playtest
	(F5 Play or toolbar Run). It does NOT sync anything — a playtest DataModel
	is runtime state, not the project. It exists so the CLI can reach into the
	live session:

	  - `azul exec --play` runs Luau here (with the player present in Play mode)
	  - `azul test` runs the project's test modules here
	  - `azul logs --follow` streams this session's console output

	Connection strategy: the edit session records the URL it last successfully
	handshaked on (AZUL_LAST_WS_URL); the bridge tries that first, then the
	configured WS_URL, then the default. A URL only counts as connected once
	the daemon ACKS the handshake — the raw socket "connect" is optimistic and
	succeeds even against a dead port.
]]

local HttpService = game:GetService("HttpService")
local LogService = game:GetService("LogService")
local RunService = game:GetService("RunService")

local Config = require("./Config")
local ScriptRunner = require("./ScriptRunner")
local WebSocketClient = require("./WebSocketClient")

local PlaySession = {}

local CONNECT_ROUNDS = 4
local CONNECT_RETRY_SECONDS = 2
local ACK_TIMEOUT_SECONDS = 3
local LOG_FLUSH_INTERVAL = 0.25
local MAX_PENDING_LOGS = 500
local MAX_LOG_LINE_BYTES = 16 * 1024

local function messageTypeToLevel(messageType: Enum.MessageType): string
	if messageType == Enum.MessageType.MessageWarning then
		return "warn"
	elseif messageType == Enum.MessageType.MessageError then
		return "error"
	elseif messageType == Enum.MessageType.MessageInfo then
		return "info"
	end
	return "print"
end

function PlaySession.start(pluginInstance: Plugin?)
	local context = "unknown"
	pcall(function()
		if RunService:IsServer() then
			context = "server"
		elseif RunService:IsClient() then
			context = "client"
		end
	end)

	-- The socket we are currently connected through (nil until handshake acks)
	local activeWs: WebSocketClient.WebSocketClient? = nil

	local function send(message: { [string]: any }): boolean
		local ws = activeWs
		if not ws or not ws.connected then return false end
		local ok, encoded = pcall(function() return HttpService:JSONEncode(message) end)
		if not ok then return false end
		return ws:send(encoded)
	end

	-- Batched console streaming: one message per flush interval, not per line
	local pendingLogs: { { level: string, message: string } } = {}
	local droppedLogs = 0
	local flushScheduled = false

	local function scheduleLogFlush()
		if flushScheduled then return end
		flushScheduled = true
		task.delay(LOG_FLUSH_INTERVAL, function()
			flushScheduled = false
			if #pendingLogs == 0 and droppedLogs == 0 then return end
			if not activeWs then return end -- keep buffering until connected
			local batch = pendingLogs
			local dropped = droppedLogs
			pendingLogs = {}
			droppedLogs = 0
			send({
				type = "logStream",
				data = {
					context = context,
					entries = batch,
					dropped = if dropped > 0 then dropped else nil,
				},
			})
		end)
	end

	LogService.MessageOut:Connect(function(messageText: string, messageType: Enum.MessageType)
		if #pendingLogs >= MAX_PENDING_LOGS then
			droppedLogs += 1
			scheduleLogFlush()
			return
		end
		local text = messageText
		if #text > MAX_LOG_LINE_BYTES then text = `{string.sub(text, 1, MAX_LOG_LINE_BYTES)}<truncated>` end
		table.insert(pendingLogs, { level = messageTypeToLevel(messageType), message = text })
		scheduleLogFlush()
	end)

	-- Try one URL: connect, handshake, and wait for the daemon's ack. The raw
	-- connect() succeeds even when nothing is listening, so only the ack counts.
	local function tryConnect(url: string): boolean
		local ws = WebSocketClient.new(url, { silentMode = true })
		local acked = false

		local function sendOn(message: { [string]: any }): boolean
			if not ws.connected then return false end
			local ok, encoded = pcall(function() return HttpService:JSONEncode(message) end)
			if not ok then return false end
			return ws:send(encoded)
		end

		ws:on("connect", function()
			sendOn({ type = "handshakeStudio", mode = "play", context = context })
		end)

		ws:on("message", function(message)
			if type(message) ~= "table" then return end

			if message.type == "handshakeAck" then
				acked = true
			elseif message.type == "runScript" then
				local execId = message.id
				if type(execId) ~= "string" or type(message.source) ~= "string" then return end
				local chunkName = if type(message.chunkName) == "string" then message.chunkName else "azul-exec-play"

				-- Off the WS handler thread: the chunk may yield (task.wait, network)
				task.spawn(function()
					local result = ScriptRunner.run(message.source, chunkName, message.args)
					result.id = execId
					send({ type = "runScriptResult", data = result })
				end)
			elseif message.type == "daemonDisconnect" then
				ws:disconnect()
				if activeWs == ws then activeWs = nil end
			end
		end)

		local connectOk = false
		pcall(function() connectOk = ws:connect() end)
		if not connectOk then return false end

		local deadline = os.clock() + ACK_TIMEOUT_SECONDS
		while os.clock() < deadline do
			if acked then
				activeWs = ws
				print(`[Azul]: Playtest bridge connected to {url} ({context}) — azul test / exec --play / logs are live`)
				scheduleLogFlush()
				return true
			end
			task.wait(0.1)
		end

		pcall(function() ws:disconnect() end)
		return false
	end

	-- Candidate URLs, most reliable first. The last-URL setting is keyed by place:
	-- plugin settings are shared by every open Studio, so an unkeyed value made
	-- all playtests dial whichever daemon handshaked last.
	-- shortcut: two unpublished places (PlaceId 0) still share a key, upgrade to a DataModel marker if that matters
	local candidates: { string } = {}
	local function addCandidate(url: any)
		if type(url) == "string" and url ~= "" and not table.find(candidates, url) then
			table.insert(candidates, url)
		end
	end
	if pluginInstance then
		pcall(function() addCandidate(pluginInstance:GetSetting(`AZUL_LAST_WS_URL_{game.PlaceId}`)) end)
	end
	addCandidate(Config.WS_URL)
	addCandidate("ws://localhost:8080")

	task.spawn(function()
		for round = 1, CONNECT_ROUNDS do
			for _, url in ipairs(candidates) do
				if tryConnect(url) then return end
			end
			task.wait(CONNECT_RETRY_SECONDS)
		end
		warn(
			`[Azul]: Playtest bridge could NOT reach the daemon (tried {table.concat(candidates, ", ")}). `
				.. `Is the daemon running, and does 'azul status' work? An outdated daemon has no playtest support.`
		)
	end)
end

return PlaySession
