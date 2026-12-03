#!/usr/bin/env node
import { resolve } from "node:path";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { SyncDaemon } from "./index.js"; // or refactor to export the class
import { config, getUserConfigPath, initializeConfig } from "./config.js";
import { log } from "./util/log.js";
import { BuildCommand } from "./build.js";
import { PushCommand } from "./push.js";
import { PackCommand } from "./pack.js";
import { ExecCommand } from "./exec.js";
import { PluginCommand } from "./plugin.js";
import { StatusCommand } from "./status.js";
import { SyncCommand } from "./syncCmd.js";
import { DiffCommand } from "./diff.js";
import { NewCommand } from "./newCmd.js";
import { CommitCommand } from "./commitCmd.js";
import { TestCommand } from "./testCmd.js";
import { LogsCommand } from "./logsCmd.js";
import { ShotCommand } from "./shotCmd.js";
import { checkForDaemonConflicts, warnIfDaemonRunning } from "./daemonRegistry.js";
import { parseCliArgs } from "./util/cliArgs.js";
import { getCurrentVersion, getLatestVersion } from "./util/versionUtils.js";
import { prompt } from "./util/prompt.js";

const versionCurrent = getCurrentVersion();

let parsedArgs;
try {
  parsedArgs = parseCliArgs(process.argv.slice(2));
} catch (error) {
  log.error(`${error}`);
  process.exit(1);
}

initializeConfig();
log.debug(`Loaded user config from: ${getUserConfigPath()}`);

if (config.checkForUpdates) {
  void checkForUpdates(versionCurrent);
}

const c = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  underline: "\x1b[4m",
  bold: "\x1b[1m",
};

