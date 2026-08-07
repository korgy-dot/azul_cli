import { log } from "./util/log.js";
import { daemonRequest, resolveDaemonTarget } from "./util/daemonHttp.js";

export interface NewCommandOptions {
  /** Studio path, dot- or slash-separated: "ReplicatedStorage.Modules.Foo" */
  studioPath?: string;
  /** Roblox class name (default ModuleScript) */
  className?: string;
  json?: boolean;
  explicitPort?: number;
}

interface NewResponse {
  ok: boolean;
  error?: string;
  guid?: string;
  filePath?: string;
}

const SCRIPT_CLASSES = new Set(["Script", "LocalScript", "ModuleScript"]);

/**
 * `azul new <StudioPath> [ClassName]`: create an instance in Studio and, for
 * scripts, wait until its file lands on disk — replacing the old dance of
 * exec-scaffolding a placeholder, polling for the file, then writing content.
 *
 * Missing ancestors are created as Folders. The creation is one ChangeHistory
 * waypoint ("azul new"), so one Undo reverses it.
 *
 * Exit codes: 0 = created (file path printed for scripts), 1 = creation
 * failed, 2 = no daemon / bad input.
 */
export class NewCommand {
  constructor(private readonly options: NewCommandOptions = {}) {}

  public async run(): Promise<number> {
    if (!this.options.studioPath) {
      log.error(
        'Usage: azul new <StudioPath> [ClassName] — e.g. azul new ReplicatedStorage.Modules.Inventory ModuleScript',
      );
      return 2;
    }

    const segments = this.options.studioPath
      .split(/[./\\]/)
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);

    if (segments.length < 2) {
      log.error(
        "The Studio path needs at least a service and a name, e.g. ReplicatedStorage.Modules.Inventory",
      );
      return 2;
    }

    const className = this.options.className ?? "ModuleScript";

    const target = resolveDaemonTarget(this.options.explicitPort);
    const response = await daemonRequest(
      target.port,
      "POST",
      "/new",
      { path: segments, className },
      45_000,
    );

    if (!response) {
      log.error(
        `Could not reach a running Azul daemon on port ${target.port} (${target.origin}). Start one with 'azul' in your project folder.`,
      );
      return 2;
    }

    const result = response.body as NewResponse | null;

    if (response.status === 503) {
      log.error("Studio is not connected to the daemon. Open the place with the Azul plugin connected.");
      return 2;
    }

    if (this.options.json) {
      console.log(JSON.stringify(result ?? { ok: false }, null, 2));
      return result?.ok && !result.error ? 0 : 1;
    }

    if (!result || !result.ok) {
      log.error(`Failed to create instance: ${result?.error ?? `daemon returned status ${response.status}`}`);
      return 1;
    }

    if (result.filePath) {
      log.success(`Created ${className} at ${segments.join(".")}`);
      log.info(`File: ${result.filePath}`);
      log.info("Edit that file directly; live sync carries changes into Studio.");
      return 0;
    }

    if (SCRIPT_CLASSES.has(className)) {
      // Created but the file never appeared — surface it, don't pretend
      log.warn(
        `Created ${className} at ${segments.join(".")}, but its file has not appeared on disk yet. ` +
          (result.error ?? "Run 'azul status' to check sync."),
      );
      return 1;
    }

    log.success(
      `Created ${className} at ${segments.join(".")} (non-script classes have no file on disk).`,
    );
    return 0;
  }
}
