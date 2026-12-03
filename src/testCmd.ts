import { log } from "./util/log.js";
import { config } from "./config.js";
import { daemonRequest, resolveDaemonTarget } from "./util/daemonHttp.js";
import type { ExecResult } from "./ipc/messages.js";

export interface TestCommandOptions {
  /** Studio dot-path to the test root (default: config.testRoot) */
  root?: string;
  /** Wait for a playtest session to connect before running */
  wait?: boolean;
  /** Seconds to wait for the playtest / for the tests to finish */
  timeoutSeconds?: number;
  json?: boolean;
  explicitPort?: number;
  /** Force edit-mode execution even if a playtest is connected */
  edit?: boolean;
  /** Which playtest VM runs the tests: "server" (default preference) or "client" */
  context?: string;
  /** In a playtest: run as the plugin instead of in the game's script context */
  pluginContext?: boolean;
}

interface TestOutcome {
  name: string;
  ok: boolean;
  error?: string;
  ms?: number;
}

interface TestReport {
  ok: boolean;
  root: string;
  mode: "play" | "edit";
  found: number;
  passed: number;
  failed: number;
  results: TestOutcome[];
  error?: string;
}

/**
 * The Luau test runner injected into Studio. Walks the configured test root
 * for ModuleScripts; a module returning a function is one test, a module
 * returning a table of functions is one test per entry. Failures are caught
 * per-test; the runner itself never throws.
 */
const RUNNER_SOURCE = `
local args = ...
local rootPath = args.testRoot

local current = game
for segment in string.gmatch(rootPath, "[^%.]+") do
	local ok, nextInstance = pcall(function()
		return current:FindFirstChild(segment) or game:GetService(segment)
	end)
	if not ok or not nextInstance then
		return { ok = false, error = ("test root '%s' not found (stopped at '%s')"):format(rootPath, segment), results = {}, found = 0, passed = 0, failed = 0 }
	end
	current = nextInstance
end

local results = {}
local passed, failed = 0, 0

local function record(name, ok, err, ms)
	table.insert(results, { name = name, ok = ok, error = err, ms = ms })
	if ok then passed += 1 else failed += 1 end
end

local function runOne(name, fn)
	local startClock = os.clock()
	local ok, err = pcall(fn)
	record(name, ok, if ok then nil else tostring(err), math.floor((os.clock() - startClock) * 1000))
end

local modules = {}
for _, descendant in ipairs(current:GetDescendants()) do
	if descendant:IsA("ModuleScript") then
		table.insert(modules, descendant)
	end
end
table.sort(modules, function(a, b) return a:GetFullName() < b:GetFullName() end)

for _, moduleScript in ipairs(modules) do
	local moduleName = moduleScript:GetFullName()
	local loadOk, moduleValue = pcall(require, moduleScript)
	if not loadOk then
		record(moduleName, false, "failed to load: " .. tostring(moduleValue))
	elseif type(moduleValue) == "function" then
		runOne(moduleName, moduleValue)
	elseif type(moduleValue) == "table" then
		local names = {}
		for key, value in pairs(moduleValue) do
			if type(key) == "string" and type(value) == "function" then
				table.insert(names, key)
			end
		end
		table.sort(names)
		for _, testName in ipairs(names) do
			runOne(moduleName .. " / " .. testName, moduleValue[testName])
		end
	end
end

return { ok = failed == 0, results = results, found = #results, passed = passed, failed = failed }
`;

/**
 * \`azul test\`: run the project's test modules inside Studio.
 *
 * Tests live at a defined spot (config.testRoot, default
 * ServerStorage.AzulTests) as ModuleScripts returning a function or a table
 * of functions. When a playtest session is connected (press Play/Run with the
 * Azul plugin installed), tests run inside it — game scripts and the player
 * are live. \`--wait\` blocks until a playtest connects, so "you press Play,
 * the agent's tests run in it" is one command.
 *
 * Exit codes: 0 = all tests passed, 1 = failures (or no tests found),
 * 2 = no daemon / no session / transport error.
 */
export class TestCommand {
  constructor(private readonly options: TestCommandOptions = {}) {}

