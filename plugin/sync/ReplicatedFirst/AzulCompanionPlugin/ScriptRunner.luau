--!strict
--[[
	ScriptRunner - Runs Luau source sent by the daemon (`azul exec`) inside Studio.

	Executes the chunk in the caller's context, captures output emitted
	while it runs, and returns a JSON-safe result. Return values are encoded
	structurally rather than stringified: Roblox datatypes keep their fields
	under a `__type` tag, so a caller can read `result.results[1].x` instead of
	parsing "Vector3(1, 2, 3)".

	Encoding is bounded. A script that returns the whole DataModel must fail
	loudly instead of trying to serialize it.

	Normally required by the plugin (plugin security context). In a playtest,
	PlaySession also clones this module under a game Script so chunks run in
	the game's own Luau state; that copy cannot set .Source, so it is handed a
	ready-made ModuleScript instead of source text.
]]

local LogService = game:GetService("LogService")

local ScriptRunner = {}

local MAX_LOG_ENTRIES = 2000
local MAX_LOG_MESSAGE_BYTES = 16 * 1024

local ENCODE_MAX_DEPTH = 64
local ENCODE_MAX_NODES = 20000
local ENCODE_MAX_TABLE_ENTRIES = 10000
local ENCODE_MAX_STRING_BYTES = 4 * 1024 * 1024

export type LogEntry = {
	level: string,
	message: string,
}

export type ExecResult = {
	id: string?,
	success: boolean,
	results: { any }?,
	error: string?,
	logs: { LogEntry },
	duration: number,
}

type EncodeState = {
	nodes: number,
	stringBytes: number,
	seen: { [any]: boolean },
}

local function instancePathString(instance: Instance): string
	local ok, fullName = pcall(function() return instance:GetFullName() end)
	return if ok then fullName else tostring(instance)
end

--[=[
	Encodes a Luau value into something `JSONEncode` accepts, preserving the
	shape of Roblox datatypes. Raises on cycles or when a budget is exceeded;
	callers run this under pcall.
]=]
local function encodeValue(value: any, depth: number, state: EncodeState): any
	if depth > ENCODE_MAX_DEPTH then error("return value exceeds maximum nesting depth") end

	state.nodes += 1
	if state.nodes > ENCODE_MAX_NODES then error("return value exceeds maximum node count") end

	local valueType = typeof(value)

	if valueType == "string" then
		state.stringBytes += #value
		if state.stringBytes > ENCODE_MAX_STRING_BYTES then error("return value exceeds maximum string byte count") end
		return value
	elseif valueType == "nil" or valueType == "boolean" then
		return value
	elseif valueType == "number" then
		-- JSON has no inf/nan; surface them as text rather than dropping them
		if value ~= value or value == math.huge or value == -math.huge then return tostring(value) end
		return value
	elseif valueType == "Vector2" then
		return { __type = "Vector2", x = value.X, y = value.Y }
	elseif valueType == "Vector3" then
		return { __type = "Vector3", x = value.X, y = value.Y, z = value.Z }
	elseif valueType == "CFrame" then
		return { __type = "CFrame", components = { value:GetComponents() } }
	elseif valueType == "Color3" then
		return { __type = "Color3", r = value.R, g = value.G, b = value.B }
	elseif valueType == "UDim" then
		return { __type = "UDim", scale = value.Scale, offset = value.Offset }
	elseif valueType == "UDim2" then
		return {
			__type = "UDim2",
			x = { scale = value.X.Scale, offset = value.X.Offset },
			y = { scale = value.Y.Scale, offset = value.Y.Offset },
		}
	elseif valueType == "EnumItem" then
		return { __type = "EnumItem", enum = tostring(value.EnumType), name = value.Name, value = value.Value }
	elseif valueType == "BrickColor" then
		return { __type = "BrickColor", name = value.Name }
	elseif valueType == "NumberRange" then
		return { __type = "NumberRange", min = value.Min, max = value.Max }
	elseif valueType == "Instance" then
		return { __type = "Instance", path = instancePathString(value), class = value.ClassName }
	elseif valueType == "table" then
		if state.seen[value] then error("return value contains a table cycle") end
		state.seen[value] = true

		local isArray = true
		local entryCount = 0
		for key in pairs(value) do
			entryCount += 1
			if entryCount > ENCODE_MAX_TABLE_ENTRIES then
				state.seen[value] = nil
				error("return value exceeds maximum table entry count")
			end
			if type(key) ~= "number" then
				isArray = false
				break
			end
		end

		local out: { [any]: any } = {}
		if isArray then
			for index, item in ipairs(value) do
				out[index] = encodeValue(item, depth + 1, state)
			end
		else
			for key, item in pairs(value) do
				-- JSON object keys must be strings; numeric keys in a mixed
				-- table would otherwise collide or vanish
				out[tostring(key)] = encodeValue(item, depth + 1, state)
			end
		end

		state.seen[value] = nil
		return out
	end

	-- Functions, threads, buffers, and datatypes without a structural form
	return tostring(value)
end

