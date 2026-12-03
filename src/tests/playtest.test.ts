import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { WebSocket } from "ws";

import { SyncDaemon } from "../index.js";
import { config } from "../config.js";

function makeTempDir(prefix = "azul-play-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function daemonPort(daemon: SyncDaemon): number {
  const address = (daemon as any).httpServer.address();
  return typeof address === "object" && address ? address.port : 0;
}

function waitForListening(daemon: SyncDaemon): Promise<void> {
  const server: http.Server = (daemon as any).httpServer;
  if (server.listening) return Promise.resolve();
  return new Promise((resolve) => server.once("listening", () => resolve()));
}

function request(
  port: number,
  method: "GET" | "POST",
  requestPath: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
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
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function connectClient(
  port: number,
  respond: (message: any, send: (reply: unknown) => void) => void,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      respond(message, (reply) => ws.send(JSON.stringify(reply)));
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

interface Env {
  tmp: string;
  daemon: SyncDaemon;
  port: number;
  restore: () => Promise<void>;
}

async function makeEnv(): Promise<Env> {
  const tmp = makeTempDir();
  const prev = {
    syncDir: config.syncDir,
    sourcemapPath: config.sourcemapPath,
    port: config.port,
    projectRoot: config.projectRoot,
  };
  config.syncDir = tmp;
  config.sourcemapPath = path.join(tmp, "sourcemap.json");
  config.projectRoot = tmp;
  config.port = 0;

  const daemon = new SyncDaemon();
  await waitForListening(daemon);

  return {
    tmp,
    daemon,
    port: daemonPort(daemon),
    restore: async () => {
      await daemon.stop();
      Object.assign(config, prev);
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test("play session connects alongside the edit session without kicking it", async () => {
  const env = await makeEnv();
  let edit: WebSocket | undefined;
  let play: WebSocket | undefined;
  try {
    edit = await connectClient(env.port, () => {});
    edit.send(JSON.stringify({ type: "handshakeStudio", mode: "edit" }));
    await waitFor(() => (env.daemon as any).ipc.isConnected());

    play = await connectClient(env.port, () => {});
    play.send(
      JSON.stringify({ type: "handshakeStudio", mode: "play", context: "server" }),
    );
    await waitFor(() => (env.daemon as any).ipc.isPlayConnected());

    // Both channels live simultaneously
    const status = await request(env.port, "GET", "/status");
    assert.strictEqual(status.body.connected, true);
    assert.strictEqual(status.body.play.connected, true);

    // Play session ending must not disturb the edit session (or the daemon)
    play.close();
    await waitFor(() => !(env.daemon as any).ipc.isPlayConnected());
    assert.strictEqual((env.daemon as any).ipc.isConnected(), true);
  } finally {
    edit?.close();
    play?.close();
    await env.restore();
  }
});

test("exec target=play routes to the play session, not the edit session", async () => {
  const env = await makeEnv();
  let edit: WebSocket | undefined;
  let play: WebSocket | undefined;
  const editSaw: string[] = [];
  try {
    edit = await connectClient(env.port, (message) => {
      editSaw.push(message.type);
    });
    edit.send(JSON.stringify({ type: "handshakeStudio", mode: "edit" }));
    await waitFor(() => (env.daemon as any).ipc.isConnected());

    play = await connectClient(env.port, (message, send) => {
      if (message.type === "runScript") {
        send({
          type: "runScriptResult",
          data: {
            id: message.id,
            success: true,
            results: ["from-play", message.runAs],
            logs: [{ level: "print", message: "hello from playtest" }],
            duration: 0.01,
          },
        });
      }
    });
    play.send(JSON.stringify({ type: "handshakeStudio", mode: "play" }));
    await waitFor(() => (env.daemon as any).ipc.isPlayConnected());

    const response = await request(env.port, "POST", "/exec", {
      source: "return 'x'",
      target: "play",
      runAs: "plugin",
      timeoutMs: 5000,
    });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.body.success, true);
    assert.deepStrictEqual(response.body.results, ["from-play", "plugin"]);
    assert.ok(!editSaw.includes("runScript"), "edit session never saw the runScript");
  } finally {
    edit?.close();
    play?.close();
    await env.restore();
  }
});

test("server and client play sessions coexist and exec routes by context", async () => {
  const env = await makeEnv();
  let server: WebSocket | undefined;
  let client: WebSocket | undefined;
  try {
    const answersAs =
      (label: string) =>
      (message: any, send: (reply: unknown) => void): void => {
        if (message.type === "runScript") {
          send({
            type: "runScriptResult",
            data: {
              id: message.id,
              success: true,
              results: [label],
              logs: [],
              duration: 0.01,
            },
          });
        }
      };

    server = await connectClient(env.port, answersAs("ran-on-server"));
    server.send(
      JSON.stringify({ type: "handshakeStudio", mode: "play", context: "server" }),
    );
    client = await connectClient(env.port, answersAs("ran-on-client"));
    client.send(
      JSON.stringify({ type: "handshakeStudio", mode: "play", context: "client" }),
    );
    await waitFor(
      () => (env.daemon as any).ipc.getPlayContexts().length === 2,
    );

    const status = await request(env.port, "GET", "/status");
    assert.deepStrictEqual(
      [...status.body.play.contexts].sort(),
      ["client", "server"],
    );

    // Explicit context routing
    const onClient = await request(env.port, "POST", "/exec", {
      source: "return 1",
      target: "play",
      context: "client",
      timeoutMs: 5000,
    });
    assert.deepStrictEqual(onClient.body.results, ["ran-on-client"]);

    // No context: the server VM is preferred
    const defaulted = await request(env.port, "POST", "/exec", {
      source: "return 1",
      target: "play",
      timeoutMs: 5000,
    });
    assert.deepStrictEqual(defaulted.body.results, ["ran-on-server"]);

    // Unknown context: clear 503 listing what IS connected
    const missing = await request(env.port, "POST", "/exec", {
      source: "return 1",
      target: "play",
      context: "nope",
    });
    assert.strictEqual(missing.status, 503);
    assert.match(missing.body.error, /server/);

    // One side disconnecting leaves the other alive
    client.close();
    await waitFor(
      () => (env.daemon as any).ipc.getPlayContexts().length === 1,
    );
    assert.deepStrictEqual((env.daemon as any).ipc.getPlayContexts(), ["server"]);
  } finally {
    server?.close();
    client?.close();
    await env.restore();
  }
});

test("exec target=play without a playtest is a clear 503", async () => {
  const env = await makeEnv();
  try {
    const response = await request(env.port, "POST", "/exec", {
      source: "return 1",
      target: "play",
    });
    assert.strictEqual(response.status, 503);
    assert.match(response.body.error, /playtest/i);
  } finally {
    await env.restore();
  }
});

test("logStream from the play session is buffered and served by /logs", async () => {
  const env = await makeEnv();
  let play: WebSocket | undefined;
  try {
    play = await connectClient(env.port, () => {});
    play.send(JSON.stringify({ type: "handshakeStudio", mode: "play", context: "server" }));
    await waitFor(() => (env.daemon as any).ipc.isPlayConnected());

    play.send(
      JSON.stringify({
        type: "logStream",
        data: {
          context: "server",
          entries: [
            { level: "print", message: "quest started" },
            { level: "error", message: "NPC missing" },
          ],
        },
      }),
    );

    await waitFor(() => (env.daemon as any).logBuffer.length >= 3); // + connect marker

    const logs = await request(env.port, "GET", "/logs?after=0");
    assert.strictEqual(logs.status, 200);
    const messages = logs.body.entries.map((e: any) => e.message);
    assert.ok(messages.some((m: string) => m.includes("quest started")));
    assert.ok(messages.some((m: string) => m.includes("NPC missing")));

    // Cursor pagination: nothing new after the last seq
    const cursor = logs.body.cursor;
    const empty = await request(env.port, "GET", `/logs?after=${cursor}`);
    assert.strictEqual(empty.body.entries.length, 0);
  } finally {
    play?.close();
    await env.restore();
  }
});

test("sync-shaped messages from a play session never touch disk", async () => {
  const env = await makeEnv();
  let play: WebSocket | undefined;
  try {
    play = await connectClient(env.port, () => {});
    play.send(JSON.stringify({ type: "handshakeStudio", mode: "play" }));
    await waitFor(() => (env.daemon as any).ipc.isPlayConnected());

    // A malicious/buggy play session sending a snapshot must be ignored
    play.send(
      JSON.stringify({
        type: "fullSnapshot",
        data: [
          {
            guid: "evil",
            className: "ModuleScript",
            name: "Evil",
            path: ["ReplicatedStorage", "Evil"],
            source: "print('runtime state')",
          },
        ],
      }),
    );
    // And clientDisconnect from play must not stop the daemon
    play.send(JSON.stringify({ type: "clientDisconnect" }));

    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.strictEqual(
      fs.existsSync(path.join(env.tmp, "ReplicatedStorage", "Evil.luau")),
      false,
      "play-session snapshot was ignored",
    );
    // Daemon is still alive and serving
    const status = await request(env.port, "GET", "/status");
    assert.strictEqual(status.status, 200);
  } finally {
    play?.close();
    await env.restore();
  }
});
