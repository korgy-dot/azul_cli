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
import type { ExecResult, StudioMessage } from "./ipc/messages.js";

const EXEC_DEFAULT_TIMEOUT_MS = 30_000;
const EXEC_MAX_TIMEOUT_MS = 600_000;
const EXEC_MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MB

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
  private stopPromise: Promise<void> | null = null;
  private pendingExecs = new Map<
    string,
    { resolve: (result: ExecResult) => void; timer: NodeJS.Timeout }
  >();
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
    this.ipc.onMessage((message) => this.handleStudioMessage(message));
    this.ipc.onHandshake(() => {
      this.ipc.requestSnapshot();
    });

    // Handle file changes from filesystem
    this.fileWatcher.onChange((filePath, source) => {
      this.handleFileChange(filePath, source);
    });
  }

  /**
   * Handle incoming messages from Studio
   */
  private handleStudioMessage(message: StudioMessage): void {
    if (message.type === "batch") {
      this.batchDepth += 1;
      try {
        for (const payload of message.messages) {
          this.handleStudioMessage(payload);
        }
      } finally {
        this.batchDepth -= 1;

        // If any delete in this batch missed its prune, only regenerate once at the end
        if (this.batchDepth === 0 && this.batchNeedsSourcemapRegen) {
          this.regenerateSourcemap();
          this.batchNeedsSourcemapRegen = false;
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

    const url = (req.url ?? "").split("?")[0];

    if (req.method === "GET" && url === "/status") {
      respondJson(200, {
        connected: this.ipc.isConnected(),
        projectRoot: this.registeredProjectRoot,
        pid: process.pid,
        startedAt: this.startedAt,
      });
      return;
    }

    if (req.method === "POST" && url === "/exec") {
      // Executing arbitrary code in Studio is loopback-only.
      const remote = req.socket.remoteAddress ?? "";
      const isLoopback =
        remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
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

      if (!this.ipc.isConnected()) {
        respondJson(503, { error: "Studio is not connected to the daemon" });
        return;
      }

      const timeoutMs = Math.min(
        typeof payload.timeoutMs === "number" && payload.timeoutMs > 0
          ? payload.timeoutMs
          : EXEC_DEFAULT_TIMEOUT_MS,
        EXEC_MAX_TIMEOUT_MS,
      );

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

      const sent = this.ipc.send({
        type: "runScript",
        id,
        source: request.source,
        chunkName: request.chunkName,
        args: request.args,
        waypoint: request.waypoint,
      });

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
   * Handle full snapshot from Studio
   */
  private handleFullSnapshot(data: any[]): void {
    log.info("Received full snapshot from Studio");

    // Update tree
    this.tree.applyFullSnapshot(data);

    // Write all scripts to filesystem
    this.fileWriter.writeTree(this.tree.getAllNodes());

    // Remove any pre-existing files that are no longer mapped (optional)
    this.cleanupOrphanFiles();

    // Start file watching
    this.fileWatcher.watch(this.fileWriter.getBaseDir());

    // Generate sourcemap
    this.regenerateSourcemap();

    // Log statistics
    const stats = this.tree.getStats();

    this.refreshAgentDocs(stats.scriptNodes);

    log.success(
      `Sync complete: ${stats.scriptNodes} scripts, ${stats.totalNodes} total nodes`,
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
      this.fileWriter.writeScript(node);

      // Incrementally update sourcemap entry for this script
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
      this.fileWriter.writeScript(scriptNode);
    }

    const shouldUpdateSourcemap =
      update.isNew ||
      update.pathChanged ||
      update.nameChanged ||
      update.parentChanged ||
      this.isScriptClass(node.className);

    if (shouldUpdateSourcemap) {
      this.sourcemapGenerator.upsertSubtree(
        node,
        this.tree.getAllNodes(),
        this.fileWriter.getAllMappings(),
        config.sourcemapPath,
        update.prevPath,
        update.isNew,
      );
    }

    this.fileWriter.cleanupEmptyDirectories();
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
      this.fileWriter.deleteScript(guid);
      // this.regenerateSourcemap();
      this.fileWriter.cleanupEmptyDirectories();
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
    }

    // Remove subtree from sourcemap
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
      if (this.batchDepth > 0) {
        // Defer regeneration until the batch completes to avoid repeated full rebuilds
        this.batchNeedsSourcemapRegen = true;
        log.debug("Regenerating sourcemap after batched prune miss");
      } else {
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

          // Upsert the subtree into the sourcemap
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

    this.fileWriter.cleanupEmptyDirectories();
  }

  /**
   * Handle file change from filesystem
   */
  private handleFileChange(filePath: string, source: string): void {
    // Find the GUID for this file
    const guid = this.fileWriter.getGuidByPath(filePath);

    if (guid) {
      log.info(
        `File changed externally: ${path.relative(this.fileWriter.getBaseDir(), filePath)}`,
      );

      // Same-source anti-echo should be handled in watcher.ts, this is just in case
      const node = this.tree.getNode(guid);
      if (node?.source === source) {
        log.debug(
          `Skipping Studio patch for unchanged file: ${path.relative(this.fileWriter.getBaseDir(), filePath)}.`,
        );
        return;
      }

      // Update tree
      this.tree.updateScriptSource(guid, source);

      // Send patch to Studio (WebSocket client)
      this.ipc.patchScript(guid, source);
    } else {
      log.warn(`No mapping found for file: ${filePath}`);
    }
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
        });
      }
      this.pendingExecs.clear();
      await this.fileWatcher.stop();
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

    const walk = (dir: string): void => {
      if (!fs.existsSync(dir)) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else {
          if (!mapped.has(path.resolve(fullPath))) {
            try {
              fs.unlinkSync(fullPath);
              removedFiles.push(entry.name);
            } catch (error) {
              log.warn("Failed to delete orphan file:", fullPath, error);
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
