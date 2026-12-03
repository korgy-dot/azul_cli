import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as http from "http";
import { IPCServer } from "./ipc/server.js";
import { TreeManager, TreeNode } from "./fs/treeManager.js";
import { FileWriter } from "./fs/fileWriter.js";
import { FileWatcher } from "./fs/watcher.js";
import { writeAgentDocs } from "./fs/agentDocs.js";
import { writeDaemonRecord, removeDaemonRecord } from "./daemonRegistry.js";
import { SourcemapGenerator } from "./sourcemap/generator.js";
import { log } from "./util/log.js";
import { config, initializeConfig } from "./config.js";
import { generateGUID } from "./util/id.js";
import { SyncStateTracker } from "./syncState.js";
import type { ExecResult, StudioMessage } from "./ipc/messages.js";

const EXEC_DEFAULT_TIMEOUT_MS = 30_000;
const EXEC_MAX_TIMEOUT_MS = 600_000;
const EXEC_MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MB
/** How long a patchScript may go unacked before it is declared failed */
const PATCH_ACK_TIMEOUT_MS = 10_000;
/** How long /status waits for the plugin's statusReport before giving up */
const PLUGIN_STATUS_TIMEOUT_MS = 2_000;
const FLUSH_DEFAULT_TIMEOUT_MS = 10_000;
const NEW_INSTANCE_TIMEOUT_MS = 15_000;
/** DraftsService:CommitEdits can hit the network in Team Create; be generous */
const COMMIT_DRAFTS_TIMEOUT_MS = 30_000;

/**
 * Main orchestrator for the Azul daemon
 */
export class SyncDaemon {
  private ipc: IPCServer;
  private httpServer: http.Server;
  private tree: TreeManager;
  private fileWriter: FileWriter;
  private fileWatcher: FileWatcher;
  private sourcemapGenerator: SourcemapGenerator;
  private batchDepth = 0; // Tracks nested batch processing
  private batchNeedsSourcemapRegen = false; // Defer regen until batch ends
  private batchNeedsDirCleanup = false; // Defer empty-dir sweep until batch ends
  /** Debounces batch-end sourcemap regens: a chunked import collapses to one regen */
  private sourcemapRegenTimer: NodeJS.Timeout | null = null;
  private stopPromise: Promise<void> | null = null;
  private pendingExecs = new Map<
    string,
    { resolve: (result: ExecResult) => void; timer: NodeJS.Timeout }
  >();
  /** Correlated request/response with the plugin (flush, readSource, status, createInstance) */
  private pendingPluginRequests = new Map<
    string,
    { resolve: (data: unknown) => void; timer: NodeJS.Timeout }
  >();
  /** patchScript sends awaiting a patchApplied ack, keyed by guid */
  private pendingPatchAcks = new Map<
    string,
    { filePath: string; source: string; timer: NodeJS.Timeout }
  >();
  /** `azul new` waiters: resolve once the file for a guid lands on disk */
  private fileAppearWaiters = new Map<
    string,
    { resolve: (filePath: string) => void; timer: NodeJS.Timeout }
  >();
  private syncState = new SyncStateTracker();
  /** Ring buffer of streamed console output (playtests, connection markers) */
  private logBuffer: {
    seq: number;
    at: string;
    level: string;
    message: string;
    context: string;
  }[] = [];
  private logSeq = 0;
  /** Set once the registry record is written, so shutdown removes the right one */
  private registeredProjectRoot: string | null = null;
  private readonly startedAt = new Date().toISOString();

  constructor() {
    this.tree = new TreeManager();
    this.fileWriter = new FileWriter(config.syncDir);
    this.fileWatcher = new FileWatcher();
    this.sourcemapGenerator = new SourcemapGenerator();

    // HTTP server handles WebSocket upgrades plus the local CLI endpoints (/status, /exec).
    this.httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    this.ipc = new IPCServer(config.port, this.httpServer, {
      requestSnapshotOnConnect: false,
    });

    this.setupHandlers();

    // Publish the port we actually bound, so `azul exec` and friends can find
    // this daemon even when it was started with a non-default --port.
    this.httpServer.on("listening", () => {
      const address = this.httpServer.address();
      const boundPort =
        typeof address === "object" && address ? address.port : config.port;

      this.registeredProjectRoot = path.resolve(config.projectRoot);
      writeDaemonRecord({
        port: boundPort,
        host: config.host,
        pid: process.pid,
        projectRoot: this.registeredProjectRoot,
        startedAt: new Date().toISOString(),
      });
    });

    this.httpServer.listen(config.port, config.host);
  }

  /**
   * Set up all event handlers
   */
  private setupHandlers(): void {
    // Handle messages from Studio (WebSocket)
    this.ipc.onMessage((message, source) =>
      this.handleStudioMessage(message, source),
    );
    this.ipc.onHandshake(() => {
      this.ipc.requestSnapshot();
    });
    this.ipc.onPlayConnection((connected, context) => {
      this.syncState.event(
        "playSession",
        `${context} ${connected ? "connected" : "disconnected"}`,
      );
      this.appendLog(
        "info",
        `[azul] playtest ${context} session ${connected ? "connected" : "disconnected"}`,
        "azul",
      );
    });

    // Handle file changes from filesystem
    this.fileWatcher.onChange((filePath, source) => {
      this.handleFileChange(filePath, source);
    });
  }

