import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

import { SyncDaemon } from "../index.js";
import { config } from "../config.js";

function makeTempDir(prefix = "azul-conflict-test-") {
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
  requestPath: string,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: requestPath }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null });
      });
    });
    req.on("error", reject);
  });
}

interface ConfigSnapshot {
  syncDir: string;
  sourcemapPath: string;
  port: number;
  projectRoot: string;
  deleteOrphansOnConnect: boolean;
  snapshotConflictPolicy: "preserve" | "overwrite";
}

function captureConfig(): ConfigSnapshot {
  return {
    syncDir: config.syncDir,
    sourcemapPath: config.sourcemapPath,
    port: config.port,
    projectRoot: config.projectRoot,
    deleteOrphansOnConnect: config.deleteOrphansOnConnect,
    snapshotConflictPolicy: config.snapshotConflictPolicy,
  };
}

function restoreConfig(saved: ConfigSnapshot): void {
  Object.assign(config, saved);
}

function useTempProject(tmp: string): void {
  config.syncDir = tmp;
  config.sourcemapPath = path.join(tmp, "sourcemap.json");
  config.port = 0;
  config.projectRoot = tmp;
}

const SNAPSHOT_V1 = [
  {
    guid: "r1",
    className: "Folder",
    name: "ReplicatedStorage",
    path: ["ReplicatedStorage"],
  },
  {
    guid: "s1",
    className: "ModuleScript",
    name: "Stats",
    path: ["ReplicatedStorage", "Stats"],
    source: "return { version = 1 }",
  },
];

const SNAPSHOT_V2 = [
  SNAPSHOT_V1[0],
  { ...SNAPSHOT_V1[1], source: "return { version = 2 }" },
];

