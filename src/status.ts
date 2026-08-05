import http from "node:http";
import { log } from "./util/log.js";
import {
  findDaemon,
  readLiveDaemonRecords,
  type DaemonRecord,
} from "./daemonRegistry.js";

export interface StatusOptions {
  /** Print the full result as JSON instead of human-readable log lines */
  json?: boolean;
}

interface DaemonStatusResponse {
  connected: boolean;
  projectRoot: string | null;
  pid: number;
  startedAt: string;
}

/**
 * Answers "is sync actually working right now?" without guessing.
 *
 * Exists because a project's daemon is easy to lose track of: it can be
 * running on a non-default port, serving a project root that doesn't match
 * the current directory, or simply not have Studio attached yet. Rather than
 * manually pushing "just in case" sync looks stale, this reports what is
 * actually running and whether Studio is connected to it.
 *
 * Exit code doubles as a machine-checkable signal: 0 means a daemon is
 * running and Studio is connected, 1 means anything less than that.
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
            others,
          },
          null,
          2,
        ),
      );
      return remote?.connected ? 0 : 1;
    }

    log.info(`Daemon for ${record.projectRoot}`);
    log.info(
      `  pid ${record.pid}, port ${record.port}, started ${record.startedAt}`,
    );

    if (remote === null) {
      log.error(
        "  Registered, but it did not respond on its HTTP port. It may be starting up, stuck, or the process died without cleaning up the registry.",
      );
    } else if (remote.connected) {
      log.success("  Studio is connected. Live sync is active.");
    } else {
      log.warn(
        "  Studio is NOT connected. Open the project in Studio with the Azul plugin's Auto Connect enabled.",
      );
    }

    this.printOthers(others);

    return remote?.connected ? 0 : 1;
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
        { host: "127.0.0.1", port, path: "/status", timeout: 3000 },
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
