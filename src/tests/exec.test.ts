import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { WebSocket } from "ws";

import net from "node:net";

import { SyncDaemon } from "../index.js";
import { ExecCommand } from "../exec.js";
import { findDaemon, readLiveDaemonRecords } from "../daemonRegistry.js";
import { config } from "../config.js";

/** Reserve an ephemeral port, then release it for the daemon to bind */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function makeTempDir(prefix = "azul-exec-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** The port the daemon's HTTP/WebSocket server actually bound to */
function daemonPort(daemon: SyncDaemon): number {
  const address = (daemon as any).httpServer.address();
  return typeof address === "object" && address ? address.port : 0;
}

function waitForListening(daemon: SyncDaemon): Promise<void> {
  const server: http.Server = (daemon as any).httpServer;
  if (server.listening) return Promise.resolve();
  return new Promise((resolve) => server.once("listening", () => resolve()));
}

function postExec(
  port: number,
  body: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/exec",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            body: raw ? JSON.parse(raw) : null,
          });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

/** Stand in for the Studio plugin: echo back a result for whatever runScript arrives */
function connectFakeStudio(
  port: number,
  respond: (message: any) => unknown | null,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      const reply = respond(message);
      if (reply) ws.send(JSON.stringify(reply));
    });
  });
}

test("exec sends runScript to Studio and returns the result", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  let studio: WebSocket | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.projectRoot = tmp;
    config.port = 0;

    daemon = new SyncDaemon();
    await waitForListening(daemon);
    const port = daemonPort(daemon);

    let receivedSource: string | undefined;
    let receivedArgs: unknown;

    studio = await connectFakeStudio(port, (message) => {
      if (message.type !== "runScript") return null;
      receivedSource = message.source;
      receivedArgs = message.args;
      return {
        type: "runScriptResult",
        data: {
          id: message.id,
          success: true,
          results: ["ok", 42],
          logs: [{ level: "print", message: "hello from studio" }],
          duration: 0.01,
        },
      };
    });

    const response = await postExec(port, {
      source: "return 'ok', 42",
      chunkName: "test.luau",
      args: { map: "Lighthouse" },
    });

    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.body.success, true);
    assert.deepStrictEqual(response.body.results, ["ok", 42]);
    assert.deepStrictEqual(response.body.logs, [
      { level: "print", message: "hello from studio" },
    ]);
    assert.strictEqual(receivedSource, "return 'ok', 42");
    assert.deepStrictEqual(receivedArgs, { map: "Lighthouse" });
  } finally {
    studio?.close();
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("exec reports script failure without treating it as a transport error", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  let studio: WebSocket | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.projectRoot = tmp;
    config.port = 0;

    daemon = new SyncDaemon();
    await waitForListening(daemon);
    const port = daemonPort(daemon);

    studio = await connectFakeStudio(port, (message) => {
      if (message.type !== "runScript") return null;
      return {
        type: "runScriptResult",
        data: {
          id: message.id,
          success: false,
          error: "attempt to index nil value",
          logs: [],
          duration: 0.002,
        },
      };
    });

    const response = await postExec(port, { source: "error('boom')" });

    assert.strictEqual(response.status, 200, "transport succeeded");
    assert.strictEqual(response.body.success, false);
    assert.match(response.body.error, /attempt to index nil/);
  } finally {
    studio?.close();
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ExecCommand reaches Studio through a running daemon and maps exit codes", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  let studio: WebSocket | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.projectRoot = tmp;
    // ExecCommand dials config.port, so the daemon needs a known port
    config.port = await findFreePort();

    daemon = new SyncDaemon();
    await waitForListening(daemon);

    let lastArgs: unknown;
    studio = await connectFakeStudio(config.port, (message) => {
      if (message.type !== "runScript") return null;
      lastArgs = message.args;
      const shouldFail = message.source.includes("fail");
      return {
        type: "runScriptResult",
        data: {
          id: message.id,
          success: !shouldFail,
          results: shouldFail ? undefined : ["done"],
          error: shouldFail ? "deliberate failure" : undefined,
          logs: [{ level: "print", message: "ran" }],
          duration: 0.005,
        },
      };
    });

    const okCode = await new ExecCommand({
      code: "return 'done'",
      argsJson: '{"laps":3}',
      json: true,
    }).run();
    assert.strictEqual(okCode, 0, "successful script exits 0");
    assert.deepStrictEqual(lastArgs, { laps: 3 });

    const failCode = await new ExecCommand({ code: "fail()" }).run();
    assert.strictEqual(failCode, 1, "failing script exits 1");

    const badArgs = await new ExecCommand({
      code: "return 1",
      argsJson: "{not json",
    }).run();
    assert.strictEqual(badArgs, 2, "invalid input exits 2");

    const missingFile = await new ExecCommand({
      scriptPath: path.join(tmp, "does-not-exist.luau"),
    }).run();
    assert.strictEqual(missingFile, 2, "missing script file exits 2");
  } finally {
    studio?.close();
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("exec finds a daemon on a non-default port via the registry", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevProjectRoot = config.projectRoot;
  const prevCwd = process.cwd();
  let daemon: SyncDaemon | undefined;
  let studio: WebSocket | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.projectRoot = tmp;
    // The daemon runs on a port that is NOT the configured default, exactly
    // like `azul --port 6867` while config still says 8080.
    const daemonPort = await findFreePort();
    config.port = daemonPort;

    daemon = new SyncDaemon();
    await waitForListening(daemon);

    // Discovery is keyed on cwd, so stand in the served project
    process.chdir(tmp);

    // Now pretend the configured default is something else entirely
    config.port = 8080;

    const record = findDaemon(tmp);
    assert.ok(record, "daemon registered itself");
    assert.strictEqual(record!.port, daemonPort, "registry has the bound port");

    studio = await connectFakeStudio(daemonPort, (message) => {
      if (message.type !== "runScript") return null;
      return {
        type: "runScriptResult",
        data: {
          id: message.id,
          success: true,
          results: ["found it"],
          logs: [],
          duration: 0.001,
        },
      };
    });

    // No --port passed; this must still reach the daemon on daemonPort
    const exitCode = await new ExecCommand({
      code: "return 'found it'",
      json: true,
    }).run();

    assert.strictEqual(exitCode, 0, "exec reached the daemon on its real port");
  } finally {
    process.chdir(prevCwd);
    studio?.close();
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.projectRoot = prevProjectRoot;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("exec fails fast instead of waiting when no daemon is running", async () => {
  const prevPort = config.port;
  try {
    // Nothing is listening here and nothing is registered
    config.port = await findFreePort();

    const started = Date.now();
    const exitCode = await new ExecCommand({ code: "return 1" }).run();
    const elapsed = Date.now() - started;

    assert.strictEqual(exitCode, 2, "reports a transport failure");
    assert.ok(
      elapsed < 5000,
      `returned promptly instead of blocking (took ${elapsed}ms)`,
    );
  } finally {
    config.port = prevPort;
  }
});

test("daemon deregisters itself on shutdown", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevProjectRoot = config.projectRoot;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.projectRoot = tmp;
    config.port = 0;

    // Assert on this project's record specifically: findDaemon() falls back
    // to "the sole running daemon anywhere", which races with daemons started
    // by concurrently running test files.
    const hasOwnRecord = () =>
      readLiveDaemonRecords().some(
        (record) =>
          path.resolve(record.projectRoot).toLowerCase() ===
          path.resolve(tmp).toLowerCase(),
      );

    const daemon = new SyncDaemon();
    await waitForListening(daemon);
    assert.ok(hasOwnRecord(), "registered while running");
    assert.ok(findDaemon(tmp), "discoverable while running");

    await daemon.stop();
    assert.strictEqual(hasOwnRecord(), false, "record removed on shutdown");
  } finally {
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.projectRoot = prevProjectRoot;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("exec returns 503 when Studio is not connected", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.projectRoot = tmp;
    config.port = 0;

    daemon = new SyncDaemon();
    await waitForListening(daemon);
    const port = daemonPort(daemon);

    const response = await postExec(port, { source: "print('hi')" });

    assert.strictEqual(response.status, 503);
    assert.match(response.body.error, /not connected/i);

    const missingSource = await postExec(port, { chunkName: "x" });
    assert.strictEqual(missingSource.status, 400);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
