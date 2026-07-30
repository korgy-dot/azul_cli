import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SnapshotBuilder } from "./snapshot.js";
import { buildRbxmx } from "./rbxmx.js";
import { log } from "./util/log.js";
import type { InstanceData } from "./ipc/messages.js";

/**
 * Builds the companion plugin from source into a Roblox model file and drops it
 * into the local Studio plugins folder, so getting started does not require
 * Rojo, the Marketplace, or a manual "Save as Local Plugin".
 */

export const PLUGIN_FILE_NAME = "AzulCompanionPlugin.rbxmx";

/** Path of the plugin source tree, relative to the package or repo root */
const PLUGIN_SOURCE_RELATIVE = path.join(
  "plugin",
  "sync",
  "ReplicatedFirst",
  "AzulCompanionPlugin",
);

export interface PluginCommandOptions {
  /** Explicit plugin source directory (overrides discovery) */
  source?: string;
  /** Where to write the built model. Defaults to the Studio plugins folder. */
  output?: string;
  /** Studio plugins directory override, for unusual installs */
  pluginDir?: string;
  /** Build the model without installing it */
  buildOnly?: boolean;
}

/**
 * The local Roblox Studio plugins directory.
 *
 * Studio only reads a fixed location per platform. Linux has no native Studio,
 * so there is nothing sensible to guess.
 */
export function getStudioPluginsDir(): string | null {
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Roblox", "Plugins");
  }

  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Documents", "Roblox", "Plugins");
  }

  return null;
}

/**
 * Locate the bundled plugin source.
 *
 * Checks the installed package first (the npm tarball ships `plugin/sync/`),
 * then the working directory so a repo checkout works when running from source.
 */
export function findPluginSource(explicit?: string): string | null {
  if (explicit) {
    const resolved = path.resolve(explicit);
    return fs.existsSync(resolved) ? resolved : null;
  }

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // dist/plugin.js -> package root
    path.resolve(moduleDir, "..", PLUGIN_SOURCE_RELATIVE),
    // src/plugin.ts under tsx
    path.resolve(moduleDir, "..", "..", PLUGIN_SOURCE_RELATIVE),
    path.resolve(process.cwd(), PLUGIN_SOURCE_RELATIVE),
    // Already inside the plugin directory of a checkout
    path.resolve(
      process.cwd(),
      "sync",
      "ReplicatedFirst",
      "AzulCompanionPlugin",
    ),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  }

  return null;
}

export class PluginCommand {
  private options: PluginCommandOptions;

  constructor(options: PluginCommandOptions = {}) {
    this.options = options;
  }

  /** Returns a process exit code: 0 on success, 1 on failure */
  public async run(): Promise<number> {
    const sourceDir = findPluginSource(this.options.source);
    if (!sourceDir) {
      log.error(
        "Could not find the plugin source. Pass --source <dir> pointing at the AzulCompanionPlugin folder.",
      );
      return 1;
    }

    log.info(`Building plugin from: ${sourceDir}`);

    const rootName = path.basename(sourceDir);
    const children = await new SnapshotBuilder({
      sourceDir,
      destPrefix: [rootName],
    }).build();

    if (children.length === 0) {
      log.error(`No plugin files found in ${sourceDir}`);
      return 1;
    }

    // SnapshotBuilder prefixes every path with the root name but does not emit
    // the root itself; without it the tree would have one root per child.
    const instances: InstanceData[] = [
      {
        guid: "azul-plugin-root",
        className: "Folder",
        name: rootName,
        path: [rootName],
      },
      ...children,
    ];

    const scriptCount = instances.filter(
      (instance) => instance.source !== undefined,
    ).length;

    const model = buildRbxmx(instances);

    const outputPath = this.resolveOutputPath();
    if (!outputPath) {
      return 1;
    }

    try {
      const outputDir = path.dirname(outputPath);
      fs.mkdirSync(outputDir, { recursive: true });

      // Write beside the target then rename, so Studio never observes a
      // half-written plugin if it scans mid-write.
      const tempPath = path.join(
        outputDir,
        `.${path.basename(outputPath)}.${process.pid}.tmp`,
      );
      fs.writeFileSync(tempPath, model, "utf8");
      fs.renameSync(tempPath, outputPath);
    } catch (error) {
      log.error(`Failed to write ${outputPath}: ${error}`);
      return 1;
    }

    log.success(
      `Built plugin (${instances.length} instances, ${scriptCount} scripts) -> ${outputPath}`,
    );

    if (!this.options.buildOnly) {
      log.info("Restart Roblox Studio to load the plugin.");
    }

    return 0;
  }

  /** Decide where the model goes, reporting clearly when we cannot */
  private resolveOutputPath(): string | null {
    if (this.options.output) {
      return path.resolve(this.options.output);
    }

    if (this.options.buildOnly) {
      return path.resolve(PLUGIN_FILE_NAME);
    }

    const pluginDir = this.options.pluginDir
      ? path.resolve(this.options.pluginDir)
      : getStudioPluginsDir();

    if (!pluginDir) {
      log.error(
        `Roblox Studio's plugins folder is only known on Windows and macOS (this is ${process.platform}).`,
      );
      log.info(
        "Use 'azul plugin build' to produce the .rbxmx, or pass --plugin-dir <dir>.",
      );
      return null;
    }

    return path.join(pluginDir, PLUGIN_FILE_NAME);
  }
}