  /**
   * Handle incoming messages from Studio
   */
  private handleStudioMessage(
    message: StudioMessage,
    source: "edit" | "play" | "pending" = "edit",
  ): void {
    // Playtest sessions get a strict whitelist: they exist for exec, tests,
    // and console streaming. Sync-shaped messages from a play session (its
    // DataModel is runtime state, not the project) must never touch disk, and
    // a playtest ending must never shut the daemon down.
    if (source === "play") {
      switch (message.type) {
        case "runScriptResult":
          this.handleRunScriptResult(message.data);
          break;
        case "logStream":
          this.handleLogStream(message.data);
          break;
        case "ping":
          this.ipc.sendToPlay({ type: "pong" });
          break;
        case "clientDisconnect":
          // The playtest stopped; the socket close event does the bookkeeping.
          break;
        default:
          log.debug(`Ignoring ${message.type} from play session`);
      }
      return;
    }

    if (message.type === "logStream") {
      this.handleLogStream(message.data);
      return;
    }

    if (message.type === "batch") {
      this.batchDepth += 1;
      try {
        for (const payload of message.messages) {
          // One bad instance must not drop the rest of the batch: every
          // message skipped here is a file left out of sync.
          try {
            this.handleStudioMessage(payload);
          } catch (error) {
            log.error(`Failed to handle ${payload?.type} in batch:`, error);
          }
        }
      } finally {
        this.batchDepth -= 1;

        // Per-message sourcemap upserts and directory sweeps are skipped
        // inside a batch (a large import would repeat O(project) work per
        // instance); do each exactly once now that the batch is applied.
        // Regens are additionally debounced so a large import that arrives as
        // several chunked batches regenerates once, not once per chunk.
        if (this.batchDepth === 0 && this.batchNeedsSourcemapRegen) {
          this.scheduleSourcemapRegen();
          this.batchNeedsSourcemapRegen = false;
        }
        if (this.batchDepth === 0 && this.batchNeedsDirCleanup) {
          this.fileWriter.cleanupEmptyDirectories();
          this.batchNeedsDirCleanup = false;
        }
      }
      return;
    }

    switch (message.type) {
      case "fullSnapshot":
        this.handleFullSnapshot(message.data);
        break;

      case "scriptChanged":
        this.handleScriptChanged(message.data);
        break;

      case "instanceUpdated":
        this.handleInstanceUpdated(message.data);
        break;

      case "deleted":
        this.handleDeleted(message.data);
        break;

      case "ping":
        this.ipc.send({ type: "pong" });
        break;

      case "runScriptResult":
        this.handleRunScriptResult(message.data);
        break;

      case "patchApplied":
        this.handlePatchApplied(message.data);
        break;

      case "flushComplete":
      case "sourceReport":
      case "statusReport":
      case "createInstanceResult":
      case "commitDraftsResult":
        this.resolvePluginRequest(message.data);
        break;

      case "clientDisconnect":
        log.info("Studio requested daemon shutdown");
        void (async () => {
          await this.stop();
          process.exit(0);
        })();
        break;

      default:
        log.warn("Unknown message type:", (message as any).type);
    }
  }

  /**
   * Resolve a pending `azul exec` HTTP request with the result from Studio
   */
  private handleRunScriptResult(result: ExecResult): void {
    if (!result || typeof result.id !== "string") {
      log.warn("Received runScriptResult without a valid id; ignoring");
      return;
    }

    const pending = this.pendingExecs.get(result.id);
    if (!pending) {
      log.debug(`No pending exec for id ${result.id} (timed out?); ignoring`);
      return;
    }

    this.pendingExecs.delete(result.id);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  /**
   * Studio confirmed (or rejected) a disk→Studio patch. Without this ack a
   * patch is declared failed after PATCH_ACK_TIMEOUT_MS — a stalled sync must
   * never be silent.
   */
  private handlePatchApplied(data: {
    guid: string;
    ok: boolean;
    error?: string;
  }): void {
    if (!data || typeof data.guid !== "string") return;

    const pending = this.pendingPatchAcks.get(data.guid);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingPatchAcks.delete(data.guid);
    }

    this.syncState.recordPatchResult(data.guid, data.ok === true, data.error);

    // Studio confirmed it holds this content: record it as the last-known
    // shared state so a later restart snapshot doesn't flag it as a conflict.
    if (data.ok === true && pending) {
      this.fileWriter.recordSyncedContent(data.guid, pending.source);
    }

    if (data.ok !== true) {
      const filePath = pending?.filePath ?? data.guid;
      log.error(
        `Studio REJECTED the patch for ${filePath}: ${data.error ?? "unknown error"}. ` +
          `Disk and Studio are now divergent for this file — 'azul diff' shows the difference, ` +
          `'azul push' can force the disk version in.`,
      );
    }
  }

  private static readonly LOG_BUFFER_MAX = 5000;

  private appendLog(level: string, message: string, context: string): void {
    this.logBuffer.push({
      seq: ++this.logSeq,
      at: new Date().toISOString(),
      level,
      message,
      context,
    });
    if (this.logBuffer.length > SyncDaemon.LOG_BUFFER_MAX) {
      this.logBuffer.splice(
        0,
        this.logBuffer.length - SyncDaemon.LOG_BUFFER_MAX,
      );
    }
  }

  /** Console output streamed from a session; buffered for `azul logs` */
  private handleLogStream(data: {
    context?: string;
    entries?: { level?: string; message?: string }[];
    dropped?: number;
  }): void {
    if (!data || !Array.isArray(data.entries)) return;
    const context = typeof data.context === "string" ? data.context : "play";
    for (const entry of data.entries) {
      if (typeof entry?.message !== "string") continue;
      this.appendLog(
        typeof entry.level === "string" ? entry.level : "print",
        entry.message,
        context,
      );
    }
    if (typeof data.dropped === "number" && data.dropped > 0) {
      this.appendLog(
        "warn",
        `[azul] ${data.dropped} console line(s) dropped (stream buffer overflow)`,
        context,
      );
    }
  }

  /** Resolve a correlated flush/readSource/status/createInstance request */
  private resolvePluginRequest(data: { id?: string } | undefined): void {
    if (!data || typeof data.id !== "string") {
      log.warn("Received plugin response without a valid id; ignoring");
      return;
    }
    const pending = this.pendingPluginRequests.get(data.id);
    if (!pending) return;
    this.pendingPluginRequests.delete(data.id);
    clearTimeout(pending.timer);
    pending.resolve(data);
  }