if (parsedArgs.help) {
  console.log(`
${c.bold}Usage:${c.reset}
  ${c.cyan}azul <command> [options]${c.reset}

${c.bold}Commands:${c.reset}
  ${c.bold}(no command)${c.reset}              Start live sync daemon
  ${c.bold}build${c.reset}                     One-time push from filesystem into Studio
  ${c.bold}push${c.reset}                      Selective push using mappings (place config or -s/-d)
  ${c.bold}pack${c.reset}                      Serialize Studio instance properties into sourcemap.json
  ${c.bold}exec${c.reset}                      Run a Luau script inside Roblox Studio and print its output
  ${c.bold}status${c.reset}                    Report daemon/Studio state, per-file sync health, and drafts
  ${c.bold}sync --wait${c.reset}               Flush both sync directions and wait until disk and Studio agree
  ${c.bold}diff <file>${c.reset}               Compare a file on disk with its script's source in Studio
  ${c.bold}commit [name...]${c.reset}          Commit uncommitted Studio script drafts (Team Create; all drafts if no names)
  ${c.bold}test${c.reset}                      Run test ModuleScripts (default root: ServerStorage.AzulTests) in the playtest or edit session
  ${c.bold}logs${c.reset}                      Print console output streamed from a running playtest (--follow to tail)
  ${c.bold}shot${c.reset}                      Screenshot the Studio window to a PNG (works during playtests; --target frames a model first)
  ${c.bold}new <path> [class]${c.reset}        Create an instance in Studio and wait for its file (default: ModuleScript)
  ${c.bold}plugin install${c.reset}            Build the companion plugin and install it into Roblox Studio
  ${c.bold}plugin build${c.reset}              Build the companion plugin to a .rbxmx without installing
  ${c.bold}config${c.reset}                    Open the Azul config file in your default editor

${c.bold}Global Options:${c.reset}
  -h, --help                Show this help message
  --version                 Show Azul version
  --debug                   Print verbose debug output
  --no-warn                 Disable confirmation prompts for dangerous operations
  --sync-dir <path>         Directory to sync (default: current directory)
  --port <number>           Studio connection port
  --host <address>          Address to bind (default: 127.0.0.1; the Studio
                            connection is unauthenticated, so only widen this
                            on a network you trust)

${c.bold}Build Options:${c.reset}
  --from-sourcemap <file>   Build from sourcemap
  --destructive             Wipe destination children for build roots before applying snapshot
  --rojo                    Enable Rojo-compatible parsing
  --rojo-project <file>     Use a Rojo project file

${c.bold}Push Options:${c.reset}
  -s, --source <path>       Source file or folder to push
  -d, --destination <path>  Studio destination path (i.e "ReplicatedStorage.Packages")
  --from-sourcemap <file>   Push from sourcemap
  --no-place-config         Ignore push mappings from place ModuleScript
  --destructive             Wipe destination children before pushing
  --rojo                    Enable Rojo-compatible parsing
  --rojo-project <file>     Use a Rojo project file

${c.bold}Pack Options:${c.reset}
  -o, --output <file>       Sourcemap path to write (default: config.sourcemapPath)
  --scripts-only            Serialize only scripts and their descendants

${c.bold}Exec Options:${c.reset}
  ${c.dim}azul exec <file.luau> | azul exec -e "<code>" | <pipe> | azul exec -${c.reset}
  -e, --code <code>         Inline Luau code to run instead of a file
  ${c.dim}(pass '-' as the file to read the script from stdin — avoids shell quoting issues)${c.reset}
  --args <json>             JSON value passed to the script (read it with 'local args = ...')
  --timeout <seconds>       Max seconds to wait for the script (default: 30)
  --json                    Print the full result (logs, return values, error) as JSON
  --waypoint <name>         ChangeHistory waypoint name for undo (default: "azul exec")
  --flush                   Run 'sync --wait' first so the script sees current sources
  --play                    Run inside the connected playtest session (live game + player)
  --context <vm>            With --play: which playtest VM runs it — server (default) or client
  --plugin-context          With --play: run as the plugin (plugin-only APIs) instead of in the game's script context
  --port <number>           Daemon port to talk to (default: the running daemon)
  --standalone              Don't require a daemon; listen and wait for Studio

${c.bold}Status Options:${c.reset}
  --json                    Print the result as JSON (for agents/automation)

${c.bold}Sync Options:${c.reset}
  ${c.dim}azul sync --wait${c.reset}
  --timeout <seconds>       Max seconds to wait for the flush (default: 10)
  --json                    Print the flush result as JSON

${c.bold}Diff Options:${c.reset}
  ${c.dim}azul diff <file> — path under the sync dir, a bare script name, or a path fragment like "Deliveries/Variant2"${c.reset}
  ${c.dim}exit codes: 0 in sync, 1 differs, 2 error/ambiguous, 3 editor synced but committed .Source stale (draft)${c.reset}
  --json                    Print disk/editor/committed sources as JSON

${c.bold}Commit Options:${c.reset}
  ${c.dim}azul commit — commit every Studio draft; azul commit Foo Bar — only matching drafts${c.reset}
  --json                    Print the commit result as JSON

${c.bold}Test Options:${c.reset}
  ${c.dim}azul test --wait — block until you press Play in Studio, then run the tests inside that session${c.reset}
  ${c.dim}exit codes: 0 all passed, 1 failures, 2 error/no session/no tests${c.reset}
  --wait                    Wait for a playtest session to connect before running
  --edit                    Force edit-mode execution (no running game/player)
  --context <vm>            Which playtest VM runs the tests: server (default) or client
  --plugin-context          In a playtest: run as the plugin instead of in the game's script context
  --test-root <path>        Studio dot-path holding test ModuleScripts (default: ServerStorage.AzulTests)
  --timeout <seconds>       Wait/run budget (default: 120)
  --json                    Print the full test report as JSON

${c.bold}Logs Options:${c.reset}
  --follow                  Keep tailing playtest console output until Ctrl+C
  --context <vm>            Only show output from one playtest VM: server or client
  --json                    Print entries as JSON

${c.bold}Shot Options:${c.reset}
  ${c.dim}azul shot — capture what Studio currently shows; azul shot --target Workspace.House --angle front${c.reset}
  -o, --output <file>       Where to write the PNG (default: .azul/shots/)
  --target <paths>          Comma-separated Model/BasePart dot-paths to auto-frame and capture in sequence (camera restored after)
  --angle <preset>          Camera angle for --target: iso (default), front, back, left, right, top
  --window <substring>      Pick between multiple Studio windows by title
  --json                    Print the capture result as JSON

${c.bold}New Options:${c.reset}
  ${c.dim}azul new ReplicatedStorage.Modules.Foo [ModuleScript|Script|LocalScript|<class>]${c.reset}
  --json                    Print the creation result as JSON

${c.bold}Plugin Options:${c.reset}
  ${c.dim}azul plugin install | azul plugin build${c.reset}
  --plugin-dir <dir>        Studio plugins folder (default: platform location)
  -o, --output <file>       Write the .rbxmx here instead
  -s, --source <dir>        Plugin source folder (default: the bundled one)

${c.bold}Config Options:${c.reset}
  --path                    Print config file path
  `);
  process.exit(0);
}

