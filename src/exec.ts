import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { IPCServer } from "./ipc/server.js";
import { config } from "./config.js";
import { log } from "./util/log.js";
import { generateGUID } from "./util/id.js";
import { findDaemon } from "./daemonRegistry.js";
import type { EncodedValue, ExecResult, StudioMessage } from "./ipc/messages.js";

/**
 * Render a plugin-encoded value for humans. Roblox datatypes arrive tagged with
 * `__type`; print them the way they are written in Luau instead of as raw JSON.
 */
export function formatEncodedValue(value: EncodedValue): string {
  if (value === null) return "nil";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) return JSON.stringify(value);

  const tagged = value as { __type?: string; [key: string]: unknown };
  switch (tagged.__type) {
    case "Vector2":
      return `Vector2(${tagged.x}, ${tagged.y})`;
    case "Vector3":
      return `Vector3(${tagged.x}, ${tagged.y}, ${tagged.z})`;
    case "Color3":
      return `Color3(${tagged.r}, ${tagged.g}, ${tagged.b})`;
    case "UDim":
      return `UDim(${tagged.scale}, ${tagged.offset})`;
    case "UDim2": {
      const x = tagged.x as { scale: number; offset: number };
      const y = tagged.y as { scale: number; offset: number };
      return `UDim2(${x.scale}, ${x.offset}, ${y.scale}, ${y.offset})`;
    }
    case "CFrame":
      return `CFrame(${(tagged.components as number[]).join(", ")})`;
    case "EnumItem":
      return `${tagged.enum}.${tagged.name}`;
    case "BrickColor":
      return `BrickColor("${tagged.name}")`;
    case "NumberRange":
      return `NumberRange(${tagged.min}, ${tagged.max})`;
    case "Instance":
      return `${tagged.path} (${tagged.class})`;
    default:
      return JSON.stringify(value, null, 2);
  }
}

export interface ExecOptions {
  /** Path to a .luau/.lua file to run */
  scriptPath?: string;
  /** Inline Luau code (takes precedence over scriptPath) */
  code?: string;
  /** JSON string passed to the script as its vararg (`local args = ...`) */
  argsJson?: string;
  /** Seconds to wait for the script to finish (default 30) */
  timeoutSeconds?: number;
  /** Print the raw ExecResult as JSON to stdout (for agents/automation) */
  json?: boolean;
  /** ChangeHistory waypoint name recorded after the run */
  waypoint?: string;
  /** Explicit --port, overriding daemon discovery */
  explicitPort?: number;
  /** Run our own server and wait for Studio instead of requiring a daemon */
  standalone?: boolean;
  /** Flush both sync directions before running (defined ordering vs live sync) */
  flush?: boolean;
  /** Run inside the connected playtest session instead of the edit session */
  play?: boolean;
  /** Which playtest VM to run in: "server" (default preference) or "client" */
  context?: string;
  /** With play: run in the plugin's context instead of the game's script context */
  pluginContext?: boolean;
}

/** Exit codes: 0 = script succeeded, 1 = script errored, 2 = transport failure (no Studio, timeout, bad input) */
export class ExecCommand {
  private options: ExecOptions;

  constructor(options: ExecOptions) {
    this.options = options;
  }

  public async run(): Promise<number> {
    let source: string;
    let chunkName: string;

    if (this.options.code !== undefined) {
      source = this.options.code;
      chunkName = "azul-exec";
    } else if (this.options.scriptPath === "-") {
      // Read the script from stdin: sidesteps shell quoting entirely
      // (PowerShell mangles quotes in -e; `@'...'@ | azul exec -` does not).
      try {
        source = fs.readFileSync(0, "utf8");
      } catch (error) {
        log.error(`Failed to read script from stdin: ${error}`);
        return 2;
      }
      if (source.trim().length === 0) {
        log.error("Nothing arrived on stdin. Pipe a script: echo 'return 1' | azul exec -");
        return 2;
      }
      chunkName = "azul-exec-stdin";
    } else if (this.options.scriptPath) {
      const resolved = path.resolve(this.options.scriptPath);
      if (!fs.existsSync(resolved)) {
        log.error(`Script file not found: ${resolved}`);
        return 2;
      }
      source = fs.readFileSync(resolved, "utf8");
      chunkName = path.basename(resolved);
    } else {
      log.error(
        'No script provided. Pass a file ("azul exec script.luau") or inline code ("azul exec -e \\"print(1)\\").',
      );
      return 2;
    }

    let args: unknown;
    if (this.options.argsJson !== undefined) {
      try {
        args = JSON.parse(this.options.argsJson);
      } catch (error) {
        log.error(`--args must be valid JSON: ${error}`);
        return 2;
      }
    }

    const timeoutMs = Math.max(
      1,
      Math.round((this.options.timeoutSeconds ?? 30) * 1000),
    );

    const request = {
      source,
      chunkName,
      args,
      waypoint: this.options.waypoint,
      timeoutMs,
      flush: this.options.flush === true,
      target: this.options.play === true ? "play" : undefined,
      context: this.options.play === true ? this.options.context : undefined,
      runAs:
        this.options.play === true && this.options.pluginContext
          ? "plugin"
          : undefined,
    };

    if (this.options.play && this.options.standalone) {
      log.error("--play requires a running daemon; it cannot be combined with --standalone.");
      return 2;
    }

    // Always prefer an already-connected daemon: it owns the Studio session,
    // and starting a competing server would fight it for the plugin.
    const target = this.resolveDaemonTarget();

    if (target) {
      const daemonResult = await this.tryDaemonExec(request, target.port);
      if (daemonResult.kind === "result") {
        return this.report(daemonResult.result);
      }
      if (daemonResult.kind === "fatal") {
        log.error(daemonResult.message);
        return 2;
      }
      log.debug(
        `Nothing answered on port ${target.port} (${target.origin}).`,
      );
    }

    if (!this.options.standalone) {
      log.error("Could not reach a running Azul daemon.");
      if (target) {
        log.info(
          `Tried port ${target.port} (${target.origin}). Start the daemon with 'azul' in your project, or pass --port <number> if it is on another port.`,
        );
      } else {
        log.info(
          "No daemon is registered as running. Start one with 'azul' in your project folder, or pass --port <number>.",
        );
      }
      log.info(
        "To run without a daemon and wait for Studio to connect, pass --standalone.",
      );
      return 2;
    }

    // Opt-in: host a one-shot server and wait for the plugin to connect.
    log.info(
      `Standalone mode: listening on port ${config.port} and waiting for Studio...`,
    );
    const result = await this.standaloneExec(request);
    if (!result) {
      return 2;
    }
    return this.report(result);
  }

