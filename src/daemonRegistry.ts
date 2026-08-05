import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { log } from "./util/log.js";

/**
 * A registry of running daemons, so one-shot commands can find a live Studio
 * connection instead of guessing a port.
 *
 * `--port` is per-invocation and never persists, so a daemon started with
 * `azul --port 6867` is invisible to a later `azul exec` reading the configured
 * default. Each daemon publishes where it is actually listening; the record is
 * removed on clean shutdown and pruned when its process is gone.
 */

export interface DaemonRecord {
  /** Port the daemon actually bound (not the requested one) */
  port: number;
  host: string;
  pid: number;
  /** Canonical project root the daemon is serving */
  projectRoot: string;
  startedAt: string;
}

function getRegistryRoot(): string {
  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "azul", "daemons");
  }

  if (process.platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "azul",
      "daemons",
    );
  }

  const configHome =
    process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  return path.join(configHome, "azul", "daemons");
}

/** One record per project root, keyed by a hash so the filename is always safe */
function recordPathFor(projectRoot: string): string {
  const canonical = path.resolve(projectRoot).toLowerCase();
  const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  return path.join(getRegistryRoot(), `${digest}.json`);
}

/** Whether a process is still alive. Signal 0 checks existence without signalling. */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but is owned by someone else
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function writeDaemonRecord(record: DaemonRecord): void {
  try {
    const filePath = recordPathFor(record.projectRoot);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  } catch (error) {
    // A missing registry only costs discoverability; never fail the daemon
    log.debug(`Could not record daemon in registry: ${error}`);
  }
}

export function removeDaemonRecord(projectRoot: string): void {
  try {
    fs.rmSync(recordPathFor(projectRoot), { force: true });
  } catch (error) {
    log.debug(`Could not remove daemon record: ${error}`);
  }
}

/**
 * Every live daemon record. Records whose process has exited are deleted as a
 * side effect, so a crashed daemon does not haunt later lookups.
 */
export function readLiveDaemonRecords(): DaemonRecord[] {
  const dir = getRegistryRoot();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }

  const live: DaemonRecord[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const filePath = path.join(dir, entry);

    let record: DaemonRecord;
    try {
      record = JSON.parse(fs.readFileSync(filePath, "utf8")) as DaemonRecord;
    } catch {
      fs.rmSync(filePath, { force: true });
      continue;
    }

    if (
      typeof record.port !== "number" ||
      typeof record.pid !== "number" ||
      typeof record.projectRoot !== "string"
    ) {
      fs.rmSync(filePath, { force: true });
      continue;
    }

    if (!isProcessAlive(record.pid)) {
      fs.rmSync(filePath, { force: true });
      continue;
    }

    live.push(record);
  }

  return live;
}

/**
 * Best guess at the daemon a command should talk to.
 *
 * Prefers one serving `projectRoot`; otherwise, if exactly one daemon is
 * running anywhere, uses it — that is almost always what someone means when
 * they run a command from a subdirectory. Ambiguity resolves to null so the
 * caller can ask for an explicit `--port`.
 */
export function findDaemon(projectRoot: string): DaemonRecord | null {
  const live = readLiveDaemonRecords();
  if (live.length === 0) return null;

  const target = path.resolve(projectRoot).toLowerCase();
  const exact = live.find(
    (record) => path.resolve(record.projectRoot).toLowerCase() === target,
  );
  if (exact) return exact;

  // Running from a subdirectory of a served project
  const nested = live.find((record) => {
    const root = path.resolve(record.projectRoot).toLowerCase();
    return target.startsWith(root + path.sep);
  });
  if (nested) return nested;

  return live.length === 1 ? live[0] : null;
}

/**
 * Warn before a one-shot command that hosts its own server.
 *
 * `build`, `push`, and `pack` each bind a port and wait for Studio to connect.
 * If a daemon is already running, Studio is attached to *that* process and will
 * never dial the new server, so the command sits there until it times out. Say
 * so up front instead of letting it look like a plugin problem.
 */
export function warnIfDaemonRunning(commandName: string): void {
  const record = findDaemon(process.cwd());
  if (!record) return;

  log.warn(
    `A daemon is already running for ${record.projectRoot} on port ${record.port}.`,
  );
  log.warn(
    `Studio is connected to it, so '${commandName}' may wait for a connection that never arrives. Stop the daemon first.`,
  );
}

/**
 * Guard against starting a second live-sync daemon by accident.
 *
 * A daemon started with flags that don't match the project's usual launch
 * command (e.g. a bare `azul` where the project's Start.bat passes
 * `--sync-dir`/`--port`) resolves a different `projectRoot` and binds a free
 * port instead of erroring — Studio stays attached to whichever daemon it
 * already has a WebSocket open to, and the new one just sits there looking
 * like sync has stopped. Surface both cases before that happens:
 *
 * - another daemon already serves this exact project root: refuse to start,
 *   since a duplicate can only ever be idle (Studio can be connected to one
 *   daemon at a time) and would masquerade as a sync failure.
 * - other daemons exist for different project roots: not necessarily wrong
 *   (multiple projects can run at once), but worth a nudge in case it is a
 *   flag mismatch rather than an intentional second project.
 */
export function checkForDaemonConflicts(projectRoot: string): void {
  const resolvedRoot = path.resolve(projectRoot).toLowerCase();
  const live = readLiveDaemonRecords();
  if (live.length === 0) return;

  const exact = live.find(
    (record) => path.resolve(record.projectRoot).toLowerCase() === resolvedRoot,
  );

  if (exact) {
    log.error(
      `Azul is already running for this project (pid ${exact.pid}, port ${exact.port}, started ${exact.startedAt}).`,
    );
    log.error(
      "Studio can only be connected to one daemon at a time, so a second one for the same project would just sit idle -- refusing to start it.",
    );
    log.info(
      `Stop the existing daemon first (Ctrl+C in its terminal, or stop pid ${exact.pid}), then run 'azul' again.`,
    );
    process.exit(1);
  }

  const others = live.filter(
    (record) => path.resolve(record.projectRoot).toLowerCase() !== resolvedRoot,
  );
  if (others.length > 0) {
    log.warn(
      `${others.length} other Azul daemon(s) already running on this machine:`,
    );
    for (const record of others) {
      log.warn(
        `  - pid ${record.pid}, port ${record.port}, project ${record.projectRoot}`,
      );
    }
    log.warn(
      "If you expected to attach to one of those instead, check that --sync-dir/--port match your usual launch command (e.g. Start.bat) -- a mismatch starts an unrelated daemon here instead of erroring.",
    );
  }
}
