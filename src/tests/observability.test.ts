import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { WebSocket } from "ws";

import { SyncDaemon } from "../index.js";
import { config } from "../config.js";

function makeTempDir(prefix = "azul-obs-test-") {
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

/** Fake Studio plugin: answers protocol messages like the real one would */
function connectFakeStudio(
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

function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  interval = 25,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error("Timed out waiting for condition"));
      }
    }, interval);
  });
}

const SNAPSHOT = [
  {
    guid: "svc-rs",
    className: "ReplicatedStorage",
    name: "ReplicatedStorage",
    path: ["ReplicatedStorage"],
    parentGuid: "root",
  },
  {
    guid: "script-1",
    className: "ModuleScript",
    name: "Stats",
    path: ["ReplicatedStorage", "Stats"],
    parentGuid: "svc-rs",
    source: "return 1",
  },
];

interface Env {
  tmp: string;
  daemon: SyncDaemon;
  port: number;
  restore: () => void;
}

async function startDaemon(): Promise<Env> {
  const tmp = makeTempDir();
  const prev = {
    syncDir: config.syncDir,
    sourcemapPath: config.sourcemapPath,
    projectRoot: config.projectRoot,
    port: config.port,
    generateAgentDocs: config.generateAgentDocs,
  };
  config.syncDir = tmp;
  config.sourcemapPath = path.join(tmp, "sourcemap.json");
  config.projectRoot = tmp;
  config.port = 0;
  config.generateAgentDocs = false;

  const daemon = new SyncDaemon();
  await waitForListening(daemon);

  return {
    tmp,
    daemon,
    port: daemonPort(daemon),
    restore: () => {
      config.syncDir = prev.syncDir;
      config.sourcemapPath = prev.sourcemapPath;
      config.projectRoot = prev.projectRoot;
      config.port = prev.port;
      config.generateAgentDocs = prev.generateAgentDocs;
    },
  };
}

