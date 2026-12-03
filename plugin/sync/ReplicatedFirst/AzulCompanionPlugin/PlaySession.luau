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

-- Runs in the game's own script context: require() here returns the same
-- module instances the game's scripts hold, and _G/shared are the game's.
local GAME_RUNNER_SOURCE = [[
local ScriptRunner = require(script.ScriptRunner)
local invoke = Instance.new("BindableFunction")
invoke.Name = "Invoke"
invoke.OnInvoke = function(chunk, chunkName, args) return ScriptRunner.run(chunk, chunkName, args) end
invoke.Parent = script
]]
local GAME_RUNNER_START_SECONDS = 5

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

	-- Game-context runner, injected on first use. Lives only in the playtest
	-- DataModel (discarded on Stop) and PlaySession never syncs, so it cannot
	-- reach the edit place or disk.
	local gameRunner: Script? = nil
	local gameInvoke: BindableFunction? = nil
	local gameRunnerFailed = false

	local function getGameRunner(): (Script?, BindableFunction?)
		if gameRunner and gameInvoke and gameInvoke.Parent then return gameRunner, gameInvoke end
		if gameRunnerFailed then return nil, nil end
		local runner: Script? = nil
		pcall(function()
			local created = Instance.new("Script")
			created.Name = "AzulExecRunner"
			created.RunContext = if context == "client" then Enum.RunContext.Client else Enum.RunContext.Server
			created.Source = GAME_RUNNER_SOURCE
			script.Parent.ScriptRunner:Clone().Parent = created
			created.Parent = if context == "client"
				then game:GetService("ReplicatedFirst")
				else game:GetService("ServerScriptService")
			runner = created
		end)
		local invoke = if runner then runner:WaitForChild("Invoke", GAME_RUNNER_START_SECONDS) else nil
		if runner and invoke and invoke:IsA("BindableFunction") then
			gameRunner, gameInvoke = runner, invoke
			return runner, invoke
		end
		gameRunnerFailed = true
		if runner then runner:Destroy() end
		return nil, nil
	end

	-- `runAs == "plugin"` keeps the chunk in the plugin's context (plugin-only
	-- APIs, but a separate require cache and _G from the game).
	local function runScript(source: string, chunkName: string, args: any, runAs: any): ScriptRunner.ExecResult
		if runAs == "plugin" then return ScriptRunner.run(source, chunkName, args) end

		local runner, invoke = getGameRunner()
		if not runner or not invoke then
			local result = ScriptRunner.run(source, chunkName, args)
			table.insert(result.logs, {
				level = "warn",
				message = "[Azul]: game-context runner did not start; this ran in the PLUGIN context "
					.. "(require() returns separate module copies, _G is not the game's)",
			})
			return result
		end

		local chunk = Instance.new("ModuleScript")
		chunk.Name = chunkName
		-- Same line as the wrapper so error line numbers match the source
		chunk.Source = `return function(...) {source}\nend`
		chunk.Parent = runner
		local ok, result = pcall(function() return invoke:Invoke(chunk, chunkName, args) end)
		chunk:Destroy()
		if ok and type(result) == "table" then return result end
		return { success = false, error = `Game-context runner failed: {tostring(result)}`, logs = {}, duration = 0 }
	end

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
					local result = runScript(message.source, chunkName, message.args, message.runAs)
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

	-- Candidate URLs, most reliable first
	local candidates: { string } = {}
	local function addCandidate(url: any)
		if type(url) == "string" and url ~= "" and not table.find(candidates, url) then
			table.insert(candidates, url)
		end
	end
	if pluginInstance then
		pcall(function() addCandidate(pluginInstance:GetSetting("AZUL_LAST_WS_URL")) end)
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
