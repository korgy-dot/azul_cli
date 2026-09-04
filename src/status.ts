import http from "node:http";
import { log } from "./util/log.js";
import { formatAge } from "./util/daemonHttp.js";
import {
  findDaemon,
  readLiveDaemonRecords,
  type DaemonRecord,
} from "./daemonRegistry.js";

export interface StatusOptions {
  /** Print the full result as JSON instead of human-readable log lines */
  json?: boolean;
}

interface SyncSummaryResponse {
  trackedScripts: number;
  pendingPatches: { filePath: string; sentAt: string }[];
  failedPatches: { filePath: string; error: string; at: string }[];
  /** Absent when talking to an older daemon */
  snapshotConflicts?: {
    filePath: string;
    quarantinePath: string | null;
    resolution: "preserved-disk" | "overwrote-disk";
    at: string;
  }[];
  lastDiskToStudio: { at: string; filePath: string } | null;
  lastStudioToDisk: { at: string; filePath: string } | null;
  recentEvents: { at: string; kind: string; detail: string }[];
}

interface DaemonStatusResponse {
  connected: boolean;
  projectRoot: string | null;
  pid: number;
  startedAt: string;
  /** Absent when talking to an older daemon */
  sync?: SyncSummaryResponse;
  /** null when the plugin didn't answer (old plugin, hung Studio) */
  studio?: { drafts: string[]; pendingOutbound: number } | null;
  /** Absent when talking to an older daemon */
  play?: { connected: boolean; contexts?: string[] };
}

/**
 * Answers "is sync actually working right now?" without guessing.
 *
 * Beyond daemon-up/Studio-connected this reports per-direction last-sync
 * times, patches in flight, patches that FAILED (disk and Studio divergent),
 * and scripts with uncommitted Studio drafts — the states that used to be
 * indistinguishable from "everything is fine".
 *
 * Exit code: 0 means daemon running, Studio connected, and no failed patches;
 * 1 means anything less than that.
 */
export class StatusCommand {
  constructor(private readonly options: StatusOptions = {}) {}

  public async run(): Promise<number> {
    const cwd = process.cwd();
    const record = findDaemon(cwd);
    const others = readLiveDaemonRecords().filter(
      (candidate) => !record || candidate.pid !== record.pid,
    );

    if (!record) {
      if (this.options.json) {
        console.log(JSON.stringify({ running: false, others }, null, 2));
      } else {
        log.warn(`No Azul daemon is registered for ${cwd}.`);
        this.printOthers(others);
        log.info("Start one with 'azul' in your project folder.");
      }
      return 1;
    }

    // One failed probe is not proof the daemon is down: it may be busy with a
    // large snapshot or sourcemap write. Retry once before declaring it
    // unresponsive — a false "did not respond" teaches people to distrust
    // status output.
    let query = await this.queryDaemon(record.port);
    let respondedOnRetry = false;
    if (query.response === null) {
      await new Promise((resolve) => setTimeout(resolve, 750));
      query = await this.queryDaemon(record.port);
      respondedOnRetry = query.response !== null;
    }
    const remote = query.response;

    const failedCount = remote?.sync?.failedPatches.length ?? 0;
    const conflictCount = remote?.sync?.snapshotConflicts?.length ?? 0;
    const healthy =
      (remote?.connected ?? false) && failedCount === 0 && conflictCount === 0;

    if (this.options.json) {
      console.log(
        JSON.stringify(
          {
            running: true,
            port: record.port,
            pid: record.pid,
            projectRoot: record.projectRoot,
            startedAt: record.startedAt,
            reachable: remote !== null,
            studioConnected: remote?.connected ?? null,
            playConnected: remote?.play?.connected ?? null,
            sync: remote?.sync ?? null,
            studio: remote?.studio ?? null,
            others,
          },
          null,
          2,
        ),
      );
      return healthy ? 0 : 1;
    }

    log.info(`Daemon for ${record.projectRoot}`);
    log.info(
      `  pid ${record.pid}, port ${record.port}, started ${record.startedAt}`,
    );

    if (remote === null) {
      const detail =
        query.failure === "refused"
          ? "Nothing is listening on its port — the process likely died without cleaning up the registry."
          : "It accepted the connection but did not answer in time (twice) — it may be stuck or overloaded.";
      log.error(`  Registered, but it did not respond on its HTTP port. ${detail}`);
      this.printOthers(others);
      return 1;
    }

    if (respondedOnRetry) {
      log.info("  (first status probe timed out; the daemon answered on retry)");
    }

    if (remote.connected) {
      log.success("  Studio is connected.");
    } else {
      log.warn(
        "  Studio is NOT connected. Open the project in Studio with the Azul plugin's Auto Connect enabled.",
      );
    }

    if (remote.play?.connected) {
      const contexts = remote.play.contexts ?? [];
      log.success(
        `  A playtest is connected (${contexts.join(" + ") || "unknown VM"}) — ` +
          "'azul test', 'azul exec --play', and 'azul logs --follow' target it" +
          (contexts.length > 1 ? "; pick a VM with --context server|client." : "."),
      );
    }

    this.printSync(remote);
    this.printOthers(others);

    return healthy ? 0 : 1;
  }