if (parsedArgs.version) {
  log.info(`Azul version: ${versionCurrent}`);
  process.exit(0);
}

if (parsedArgs.command === "config") {
  const userConfigPath = getUserConfigPath();

  if (parsedArgs.configPath) {
    console.log(userConfigPath);
    process.exit(0);
  }

  try {
    await openWithDefaultEditor(userConfigPath);
    log.info(`Opened Azul config: ${userConfigPath}`);
  } catch (error) {
    throw new Error(`Failed to open config file: ${error}`);
  }

  process.exit(0);
}

// get current running path
const currentPath = process.cwd();
if (
  (currentPath.includes(`\\${config.syncDir}`) ||
    currentPath.includes(`/${config.syncDir}`)) &&
  !parsedArgs.noWarn &&
  // None of these write to the sync directory, and their callers are often
  // non-interactive (agents, first-time setup) where a prompt would hang
  parsedArgs.command !== "exec" &&
  parsedArgs.command !== "plugin" &&
  parsedArgs.command !== "status" &&
  parsedArgs.command !== "sync" &&
  parsedArgs.command !== "diff" &&
  parsedArgs.command !== "new" &&
  parsedArgs.command !== "commit" &&
  parsedArgs.command !== "test" &&
  parsedArgs.command !== "logs" &&
  parsedArgs.command !== "shot"
) {
  log.warn(
    `Looks like you're trying to run Azul from within a '${config.syncDir}' directory. Running Azul here will create a directory like "/${config.syncDir}/${config.syncDir}/", which may be unintended.`,
  );

  const continueFromSyncDir = await prompt.getYesNoInput(
    "Continue? (Y/N)",
    "Please answer Y (yes) or N (no). Are you sure? (Y/N)",
  );

  if (!continueFromSyncDir) {
    log.info("Exiting. Please run azul from your project root.");
    process.exit(0);
  }
}

log.info(`Running azul from: ${currentPath}`);

if (parsedArgs.syncDir) config.syncDir = resolve(parsedArgs.syncDir);
if (parsedArgs.port) config.port = parsedArgs.port;
if (parsedArgs.host) config.host = parsedArgs.host;
if (parsedArgs.debug) config.debugMode = true;

if (config.host !== "127.0.0.1" && config.host !== "localhost") {
  log.warn(
    `Daemon is bound to ${config.host}, not loopback. The Studio connection is unauthenticated: anyone who can reach port ${config.port} can read and write your project.`,
  );
}

log.debug(`Debug mode is on!`);

if (
  parsedArgs.command === "build" ||
  parsedArgs.command === "push" ||
  parsedArgs.command === "pack"
) {
  warnIfDaemonRunning(parsedArgs.command);
}

if (parsedArgs.command === "build") {
  if (!parsedArgs.rojo && fs.existsSync("default.project.json")) {
    log.warn(
      'Detected a default.project.json file! You can enable Rojo compatibility mode by passing the "--rojo" flag.',
    );
  }

  const hasBuildSpecificOptions =
    parsedArgs.rojo ||
    Boolean(parsedArgs.rojoProject) ||
    parsedArgs.fromSourcemap !== undefined;
  // || parsedArgs.destructive;
  // Don't consider passing "--destructive" as enough to bypass interactive mode,
  // since destructive building without a sourcemap is very likely a mistake.

  let applySourcemapProperties = true;
  let useSourcemapAsSource = parsedArgs.fromSourcemap !== undefined;
  let interactiveDestructive = parsedArgs.destructive;

  if (!hasBuildSpecificOptions) {
    const sourcemapExists = fs.existsSync(config.sourcemapPath);
    if (sourcemapExists) {
      const useFull = await prompt.getYesNoInput(
        `Build directly from ${config.sourcemapPath} (includes non-script instances)? (Y/N)`,
      );
      if (useFull) {
        useSourcemapAsSource = true;
        applySourcemapProperties = false;
      } else {
        applySourcemapProperties = await prompt.getYesNoInput(
          `Use packed properties/attributes from ${config.sourcemapPath}? (Y/N)`,
        );
      }
    } else {
      applySourcemapProperties = false;
      log.info(
        `No sourcemap found at ${config.sourcemapPath}. Build will recreate instances as scripts/folders.`,
      );
    }

    // Only ask about destructive option if we're building from sourcemap.
    // Destructively building without a sourcemap is very likely a mistake, since it wipes everything in Studio instead of building "on top".
    // This functionality is still possible with the "--destructive" flag if someone really wants it
    if (useSourcemapAsSource || applySourcemapProperties) {
      interactiveDestructive = await prompt.getYesNoInput(
        "Destructive build (wipe everything in Studio & build from scratch)? (Y/N)",
      );
    }
  }

  if (!parsedArgs.noWarn) {
    if (interactiveDestructive) {
      log.warn(
        "CAUTION: This will replace your entire Studio state with your local project (all instances, scripts, and properties). Unsaved Studio work WILL BE LOST.",
      );
    } else {
      log.warn(
        "CAUTION: This will overwrite matching Studio scripts/instances and create new ones from your local project. Instances with no local equivalent will be left untouched.",
      );
    }

    const shouldContinue = await prompt.getYesNoInput(
      "Continue with build? (Y/N)",
      "Please answer Y (yes) or N (no). Continue with build? (Y/N)",
    );

    if (!shouldContinue) {
      log.info("Exiting build command...");
      process.exit(0);
    }
  }

  await new BuildCommand({
    syncDir: config.syncDir,
    rojoMode: parsedArgs.rojo,
    rojoProjectFile: parsedArgs.rojoProject ?? undefined,
    applySourcemapProperties,
    useSourcemapAsSource,
    sourcemapPath: parsedArgs.fromSourcemap,
    destructive: interactiveDestructive,
  }).run();

  log.info("Build command completed.");
  log.info("Run 'azul' to resume live sync if needed.");
  log.info("Exiting...");

  process.exit(0);
}

