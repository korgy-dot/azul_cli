import { log } from "./util/log.js";
import { daemonRequest, resolveDaemonTarget } from "./util/daemonHttp.js";

export interface DiffCommandOptions {
  /** File path (absolute, relative, or bare script name like "StatsSystem") */
  target?: string;
  json?: boolean;
  explicitPort?: number;
}

interface DiffResponse {
  filePath: string;
  guid: string;
  diskSource: string | null;
  daemonSource: string | null;
  studioConnected: boolean;
  studio: {
    editorSource: string | null;
    committedSource: string | null;
    hasDraft: boolean;
  } | null;
  studioError: string | null;
}

const MAX_DIFF_LINES = 200;

/**
 * `azul diff <file>`: compare one script's on-disk content with what Studio
 * actually has — both the editor text and the committed `.Source`.
 *
 * This is the verification primitive that used to require hand-written exec
 * scripts, and unlike those it distinguishes "sync failed" from "sync worked
 * but the script has an uncommitted draft" (drafts make `.Source` reads stale
 * even when sync is fine).
 *
 * Exit codes:
 *   0 = in sync (disk, editor, and committed .Source all match)
 *   1 = out of sync (disk differs from the Studio editor — sync problem)
 *   2 = error (no daemon, target not found or ambiguous, missing source)
 *   3 = editor synced, committed stale (disk matches the editor but the
 *       script has an uncommitted draft; exec and running games see old code)
 */
export class DiffCommand {
  constructor(private readonly options: DiffCommandOptions = {}) {}

  public async run(): Promise<number> {
    if (!this.options.target) {
      log.error("Usage: azul diff <file> — a path under the sync directory or a script name.");
      return 2;
    }

    const target = resolveDaemonTarget(this.options.explicitPort);
    const response = await daemonRequest(
      target.port,
      "GET",
      `/diff?path=${encodeURIComponent(this.options.target)}`,
      undefined,
      15_000,
    );

    if (!response) {
      log.error(
        `Could not reach a running Azul daemon on port ${target.port} (${target.origin}). Start one with 'azul' in your project folder.`,
      );
      return 2;
    }

    if (response.status === 404) {
      const body = response.body as { error?: string; candidates?: string[] } | null;
      const candidates = body?.candidates ?? [];
      // "couldn't resolve the target" must never look like a diff verdict:
      // say so explicitly so a scripted loop can't misread exit 2 as "differs".
      log.error(
        `UNRESOLVED (exit 2, not a diff result): ${body?.error ?? `No tracked file matches "${this.options.target}"`}`,
      );
      for (const candidate of candidates) {
        log.info(`  - ${candidate}`);
      }
      if (candidates.length > 0) {
        log.info(
          `  Re-run with one of the paths above, or a unique fragment of it (e.g. 'azul diff ${candidates[0]}').`,
        );
      }
      return 2;
    }

    const result = response.body as DiffResponse | null;
    if (response.status !== 200 || !result) {
      log.error(`Daemon returned status ${response.status} for /diff`);
      return 2;
    }

    if (this.options.json) {
      console.log(JSON.stringify(result, null, 2));
      return this.exitCodeFor(result);
    }

    log.info(`${result.filePath}`);

    if (result.diskSource === null) {
      log.warn("  The file could not be read from disk.");
    }

    if (!result.studioConnected) {
      log.warn(
        "  Studio is not connected — comparing disk against the daemon's last known source only.",
      );
      const known = result.daemonSource;
      if (known !== null && result.diskSource !== null) {
        if (known === result.diskSource) {
          log.success("  Disk matches the daemon's last known source.");
          return 0;
        }
        log.warn("  Disk differs from the daemon's last known source:");
        this.printDiff(known, result.diskSource, "daemon", "disk");
        return 1;
      }
      return 2;
    }

    if (!result.studio) {
      log.error(
        `  Studio did not report this script's source${result.studioError ? ` (${result.studioError})` : ""}. ` +
          "If the plugin predates 'azul diff', run 'azul plugin install' and restart Studio.",
      );
      return 2;
    }

    const disk = result.diskSource;
    const editor = result.studio.editorSource;
    const committed = result.studio.committedSource;

    if (result.studio.hasDraft) {
      log.warn(
        "  Studio has an UNCOMMITTED DRAFT for this script: the editor text and the committed .Source differ. " +
          "Anything reading .Source (exec scripts, running games) sees the committed version, not the draft. " +
          "Commit the draft in Studio (Drafts widget) to resolve.",
      );
    }

    const diskMatchesEditor = disk !== null && editor !== null && disk === editor;
    const diskMatchesCommitted = disk !== null && committed !== null && disk === committed;

    if (diskMatchesEditor && diskMatchesCommitted) {
      log.success("  In sync: disk, Studio editor, and committed .Source all match.");
      return 0;
    }

    if (diskMatchesEditor && !diskMatchesCommitted) {
      log.success("  Disk matches the Studio editor (sync is working).");
      if (committed !== null) {
        log.warn(
          "  EDITOR SYNCED, COMMITTED STALE (exit 3): the committed .Source is the draft above. " +
            "Run 'azul commit' (Team Create) or commit via the Drafts widget. Diff vs committed:",
        );
        this.printDiff(committed, disk!, "committed", "disk");
      }
      // Distinct from exit 1: sync is fine, only the draft is in the way.
      return 3;
    }

    if (editor !== null && disk !== null) {
      log.error("  OUT OF SYNC: disk differs from the Studio editor.");
      this.printDiff(editor, disk, "studio", "disk");
      log.info(
        "  To push the disk version into Studio: azul push -s <file> -d <StudioPath>. " +
          "To pull Studio's version to disk: save the script in Studio (or delete the disk file and reconnect).",
      );
      return 1;
    }

    log.error("  Could not compare: missing source on one side.");
    return 2;
  }

