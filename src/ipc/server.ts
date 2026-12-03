import { WebSocketServer, WebSocket } from "ws";
import { config } from "../config.js";
import { log } from "../util/log.js";
import type { StudioMessage, DaemonMessage } from "./messages.js";
import type { InstanceData, SnapshotRequestOptions } from "./messages.js";
import type { Server as HttpServer } from "http";

/** Which session a message came from. "pending" = socket that has not handshaken yet. */
export type MessageSource = "edit" | "play" | "pending";

export type MessageHandler = (
  message: StudioMessage,
  source: MessageSource,
) => void;

interface IPCServerOptions {
  requestSnapshotOnConnect?: boolean;
}

export class IPCServer {
  private wss: WebSocketServer;
  /** The live-sync editing session (at most one) */
  private client: WebSocket | null = null;
  /**
   * Running playtest sessions keyed by VM context ("server", "client",
   * "unknown"). An F5 playtest runs separate client and server VMs, and the
   * plugin copy in each connects independently — both stay live so the CLI
   * can execute code and read logs on either side.
   */
  private playClients = new Map<string, WebSocket>();
  private messageHandler: MessageHandler | null = null;
  private connectionHandler: (() => void) | null = null;
  private handshakeHandler: (() => void) | null = null;
  private playConnectionHandler:
    | ((connected: boolean, context: string) => void)
    | null = null;
  private requestSnapshotOnConnect: boolean;
  private pingIntervals = new Map<WebSocket, NodeJS.Timeout>();
  private handshakeComplete = false;

  constructor(port?: number, server?: HttpServer, options?: IPCServerOptions) {
    this.requestSnapshotOnConnect = options?.requestSnapshotOnConnect !== false;
    if (server) {
      // Use existing HTTP server
      this.wss = new WebSocketServer({
        server,
        // perMessageDeflate: false, // Roblox WebSocket client does not negotiate RSV2/RSV3 extensions
        maxPayload: 256 * 1024 * 1024, // 256 MB
      });
    } else {
      // Create standalone WebSocket server.
      // Bound to config.host (loopback by default) since the connection is unauthenticated.
      this.wss = new WebSocketServer({
        port: port ?? 8080,
        host: config.host,
        // perMessageDeflate: false, // avoid RSV2/RSV3 bits from compression
        maxPayload: 256 * 1024 * 1024, // 256 MB
      });
    }
    this.setupServer();
  }