if (parsedArgs.command === "push") {
  const usePlaceConfig = !parsedArgs.noPlaceConfig;

  const hasPushSpecificOptions = Boolean(
    parsedArgs.source ||
    parsedArgs.destination ||
    parsedArgs.destructive ||
    !usePlaceConfig ||
    parsedArgs.rojo ||
    parsedArgs.rojoProject ||
    parsedArgs.fromSourcemap,
  );

  let interactiveSource = parsedArgs.source ?? undefined;
  let interactiveDest = parsedArgs.destination ?? undefined;
  let interactiveDestructive = parsedArgs.destructive;
  let interactiveUsePlaceConfig = usePlaceConfig;
  let useSourcemapAsSource =
    !parsedArgs.rojo && parsedArgs.fromSourcemap !== undefined;
  let applySourcemapProperties =
    !parsedArgs.rojo && parsedArgs.fromSourcemap === undefined;

  if (!hasPushSpecificOptions && !parsedArgs.rojo) {
    const useConfig = await prompt.getYesNoInput(
      "Use place config from Studio (ServerStorage.Azul.Config)? (Y/N)",
    );
    interactiveUsePlaceConfig = useConfig;

    if (!useConfig) {
      interactiveSource =
        (await prompt.getInput("Source folder to push (e.g., src)?")).trim() ||
        undefined;
      interactiveDest =
        (
          await prompt.getInput(
            "Destination path (dot or slash separated, e.g., ReplicatedStorage.Packages)?",
          )
        ).trim() || undefined;
      interactiveDestructive = await prompt.getYesNoInput(
        "Destructive push (wipe destination children)? (Y/N)",
      );
    }
  }

  const willUsePlaceConfig =
    !parsedArgs.rojo &&
    interactiveUsePlaceConfig &&
    !(interactiveSource && interactiveDest);

  if (
    !parsedArgs.rojo &&
    parsedArgs.fromSourcemap === undefined &&
    !willUsePlaceConfig
  ) {
    useSourcemapAsSource = await prompt.getYesNoInput(
      `Build push snapshot directly from ${config.sourcemapPath} (includes non-script descendants and ancestors)? (Y/N)`,
    );
    if (useSourcemapAsSource) {
      if (fs.existsSync(config.sourcemapPath)) {
        applySourcemapProperties = await prompt.getYesNoInput(
          `Apply packed properties/attributes from ${config.sourcemapPath}? (Y/N)`,
        );
      } else {
        useSourcemapAsSource = false;
        applySourcemapProperties = false;
        throw new Error(
          `Sourcemap not found at "${config.sourcemapPath}"! Please create one or provide it using the "--from-sourcemap" flag.`,
        );
      }
    } else {
      useSourcemapAsSource = false;
      applySourcemapProperties = false;
      log.info(
        `Not using sourcemap. Azul will recreate instances as scripts/folders based on your local filesystem structure with default Properties/Attributes.`,
      );
    }
  }

  if (!parsedArgs.rojo && fs.existsSync("default.project.json")) {
    log.info(
      "Detected default.project.json. Azul stays in native mode unless you pass --rojo.",
    );
  }

  if (parsedArgs.destructive && !parsedArgs.noWarn) {
    log.warn(
      "CAUTION: Destructive push will wipe destination children before applying snapshot. Proceed? (Y/N)",
    );

    const shouldContinue = await prompt.getYesNoInput(
      "Continue with destructive push? (Y/N)",
      "Please answer Y (yes) or N (no). Continue with destructive push? (Y/N)",
    );

    if (!shouldContinue) {
      log.info("Exiting push command...");
      process.exit(0);
    }
  }

  await new PushCommand({
    source: interactiveSource ?? undefined,
    destination: interactiveDest ?? undefined,
    destructive: interactiveDestructive,
    usePlaceConfig: parsedArgs.rojo ? false : interactiveUsePlaceConfig,
    rojoMode: parsedArgs.rojo,
    rojoProjectFile: parsedArgs.rojoProject ?? undefined,
    applySourcemapProperties,
    useSourcemapAsSource,
    sourcemapPath: parsedArgs.fromSourcemap,
  }).run();

  log.info("Push command completed.");
  log.info("Run 'azul' to resume live sync if needed.");
  process.exit(0);
}

