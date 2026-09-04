import { log } from "./util/log.js";
import { daemonRequest, resolveDaemonTarget } from "./util/daemonHttp.js";

export interface SyncCommandOptions {
  /** Seconds to wait for the barrier (default 10) */
  timeoutSeconds?: number;
  /** Print the raw flush result as JSON */
  json?: boolean;
  explicitPort?: number;
}

interface FlushResponse {
  ok: boolean;
  error?: string;
  studioFlushed: boolean;
  pendingPatches: number;
  failedPatches: { filePath: string; error: string; at: string }[];
  /** Absent when talking to an older daemon */
  snapshotConflicts?: { filePath: string; quarantinePath: string | null }[];
}

/**
 * `azul sync --wait`: the sync barrier.
 *
 * Live sync is asynchronous in both directions — disk changes sit in debounce
 * timers and unacked patches, Studio changes sit in the plugin's outbound
 * queues. This command drains all of it and only returns 0 once disk and
 * Studio agree on every tracked file. Run it before an `azul exec` that reads
 * or mutates script Source, or before asserting "the change is in Studio".
 *
 * Exit codes: 0 = fully flushed, 1 = flush incomplete (details printed),
 * 2 = no daemon reachable.
 */
export class SyncCommand {
  constructor(private readonly options: SyncCommandOptions = {}) {}

  public async run(): Promise<number> {
    const target = resolveDaemonTarget(this.options.explicitPort);
    const timeoutMs = Math.round((this.options.timeoutSeconds ?? 10) * 1000);

    const response = await daemonRequest(
      target.port,
      "POST",
      "/flush",
      { timeoutMs },
      timeoutMs + 5000,
    );

    if (!response) {
      log.error(
        `Could not reach a running Azul daemon on port ${target.port} (${target.origin}). Start one with 'azul' in your project folder.`,
      );
      return 2;
    }

    const result = response.body as FlushResponse | null;
    if (response.status !== 200 || !result) {
      log.error(`Daemon returned status ${response.status} for /flush`);
      return 2;
    }

    if (this.options.json) {
      console.log(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }

    if (result.ok) {
      log.success("Sync flushed: disk and Studio agree on every tracked file.");
      return 0;
    }

    log.error(`Flush incomplete: ${result.error ?? "unknown reason"}`);
    if (result.pendingPatches > 0) {
      log.warn(`  ${result.pendingPatches} patch(es) still awaiting Studio's confirmation.`);
    }
    for (const failed of result.failedPatches) {
      log.warn(`  FAILED: ${failed.filePath} — ${failed.error}`);
    }
    if (result.failedPatches.length > 0) {
      log.info(
        "  Use 'azul diff <file>' to inspect, or 'azul push -s <file> -d <StudioPath>' to force the disk version in.",
      );
    }
    for (const conflict of result.snapshotConflicts ?? []) {
      log.warn(
        `  CONFLICT: ${conflict.filePath} — disk and Studio hold different content since the last reconnect ` +
          `(other version saved at ${conflict.quarantinePath ?? "?"}). Save the file to push disk's version, or copy the saved one back.`,
      );
    }
    return 1;
  }
}