  private setupServer(): void {
    this.wss.on("connection", (ws) => {
      log.info("Studio client connected");
      log.info("Waiting for Studio messages...");

      // Role assignment. A lone connection is adopted as the edit client
      // immediately (matching pre-play-channel behavior, which handshake-less
      // clients rely on); its handshake can still reassign it to the play
      // slot. When an edit client already exists, a NEW socket stays pending
      // until its handshake says which slot it wants — so a playtest starting
      // never kicks the edit session off.
      let role: MessageSource = "pending";
      let playContext = "unknown";

      const adoptAsEdit = (): void => {
        if (this.client && this.client !== ws) {
          log.warn("Disconnecting previous client");
          this.client.close();
        }
        role = "edit";
        this.client = ws;
        this.handshakeComplete = false;

        if (this.connectionHandler) {
          this.connectionHandler();
        }

        if (this.requestSnapshotOnConnect) {
          setTimeout(() => {
            if (this.client === ws) {
              this.requestSnapshot();
            }
          }, 100);
        }
      };

      const adoptAsPlay = (context: string): void => {
        if (this.client === ws) {
          // Was tentatively adopted as edit; hand the slot back
          this.client = null;
          this.handshakeComplete = false;
        }
        const existing = this.playClients.get(context);
        if (existing && existing !== ws) {
          log.warn(`Disconnecting previous play session (${context})`);
          existing.close();
        }
        role = "play";
        playContext = context;
        this.playClients.set(context, ws);
        log.info(`Playtest session connected (${context})`);
        this.playConnectionHandler?.(true, context);
      };

      if (!this.client) {
        adoptAsEdit();
      }

      // Chunks of an in-flight snapshot (see requestSnapshot)
      let snapshotParts: InstanceData[] = [];

      ws.on("message", (data) => {
        let message: StudioMessage;
        try {
          message = JSON.parse(data.toString());
        } catch (error) {
          log.error("Failed to parse message:", error);
          this.sendTo(ws, { type: "error", message: "Invalid JSON message" });
          return;
        }

        try {
          log.debug(`Received: ${message.type}`);

          if (message.type === "snapshotChunk") {
            for (const instance of message.data) {
              snapshotParts.push(instance);
            }
            if (!message.final) return;
            message = { type: "fullSnapshot", data: snapshotParts };
            snapshotParts = [];
          }

          if (message.type === "handshakeStudio") {
            if (message.mode === "play") {
              if (role !== "play") {
                adoptAsPlay(
                  typeof message.context === "string" && message.context.length > 0
                    ? message.context
                    : "unknown",
                );
              }
            } else {
              if (role !== "edit") {
                adoptAsEdit();
              }
              if (!this.handshakeComplete) {
                this.handshakeComplete = true;
                if (this.handshakeHandler) {
                  this.handshakeHandler();
                }
              }
            }
            this.sendTo(ws, { type: "handshakeAck" });
            return;
          }

          // A pending socket that skips the handshake claims the edit slot,
          // matching the legacy "new connection wins" behavior.
          if (role === "pending") {
            adoptAsEdit();
          }

          if (this.messageHandler) {
            this.messageHandler(message, role);
          }
        } catch (error) {
          // The JSON was fine; the handler threw. Say so, with the real error.
          log.error(`Failed to handle ${message.type} message:`, error);
          this.sendTo(ws, {
            type: "error",
            message: `Daemon failed to handle ${message.type}: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      });

      ws.on("close", () => {
        const pingInterval = this.pingIntervals.get(ws);
        if (pingInterval) {
          clearInterval(pingInterval);
          this.pingIntervals.delete(ws);
        }

        if (role === "play" && this.playClients.get(playContext) === ws) {
          log.info(`Playtest session disconnected (${playContext})`);
          this.playClients.delete(playContext);
          this.playConnectionHandler?.(false, playContext);
          return;
        }

        if (this.client === ws) {
          log.info("Studio client disconnected");
          this.client = null;
          this.handshakeComplete = false;
        }
      });

      ws.on("error", (error) => {
        log.error("WebSocket error:", error);
      });

      // Set up ping/pong to keep connection alive
      ws.on("pong", () => {
        log.debug("Received pong from client");
      });

      // Send ping every 30 seconds
      const pingInterval = setInterval(() => {
        const tracked =
          this.client === ws ||
          this.playClients.get(playContext) === ws ||
          role === "pending";
        if (tracked && ws.readyState === WebSocket.OPEN) {
          ws.ping();
        } else {
          clearInterval(pingInterval);
          this.pingIntervals.delete(ws);
        }
      }, 30000);
      this.pingIntervals.set(ws, pingInterval);
    });

    this.wss.on("listening", () => {
      log.success("WebSocket server ready");
    });

    this.wss.on("error", (error) => {
      log.error("WebSocket server error:", error);
    });
  }

  /**
   * Register a handler for incoming Studio messages
   */
  public onMessage(handler: MessageHandler): void {
    this.messageHandler = handler;
  }

  /**
   * Register a handler that fires when a Studio client connects
   */
  public onConnection(handler: () => void): void {
    this.connectionHandler = handler;
  }

  /**
   * Register a handler that fires when Studio completes the handshake
   */
  public onHandshake(handler: () => void): void {
    this.handshakeHandler = handler;
    if (this.handshakeComplete) {
      handler();
    }
  }

  /** Register a handler fired when a playtest session connects/disconnects */
  public onPlayConnection(
    handler: (connected: boolean, context: string) => void,
  ): void {
    this.playConnectionHandler = handler;
  }

  private sendTo(ws: WebSocket, message: DaemonMessage): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(message));
      log.debug(`Sent: ${message.type}`);
      return true;
    } catch (error) {
      log.error("Failed to send message:", error);
      return false;
    }
  }

  /**
   * Send a message to the connected Studio client
   */
  public send(message: DaemonMessage): boolean {
    if (!this.client || this.client.readyState !== WebSocket.OPEN) {
      log.warn("Cannot send message: no connected client");
      return false;
    }
    return this.sendTo(this.client, message);
  }

  /**
   * Send a message to a connected playtest session. With no context, prefers
   * the server VM (game logic lives there), then any connected session.
   */
  public sendToPlay(message: DaemonMessage, context?: string): boolean {
    const ws = this.resolvePlayClient(context);
    if (!ws) {
      log.warn(
        `Cannot send message: no connected playtest session${context ? ` for context "${context}"` : ""}`,
      );
      return false;
    }
    return this.sendTo(ws, message);
  }

  private resolvePlayClient(context?: string): WebSocket | null {
    const isOpen = (ws: WebSocket | undefined): ws is WebSocket =>
      ws !== undefined && ws.readyState === WebSocket.OPEN;

    if (context) {
      const ws = this.playClients.get(context);
      return isOpen(ws) ? ws : null;
    }

    const server = this.playClients.get("server");
    if (isOpen(server)) return server;
    for (const ws of this.playClients.values()) {
      if (isOpen(ws)) return ws;
    }
    return null;
  }

  /**
   * Send a patch to update a script's source in Studio
   */
  public patchScript(guid: string, source: string): boolean {
    return this.send({
      type: "patchScript",
      guid,
      source,
    });
  }

  /**
   * Send an error message to Studio
   */
  public sendError(message: string): boolean {
    return this.send({
      type: "error",
      message,
    });
  }

  /**
   * Request a full snapshot from Studio.
   *
   * `chunked` tells the plugin it may answer with snapshotChunk messages
   * instead of one fullSnapshot frame: a large place is hundreds of MB as a
   * single frame, which hits maxPayload and costs GBs of transient memory.
   */
  public requestSnapshot(options?: SnapshotRequestOptions): boolean {
    return this.send({
      type: "requestSnapshot",
      options,
      chunked: true,
    });
  }

  /**
   * Check if a client is connected
   */
  public isConnected(): boolean {
    return this.client !== null && this.client.readyState === WebSocket.OPEN;
  }

  /** Whether a running playtest session is connected (optionally per context) */
  public isPlayConnected(context?: string): boolean {
    return this.resolvePlayClient(context) !== null;
  }

  /** Contexts of currently connected playtest sessions (e.g. ["server","client"]) */
  public getPlayContexts(): string[] {
    return [...this.playClients.entries()]
      .filter(([, ws]) => ws.readyState === WebSocket.OPEN)
      .map(([context]) => context);
  }

  /**
   * Close the server
   */
  public close(): void {
    for (const interval of this.pingIntervals.values()) {
      clearInterval(interval);
    }
    this.pingIntervals.clear();

    if (this.client) {
      // terminate() drops the socket immediately; a graceful close() can leave
      // the handle half-open at process exit, which libuv asserts on.
      this.client.terminate();
      this.client = null;
    }
    for (const ws of this.playClients.values()) {
      ws.terminate();
    }
    this.playClients.clear();
    this.wss.close();
    log.info("WebSocket server closed.");
  }
}
