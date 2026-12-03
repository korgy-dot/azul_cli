import { config } from "../config.js";
import { parseArgs } from "node:util";

export interface ParsedCliArgs {
  command: string | null;

  //   Global options
  help: boolean;
  version: boolean;
  debug: boolean;
  noWarn: boolean;
  syncDir?: string;
  port?: number;
  host?: string;

  //   Build/Push options
  rojo: boolean;
  rojoProject?: string;
  fromSourcemap?: string;
  //   fromSourcemapValue: string | null;
  source?: string;
  destination?: string;
  noPlaceConfig: boolean;
  destructive: boolean;

  //   Pack options
  output?: string;
  scriptsOnly: boolean;

  //   Exec options
  scriptFile?: string;
  code?: string;
  execArgs?: string;
  timeout?: number;
  json: boolean;
  waypoint?: string;
  standalone: boolean;
  flush: boolean;

  //   Sync options
  wait: boolean;

  //   Test/Logs/Exec-play options
  play: boolean;
  follow: boolean;
  testRoot?: string;
  edit: boolean;

  //   Shot options
  shotTarget?: string;
  angle?: string;
  window?: string;

  //   Playtest VM selector (exec/test/logs): "server" or "client"
  context?: string;
  pluginContext: boolean;

  //   New options (third positional: class name)
  classNameArg?: string;

  //   Commit options (all positionals after the command: draft names)
  commitTargets: string[];

  //   Plugin options
  subcommand?: string;
  pluginDir?: string;

  //   Config options
  configPath: boolean;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const args = ensureOptionalStringFlagValues(argv, ["--from-sourcemap"]);

  const { values, positionals } = parseArgs({
    args,
    strict: false,
    allowPositionals: true,
    options: {
      // Global options
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
      debug: { type: "boolean" },
      "no-warn": { type: "boolean" },
      "sync-dir": { type: "string" },
      port: { type: "string" },
      host: { type: "string" },

      // Build/Push options
      rojo: { type: "boolean" },
      "rojo-project": { type: "string" },
      "from-sourcemap": { type: "string" },
      source: { type: "string", short: "s" },
      destination: { type: "string", short: "d" },
      "no-place-config": { type: "boolean" },
      destructive: { type: "boolean" },

      // Pack options
      output: { type: "string", short: "o" },
      "scripts-only": { type: "boolean" },

      // Exec options
      code: { type: "string", short: "e" },
      args: { type: "string" },
      timeout: { type: "string" },
      json: { type: "boolean" },
      waypoint: { type: "string" },
      standalone: { type: "boolean" },
      flush: { type: "boolean" },

      // Sync options
      wait: { type: "boolean" },

      // Test/Logs/Exec-play options
      play: { type: "boolean" },
      follow: { type: "boolean" },
      "test-root": { type: "string" },
      edit: { type: "boolean" },

      // Shot options
      target: { type: "string" },
      angle: { type: "string" },
      window: { type: "string" },

      // Playtest VM selector
      context: { type: "string" },
      "plugin-context": { type: "boolean" },

      // Plugin options
      "plugin-dir": { type: "string" },

      // Config options
      path: { type: "boolean" },
    },
  });

  const command = positionals[0] ?? null;
  //   const fromSourcemapRawValue = getStringOption(values, "from-sourcemap");

  return {
    command,
    help: getBooleanOption(values, "help"),
    version: getBooleanOption(values, "version"),
    debug: getBooleanOption(values, "debug"),
    noWarn: getBooleanOption(values, "no-warn"),
    configPath: getBooleanOption(values, "path"),
    syncDir: getStringOption(values, "sync-dir"),
    port: getNumberOptionInRange(values, "port", 1, 65535),
    host: getStringOption(values, "host"),
    rojo: getBooleanOption(values, "rojo"),
    rojoProject: getStringOption(values, "rojo-project"),
    fromSourcemap: getStringOptionWithImplicitDefault(
      values,
      "from-sourcemap",
      config.sourcemapPath,
    ),
    // fromSourcemap: fromSourcemapRawValue !== undefined,
    // fromSourcemapValue:
    //   fromSourcemapRawValue === "" || fromSourcemapRawValue === undefined
    //     ? null
    //     : fromSourcemapRawValue,
    source: getStringOption(values, "source"),
    destination: getStringOption(values, "destination"),
    noPlaceConfig: getBooleanOption(values, "no-place-config"),
    destructive: getBooleanOption(values, "destructive"),
    output: getStringOption(values, "output"),
    scriptsOnly: getBooleanOption(values, "scripts-only"),
    scriptFile: positionals[1],
    code: getStringOption(values, "code"),
    execArgs: getStringOption(values, "args"),
    timeout: getNumberOptionInRange(values, "timeout", 0.001, 600),
    json: getBooleanOption(values, "json"),
    waypoint: getStringOption(values, "waypoint"),
    standalone: getBooleanOption(values, "standalone"),
    flush: getBooleanOption(values, "flush"),
    wait: getBooleanOption(values, "wait"),
    play: getBooleanOption(values, "play"),
    follow: getBooleanOption(values, "follow"),
    testRoot: getStringOption(values, "test-root"),
    edit: getBooleanOption(values, "edit"),
    shotTarget: getStringOption(values, "target"),
    angle: getStringOption(values, "angle"),
    window: getStringOption(values, "window"),
    context: getStringOption(values, "context"),
    pluginContext: getBooleanOption(values, "plugin-context"),
    classNameArg: positionals[2],
    commitTargets: positionals.slice(1),
    subcommand: positionals[1],
    pluginDir: getStringOption(values, "plugin-dir"),
  };
}

function getBooleanOption(
  values: Record<string, string | boolean | undefined>,
  flagName: string,
): boolean {
  return values[flagName] === true;
}

function getStringOption(
  values: Record<string, string | boolean | undefined>,
  flagName: string,
  //   hasOptionalValue = false, // For flags that can be provided as --flag or --flag=value
): string | undefined {
  const flagValue = values[flagName];

  return typeof flagValue === "string" ? flagValue : undefined;
}

function getStringOptionWithImplicitDefault(
  values: Record<string, string | boolean | undefined>,
  flagName: string,
  defaultValue: string,
): string | undefined {
  const flagValue = values[flagName];

  if (flagValue === undefined) {
    return undefined;
  }

  if (flagValue === "") {
    return defaultValue;
  }

  return typeof flagValue === "string" ? flagValue : undefined;
}

function getNumberOptionInRange(
  values: Record<string, string | boolean | undefined>,
  flagName: string,
  min: number,
  max: number,
): undefined | number {
  const value = getStringOption(values, flagName);

  if (value === undefined) {
    return undefined;
  }

  const numberValue = Number(value);
  if (isNaN(numberValue) || numberValue < min || numberValue > max) {
    throw new Error(
      `Invalid --${flagName} value "${value}": expected a number between ${min} and ${max}.`,
    );
  }

  return numberValue;
}

function ensureOptionalStringFlagValues(
  argv: string[],
  flags: string[],
): string[] {
  const normalized: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const matchedFlag = flags.find((flag) => arg === flag);

    if (!matchedFlag) {
      normalized.push(arg);
      continue;
    }

    const nextArg = argv[i + 1];
    if (!nextArg || nextArg.startsWith("-")) {
      normalized.push(`${matchedFlag}=`);
      continue;
    }

    normalized.push(arg);
  }

  return normalized;
}