if (parsedArgs.command === "plugin") {
  const action = parsedArgs.subcommand ?? "install";

  if (action !== "install" && action !== "build") {
    log.error(
      `Unknown plugin action "${action}". Use 'azul plugin install' or 'azul plugin build'.`,
    );
    process.exit(1);
  }

  const exitCode = await new PluginCommand({
    source: parsedArgs.source,
    output: parsedArgs.output,
    pluginDir: parsedArgs.pluginDir,
    buildOnly: action === "build",
  }).run();

  process.exit(exitCode);
}

if (parsedArgs.command === "exec") {
  const exitCode = await new ExecCommand({
    scriptPath: parsedArgs.scriptFile,
    code: parsedArgs.code,
    argsJson: parsedArgs.execArgs,
    timeoutSeconds: parsedArgs.timeout,
    json: parsedArgs.json,
    waypoint: parsedArgs.waypoint,
    // For exec, --port names the daemon to dial rather than a port to bind
    explicitPort: parsedArgs.port,
    standalone: parsedArgs.standalone,
    flush: parsedArgs.flush,
    play: parsedArgs.play,
    context: parsedArgs.context,
    pluginContext: parsedArgs.pluginContext,
  }).run();

  process.exit(exitCode);
}

if (parsedArgs.command === "status") {
  const exitCode = await new StatusCommand({ json: parsedArgs.json }).run();
  process.exit(exitCode);
}

if (parsedArgs.command === "sync") {
  const exitCode = await new SyncCommand({
    timeoutSeconds: parsedArgs.timeout,
    json: parsedArgs.json,
    explicitPort: parsedArgs.port,
  }).run();
  process.exit(exitCode);
}

if (parsedArgs.command === "diff") {
  const exitCode = await new DiffCommand({
    // Second positional: the file or script name to compare
    target: parsedArgs.scriptFile,
    json: parsedArgs.json,
    explicitPort: parsedArgs.port,
  }).run();
  process.exit(exitCode);
}

if (parsedArgs.command === "commit") {
  const exitCode = await new CommitCommand({
    targets: parsedArgs.commitTargets,
    json: parsedArgs.json,
    explicitPort: parsedArgs.port,
  }).run();
  process.exit(exitCode);
}

if (parsedArgs.command === "test") {
  const exitCode = await new TestCommand({
    root: parsedArgs.testRoot,
    wait: parsedArgs.wait,
    edit: parsedArgs.edit,
    context: parsedArgs.context,
    pluginContext: parsedArgs.pluginContext,
    timeoutSeconds: parsedArgs.timeout,
    json: parsedArgs.json,
    explicitPort: parsedArgs.port,
  }).run();
  process.exit(exitCode);
}

if (parsedArgs.command === "logs") {
  const exitCode = await new LogsCommand({
    follow: parsedArgs.follow,
    context: parsedArgs.context,
    json: parsedArgs.json,
    explicitPort: parsedArgs.port,
  }).run();
  process.exit(exitCode);
}

if (parsedArgs.command === "shot") {
  const exitCode = await new ShotCommand({
    output: parsedArgs.output,
    target: parsedArgs.shotTarget,
    angle: parsedArgs.angle,
    window: parsedArgs.window,
    json: parsedArgs.json,
    explicitPort: parsedArgs.port,
  }).run();
  process.exit(exitCode);
}

