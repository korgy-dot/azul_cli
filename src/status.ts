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

    const remote = await this.queryDaemon(record.port);
    const failedCount = remote?.sync?.failedPatches.length ?? 0;
    const healthy = (remote?.connected ?? false) && failedCount === 0;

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
      log.error(
        "  Registered, but it did not respond on its HTTP port. It may be starting up, stuck, or the process died without cleaning up the registry.",
      );
      this.printOthers(others);
      return 1;
    }

    if (remote.connected) {
      log.success("  Studio is connected.");
    } else {
      log.warn(
        "  Studio is NOT connected. Open the project in Studio with the Azul plugin's Auto Connect enabled.",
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

    if (remote.connected) {
      if (remote.studio) {
        if (remote.studio.pendingOutbound > 0) {
          log.warn(
            `    ${remote.studio.pendingOutbound} Studio-side change(s) queued but not yet written to disk ('azul sync --wait' flushes them).`,
          );
        }
        if (remote.studio.drafts.length > 0) {
          log.warn(
            `    ${remote.studio.drafts.length} script(s) have uncommitted drafts in Studio — .Source reads (exec, running games) see stale content until they are committed:`,
          );
          for (const draft of remote.studio.drafts) {
            log.warn(`      - ${draft}`);
          }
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

  private queryDaemon(port: number): Promise<DaemonStatusResponse | null> {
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
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              resolve(null);
            }
          });
        },
      );

      req.on("timeout", () => {
        req.destroy();
        resolve(null);
      });

      req.on("error", () => resolve(null));
    });
  }
}
