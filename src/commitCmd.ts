import { log } from "./util/log.js";
import { daemonRequest, resolveDaemonTarget } from "./util/daemonHttp.js";

export interface CommitCommandOptions {
  /** Script names/paths to commit; empty commits every draft */
  targets?: string[];
  json?: boolean;
  explicitPort?: number;
}

interface CommitResponse {
  ok: boolean;
  committed: string[];
  unmatched: string[];
  error: string | null;
}

/**
 * `azul commit [name...]`: commit uncommitted Studio script drafts from the
 * CLI.
 *
 * Azul syncs the *editor* text, but exec scripts and running games read the
 * *committed* `.Source` — an uncommitted draft means "in sync" and "the game
 * runs this code" are different statements. This closes the last manual step
 * (clicking the Drafts widget) in the edit → sync → run loop. Only works in
 * Team Create sessions, because that is where DraftsService exists; elsewhere
 * commit through the editor.
 *
 * Exit codes: 0 = committed (or nothing to commit), 1 = commit failed or some
 * targets matched nothing, 2 = no daemon/Studio.
 */
export class CommitCommand {
  constructor(private readonly options: CommitCommandOptions = {}) {}

  public async run(): Promise<number> {
    const target = resolveDaemonTarget(this.options.explicitPort);
    const names =
      this.options.targets && this.options.targets.length > 0
        ? this.options.targets
        : undefined;

    const response = await daemonRequest(
      target.port,
      "POST",
      "/commit",
      { names },
      35_000,
    );

    if (!response) {
      log.error(
        `Could not reach a running Azul daemon on port ${target.port} (${target.origin}). Start one with 'azul' in your project folder.`,
      );
      return 2;
    }

    if (response.status === 503) {
      log.error("Studio is not connected to the daemon.");
      return 2;
    }

    const result = response.body as CommitResponse | null;
    if (!result) {
      log.error(`Daemon returned status ${response.status} for /commit`);
      return 2;
    }

    if (this.options.json) {
      console.log(JSON.stringify(result, null, 2));
      return result.ok && result.unmatched.length === 0 ? 0 : 1;
    }

    if (!result.ok) {
      log.error(`Commit failed: ${result.error ?? "unknown error"}`);
      return 1;
    }

    if (result.committed.length === 0) {
      log.success("No uncommitted drafts — committed .Source already matches the editor.");
    } else {
      log.success(`Committed ${result.committed.length} draft(s):`);
      for (const name of result.committed) {
        log.info(`  - ${name}`);
      }
    }

    if (result.unmatched.length > 0) {
      log.warn(
        `No draft matched: ${result.unmatched.join(", ")} (already committed, or not a draft).`,
      );
      return 1;
    }

    return 0;
  }
}