if (parsedArgs.command === "new") {
  const exitCode = await new NewCommand({
    studioPath: parsedArgs.scriptFile,
    className: parsedArgs.classNameArg,
    json: parsedArgs.json,
    explicitPort: parsedArgs.port,
  }).run();
  process.exit(exitCode);
}

if (parsedArgs.command === "pack") {
  let scriptsOnly = parsedArgs.scriptsOnly;

  const hasPackSpecificOptions = parsedArgs.output !== undefined || scriptsOnly;

  let finalOutputPath = parsedArgs.output ?? config.sourcemapPath;

  if (!hasPackSpecificOptions) {
    const interactive = await promptPackInteractive(config.sourcemapPath);
    finalOutputPath = interactive.outputPath;
    scriptsOnly = interactive.scriptsOnly;
  }

  await new PackCommand({
    outputPath: finalOutputPath,
    scriptsAndDescendantsOnly: scriptsOnly,
  }).run();

  log.info("Pack command completed.");
  process.exit(0);
}

// Anything that got this far and still carries a command is a typo. Starting
// the daemon anyway used to silently spawn a second, competing daemon.
if (parsedArgs.command !== null) {
  log.error(
    `Unknown command "${parsedArgs.command}". Run 'azul --help' for the list of commands, or plain 'azul' to start the sync daemon.`,
  );
  process.exit(1);
}

checkForDaemonConflicts(config.projectRoot);

const liveDaemon = new SyncDaemon();
liveDaemon.start();

let liveDaemonStopping = false;
const stopLiveDaemon = async (signal: string): Promise<void> => {
  if (liveDaemonStopping) {
    return;
  }

  liveDaemonStopping = true;
  log.info(`Received ${signal}, shutting down...`);

  try {
    await liveDaemon.stop();
    process.exit(0);
  } catch (error) {
    throw new Error(`Failed to stop daemon cleanly: ${error}`);
  }
};

process.on("SIGINT", () => {
  void stopLiveDaemon("SIGINT");
});

process.on("SIGTERM", () => {
  void stopLiveDaemon("SIGTERM");
});

async function checkForUpdates(currentVersion: string): Promise<void> {
  log.debug("Checking for updates...");
  const latest = await getLatestVersion();
  if (latest && latest !== currentVersion) {
    log.warn(
      `A new version of Azul is available! (${currentVersion} -> ${latest})`,
    );
  }
}

function openWithDefaultEditor(targetPath: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const currentPlatform = process.platform;

    const argsByPlatform: Record<string, string[]> = {
      win32: ["/c", "start", "", targetPath],
      darwin: [targetPath],
      linux: [targetPath],
    };

    const commandByPlatform: Record<string, string> = {
      win32: "cmd",
      darwin: "open",
      linux: "xdg-open",
    };

    const commandName = commandByPlatform[currentPlatform];
    const commandArgs = argsByPlatform[currentPlatform];

    if (!commandName || !commandArgs) {
      rejectPromise(new Error(`Unsupported platform: ${currentPlatform}`));
      return;
    }

    const child = spawn(commandName, commandArgs, {
      detached: true,
      stdio: "ignore",
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (currentPlatform === "linux" && error.code === "ENOENT") {
        rejectPromise(
          new Error(
            "Could not open config file because 'xdg-open' is not installed. Install it (i.e: 'sudo apt install xdg-utils' or 'sudo dnf install xdg-utils') and try again.",
          ),
        );
        return;
      }

      rejectPromise(error);
    });

    child.unref();
    resolvePromise();
  });
}

async function promptPackInteractive(defaultOutputPath: string): Promise<{
  outputPath: string;
  scriptsOnly: boolean;
}> {
  log.info("Interactive mode: configuring 'azul pack'.");
  const scriptsOnly = !(await prompt.getYesNoInput(
    "Serialize everything? (Y/N)",
  ));

  if (scriptsOnly) {
    log.info(
      "Scripts-only mode will only serialize Script, LocalScript, and ModuleScript instances and their descendants.",
    );
  }

  const outputInput = await prompt.getInput(
    `Output sourcemap path? (press Enter for '${defaultOutputPath}')`,
  );
  const outputPath =
    outputInput.trim() === "" ? defaultOutputPath : outputInput.trim();

  return {
    outputPath,
    scriptsOnly,
  };
}