test("reconnect snapshot preserves disk edits made while the daemon was down", async () => {
  const tmp = makeTempDir();
  const saved = captureConfig();
  let daemon: SyncDaemon | undefined;
  try {
    useTempProject(tmp);
    config.snapshotConflictPolicy = "preserve";

    // Session 1: daemon writes the file from Studio, then shuts down
    daemon = new SyncDaemon();
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: SNAPSHOT_V1 });
    const filePath = path.join(tmp, "ReplicatedStorage", "Stats.luau");
    assert.strictEqual(fs.readFileSync(filePath, "utf8"), "return { version = 1 }");
    await daemon.stop();
    daemon = undefined;

    // While the daemon is down, the user finishes work on disk
    const diskEdit = "return { version = 1, finished = true }";
    fs.writeFileSync(filePath, diskEdit, "utf8");

    // Session 2: daemon restarts and Studio sends different content
    daemon = new SyncDaemon();
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: SNAPSHOT_V2 });

    // Disk was NOT overwritten
    assert.strictEqual(
      fs.readFileSync(filePath, "utf8"),
      diskEdit,
      "the disk edit survived the reconnect snapshot",
    );

    // Studio's version was quarantined, not lost
    const quarantinePath = path.join(
      tmp,
      ".azul",
      "conflicts",
      "ReplicatedStorage",
      "Stats.luau",
    );
    assert.ok(fs.existsSync(quarantinePath), "Studio's version was quarantined");
    assert.strictEqual(
      fs.readFileSync(quarantinePath, "utf8"),
      "return { version = 2 }",
    );

    // The conflict is observable, not just logged
    const conflicts = (daemon as any).syncState.getSnapshotConflicts();
    assert.strictEqual(conflicts.length, 1);
    assert.strictEqual(conflicts[0].resolution, "preserved-disk");
    assert.match(conflicts[0].filePath, /Stats\.luau$/);

    // /status reports it too
    await waitForListening(daemon);
    const status = await request(daemonPort(daemon), "/status");
    assert.strictEqual(status.status, 200);
    assert.strictEqual(status.body.sync.snapshotConflicts.length, 1);
  } finally {
    await daemon?.stop();
    restoreConfig(saved);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("overwrite policy still backs up the disk version before replacing it", async () => {
  const tmp = makeTempDir();
  const saved = captureConfig();
  let daemon: SyncDaemon | undefined;
  try {
    useTempProject(tmp);
    config.snapshotConflictPolicy = "overwrite";

    daemon = new SyncDaemon();
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: SNAPSHOT_V1 });
    const filePath = path.join(tmp, "ReplicatedStorage", "Stats.luau");
    await daemon.stop();
    daemon = undefined;

    const diskEdit = "return { finished = true }";
    fs.writeFileSync(filePath, diskEdit, "utf8");

    daemon = new SyncDaemon();
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: SNAPSHOT_V2 });

    // Studio won, as requested...
    assert.strictEqual(fs.readFileSync(filePath, "utf8"), "return { version = 2 }");

    // ...but the disk version is backed up, never silently destroyed
    const backupPath = path.join(
      tmp,
      ".azul",
      "conflicts",
      "ReplicatedStorage",
      "Stats.luau",
    );
    assert.strictEqual(fs.readFileSync(backupPath, "utf8"), diskEdit);

    const conflicts = (daemon as any).syncState.getSnapshotConflicts();
    assert.strictEqual(conflicts.length, 1);
    assert.strictEqual(conflicts[0].resolution, "overwrote-disk");
  } finally {
    await daemon?.stop();
    restoreConfig(saved);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("unchanged disk is overwritten without conflict on reconnect", async () => {
  const tmp = makeTempDir();
  const saved = captureConfig();
  let daemon: SyncDaemon | undefined;
  try {
    useTempProject(tmp);
    config.snapshotConflictPolicy = "preserve";

    daemon = new SyncDaemon();
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: SNAPSHOT_V1 });
    const filePath = path.join(tmp, "ReplicatedStorage", "Stats.luau");
    await daemon.stop();
    daemon = undefined;

    // No disk edit while down: Studio's newer content should just land
    daemon = new SyncDaemon();
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: SNAPSHOT_V2 });

    assert.strictEqual(fs.readFileSync(filePath, "utf8"), "return { version = 2 }");
    assert.strictEqual(
      (daemon as any).syncState.getSnapshotConflicts().length,
      0,
      "no conflict when disk was untouched",
    );
  } finally {
    await daemon?.stop();
    restoreConfig(saved);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("diff target resolution: exact beats stem, path fragments disambiguate", async () => {
  const tmp = makeTempDir();
  const saved = captureConfig();
  let daemon: SyncDaemon | undefined;
  try {
    useTempProject(tmp);

    daemon = new SyncDaemon();
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: [
        {
          guid: "r1",
          className: "Folder",
          name: "ServerScriptService",
          path: ["ServerScriptService"],
        },
        {
          guid: "fa",
          className: "Folder",
          name: "Repairs",
          path: ["ServerScriptService", "Repairs"],
        },
        {
          guid: "fb",
          className: "Folder",
          name: "Deliveries",
          path: ["ServerScriptService", "Deliveries"],
        },
        {
          guid: "v1",
          className: "ModuleScript",
          name: "Variant2",
          path: ["ServerScriptService", "Repairs", "Variant2"],
          source: "return 'repairs'",
        },
        {
          guid: "v2",
          className: "ModuleScript",
          name: "Variant2",
          path: ["ServerScriptService", "Deliveries", "Variant2"],
          source: "return 'deliveries'",
        },
      ],
    });
    await waitForListening(daemon);
    const port = daemonPort(daemon);

    // Bare name matching two scripts: explicit ambiguity with candidates
    const ambiguous = await request(port, "/diff?path=Variant2");
    assert.strictEqual(ambiguous.status, 404);
    assert.match(ambiguous.body.error, /ambiguous/);
    assert.strictEqual(ambiguous.body.candidates.length, 2);

    // A path fragment resolves it
    const fragment = await request(
      port,
      `/diff?path=${encodeURIComponent("Deliveries/Variant2")}`,
    );
    assert.strictEqual(fragment.status, 200);
    assert.match(fragment.body.filePath, /Deliveries/);

    // Unknown targets stay a clean 404
    const missing = await request(port, "/diff?path=NoSuchScript");
    assert.strictEqual(missing.status, 404);
    assert.match(missing.body.error, /No tracked file/);
  } finally {
    await daemon?.stop();
    restoreConfig(saved);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