  private printSync(remote: DaemonStatusResponse): void {
    const sync = remote.sync;
    if (!sync) {
      // Older daemon without sync-state reporting
      return;
    }

    log.info(`  Sync state:`);
    log.info(`    ${sync.trackedScripts} script(s) tracked`);
    log.info(
      `    last disk -> Studio: ${
        sync.lastDiskToStudio
          ? `${formatAge(sync.lastDiskToStudio.at)} (${sync.lastDiskToStudio.filePath})`
          : "never this session"
      }`,
    );
    log.info(
      `    last Studio -> disk: ${
        sync.lastStudioToDisk
          ? `${formatAge(sync.lastStudioToDisk.at)} (${sync.lastStudioToDisk.filePath})`
          : "never this session"
      }`,
    );

    if (sync.pendingPatches.length > 0) {
      log.warn(`    ${sync.pendingPatches.length} patch(es) in flight (awaiting Studio's ack):`);
      for (const pending of sync.pendingPatches) {
        log.warn(`      - ${pending.filePath} (sent ${formatAge(pending.sentAt)})`);
      }
    } else {
      log.info("    pending: 0");
    }

    if (sync.failedPatches.length > 0) {
      log.error(
        `    ${sync.failedPatches.length} file(s) FAILED to sync — disk and Studio are divergent:`,
      );
      for (const failed of sync.failedPatches) {
        log.error(`      - ${failed.filePath}: ${failed.error} (${formatAge(failed.at)})`);
      }
      log.info(
        "      Inspect with 'azul diff <file>'; force the disk version in with 'azul push -s <file> -d <StudioPath>'.",
      );
    }

    const conflicts = sync.snapshotConflicts ?? [];
    if (conflicts.length > 0) {
      log.error(
        `    ${conflicts.length} UNRESOLVED SNAPSHOT CONFLICT(S) — the reconnect snapshot found these files changed on disk while Studio also holds different content:`,
      );
      for (const conflict of conflicts) {
        const side =
          conflict.resolution === "preserved-disk"
            ? "disk kept, Studio's copy quarantined at"
            : "Studio won, disk backup at";
        log.error(
          `      - ${conflict.filePath} (${formatAge(conflict.at)}; ${side} ${conflict.quarantinePath ?? "?"})`,
        );
      }
      log.info(
        "      Accept the disk version by saving/touching the file (it syncs to Studio), or accept Studio's by copying the quarantined file back.",
      );
    }

    if (remote.connected) {
      if (remote.studio) {
        if (remote.studio.pendingOutbound > 0) {
          log.warn(
            `    ${remote.studio.pendingOutbound} Studio-side change(s) queued but not yet written to disk ('azul sync --wait' flushes them).`,
          );
        }
        if (remote.studio.drafts.length > 0) {
          // Error-level on purpose: drafts mean "in sync" and "the game runs
          // this code" are different statements, and they are also the fuel
          // for restart conflicts.
          log.error(
            `    ⚠ ${remote.studio.drafts.length} script(s) have UNCOMMITTED DRAFTS — exec scripts and the running game read the committed .Source and are running STALE code for these:`,
          );
          for (const draft of remote.studio.drafts) {
            log.error(`      - ${draft}`);
          }
          log.info(
            "      Commit them with 'azul commit' (Team Create) or the Drafts widget; 'azul diff <file>' exits 3 when only the draft is stale.",
          );
        } else {
          log.info("    drafts: none");
        }
      } else {
        log.warn(
          "    Plugin did not report drafts/queue state (it may predate this feature — run 'azul plugin install' and restart Studio).",
        );
      }
    }
  }

  private printOthers(others: DaemonRecord[]): void {
    if (others.length === 0) return;
    log.info(`${others.length} other daemon(s) running on this machine:`);
    for (const other of others) {
      log.info(
        `  - pid ${other.pid}, port ${other.port}, project ${other.projectRoot}`,
      );
    }
  }

  private queryDaemon(port: number): Promise<{
    response: DaemonStatusResponse | null;
    /** Why the probe failed, for a precise error message */
    failure?: "refused" | "timeout" | "invalid";
  }> {
    return new Promise((resolve) => {
      const req = http.get(
        // The daemon may spend up to ~2s asking the plugin for draft state,
        // so give this a little headroom beyond that.
        { host: "127.0.0.1", port, path: "/status", timeout: 6000 },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            try {
              resolve({
                response: JSON.parse(Buffer.concat(chunks).toString("utf8")),
              });
            } catch {
              resolve({ response: null, failure: "invalid" });
            }
          });
        },
      );

      req.on("timeout", () => {
        req.destroy();
        resolve({ response: null, failure: "timeout" });
      });

      req.on("error", () => resolve({ response: null, failure: "refused" }));
    });
  }
}