  private exitCodeFor(result: DiffResponse): number {
    const disk = result.diskSource;
    if (result.studio) {
      const matchesEditor =
        disk !== null && disk === result.studio.editorSource;
      const matchesCommitted =
        disk !== null && disk === result.studio.committedSource;
      if (matchesEditor && matchesCommitted) return 0;
      if (matchesEditor) return 3; // synced, but the committed .Source is a stale draft
      return 1;
    }
    if (!result.studioConnected && result.daemonSource !== null && disk !== null) {
      return result.daemonSource === disk ? 0 : 1;
    }
    return 2;
  }

  /**
   * Compact line diff: trim the common prefix/suffix and show the differing
   * middle as -/+ blocks. Deliberately not a minimal-edit diff — for sync
   * verification, "exactly these lines differ" is the question being asked.
   */
  private printDiff(
    oldText: string,
    newText: string,
    oldLabel: string,
    newLabel: string,
  ): void {
    const oldLines = oldText.split(/\r?\n/);
    const newLines = newText.split(/\r?\n/);

    let prefix = 0;
    while (
      prefix < oldLines.length &&
      prefix < newLines.length &&
      oldLines[prefix] === newLines[prefix]
    ) {
      prefix++;
    }

    let suffix = 0;
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix++;
    }

    const removed = oldLines.slice(prefix, oldLines.length - suffix);
    const added = newLines.slice(prefix, newLines.length - suffix);

    console.log(
      `  @@ lines ${prefix + 1}-${oldLines.length - suffix} (${oldLabel}) -> ` +
        `${prefix + 1}-${newLines.length - suffix} (${newLabel}) @@`,
    );

    let printed = 0;
    for (const line of removed) {
      if (printed++ >= MAX_DIFF_LINES) break;
      console.log(`  - ${line}`);
    }
    for (const line of added) {
      if (printed++ >= MAX_DIFF_LINES) break;
      console.log(`  + ${line}`);
    }
    const total = removed.length + added.length;
    if (total > MAX_DIFF_LINES) {
      console.log(`  ... (${total - MAX_DIFF_LINES} more changed lines)`);
    }
  }
}
