import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SnapshotBuilder } from "./snapshot.js";
import { buildRbxmx } from "./rbxmx.js";
import { log } from "./util/log.js";
import { prompt } from "./util/prompt.js";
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

/** A Roblox Studio install and the plugins folder it reads. */
export interface StudioInstall {
  label: string;
  pluginsDir: string;
}

function subdirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

/**
 * Every Studio install found in its default location.
 *
 * Windows and macOS have one fixed folder. Linux has no native Studio; it
 * runs the Windows build on Wine (or Proton, Valve's Wine fork), usually
 * through the Vinegar launcher, or the macOS build on Rosemary through the
 * Quadra launcher. Either keeps that platform's folder inside its prefix,
 * under whichever user profile Studio has written to: Proton names its user
 * "steamuser", plain Wine uses the Linux user name.
 * Only prefixes Studio has already run in count. Relocated prefixes are not
 * searched; `--plugin-dir` covers those.
 */
export function findStudioInstalls(
  home = os.homedir(),
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): StudioInstall[] {
  if (platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    return [
      {
        label: "Roblox Studio",
        pluginsDir: path.join(localAppData, "Roblox", "Plugins"),
      },
    ];
  }
  if (platform === "darwin") {
    return [
      {
        label: "Roblox Studio",
        pluginsDir: path.join(home, "Documents", "Roblox", "Plugins"),
      },
    ];
  }
  if (platform !== "linux") return [];

  const data = env.XDG_DATA_HOME ?? path.join(home, ".local", "share");
  const flatpak = (id: string) => path.join(home, ".var", "app", id, "data");
  const steam = (root: string) =>
    subdirs(path.join(root, "Steam", "steamapps", "compatdata")).map(
      (dir): [string, string] => [
        `Proton (Steam app ${path.basename(dir)})`,
        path.join(dir, "pfx"),
      ],
    );

  // [label, prefix, profiles directory, Roblox folder inside a profile]
  const wine = ["drive_c/users", "AppData/Local/Roblox"];
  const rosemary = ["root/Users", "Documents/Roblox"];
  const prefixes: [string, string, string[]][] = [
    ["Wine ($WINEPREFIX)", env.WINEPREFIX ?? "", wine],
    ["Vinegar", path.join(data, "vinegar/prefixes/studio"), wine],
    ["Vinegar (old layout)", path.join(data, "vinegar/prefix"), wine],
    [
      "Vinegar (Flatpak)",
      path.join(flatpak("org.vinegarhq.Vinegar"), "vinegar/prefixes/studio"),
      wine,
    ],
    ["Wine (~/.wine)", path.join(home, ".wine"), wine],
    ...[...steam(data), ...steam(flatpak("com.valvesoftware.Steam"))].map(
      ([label, prefix]): [string, string, string[]] => [label, prefix, wine],
    ),
    ["Quadra", path.join(data, "quadra/prefix"), rosemary],
    ["Rosemary", path.join(data, "quadrahq/rosemary/prefix"), rosemary],
    [
      "Quadra (Flatpak)",
      path.join(flatpak("org.quadrahq.Quadra"), "quadra/prefix"),
      rosemary,
    ],
  ];

  const installs = new Map<string, StudioInstall>();
  for (const [label, prefix, [profiles, roblox]] of prefixes) {
    if (!prefix) continue;
    // The profile that already has plugins wins, then Proton's user
    const rank = (dir: string) =>
      fs.existsSync(path.join(dir, "Plugins"))
        ? 0
        : dir.includes("steamuser")
          ? 1
          : 2;
    const [robloxDir] = subdirs(path.join(prefix, profiles))
      .map((profile) => path.join(profile, roblox))
      .filter((dir) => fs.existsSync(dir))
      .sort((a, b) => rank(a) - rank(b));
    if (!robloxDir) continue;
    // $WINEPREFIX often is one of the defaults: list each folder once
    const key = fs.realpathSync(robloxDir);
    if (!installs.has(key)) {
      installs.set(key, { label, pluginsDir: path.join(robloxDir, "Plugins") });
    }
  }
  return [...installs.values()];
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

    const outputPath = await this.resolveOutputPath();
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
  private async resolveOutputPath(): Promise<string | null> {
    if (this.options.output) {
      return path.resolve(this.options.output);
    }

    if (this.options.buildOnly) {
      return path.resolve(PLUGIN_FILE_NAME);
    }

    if (this.options.pluginDir) {
      return path.join(path.resolve(this.options.pluginDir), PLUGIN_FILE_NAME);
    }

    const installs = findStudioInstalls();
    if (installs.length === 1) {
      return path.join(installs[0].pluginsDir, PLUGIN_FILE_NAME);
    }

    if (installs.length === 0) {
      log.error(
        process.platform === "linux"
          ? "No Roblox Studio install found in the default Vinegar, Quadra, Wine or Steam Proton locations (Studio must have been run once)."
          : `Roblox Studio's plugins folder is not known on ${process.platform}.`,
      );
    } else {
      log.info("Found several Roblox Studio installs:");
      installs.forEach((install, index) =>
        log.info(`  ${index + 1}) ${install.label}: ${install.pluginsDir}`),
      );
      // Asking needs a terminal; scripts must say which one
      while (process.stdin.isTTY) {
        const answer = Number(
          await prompt.getInput(`Install into which? [1-${installs.length}]`),
        );
        const chosen = installs[answer - 1];
        if (chosen) return path.join(chosen.pluginsDir, PLUGIN_FILE_NAME);
      }
      log.error("Several installs and no terminal to ask on.");
    }
    log.info(
      "Use 'azul plugin build' to produce the .rbxmx, or pass --plugin-dir <dir>.",
    );
    return null;
  }
}