  public async run(): Promise<number> {
    const target = resolveDaemonTarget(this.options.explicitPort);
    const root = this.options.root ?? config.testRoot;
    const timeoutSeconds = this.options.timeoutSeconds ?? 120;
    const deadline = Date.now() + timeoutSeconds * 1000;

    // Decide where to run: a connected playtest wins unless --edit forces
    // edit mode. --wait polls for a playtest (of the requested VM context,
    // when --context is given) to appear.
    let playConnected = await this.isPlayConnected(target.port);
    if (playConnected === null) {
      log.error(
        `Could not reach a running Azul daemon on port ${target.port} (${target.origin}). Start one with 'azul' in your project folder.`,
      );
      return 2;
    }

    if (this.options.wait && !this.options.edit && !playConnected) {
      log.info(
        `Waiting up to ${timeoutSeconds}s for a playtest session (press Play or Run in Studio)...`,
      );
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        playConnected = await this.isPlayConnected(target.port);
        if (playConnected) break;
      }
      if (!playConnected) {
        log.error(
          `No playtest session connected within ${timeoutSeconds}s. Is Studio running with the current Azul plugin installed?`,
        );
        return 2;
      }
      log.success("Playtest session connected.");
    }

    const usePlay = !this.options.edit && playConnected === true;
    if (!usePlay && !this.options.edit) {
      log.warn(
        "No playtest session connected — running tests in EDIT mode (no running game, no player). " +
          "Press Play/Run in Studio and re-run (or use --wait) for playtest-mode tests.",
      );
    }

    const response = await daemonRequest(
      target.port,
      "POST",
      "/exec",
      {
        source: RUNNER_SOURCE,
        chunkName: "azul-test-runner",
        args: { testRoot: root },
        timeoutMs: Math.max(5_000, timeoutSeconds * 1000),
        target: usePlay ? "play" : undefined,
        context: usePlay ? this.options.context : undefined,
        runAs: usePlay && this.options.pluginContext ? "plugin" : undefined,
        waypoint: "azul test",
      },
      timeoutSeconds * 1000 + 10_000,
    );

    if (!response || response.status !== 200) {
      const body = response?.body as { error?: string } | null;
      log.error(
        body?.error ?? `Test run failed (daemon status ${response?.status ?? "unreachable"})`,
      );
      return 2;
    }

    const execResult = response.body as ExecResult;
    if (!execResult.success) {
      log.error(`Test runner errored: ${execResult.error ?? "unknown error"}`);
      return 2;
    }

    const raw = (execResult.results?.[0] ?? null) as {
      ok?: boolean;
      error?: string;
      results?: TestOutcome[];
      found?: number;
      passed?: number;
      failed?: number;
    } | null;

    if (!raw || typeof raw !== "object") {
      log.error("Test runner returned no report.");
      return 2;
    }

    const report: TestReport = {
      ok: raw.ok === true,
      root,
      mode: usePlay ? "play" : "edit",
      found: raw.found ?? 0,
      passed: raw.passed ?? 0,
      failed: raw.failed ?? 0,
      results: Array.isArray(raw.results) ? raw.results : [],
      error: raw.error,
    };

    if (this.options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      this.print(report);
    }

    if (report.error) return 2;
    if (report.found === 0) {
      if (!this.options.json) {
        log.warn(
          `No tests found under ${root}. Add ModuleScripts returning a function (or a table of named functions) there.`,
        );
      }
      return 2;
    }
    return report.failed === 0 ? 0 : 1;
  }

  private print(report: TestReport): void {
    if (report.error) {
      log.error(report.error);
      return;
    }

    log.info(`Tests under ${report.root} (${report.mode} mode):`);
    for (const result of report.results) {
      if (result.ok) {
        log.success(`  ✓ ${result.name}${result.ms !== undefined ? ` (${result.ms}ms)` : ""}`);
      } else {
        log.error(`  ✗ ${result.name}: ${result.error ?? "failed"}`);
      }
    }
    if (report.failed === 0 && report.found > 0) {
      log.success(`${report.passed}/${report.found} passed.`);
    } else if (report.found > 0) {
      log.error(`${report.failed}/${report.found} FAILED.`);
    }
  }

  private async isPlayConnected(port: number): Promise<boolean | null> {
    const response = await daemonRequest(port, "GET", "/status", undefined, 8_000);
    if (!response || response.status !== 200) return null;
    const body = response.body as {
      play?: { connected?: boolean; contexts?: string[] };
    } | null;
    if (this.options.context) {
      return (body?.play?.contexts ?? []).includes(this.options.context);
    }
    return body?.play?.connected === true;
  }
}