  /**
   * Send a correlated request to the plugin and wait for its response.
   * Resolves null on timeout or when Studio is not connected — an old plugin
   * that doesn't know the message type simply never answers.
   */
  private requestFromPlugin<T>(
    build: (id: string) => Parameters<IPCServer["send"]>[0],
    timeoutMs: number,
  ): Promise<T | null> {
    return new Promise((resolve) => {
      if (!this.ipc.isConnected()) {
        resolve(null);
        return;
      }

      const id = generateGUID();
      const timer = setTimeout(() => {
        this.pendingPluginRequests.delete(id);
        resolve(null);
      }, timeoutMs);

      this.pendingPluginRequests.set(id, {
        resolve: (data) => resolve(data as T),
        timer,
      });

      const sent = this.ipc.send(build(id));
      if (!sent) {
        this.pendingPluginRequests.delete(id);
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  /**
   * Handle local HTTP requests from the CLI (`azul exec`, status checks).
   * WebSocket upgrades bypass this handler entirely.
   */
  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const respondJson = (status: number, body: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    const [url, queryString] = (req.url ?? "").split("?");

    // Everything but the WebSocket upgrade is a CLI channel: loopback-only.
    const remote = req.socket.remoteAddress ?? "";
    const isLoopback =
      remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";

    if (req.method === "GET" && url === "/status") {
      const connected = this.ipc.isConnected();

      // Ask the plugin for its side of the story (drafts, queued outbound
      // messages). An old plugin or a hung Studio just times out to null.
      let studio: { drafts: string[]; pendingOutbound: number } | null = null;
      if (connected) {
        const report = await this.requestFromPlugin<{
          drafts?: unknown;
          pendingOutbound?: unknown;
        }>(
          (id) => ({ type: "statusRequest", id }),
          PLUGIN_STATUS_TIMEOUT_MS,
        );
        if (report) {
          studio = {
            drafts: Array.isArray(report.drafts)
              ? report.drafts.filter((d): d is string => typeof d === "string")
              : [],
            pendingOutbound:
              typeof report.pendingOutbound === "number"
                ? report.pendingOutbound
                : 0,
          };
        }
      }

      respondJson(200, {
        connected,
        projectRoot: this.registeredProjectRoot,
        pid: process.pid,
        startedAt: this.startedAt,
        sync: this.syncState.summary(this.fileWriter.getAllMappings().size),
        studio,
        play: {
          connected: this.ipc.isPlayConnected(),
          contexts: this.ipc.getPlayContexts(),
        },
      });
      return;
    }

    if (req.method === "GET" && url === "/logs") {
      if (!isLoopback) {
        respondJson(403, { error: "logs is only allowed from localhost" });
        return;
      }

      const params = new URLSearchParams(queryString ?? "");
      const afterRaw = Number(params.get("after") ?? 0);
      const after = Number.isFinite(afterRaw) ? afterRaw : 0;
      const limitRaw = Number(params.get("limit") ?? 500);
      const limit =
        Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 2000) : 500;
      const contextFilter = params.get("context");

      // Paginate over the raw window, filter within it: the cursor advances
      // past everything scanned (so filtered-out entries aren't re-read) but
      // never past entries the limit cut off.
      const window = this.logBuffer
        .filter((entry) => entry.seq > after)
        .slice(0, limit);
      const entries = contextFilter
        ? window.filter(
            (entry) =>
              entry.context === contextFilter || entry.context === "azul",
          )
        : window;

      respondJson(200, {
        entries,
        cursor: window.length > 0 ? window[window.length - 1].seq : after,
        playConnected: this.ipc.isPlayConnected(),
        playContexts: this.ipc.getPlayContexts(),
      });
      return;
    }

    if (req.method === "POST" && url === "/flush") {
      if (!isLoopback) {
        respondJson(403, { error: "flush is only allowed from localhost" });
        return;
      }

      let timeoutMs = FLUSH_DEFAULT_TIMEOUT_MS;
      try {
        const body = await this.readRequestBody(req, 4096);
        if (body) {
          const parsed = JSON.parse(body);
          if (typeof parsed.timeoutMs === "number" && parsed.timeoutMs > 0) {
            timeoutMs = Math.min(parsed.timeoutMs, 120_000);
          }
        }
      } catch {
        // empty/invalid body: use defaults
      }

      respondJson(200, await this.flushSync(timeoutMs));
      return;
    }

    if (req.method === "GET" && url === "/diff") {
      if (!isLoopback) {
        respondJson(403, { error: "diff is only allowed from localhost" });
        return;
      }

      const params = new URLSearchParams(queryString ?? "");
      const target = params.get("path");
      if (!target) {
        respondJson(400, { error: "Missing 'path' query parameter" });
        return;
      }

      const resolved = this.resolveDiffTarget(target);
      if ("error" in resolved) {
        respondJson(404, resolved);
        return;
      }

      const node = this.tree.getNode(resolved.guid);
      let diskSource: string | null = null;
      try {
        diskSource = fs.readFileSync(resolved.filePath, "utf8");
      } catch {
        diskSource = null;
      }

      const report = this.ipc.isConnected()
        ? await this.requestFromPlugin<{
            ok?: boolean;
            editorSource?: string;
            committedSource?: string;
            hasDraft?: boolean;
            error?: string;
          }>(
            (id) => ({ type: "readSource", id, guid: resolved.guid }),
            5_000,
          )
        : null;

      respondJson(200, {
        filePath: path.relative(this.fileWriter.getBaseDir(), resolved.filePath),
        guid: resolved.guid,
        diskSource,
        daemonSource: node?.source ?? null,
        studioConnected: this.ipc.isConnected(),
        studio:
          report && report.ok
            ? {
                editorSource: report.editorSource ?? null,
                committedSource: report.committedSource ?? null,
                hasDraft: report.hasDraft === true,
              }
            : null,
        studioError: report && !report.ok ? (report.error ?? "unknown") : null,
      });
      return;
    }

    if (req.method === "POST" && url === "/commit") {
      if (!isLoopback) {
        respondJson(403, { error: "commit is only allowed from localhost" });
        return;
      }

      let names: string[] | undefined;
      try {
        const body = await this.readRequestBody(req, 64 * 1024);
        if (body) {
          const parsed = JSON.parse(body);
          if (Array.isArray(parsed.names)) {
            names = parsed.names.filter(
              (n: unknown): n is string => typeof n === "string" && n.length > 0,
            );
          }
        }
      } catch {
        respondJson(400, { error: "Request body must be valid JSON" });
        return;
      }

      if (!this.ipc.isConnected()) {
        respondJson(503, { error: "Studio is not connected to the daemon" });
        return;
      }

      const reply = await this.requestFromPlugin<{
        ok?: boolean;
        committed?: unknown;
        unmatched?: unknown;
        error?: string;
      }>(
        (id) => ({ type: "commitDrafts", id, names }),
        COMMIT_DRAFTS_TIMEOUT_MS,
      );

      if (!reply) {
        respondJson(502, {
          error:
            "Studio never responded to commitDrafts (plugin may be outdated — run 'azul plugin install' and restart Studio)",
        });
        return;
      }

      const committed = Array.isArray(reply.committed)
        ? reply.committed.filter((c): c is string => typeof c === "string")
        : [];
      if (committed.length > 0) {
        this.syncState.event("draftsCommitted", committed.join(", "));
      }

      respondJson(reply.ok === true ? 200 : 502, {
        ok: reply.ok === true,
        committed,
        unmatched: Array.isArray(reply.unmatched) ? reply.unmatched : [],
        error: reply.error ?? null,
      });
      return;
    }

    if (req.method === "POST" && url === "/new") {
      if (!isLoopback) {
        respondJson(403, { error: "new is only allowed from localhost" });
        return;
      }

      let payload: { path?: unknown; className?: unknown };
      try {
        payload = JSON.parse(await this.readRequestBody(req, 64 * 1024));
      } catch {
        respondJson(400, { error: "Request body must be valid JSON" });
        return;
      }

      const segments = Array.isArray(payload.path)
        ? payload.path.filter((s): s is string => typeof s === "string" && s.length > 0)
        : [];
      const className =
        typeof payload.className === "string" && payload.className.length > 0
          ? payload.className
          : "ModuleScript";

      if (segments.length < 2) {
        respondJson(400, {
          error:
            "path must have at least two segments (a service and an instance name), e.g. ReplicatedStorage.Modules.Foo",
        });
        return;
      }

      if (!this.ipc.isConnected()) {
        respondJson(503, { error: "Studio is not connected to the daemon" });
        return;
      }

      const result = await this.createInstanceInStudio(segments, className);
      respondJson(result.ok ? 200 : 502, result);
      return;
    }

    if (req.method === "POST" && url === "/exec") {
      // Executing arbitrary code in Studio is loopback-only.
      if (!isLoopback) {
        respondJson(403, { error: "exec is only allowed from localhost" });
        return;
      }

      let body: string;
      try {
        body = await this.readRequestBody(req, EXEC_MAX_BODY_BYTES);
      } catch (error) {
        respondJson(413, { error: `${error}` });
        return;
      }

      let payload: {
        source?: unknown;
        chunkName?: unknown;
        args?: unknown;
        waypoint?: unknown;
        timeoutMs?: unknown;
        flush?: unknown;
        target?: unknown;
        context?: unknown;
      };
      try {
        payload = JSON.parse(body);
      } catch {
        respondJson(400, { error: "Request body must be valid JSON" });
        return;
      }

      if (typeof payload.source !== "string" || payload.source.length === 0) {
        respondJson(400, { error: "Missing 'source' string in request body" });
        return;
      }

      const targetPlay = payload.target === "play";
      const playContext =
        typeof payload.context === "string" && payload.context.length > 0
          ? payload.context
          : undefined;
      if (targetPlay && !this.ipc.isPlayConnected(playContext)) {
        const contexts = this.ipc.getPlayContexts();
        respondJson(503, {
          error: playContext
            ? `No playtest session for context "${playContext}" (connected: ${contexts.join(", ") || "none"}). ` +
              `The plugin copy in that VM may not have connected — check the playtest Output for the bridge message.`
            : "No playtest session is connected. Press Play/Run in Studio (with the Azul plugin installed) and retry.",
        });
        return;
      }
      if (!targetPlay && !this.ipc.isConnected()) {
        respondJson(503, { error: "Studio is not connected to the daemon" });
        return;
      }

      const timeoutMs = Math.min(
        typeof payload.timeoutMs === "number" && payload.timeoutMs > 0
          ? payload.timeoutMs
          : EXEC_DEFAULT_TIMEOUT_MS,
        EXEC_MAX_TIMEOUT_MS,
      );

      // `azul exec --flush`: drain both sync directions first so the script
      // sees current sources instead of racing in-flight patches.
      if (payload.flush === true && !targetPlay) {
        await this.flushSync(FLUSH_DEFAULT_TIMEOUT_MS);
      }

      const result = await this.runScriptInStudio(
        {
          source: payload.source,
          chunkName:
            typeof payload.chunkName === "string" ? payload.chunkName : undefined,
          args: payload.args,
          waypoint:
            typeof payload.waypoint === "string" ? payload.waypoint : undefined,
        },
        timeoutMs,
        targetPlay,
        playContext,
      );

      if (!result) {
        respondJson(504, {
          error: `Timed out after ${timeoutMs}ms waiting for Studio to finish running the script`,
        });
        return;
      }

      respondJson(200, result);
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  }

  /**
   * Send a runScript message to Studio and wait for its correlated result.
   * Resolves null on timeout or if Studio disconnects before responding.
   */
  private runScriptInStudio(
    request: {
      source: string;
      chunkName?: string;
      args?: unknown;
      waypoint?: string;
    },
    timeoutMs: number,
    targetPlay = false,
    playContext?: string,
  ): Promise<ExecResult | null> {
    return new Promise((resolve) => {
      const id = generateGUID();

      const timer = setTimeout(() => {
        this.pendingExecs.delete(id);
        resolve(null);
      }, timeoutMs);

      this.pendingExecs.set(id, {
        resolve: (result) => resolve(result),
        timer,
      });

      const message = {
        type: "runScript" as const,
        id,
        source: request.source,
        chunkName: request.chunkName,
        args: request.args,
        waypoint: request.waypoint,
      };
      const sent = targetPlay
        ? this.ipc.sendToPlay(message, playContext)
        : this.ipc.send(message);

      if (!sent) {
        this.pendingExecs.delete(id);
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  private readRequestBody(
    req: http.IncomingMessage,
    maxBytes: number,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;

      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          reject(new Error(`Request body exceeds ${maxBytes} bytes`));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", (error) => reject(error));
    });
  }

  /**
   * The sync barrier behind `azul sync --wait`.
   *
   * Order matters: (1) fire any disk changes still sitting in debounce timers,
   * (2) ask the plugin to flush its outbound queues — the WebSocket is ordered,
   * so everything it had queued arrives and is processed before its
   * flushComplete does — then (3) wait for every outstanding patch ack.
   * When this resolves ok, disk and Studio agree on every tracked file.
   */
  private async flushSync(timeoutMs: number): Promise<{
    ok: boolean;
    error?: string;
    studioFlushed: boolean;
    pendingPatches: number;
    failedPatches: { filePath: string; error: string; at: string }[];
    snapshotConflicts: { filePath: string; quarantinePath: string | null }[];
  }> {
    const deadline = Date.now() + timeoutMs;

    this.fileWatcher.flushPendingChanges();

    let studioFlushed = false;
    if (this.ipc.isConnected()) {
      const reply = await this.requestFromPlugin<{ id: string }>(
        (id) => ({ type: "flushRequest", id }),
        Math.max(500, Math.min(timeoutMs, 10_000)),
      );
      studioFlushed = reply !== null;
    }

    // Wait for every in-flight patch to be acked (or fail)
    while (this.pendingPatchAcks.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const pending = this.pendingPatchAcks.size;
    const failed = this.syncState
      .getFailedPatches()
      .map((f) => ({
        filePath: f.filePath,
        error: f.error ?? "unknown",
        at: f.failedAt ?? "",
      }));

    // Unresolved snapshot conflicts mean disk and Studio do NOT agree on
    // those files, no matter how clean the patch queues are.
    const conflicts = this.syncState.getSnapshotConflicts().map((c) => ({
      filePath: c.filePath,
      quarantinePath: c.quarantinePath,
    }));

    const connected = this.ipc.isConnected();
    const ok =
      connected &&
      studioFlushed &&
      pending === 0 &&
      failed.length === 0 &&
      conflicts.length === 0;

    let error: string | undefined;
    if (!connected) {
      error = "Studio is not connected to the daemon";
    } else if (!studioFlushed) {
      error =
        "Studio never confirmed the flush (plugin may be outdated — run 'azul plugin install' and restart Studio)";
    } else if (pending > 0) {
      error = `${pending} patch(es) still unconfirmed after ${timeoutMs}ms`;
    } else if (failed.length > 0) {
      error = `${failed.length} file(s) failed to sync`;
    } else if (conflicts.length > 0) {
      error = `${conflicts.length} unresolved snapshot conflict(s) — disk and Studio hold different content for these files`;
    }

    this.syncState.event(
      "flush",
      ok ? "completed" : `incomplete: ${error ?? "unknown"}`,
    );

    return {
      ok,
      error,
      studioFlushed,
      pendingPatches: pending,
      failedPatches: failed,
      snapshotConflicts: conflicts,
    };
  }

  /**
   * Turn a user-supplied diff target into a tracked file. Accepts an absolute
   * path, a path relative to the project or sync dir, a bare name
   * ("StatsSystem"), or a path fragment ("Deliveries/Variant2") that
   * disambiguates between same-named scripts.
   *
   * Matching is tiered — an exact relative path beats a path suffix, which
   * beats a bare-name match, which beats a fragment match — so a more precise
   * target is never reported ambiguous because of looser matches.
   */
  private resolveDiffTarget(
    target: string,
  ): { guid: string; filePath: string } | { error: string; candidates?: string[] } {
    const baseDir = this.fileWriter.getBaseDir();

    const candidatePaths = [
      path.resolve(target),
      path.resolve(baseDir, target),
      path.resolve(config.projectRoot, target),
    ];
    for (const candidate of candidatePaths) {
      const guid = this.fileWriter.getGuidByPath(candidate);
      if (guid) return { guid, filePath: candidate };
    }

    const normalizedTarget = target.replace(/\\/g, "/").toLowerCase();
    const stripExtensions = (name: string): string =>
      name
        .toLowerCase()
        .replace(/\.(server|client|module)?\.?(lua|luau)$/, "")
        .replace(/\.(lua|luau)$/, "");
    const targetStem = stripExtensions(normalizedTarget);

    type Match = { guid: string; filePath: string };
    // Tiers, most precise first; the first non-empty tier decides.
    const tiers: Match[][] = [[], [], [], []];

    for (const [guid, mapping] of this.fileWriter.getAllMappings()) {
      const rel = path
        .relative(baseDir, mapping.filePath)
        .replace(/\\/g, "/")
        .toLowerCase();
      const stem = stripExtensions(path.basename(mapping.filePath));
      const relStemmed = rel.replace(/\.(server|client|module)?\.?(lua|luau)$/, "");
      const match: Match = { guid, filePath: mapping.filePath };

      if (rel === normalizedTarget) {
        tiers[0].push(match);
      } else if (
        rel.endsWith(`/${normalizedTarget}`) ||
        relStemmed.endsWith(`/${targetStem}`)
      ) {
        tiers[1].push(match);
      } else if (stem === normalizedTarget) {
        tiers[2].push(match);
      } else if (
        normalizedTarget.includes("/") &&
        (rel.includes(normalizedTarget) || relStemmed.includes(targetStem))
      ) {
        // Path fragment: "Deliveries/Variant2" matches ".../Deliveries/Variant2.server.luau"
        tiers[3].push(match);
      }
    }

    for (const matches of tiers) {
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) {
        return {
          error: `"${target}" is ambiguous — ${matches.length} tracked files match. Use a longer path fragment (e.g. "ParentFolder/${path.basename(target)}"):`,
          candidates: matches.map((m) => path.relative(baseDir, m.filePath)),
        };
      }
    }
    return { error: `No tracked file matches "${target}"` };
  }

  /**
   * `azul new`: create the instance in Studio, then wait for its file to land
   * on disk through the normal sync path so the caller can edit it immediately.
   */
  private async createInstanceInStudio(
    segments: string[],
    className: string,
  ): Promise<{
    ok: boolean;
    error?: string;
    guid?: string;
    filePath?: string;
  }> {
    const reply = await this.requestFromPlugin<{
      ok?: boolean;
      guid?: string;
      error?: string;
    }>(
      (id) => ({ type: "createInstance", id, path: segments, className }),
      NEW_INSTANCE_TIMEOUT_MS,
    );

    if (!reply) {
      return {
        ok: false,
        error:
          "Studio never responded to createInstance (plugin may be outdated — run 'azul plugin install' and restart Studio)",
      };
    }
    if (reply.ok !== true || typeof reply.guid !== "string") {
      return { ok: false, error: reply.error ?? "Studio failed to create the instance" };
    }

    const guid = reply.guid;
    this.syncState.event("instanceCreated", `${segments.join("/")} (${className})`);

    // Non-script classes never produce a file; done.
    if (!this.isScriptClass(className)) {
      return { ok: true, guid };
    }

    // The plugin flushes its queues right after creating, so the file usually
    // exists before its reply arrives. Check first, then wait.
    const existing = this.fileWriter.getMapping(guid);
    if (existing) {
      return {
        ok: true,
        guid,
        filePath: path.relative(this.fileWriter.getBaseDir(), existing.filePath),
      };
    }

    const filePath = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        this.fileAppearWaiters.delete(guid);
        resolve(null);
      }, NEW_INSTANCE_TIMEOUT_MS);
      this.fileAppearWaiters.set(guid, {
        resolve: (appeared) => resolve(appeared),
        timer,
      });
    });

    if (!filePath) {
      return {
        ok: true,
        guid,
        error:
          "Instance was created in Studio, but its file never appeared on disk. Run 'azul status' to check sync.",
      };
    }

    return {
      ok: true,
      guid,
      filePath: path.relative(this.fileWriter.getBaseDir(), filePath),
    };
  }

  /**
   * Bookkeeping for every Studio-originated write: stamps sync state and wakes
   * any `azul new` waiter watching for this guid's file.
   */
  private noteStudioWrite(guid: string, absoluteFilePath: string): void {
    this.syncState.recordStudioToDisk(
      guid,
      path.relative(this.fileWriter.getBaseDir(), absoluteFilePath),
    );

    const waiter = this.fileAppearWaiters.get(guid);
    if (waiter) {
      this.fileAppearWaiters.delete(guid);
      clearTimeout(waiter.timer);
      waiter.resolve(absoluteFilePath);
    }
  }

  /**
   * Handle full snapshot from Studio.
   *
   * Not a blind rewrite: files whose disk content changed since the daemon
   * last wrote them (edits made while the daemon was down) are conflicts. The
   * default policy keeps the disk version and quarantines Studio's copy;
   * either way both versions survive and the conflict is reported loudly.
   */
  private handleFullSnapshot(data: any[]): void {
    log.info("Received full snapshot from Studio");

    // Update tree
    this.tree.applyFullSnapshot(data);

    // Write all scripts to filesystem, conflict-aware
    const conflicts = this.fileWriter.writeTree(this.tree.getAllNodes(), {
      conflictPolicy: config.snapshotConflictPolicy,
      conflictDir: this.getConflictDir(),
    });

    // Remove any pre-existing files that are no longer mapped (optional)
    this.cleanupOrphanFiles();

    // Start file watching
    this.fileWatcher.watch(this.fileWriter.getBaseDir());

    // Generate sourcemap
    this.regenerateSourcemap();

    // Log statistics
    const stats = this.tree.getStats();

    // The snapshot reconciled disk with Studio: all per-file state starts fresh
    for (const pending of this.pendingPatchAcks.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingPatchAcks.clear();
    this.syncState.resetAfterSnapshot(stats.scriptNodes);
    this.syncState.setSnapshotConflicts(conflicts);
    this.reportSnapshotConflicts(conflicts);

    this.refreshAgentDocs(stats.scriptNodes);

    log.success(
      `Sync complete: ${stats.scriptNodes} scripts, ${stats.totalNodes} total nodes`,
    );
  }

  /** Where snapshot conflicts save the losing side's content */
  private getConflictDir(): string {
    return path.resolve(config.projectRoot, ".azul", "conflicts");
  }

  private reportSnapshotConflicts(
    conflicts: ReturnType<FileWriter["writeTree"]>,
  ): void {
    if (conflicts.length === 0) {
      return;
    }

    log.error(
      `SNAPSHOT CONFLICT: ${conflicts.length} file(s) on disk changed since the last sync ` +
        `and differ from what Studio holds. Nothing was silently discarded:`,
    );
    for (const conflict of conflicts) {
      if (conflict.resolution === "preserved-disk") {
        log.error(
          `  - ${conflict.relPath}: KEPT the disk version. Studio's version saved to ` +
            `${conflict.quarantinePath ?? "(quarantine write failed!)"}`,
        );
      } else {
        log.error(
          `  - ${conflict.relPath}: OVERWROTE disk with Studio's version (snapshotConflictPolicy=overwrite). ` +
            `The disk version was backed up to ${conflict.quarantinePath ?? "(backup write failed!)"}`,
        );
      }
    }
    log.info(
      "  To accept the DISK version: save/touch the file (it syncs to Studio as usual). " +
        "To accept STUDIO's version: copy the quarantined file back over. " +
        "'azul status' lists unresolved conflicts; 'azul diff <file>' shows the difference.",
    );
  }

  /**
   * Write AZUL.md / CLAUDE.md so coding agents in this project know the layout
   * and the commands. Docs go in the project root (cwd), not the sync dir.
   */
  private refreshAgentDocs(scriptCount: number): void {
    if (!config.generateAgentDocs) {
      return;
    }

    const services = new Set<string>();
    for (const node of this.tree.getAllNodes().values()) {
      if (node.path.length === 1) {
        services.add(node.path[0]);
      }
    }

    const result = writeAgentDocs(path.resolve(config.projectRoot), {
      services: [...services].sort(),
      scriptCount,
    });

    const written = [
      result.azulMdChanged ? "AZUL.md" : null,
      result.claudeMdChanged ? "CLAUDE.md" : null,
    ].filter(Boolean);

    if (written.length > 0) {
      log.info(`Updated agent docs: ${written.join(", ")}`);
    }
  }

  /**
   * Handle script source change
   */
  private handleScriptChanged(message: {
    guid: string;
    source: string;
    path: string[];
    className: string;
  }): void {
    const { guid, source, path: instancePath, className } = message;

    // Update tree
    this.tree.updateScriptSource(guid, source);

    // Get or create node
    let node = this.tree.getNode(guid);
    if (!node) {
      // Create new node if it doesn't exist
      this.tree.updateInstance({
        guid,
        className,
        name: instancePath[instancePath.length - 1],
        path: instancePath,
        source,
      });
      node = this.tree.getNode(guid);
    }

    if (node) {
      // Precompute path and suppress watcher before writing to avoid race conditions
      const filePath = this.fileWriter.getFilePath(node);
      this.fileWatcher.suppressNextChange(filePath, source);

      // Write to filesystem
      const written = this.fileWriter.writeScript(node);
      if (written) {
        this.noteStudioWrite(guid, written);
      }

      // Incrementally update sourcemap entry for this script. In a batch,
      // defer to one full regeneration at the end instead of paying an
      // O(project) upsert per message.
      if (this.batchDepth > 0) {
        this.batchNeedsSourcemapRegen = true;
      } else {
        this.sourcemapGenerator.upsertSubtree(
          node,
          this.tree.getAllNodes(),
          this.fileWriter.getAllMappings(),
          config.sourcemapPath,
          undefined,
          false,
        );
      }
    }
  }

  /**
   * Handle instance update (rename, move, etc.)
   */
  private handleInstanceUpdated(data: any): void {
    const update = this.tree.updateInstance(data);
    const node = update?.node;

    if (!node) {
      return;
    }

    const scriptsToUpdate: Map<string, TreeNode> = new Map();

    if (this.isScriptClass(node.className)) {
      scriptsToUpdate.set(node.guid, node);
    }

    if (update.pathChanged || update.nameChanged || update.parentChanged) {
      for (const child of this.tree.getDescendantScripts(node.guid)) {
        scriptsToUpdate.set(child.guid, child);
      }
    }

    for (const scriptNode of scriptsToUpdate.values()) {
      const filePath = this.fileWriter.getFilePath(scriptNode);
      this.fileWatcher.suppressNextChange(filePath, scriptNode.source);
      const written = this.fileWriter.writeScript(scriptNode);
      if (written) {
        this.noteStudioWrite(scriptNode.guid, written);
      }
    }

    const shouldUpdateSourcemap =
      update.isNew ||
      update.pathChanged ||
      update.nameChanged ||
      update.parentChanged ||
      this.isScriptClass(node.className);

    if (shouldUpdateSourcemap) {
      if (this.batchDepth > 0) {
        // A large import delivers one instanceUpdated per piece; regenerate
        // once at batch end instead of upserting per instance.
        this.batchNeedsSourcemapRegen = true;
      } else {
        this.sourcemapGenerator.upsertSubtree(
          node,
          this.tree.getAllNodes(),
          this.fileWriter.getAllMappings(),
          config.sourcemapPath,
          update.prevPath,
          update.isNew,
        );
      }
    }

    // Only moves/renames can strand empty directories (writeScript already
    // prunes the old file's parents); a full sync-dir sweep per new instance
    // is what made big imports crawl.
    if (update.pathChanged || update.nameChanged || update.parentChanged) {
      if (this.batchDepth > 0) {
        this.batchNeedsDirCleanup = true;
      } else {
        this.fileWriter.cleanupEmptyDirectories();
      }
    }
  }

  /**
   * Handle instance deletion
   */
  private handleDeleted(message: { guid: string }): void {
    const { guid } = message;
    const node = this.tree.getNode(guid);

    // If the node is already gone (e.g., child deletes after parent delete), fall back to full cleanup
    if (!node) {
      log.debug(`Delete ignored for unknown guid: ${guid}`);
      // Deleting a model reports every descendant after the parent already
      // took them out: nothing is removed here, so nothing can have emptied.
      // Sweeping the whole sync dir per such delete made big deletes crawl.
      if (this.fileWriter.deleteScript(guid)) {
        if (this.batchDepth > 0) {
          this.batchNeedsDirCleanup = true;
        } else {
          this.fileWriter.cleanupEmptyDirectories();
        }
      }
      return;
    }

    // Capture all script descendants (and the node itself if script) before we delete the tree nodes
    const scriptsToDelete: { guid: string; filePath: string | null }[] = [];
    const collectScript = (scriptNode: TreeNode): void => {
      const filePath = this.fileWriter.getFilePath(scriptNode);
      scriptsToDelete.push({ guid: scriptNode.guid, filePath });
    };

    if (this.isScriptClass(node.className)) {
      collectScript(node);
    }
    for (const child of this.tree.getDescendantScripts(node.guid)) {
      collectScript(child);
    }

    const pathSegments = node.path;

    // Delete from tree (removes node and descendants)
    this.tree.deleteInstance(guid);

    // Delete files for all affected scripts
    for (const entry of scriptsToDelete) {
      const removed = this.fileWriter.deleteScript(entry.guid);
      if (!removed && entry.filePath) {
        this.fileWriter.deleteFilePath(entry.filePath);
      }
      this.syncState.forget(entry.guid);
      const pendingAck = this.pendingPatchAcks.get(entry.guid);
      if (pendingAck) {
        clearTimeout(pendingAck.timer);
        this.pendingPatchAcks.delete(entry.guid);
      }
    }

    // Remove subtree from sourcemap. Inside a batch, skip per-delete pruning
    // and regenerate once at the end.
    if (this.batchDepth > 0) {
      this.batchNeedsSourcemapRegen = true;
    } else {
      const outputPath = config.sourcemapPath;
      const pruned = this.sourcemapGenerator.prunePath(
        pathSegments,
        outputPath,
        this.tree.getAllNodes(),
        this.fileWriter.getAllMappings(),
        node.className,
        node.guid,
      );

      // If prune failed to find the path (e.g., sourcemap drift), rebuild once to stay consistent
      if (!pruned) {
        log.debug("Regenerating sourcemap due to prune miss");
        this.regenerateSourcemap();
      }
    }

    if (node.parentGuid) {
      const siblingScriptNodes = this.tree.getDescendantScripts(node.parentGuid);
      const sameNameScriptNodes = siblingScriptNodes.filter(
        sibling => sibling.parent?.guid === node.parentGuid && sibling.name === node.name,
      );

      for (const scriptToRename of sameNameScriptNodes) {
        if (scriptToRename.path.length !== 0) {
          const newFilePath = this.fileWriter.getFilePath(scriptToRename);

          // Write new path
          this.fileWatcher.suppressNextChange(newFilePath, scriptToRename.source);
          this.fileWriter.writeScript(scriptToRename);

          // Upsert the subtree into the sourcemap (deferred inside batches)
          if (this.batchDepth > 0) {
            this.batchNeedsSourcemapRegen = true;
          } else {
            this.sourcemapGenerator.upsertSubtree(
              scriptToRename,
              this.tree.getAllNodes(),
              this.fileWriter.getAllMappings(),
              config.sourcemapPath,
              undefined,
              false,
            );
          }
        }
      }
    }

    if (this.batchDepth > 0) {
      this.batchNeedsDirCleanup = true;
    } else {
      this.fileWriter.cleanupEmptyDirectories();
    }
  }

  /**
   * Handle file change from filesystem
   */
  private handleFileChange(filePath: string, source: string): void {
    // Find the GUID for this file
    const guid = this.fileWriter.getGuidByPath(filePath);
    const relPath = path.relative(this.fileWriter.getBaseDir(), filePath);

    if (!guid) {
      log.warn(
        `No mapping found for file: ${filePath}. New files do not round-trip on their own — use 'azul new <StudioPath> <ClassName>' to create the instance first.`,
      );
      this.syncState.event("unmappedFile", relPath);
      return;
    }

    log.info(`File changed externally: ${relPath}`);

    // Same-source anti-echo should be handled in watcher.ts, this is just in case
    const node = this.tree.getNode(guid);
    if (node?.source === source) {
      log.debug(`Skipping Studio patch for unchanged file: ${relPath}.`);
      return;
    }

    // Update tree
    this.tree.updateScriptSource(guid, source);

    // Send patch to Studio (WebSocket client)
    const sent = this.ipc.patchScript(guid, source);
    if (!sent) {
      // The one job of a sync tool is that disk and Studio agree; when they
      // can't, say so loudly and remember it for `azul status`.
      this.syncState.recordPatchFailed(
        guid,
        relPath,
        "Studio is not connected — the disk change was NOT synced",
      );
      log.error(
        `NOT SYNCED: ${relPath} changed on disk but Studio is not connected. ` +
          `On reconnect the snapshot will flag it as a conflict (your disk version is kept and Studio's is quarantined) — ` +
          `use 'azul push' to force it in now, or reconnect and re-save.`,
      );
      return;
    }

    // Pending until Studio acks; declared failed (loudly) on timeout. An old
    // plugin that doesn't ack shows up as a failure rather than silence —
    // strictly better than not knowing.
    const existing = this.pendingPatchAcks.get(guid);
    if (existing) clearTimeout(existing.timer);

    this.syncState.recordPatchSent(guid, relPath);
    const timer = setTimeout(() => {
      this.pendingPatchAcks.delete(guid);
      this.syncState.recordPatchFailed(
        guid,
        relPath,
        `Studio never confirmed the patch (no ack after ${PATCH_ACK_TIMEOUT_MS / 1000}s)`,
      );
      log.error(
        `NOT CONFIRMED: Studio never acknowledged the patch for ${relPath}. ` +
          `Run 'azul diff ${relPath}' to compare disk and Studio. ` +
          `If the plugin predates patch acks, run 'azul plugin install' and restart Studio.`,
      );
    }, PATCH_ACK_TIMEOUT_MS);
    this.pendingPatchAcks.set(guid, { filePath: relPath, source, timer });
  }

  /** Debounced regen: bursts of chunked batches collapse into one rebuild */
  private scheduleSourcemapRegen(): void {
    if (this.sourcemapRegenTimer) {
      clearTimeout(this.sourcemapRegenTimer);
    }
    this.sourcemapRegenTimer = setTimeout(() => {
      this.sourcemapRegenTimer = null;
      this.regenerateSourcemap();
    }, 300);
    this.sourcemapRegenTimer.unref?.();
  }

  /**
   * Regenerate the sourcemap
   */
  private regenerateSourcemap(): void {
    // Write sourcemap into the sync directory so Luau-LSP can find it
    const outputPath = config.sourcemapPath;
    this.sourcemapGenerator.generateAndWrite(
      this.tree.getAllNodes(),
      this.fileWriter.getAllMappings(),
      outputPath,
    );
  }

  /**
   * Start the daemon
   */
  public start(): void {
    log.info("🚀 Azul daemon starting...");
    log.info(`Sync directory: ${config.syncDir}`);
    log.info(`HTTP/WebSocket address: ${config.host}:${config.port}`);
    log.info("");
    log.success(`Server listening on http://${config.host}:${config.port}`);
    log.info("Waiting for Studio connection...");
  }

  /**
   * Stop the daemon
   */
  public async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.stopPromise = (async () => {
      log.info("Stopping daemon...");
      if (this.registeredProjectRoot) {
        removeDaemonRecord(this.registeredProjectRoot);
        this.registeredProjectRoot = null;
      }
      for (const [id, pending] of this.pendingExecs) {
        clearTimeout(pending.timer);
        pending.resolve({
          id,
          success: false,
          error: "Daemon is shutting down",
          logs: [],
          duration: 0,
          transportFailure: true,
        });
      }
      this.pendingExecs.clear();
      for (const pending of this.pendingPluginRequests.values()) {
        clearTimeout(pending.timer);
        pending.resolve(null);
      }
      this.pendingPluginRequests.clear();
      for (const pending of this.pendingPatchAcks.values()) {
        clearTimeout(pending.timer);
      }
      this.pendingPatchAcks.clear();
      for (const waiter of this.fileAppearWaiters.values()) {
        clearTimeout(waiter.timer);
      }
      this.fileAppearWaiters.clear();
      await this.fileWatcher.stop();
      if (this.sourcemapRegenTimer) {
        clearTimeout(this.sourcemapRegenTimer);
        this.sourcemapRegenTimer = null;
        this.regenerateSourcemap();
      }
      this.fileWriter.flushManifest();
      this.sourcemapGenerator.flush();
      this.ipc.send({ type: "daemonDisconnect" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      this.ipc.close();
      await new Promise<void>((resolve, reject) => {
        this.httpServer.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
      log.info("Daemon stopped");
    })();

    return this.stopPromise;
  }

  private isScriptClass(className: string): boolean {
    return (
      className === "Script" ||
      className === "LocalScript" ||
      className === "ModuleScript"
    );
  }

  /**
   * Delete files under syncDir that are not mapped to any instance (opt-in).
   *
   * Only files whose content still matches what the daemon last wrote are
   * deleted — those are safe to remove because their content lives in Studio's
   * history. A file the daemon never wrote, or one that changed since, may be
   * the only copy of someone's work: it is kept and reported instead.
   */
  private cleanupOrphanFiles(): void {
    if (!config.deleteOrphansOnConnect) {
      return;
    }

    const baseDir = this.fileWriter.getBaseDir();
    const mapped = new Set<string>();

    for (const mapping of this.fileWriter.getAllMappings().values()) {
      mapped.add(path.resolve(mapping.filePath));
    }

    let removedFiles: string[] = [];
    let keptFiles: string[] = [];

    const walk = (dir: string): void => {
      if (!fs.existsSync(dir)) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else {
          if (!mapped.has(path.resolve(fullPath))) {
            let content: string | null = null;
            try {
              content = fs.readFileSync(fullPath, "utf-8");
            } catch {
              content = null;
            }

            if (
              content !== null &&
              this.fileWriter.wasLastWrittenContent(fullPath, content)
            ) {
              try {
                fs.unlinkSync(fullPath);
                this.fileWriter.forgetManifestEntry(fullPath);
                removedFiles.push(entry.name);
              } catch (error) {
                log.warn("Failed to delete orphan file:", fullPath, error);
              }
            } else {
              keptFiles.push(path.relative(baseDir, fullPath));
            }
          }
        }
      }
    };

    walk(baseDir);
    if (removedFiles.length > 0) {
      this.fileWriter.cleanupEmptyDirectories();
      log.success(
        `Removed ${removedFiles.length} orphan file(s) from sync directory (${removedFiles.join(", ")})`,
      );
    }
    if (keptFiles.length > 0) {
      log.warn(
        `Kept ${keptFiles.length} unmapped file(s) that Azul did not write (or that changed since): ` +
          `${keptFiles.join(", ")}. They do not sync — use 'azul new'/'azul push' to add them to Studio, or delete them manually.`,
      );
    }
  }
}

// Allow direct execution (`node dist/index.js`) while preventing side effects when imported by the CLI
const isDirectRun =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectRun) {
  initializeConfig();
  const daemon = new SyncDaemon();
  daemon.start();

  // Handle graceful shutdown
  process.on("SIGINT", async () => {
    console.log("\n");
    console.log("Received SIGINT, shutting down...");
    await daemon.stop();
    process.exit(0);
  });

  process.on("SIGTERM", async () => {
    await daemon.stop();
    process.exit(0);
  });
}
