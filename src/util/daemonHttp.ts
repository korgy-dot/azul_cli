import http from "node:http";
import { config } from "../config.js";
import { findDaemon } from "../daemonRegistry.js";

/**
 * Shared plumbing for CLI commands that talk to a running daemon over its
 * loopback HTTP channel (status, sync, diff, new, exec).
 */

export interface DaemonTarget {
  port: number;
  origin: string;
}

/**
 * Decide which port to talk to: explicit --port, then the registry of running
 * daemons, then the configured default.
 */
export function resolveDaemonTarget(explicitPort?: number): DaemonTarget {
  if (explicitPort !== undefined) {
    return { port: explicitPort, origin: "--port" };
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

export interface DaemonHttpResult {
  status: number;
  body: unknown;
}

/**
 * One JSON request to the daemon. Resolves null when nothing is listening or
 * the request times out — callers treat that as "no daemon".
 */
export function daemonRequest(
  port: number,
  method: "GET" | "POST",
  requestPath: string,
  body?: unknown,
  timeoutMs = 10_000,
): Promise<DaemonHttpResult | null> {
  return new Promise((resolve) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method,
        headers:
          payload === undefined
            ? undefined
            : {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null });
          } catch {
            resolve({ status: res.statusCode ?? 0, body: null });
          }
        });
      },
    );

    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));

    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** Render an ISO timestamp as a compact "12s ago" style age */
export function formatAge(iso: string | undefined | null): string {
  if (!iso) return "never";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
