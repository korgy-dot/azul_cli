import { log } from "./util/log.js";
import { daemonRequest, resolveDaemonTarget } from "./util/daemonHttp.js";

export interface LogsCommandOptions {
  /** Keep polling and printing new output until interrupted */
  follow?: boolean;
  /** Only show output from this playtest VM: "server" or "client" */
  context?: string;
  json?: boolean;
  explicitPort?: number;
}

interface LogEntry {
  seq: number;
  at: string;
  level: string;
  message: string;
  context: string;
}

/**
 * `azul logs [--follow]`: print console output streamed from a running
 * playtest session (plus session connect/disconnect markers).
 *
 * Exit codes: 0 = printed (possibly nothing), 2 = no daemon.
 */
export class LogsCommand {
  constructor(private readonly options: LogsCommandOptions = {}) {}

  public async run(): Promise<number> {
    const target = resolveDaemonTarget(this.options.explicitPort);

    let cursor = 0;
    let first = true;

    for (;;) {
      const contextParam = this.options.context
        ? `&context=${encodeURIComponent(this.options.context)}`
        : "";
      const response = await daemonRequest(
        target.port,
        "GET",
        `/logs?after=${cursor}&limit=1000${contextParam}`,
        undefined,
        10_000,
      );

      if (!response || response.status !== 200) {
        log.error(
          `Could not reach a running Azul daemon on port ${target.port} (${target.origin}).`,
        );
        return 2;
      }

      const body = response.body as {
        entries: LogEntry[];
        cursor: number;
        playConnected: boolean;
      };

      if (this.options.json && !this.options.follow) {
        console.log(JSON.stringify(body, null, 2));
        return 0;
      }

      for (const entry of body.entries) {
        this.printEntry(entry);
      }
      cursor = body.cursor;

      if (!this.options.follow) {
        if (first && body.entries.length === 0) {
          log.info(
            body.playConnected
              ? "No console output captured yet."
              : "No console output captured. Start a playtest (Play/Run in Studio) to stream its console.",
          );
        }
        return 0;
      }

      if (first) {
        log.info(
          body.playConnected
            ? "Following playtest console (Ctrl+C to stop)..."
            : "Waiting for a playtest session (Ctrl+C to stop)...",
        );
      }
      first = false;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  private printEntry(entry: LogEntry): void {
    if (this.options.json) {
      console.log(JSON.stringify(entry));
      return;
    }
    const prefix = entry.context && entry.context !== "play" ? `[${entry.context}] ` : "";
    switch (entry.level) {
      case "warn":
        log.warn(`${prefix}${entry.message}`);
        break;
      case "error":
        log.error(`${prefix}${entry.message}`);
        break;
      default:
        console.log(`${prefix}${entry.message}`);
    }
  }
}
