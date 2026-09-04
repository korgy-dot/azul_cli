import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "./util/log.js";

/**
 * Configuration for the sync daemon
 */

export interface AzulConfig {
  //////// Daemon Settings ////////

  /** WebSocket server port */
  port: number;

  /**
   * Address the daemon binds to. Loopback by default: the Studio connection is
   * unauthenticated, so anyone who can reach this port can drive the daemon.
   * Only widen this (e.g. "0.0.0.0") on a network you trust.
   */
  host: string;

  /** Enable debug mode */
  debugMode: boolean;

  //////// Sync Settings ////////

  /** Directory where synced files will be stored (relative to project root) */
  syncDir: string;

  /** Path where sourcemap.json is written (relative to project root) */
  sourcemapPath: string;

  /**
   * Pretty-print sourcemap.json. Off by default: indentation inflates a large
   * sourcemap by 30-50% on every write and slows serialization; tools
   * (luau-lsp, Rojo) read compact JSON just as well.
   */
  prettySourcemap: boolean;

  /** File extension for scripts */
  scriptExtension: string;

  /** Debounce delay for file watching (ms) */
  fileWatchDebounce: number;

  /** Delete unmapped files in syncDir after a new connection/full snapshot */
  deleteOrphansOnConnect: boolean;

  /**
   * What a reconnect snapshot does when a file on disk changed since the
   * daemon last wrote it (i.e. the disk copy is newer than Azul's last-known
   * state — typically edits made while the daemon was down).
   *
   * "preserve" (default): keep the disk version, save Studio's version to
   * .azul/conflicts/ in the project root, and report the conflict loudly.
   * "overwrite": legacy behavior — Studio wins — but the overwritten disk
   * content is backed up to .azul/conflicts/ first and the conflict is still
   * reported. Disk content is never silently destroyed under either policy.
   */
  snapshotConflictPolicy: "preserve" | "overwrite";

  /** Suffix ModuleScript names with ".module"? */
  suffixModuleScripts: boolean;

  /** Check for Daemon updates? (Uses NPM API) */
  checkForUpdates: boolean;

  /**
   * Generate AZUL.md and CLAUDE.md in the project root on sync, so coding
   * agents know how the project is laid out and how to drive Azul.
   */
  generateAgentDocs: boolean;

  /**
   * Where the generated agent docs are written. Relative paths resolve against
   * the working directory, so the default puts them in the project root.
   */
  projectRoot: string;

  /**
   * Studio dot-path where `azul test` looks for test ModuleScripts
   * (each returns a function, or a table of named test functions).
   */
  testRoot: string;
}

export const defaultConfig: Readonly<AzulConfig> = {
  port: 8080,
  host: "127.0.0.1",
  debugMode: false,
  syncDir: "./sync",
  sourcemapPath: "./sourcemap.json",
  prettySourcemap: false,
  scriptExtension: ".luau",
  fileWatchDebounce: 100,
  deleteOrphansOnConnect: true,
  snapshotConflictPolicy: "preserve",
  suffixModuleScripts: false,
  checkForUpdates: true,
  generateAgentDocs: true,
  projectRoot: ".",
  testRoot: "ServerStorage.AzulTests",
};

export const config: AzulConfig = { ...defaultConfig };

let initialized = false;

export function getUserConfigPath(): string {
  const configRoot = getPlatformConfigRoot();
  return path.join(configRoot, "azul", "config.json");
}

export function initializeConfig(): void {
  if (initialized) {
    return;
  }

  initialized = true;

  const configPath = getUserConfigPath();
  ensureUserConfigExists(configPath);

  const userConfig = readUserConfig(configPath);
  if (!userConfig) {
    return;
  }

  addMissingFields(userConfig);

  Object.assign(config, userConfig);
}

function getPlatformConfigRoot(): string {
  if (process.platform === "win32") {
    return process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  }

  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support");
  }

  return process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
}

function ensureUserConfigExists(configPath: string): void {
  try {
    const configDir = path.dirname(configPath);
    fs.mkdirSync(configDir, { recursive: true });

    if (!fs.existsSync(configPath)) {
      fs.writeFileSync(
        configPath,
        `${JSON.stringify(defaultConfig, null, 2)}\n`,
        "utf8",
      );
    }
  } catch (error) {
    log.warn("Failed to initialize Azul user config file:", error);
  }
}

function addMissingFields(target: Partial<AzulConfig>): void {
  Object.assign(target, { ...defaultConfig, ...target });

  try {
    const configPath = getUserConfigPath();
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(target, null, 2)}\n`,
      "utf8",
    );
  } catch (error) {
    log.warn("Failed to add missing fields to Azul user config:", error);
  }
}

function readUserConfig(configPath: string): Partial<AzulConfig> | null {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);

    if (!isRecord(parsed)) {
      return null;
    }

    return sanitizeConfig(parsed);
  } catch (error) {
    log.warn("Failed to read Azul user config file:", error);
    return null;
  }
}

function sanitizeConfig(input: Record<string, unknown>): Partial<AzulConfig> {
  const sanitized: Partial<AzulConfig> = {};

  if (isPositiveInteger(input.port)) {
    sanitized.port = input.port;
  }

  if (isNonEmptyString(input.host)) {
    sanitized.host = input.host.trim();
  }

  if (typeof input.debugMode === "boolean") {
    sanitized.debugMode = input.debugMode;
  }

  if (isNonEmptyString(input.syncDir)) {
    sanitized.syncDir = input.syncDir;
  }

  if (isNonEmptyString(input.sourcemapPath)) {
    sanitized.sourcemapPath = input.sourcemapPath;
  }

  if (typeof input.prettySourcemap === "boolean") {
    sanitized.prettySourcemap = input.prettySourcemap;
  }

  if (isNonEmptyString(input.scriptExtension)) {
    sanitized.scriptExtension = input.scriptExtension;
  }

  if (isPositiveInteger(input.fileWatchDebounce)) {
    sanitized.fileWatchDebounce = input.fileWatchDebounce;
  }

  if (typeof input.deleteOrphansOnConnect === "boolean") {
    sanitized.deleteOrphansOnConnect = input.deleteOrphansOnConnect;
  }

  if (
    input.snapshotConflictPolicy === "preserve" ||
    input.snapshotConflictPolicy === "overwrite"
  ) {
    sanitized.snapshotConflictPolicy = input.snapshotConflictPolicy;
  }

  if (typeof input.suffixModuleScripts === "boolean") {
    sanitized.suffixModuleScripts = input.suffixModuleScripts;
  }

  if (typeof input.checkForUpdates === "boolean") {
    sanitized.checkForUpdates = input.checkForUpdates;
  }

  if (typeof input.generateAgentDocs === "boolean") {
    sanitized.generateAgentDocs = input.generateAgentDocs;
  }

  if (isNonEmptyString(input.projectRoot)) {
    sanitized.projectRoot = input.projectRoot;
  }

  if (isNonEmptyString(input.testRoot)) {
    sanitized.testRoot = input.testRoot.trim();
  }

  return sanitized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