test("status reports pending patch, then synced after the ack", async () => {
  const env = await startDaemon();
  let studio: WebSocket | undefined;
  try {
    const ack: { fn?: () => void } = {};

    studio = await connectFakeStudio(env.port, (message, send) => {
      if (message.type === "requestSnapshot") {
        send({ type: "fullSnapshot", data: SNAPSHOT });
      }
      if (message.type === "patchScript") {
        // Hold the ack so the pending state is observable
        ack.fn = () =>
          send({
            type: "patchApplied",
            data: { guid: message.guid, ok: true },
          });
      }
      if (message.type === "statusRequest") {
        send({
          type: "statusReport",
          data: { id: message.id, drafts: [], pendingOutbound: 0 },
        });
      }
    });
    studio.send(JSON.stringify({ type: "handshakeStudio" }));

    const scriptFile = path.join(env.tmp, "ReplicatedStorage", "Stats.luau");
    await waitFor(() => fs.existsSync(scriptFile));

    // Bypass watcher debounce for determinism: this is the same entry point
    fs.writeFileSync(scriptFile, "return 2", "utf8");
    (env.daemon as any).handleFileChange(scriptFile, "return 2");

    const pendingStatus = await request(env.port, "GET", "/status");
    assert.strictEqual(pendingStatus.status, 200);
    assert.strictEqual(pendingStatus.body.connected, true);
    assert.strictEqual(pendingStatus.body.sync.pendingPatches.length, 1);
    assert.match(
      pendingStatus.body.sync.pendingPatches[0].filePath,
      /Stats\.luau/,
    );

    assert.ok(ack.fn, "patchScript reached the fake studio");
    ack.fn();

    await waitFor(() => {
      return (env.daemon as any).pendingPatchAcks.size === 0;
    });

    const syncedStatus = await request(env.port, "GET", "/status");
    assert.strictEqual(syncedStatus.body.sync.pendingPatches.length, 0);
    assert.strictEqual(syncedStatus.body.sync.failedPatches.length, 0);
    assert.ok(
      syncedStatus.body.sync.lastDiskToStudio,
      "disk->Studio timestamp recorded after ack",
    );
    assert.match(syncedStatus.body.sync.lastDiskToStudio.filePath, /Stats\.luau/);
  } finally {
    studio?.close();
    await env.daemon.stop();
    env.restore();
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
});

test("a rejected patch shows up as failed in /status", async () => {
  const env = await startDaemon();
  let studio: WebSocket | undefined;
  try {
    studio = await connectFakeStudio(env.port, (message, send) => {
      if (message.type === "requestSnapshot") {
        send({ type: "fullSnapshot", data: SNAPSHOT });
      }
      if (message.type === "patchScript") {
        send({
          type: "patchApplied",
          data: { guid: message.guid, ok: false, error: "UpdateSourceAsync failed" },
        });
      }
    });
    studio.send(JSON.stringify({ type: "handshakeStudio" }));

    const scriptFile = path.join(env.tmp, "ReplicatedStorage", "Stats.luau");
    await waitFor(() => fs.existsSync(scriptFile));

    (env.daemon as any).handleFileChange(scriptFile, "return 3");
    await waitFor(() => (env.daemon as any).pendingPatchAcks.size === 0);

    const status = await request(env.port, "GET", "/status");
    assert.strictEqual(status.body.sync.failedPatches.length, 1);
    assert.match(status.body.sync.failedPatches[0].error, /UpdateSourceAsync/);
  } finally {
    studio?.close();
    await env.daemon.stop();
    env.restore();
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
});

test("status surfaces drafts reported by the plugin", async () => {
  const env = await startDaemon();
  let studio: WebSocket | undefined;
  try {
    studio = await connectFakeStudio(env.port, (message, send) => {
      if (message.type === "statusRequest") {
        send({
          type: "statusReport",
          data: {
            id: message.id,
            drafts: ["ServerScriptService.StatsSystem"],
            pendingOutbound: 2,
          },
        });
      }
    });
    studio.send(JSON.stringify({ type: "handshakeStudio" }));

    const status = await request(env.port, "GET", "/status");
    assert.deepStrictEqual(status.body.studio, {
      drafts: ["ServerScriptService.StatsSystem"],
      pendingOutbound: 2,
    });
  } finally {
    studio?.close();
    await env.daemon.stop();
    env.restore();
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
});

test("flush completes when the plugin confirms and nothing is pending", async () => {
  const env = await startDaemon();
  let studio: WebSocket | undefined;
  try {
    studio = await connectFakeStudio(env.port, (message, send) => {
      if (message.type === "flushRequest") {
        send({ type: "flushComplete", data: { id: message.id } });
      }
    });
    studio.send(JSON.stringify({ type: "handshakeStudio" }));

    const response = await request(env.port, "POST", "/flush", { timeoutMs: 3000 });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.body.ok, true);
    assert.strictEqual(response.body.studioFlushed, true);
    assert.strictEqual(response.body.pendingPatches, 0);
  } finally {
    studio?.close();
    await env.daemon.stop();
    env.restore();
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
});

test("flush reports failure when Studio is not connected", async () => {
  const env = await startDaemon();
  try {
    const response = await request(env.port, "POST", "/flush", { timeoutMs: 500 });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.body.ok, false);
    assert.match(response.body.error, /not connected/i);
  } finally {
    await env.daemon.stop();
    env.restore();
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
});

test("diff returns disk and Studio sources, including draft detection", async () => {
  const env = await startDaemon();
  let studio: WebSocket | undefined;
  try {
    studio = await connectFakeStudio(env.port, (message, send) => {
      if (message.type === "requestSnapshot") {
        send({ type: "fullSnapshot", data: SNAPSHOT });
      }
      if (message.type === "readSource") {
        send({
          type: "sourceReport",
          data: {
            id: message.id,
            guid: message.guid,
            ok: true,
            editorSource: "return 1",
            committedSource: "return 0",
            hasDraft: true,
          },
        });
      }
    });
    studio.send(JSON.stringify({ type: "handshakeStudio" }));

    const scriptFile = path.join(env.tmp, "ReplicatedStorage", "Stats.luau");
    await waitFor(() => fs.existsSync(scriptFile));

    // Bare-name resolution: "Stats" should find ReplicatedStorage/Stats.luau
    const response = await request(
      env.port,
      "GET",
      `/diff?path=${encodeURIComponent("Stats")}`,
    );
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.body.diskSource, "return 1");
    assert.strictEqual(response.body.studio.editorSource, "return 1");
    assert.strictEqual(response.body.studio.committedSource, "return 0");
    assert.strictEqual(response.body.studio.hasDraft, true);

    const missing = await request(env.port, "GET", "/diff?path=Nope");
    assert.strictEqual(missing.status, 404);
  } finally {
    studio?.close();
    await env.daemon.stop();
    env.restore();
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
});

test("new creates the instance and resolves once its file lands on disk", async () => {
  const env = await startDaemon();
  let studio: WebSocket | undefined;
  try {
    studio = await connectFakeStudio(env.port, (message, send) => {
      if (message.type === "requestSnapshot") {
        send({ type: "fullSnapshot", data: SNAPSHOT });
      }
      if (message.type === "createInstance") {
        // Mirror the real plugin: instance update first, then the result
        send({
          type: "instanceUpdated",
          data: {
            guid: "new-script",
            className: message.className,
            name: message.path[message.path.length - 1],
            path: message.path,
            parentGuid: "svc-rs",
            source: "",
          },
        });
        send({
          type: "createInstanceResult",
          data: { id: message.id, ok: true, guid: "new-script" },
        });
      }
    });
    studio.send(JSON.stringify({ type: "handshakeStudio" }));

    const scriptFile = path.join(env.tmp, "ReplicatedStorage", "Stats.luau");
    await waitFor(() => fs.existsSync(scriptFile));

    const response = await request(env.port, "POST", "/new", {
      path: ["ReplicatedStorage", "Inventory"],
      className: "ModuleScript",
    });

    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.body.ok, true);
    assert.match(response.body.filePath, /Inventory\.luau/);
    assert.ok(
      fs.existsSync(path.join(env.tmp, "ReplicatedStorage", "Inventory.luau")),
      "the new script's file exists on disk",
    );
  } finally {
    studio?.close();
    await env.daemon.stop();
    env.restore();
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
});

test("new returns 503 without Studio and rejects a bad path", async () => {
  const env = await startDaemon();
  try {
    const noStudio = await request(env.port, "POST", "/new", {
      path: ["ReplicatedStorage", "Foo"],
      className: "ModuleScript",
    });
    assert.strictEqual(noStudio.status, 503);

    const badPath = await request(env.port, "POST", "/new", {
      path: ["JustOneSegment"],
      className: "ModuleScript",
    });
    assert.strictEqual(badPath.status, 400);
  } finally {
    await env.daemon.stop();
    env.restore();
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
});

test("snapshotChunk slices are reassembled into one snapshot", async () => {
  const env = await startDaemon();
  let studio: WebSocket | undefined;
  try {
    studio = await connectFakeStudio(env.port, (message, send) => {
      if (message.type === "requestSnapshot") {
        assert.equal(message.chunked, true, "daemon advertises chunk support");
        send({ type: "snapshotChunk", data: SNAPSHOT.slice(0, 1), final: false });
        send({ type: "snapshotChunk", data: SNAPSHOT.slice(1), final: true });
      }
    });
    studio.send(JSON.stringify({ type: "handshakeStudio" }));

    await waitFor(
      () => (env.daemon as any).tree.getAllNodes().size >= SNAPSHOT.length,
    );
    for (const instance of SNAPSHOT) {
      assert.ok((env.daemon as any).tree.getNode(instance.guid), instance.guid);
    }
  } finally {
    studio?.close();
    await env.daemon.stop();
    env.restore();
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
});