  /**
   * Decide which port to talk to.
   *
   * An explicit `--port` always wins. Otherwise consult the registry of running
   * daemons, since `--port` on the daemon does not persist to config and the
   * configured default would be wrong. The configured port is the last resort.
   */
  private resolveDaemonTarget(): { port: number; origin: string } | null {
    if (this.options.explicitPort !== undefined) {
      return { port: this.options.explicitPort, origin: "--port" };
    }

    const record = findDaemon(process.cwd());
    if (record) {
      return {
        port: record.port,
        origin: `running daemon for ${record.projectRoot}`,
      };
    }

    return { port: config.port, origin: "configured default" };
  }

  private async tryDaemonExec(
    request: {
      source: string;
      chunkName: string;
      args: unknown;
      waypoint?: string;
      timeoutMs: number;
    },
    port: number,
  ): Promise<
    | { kind: "result"; result: ExecResult }
    | { kind: "fatal"; message: string }
    | { kind: "no-daemon" }
  > {
    return new Promise((resolve) => {
      const body = JSON.stringify(request);
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/exec",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
          // The daemon enforces the script timeout; give the HTTP layer headroom.
          timeout: request.timeoutMs + 5000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              resolve({
                kind: "fatal",
                message: `Daemon returned an invalid response (status ${res.statusCode})`,
              });
              return;
            }

            if (res.statusCode === 200) {
              resolve({ kind: "result", result: parsed as ExecResult });
            } else {
              const message =
                (parsed as { error?: string }).error ??
                `Daemon returned status ${res.statusCode}`;
              resolve({ kind: "fatal", message });
            }
          });
        },
      );

      req.on("timeout", () => {
        req.destroy();
        resolve({
          kind: "fatal",
          message: "Timed out waiting for the daemon to respond",
        });
      });

      req.on("error", () => {
        // Nothing listening on the port -> no daemon; use standalone mode.
        resolve({ kind: "no-daemon" });
      });

      req.write(body);
      req.end();
    });
  }

  private standaloneExec(request: {
    source: string;
    chunkName: string;
    args: unknown;
    waypoint?: string;
    timeoutMs: number;
  }): Promise<ExecResult | null> {
    return new Promise((resolve) => {
      let ipc: IPCServer;
      try {
        ipc = new IPCServer(config.port, undefined, {
          requestSnapshotOnConnect: false,
        });
      } catch (error) {
        log.error(`Failed to start server on port ${config.port}: ${error}`);
        resolve(null);
        return;
      }

      const id = generateGUID();
      let finished = false;
      let timer: NodeJS.Timeout | null = null;

      const finalize = (result: ExecResult | null): void => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        setTimeout(() => ipc.close(), 200);
        resolve(result);
      };

      ipc.onMessage((message: StudioMessage) => {
        if (message.type !== "runScriptResult") return;
        if (message.data?.id !== id) return;
        finalize(message.data);
      });

      ipc.onConnection(() => {
        log.info("Studio connected. Waiting for handshake...");
      });

      ipc.onHandshake(() => {
        log.info("Handshake complete. Running script in Studio...");
        if (timer) clearTimeout(timer); // cancel the connect timeout
        ipc.send({
          type: "runScript",
          id,
          source: request.source,
          chunkName: request.chunkName,
          args: request.args,
          waypoint: request.waypoint,
        });

        // Only start the script timeout once the script has actually been sent.
        timer = setTimeout(() => {
          log.error(
            `Timed out after ${request.timeoutMs}ms waiting for the script to finish.`,
          );
          finalize(null);
        }, request.timeoutMs);
      });

      // Waiting for the plugin to connect gets its own generous timeout.
      timer = setTimeout(() => {
        log.error(
          "Timed out waiting for Studio to connect. Is the Azul plugin running with Auto Connect enabled?",
        );
        finalize(null);
      }, 60_000);
    });
  }

  /** Print the result and translate it into an exit code */
  private report(result: ExecResult): number {
    // A result the script never produced (daemon shut down mid-request) is a
    // transport failure, not a script error: exit 2, not 1.
    const failureCode = result.transportFailure ? 2 : 1;

    if (this.options.json) {
      console.log(JSON.stringify(result, null, 2));
      return result.success ? 0 : failureCode;
    }

    for (const entry of result.logs ?? []) {
      switch (entry.level) {
        case "warn":
          log.warn(entry.message);
          break;
        case "error":
          log.error(entry.message);
          break;
        default:
          console.log(entry.message);
      }
    }

    if (!result.success) {
      log.error(`Script failed: ${result.error ?? "unknown error"}`);
      return failureCode;
    }

    if (result.results && result.results.length > 0) {
      for (const value of result.results) {
        console.log(formatEncodedValue(value));
      }
    }

    log.success(
      `Script completed in ${((result.duration ?? 0) * 1000).toFixed(0)}ms`,
    );
    return 0;
  }
}