--[=[
	Compiles `source` into a callable chunk.

	`loadstring` is the direct route, but it is gated behind
	ServerScriptService.LoadStringEnabled and is not always available to
	plugins. When it is missing or refuses, fall back to requiring a throwaway
	ModuleScript that returns the chunk as a function. The module is parented
	inside the plugin (not the place DataModel) so it never reaches sync.
]=]
local function compileChunk(source: string | ModuleScript, chunkName: string): (((...any) -> ...any)?, string?)
	if typeof(source) == "Instance" then
		local ok, moduleResult = pcall(require, source)
		if ok and type(moduleResult) == "function" then return moduleResult, nil end
		-- A syntax error surfaces as a generic require failure; the real
		-- message is in the captured logs.
		return nil, tostring(moduleResult)
	end

	local loadstringOk, fnOrErr, compileErr = pcall(function() return loadstring(source, chunkName) end)
	if loadstringOk and type(fnOrErr) == "function" then return fnOrErr, nil end

	-- Remember why loadstring failed; if the fallback also fails the fallback's
	-- error is the more useful one (it reports real syntax errors).
	local loadstringError = if loadstringOk then tostring(compileErr) else tostring(fnOrErr)

	local module = Instance.new("ModuleScript")
	module.Name = `AzulExec_{chunkName}`
	-- Line numbers in fallback errors are shifted by one by this wrapper
	module.Source = `return function(...)\n{source}\nend`
	module.Parent = script

	local requireOk, moduleResult = pcall(require, module)
	module:Destroy()

	if requireOk and type(moduleResult) == "function" then return moduleResult, nil end

	if not requireOk then return nil, tostring(moduleResult) end
	return nil, `Could not compile chunk (loadstring: {loadstringError})`
end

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

--[=[
	Runs `source` and returns an ExecResult. May yield (the chunk is allowed to
	use task.wait etc.), so call from a dedicated thread, not the WS handler.
	`args` is delivered to the chunk as its vararg: `local args = ...`

	Output capture is process-wide for the duration of the run: MessageOut
	carries anything Studio logs, including other plugins.
]=]
function ScriptRunner.run(source: string | ModuleScript, chunkName: string?, args: any?): ExecResult
	local logs: { LogEntry } = {}
	local logsTruncated = false

	local function appendLog(level: string, message: string)
		if #logs >= MAX_LOG_ENTRIES then
			if not logsTruncated then
				logsTruncated = true
				logs[MAX_LOG_ENTRIES] = { level = "warn", message = "[Azul]: log capture truncated" }
			end
			return
		end

		local text = message
		if #text > MAX_LOG_MESSAGE_BYTES then text = `{string.sub(text, 1, MAX_LOG_MESSAGE_BYTES)}<truncated>` end
		table.insert(logs, { level = level, message = text })
	end

	local logConnection = LogService.MessageOut:Connect(
		function(message: string, messageType: Enum.MessageType) appendLog(messageTypeToLevel(messageType), message) end
	)

	local startClock = os.clock()

	local fn, compileError = compileChunk(source, chunkName or "azul-exec")
	if not fn then
		-- A ModuleScript's syntax error only reaches the log (deferred, see below)
		task.wait()
		task.wait()
		logConnection:Disconnect()
		for _, entry in ipairs(logs) do
			if entry.level == "error" and string.find(entry.message, chunkName or "azul-exec", 1, true) then
				compileError = entry.message
				break
			end
		end
		return {
			success = false,
			error = `Compile error: {tostring(compileError)}`,
			logs = logs,
			duration = os.clock() - startClock,
		}
	end

	local returnValues: any = nil
	local ok, runtimeError = xpcall(
		function() returnValues = table.pack((fn :: any)(args)) end,
		function(err) return `{tostring(err)}\n{debug.traceback("", 2)}` end
	)

	local duration = os.clock() - startClock

	-- MessageOut delivers print/warn output on later resumption points (deferred
	-- signal semantics). Disconnecting immediately after the chunk returns drops
	-- everything it printed at the end of its run — yield a couple of frames so
	-- the queued messages land in `logs` before capture stops.
	task.wait()
	task.wait()

	logConnection:Disconnect()

	if not ok then
		return {
			success = false,
			error = tostring(runtimeError),
			logs = logs,
			duration = duration,
		}
	end

	-- Strip trailing nils, keep interior ones representable in JSON
	local resultCount = returnValues.n or #returnValues
	while resultCount > 0 and returnValues[resultCount] == nil do
		resultCount -= 1
	end

	local encodeState: EncodeState = { nodes = 0, stringBytes = 0, seen = {} }
	local encodeOk, encoded = pcall(function()
		local out: { any } = {}
		for index = 1, resultCount do
			local value = returnValues[index]
			out[index] = if value == nil then "nil" else encodeValue(value, 0, encodeState)
		end
		return out
	end)

	if not encodeOk then
		-- The script itself succeeded and its side effects stand; only the
		-- return value could not be represented. Report rather than fail.
		appendLog("warn", `[Azul]: return value could not be encoded: {tostring(encoded)}`)
		return {
			success = true,
			logs = logs,
			duration = duration,
		}
	end

	return {
		success = true,
		results = encoded,
		logs = logs,
		duration = duration,
	}
end

return ScriptRunner
