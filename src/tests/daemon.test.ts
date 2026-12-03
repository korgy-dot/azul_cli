import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SyncDaemon } from "../index.js";
import { config } from "../config.js";
import { TreeManager } from "../fs/treeManager.js";

function makeTempDir(prefix = "azul-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("fullSnapshot writes scripts, generates sourcemap, and removes orphans", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevProjectRoot = config.projectRoot;
  const prevDeleteOrphansOnConnect = config.deleteOrphansOnConnect;
  let daemon: SyncDaemon | undefined;
  try {
    // Configure daemon to use our temp dir and an ephemeral port
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    // Keep generated agent docs inside the temp project, never the repo
    config.projectRoot = tmp;
    config.deleteOrphansOnConnect = true;

    // A file Azul never wrote: cleanup must NOT delete it (it may be the only
    // copy of someone's work), only report it.
    const orphanDir = path.join(tmp, "extra");
    fs.mkdirSync(orphanDir, { recursive: true });
    const orphanPath = path.join(orphanDir, "orphan.luau");
    fs.writeFileSync(orphanPath, "print('i am orphan')", "utf8");
    assert.ok(fs.existsSync(orphanPath), "orphan created");

    daemon = new SyncDaemon();

    const instances = [
      {
        guid: "r1",
        className: "Folder",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
      {
        guid: "m1",
        className: "Folder",
        name: "Modules",
        path: ["ReplicatedStorage", "Modules"],
      },
      {
        guid: "s1",
        className: "ModuleScript",
        name: "Foo",
        path: ["ReplicatedStorage", "Modules", "Foo"],
        source: "print('hello')",
      },
    ];

    // Send full snapshot
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: instances,
    });

    const expectedFile = path.join(
      tmp,
      "ReplicatedStorage",
      "Modules",
      "Foo.luau",
    );
    assert.ok(fs.existsSync(expectedFile), "script file was written");

    assert.ok(fs.existsSync(config.sourcemapPath), "sourcemap was generated");
    const sourcemap = JSON.parse(fs.readFileSync(config.sourcemapPath, "utf8"));
    assert.strictEqual(sourcemap.name, "Game");

    // A file Azul never wrote is preserved, not deleted
    assert.strictEqual(
      fs.existsSync(orphanPath),
      true,
      "unknown file was preserved by orphan cleanup",
    );

    // A file Azul DID write, missing from the next snapshot, is a true orphan
    // (its content is in Studio's history) and is removed.
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: instances.filter((instance) => instance.guid !== "s1"),
    });
    assert.strictEqual(
      fs.existsSync(expectedFile),
      false,
      "azul-written file absent from the new snapshot was removed",
    );
    assert.strictEqual(
      fs.existsSync(orphanPath),
      true,
      "unknown file still preserved after second snapshot",
    );

    // Syncing a session should leave agent docs describing the project
    const azulDoc = path.join(tmp, "AZUL.md");
    const claudeDoc = path.join(tmp, "CLAUDE.md");
    assert.ok(fs.existsSync(azulDoc), "AZUL.md generated on sync");
    assert.ok(fs.existsSync(claudeDoc), "CLAUDE.md generated on sync");

    const azulContents = fs.readFileSync(azulDoc, "utf8");
    assert.match(azulContents, /azul exec/, "docs explain how to run code");
    assert.match(
      azulContents,
      /ReplicatedStorage/,
      "docs list the synced service",
    );
    assert.ok(
      fs.readFileSync(claudeDoc, "utf8").includes("@AZUL.md"),
      "CLAUDE.md imports the generated reference",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.projectRoot = prevProjectRoot;
    config.deleteOrphansOnConnect = prevDeleteOrphansOnConnect;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("instance names cannot escape the sync directory", async () => {
  const tmp = makeTempDir();
  const outsideDir = makeTempDir("azul-outside-");
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevProjectRoot = config.projectRoot;
  const prevDeleteOrphans = config.deleteOrphansOnConnect;
  let daemon: SyncDaemon | undefined;
  try {
    // Sync dir is a child of tmp so ".." segments have somewhere to escape to
    config.syncDir = path.join(tmp, "sync");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    // Keep generated agent docs inside the temp project, never the repo
    config.projectRoot = tmp;
    config.deleteOrphansOnConnect = false;

    daemon = new SyncDaemon();

    // A place whose instance names are traversal sequences and separators
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: [
        {
          guid: "t1",
          className: "Folder",
          name: "..",
          path: [".."],
        },
        {
          guid: "t2",
          className: "ModuleScript",
          name: "pwned",
          path: ["..", "..", "pwned"],
          source: "print('escaped')",
        },
        {
          guid: "t3",
          className: "ModuleScript",
          name: "a/b\\c",
          path: ["a/b\\c"],
          source: "print('separators')",
        },
      ],
    });

    // Nothing may be written above the sync directory
    assert.strictEqual(
      fs.existsSync(path.join(tmp, "pwned.luau")),
      false,
      "traversal did not write into the sync dir's parent",
    );
    assert.strictEqual(
      fs.existsSync(path.join(path.dirname(tmp), "pwned.luau")),
      false,
      "traversal did not write two levels up",
    );

    // Everything that was written stays under syncDir
    const written: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else written.push(full);
      }
    };
    walk(config.syncDir);

    assert.ok(written.length > 0, "some files were still written");
    for (const file of written) {
      const relative = path.relative(config.syncDir, file);
      assert.ok(
        !relative.startsWith("..") && !path.isAbsolute(relative),
        `${file} stayed inside the sync directory`,
      );
    }

    // Separators in a name collapse instead of creating nested directories
    assert.strictEqual(
      fs.existsSync(path.join(config.syncDir, "a")),
      false,
      "slash in an instance name did not create a subdirectory",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.projectRoot = prevProjectRoot;
    config.deleteOrphansOnConnect = prevDeleteOrphans;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("scriptChanged creates file when node missing", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevProjectRoot = config.projectRoot;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    // Keep generated agent docs inside the temp project, never the repo
    config.projectRoot = tmp;

    daemon = new SyncDaemon();

    const msg = {
      type: "scriptChanged",
      data: {
        guid: "new1",
        path: ["ReplicatedStorage", "Modules", "Bar"],
        className: "ModuleScript",
        source: "print('bar')",
      },
    } as any;

    (daemon as any).handleStudioMessage(msg);

    const expected = path.join(tmp, "ReplicatedStorage", "Modules", "Bar.luau");
    assert.ok(fs.existsSync(expected), "scriptChanged created file");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.projectRoot = prevProjectRoot;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("deleted removes files and updates sourcemap", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevProjectRoot = config.projectRoot;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    // Keep generated agent docs inside the temp project, never the repo
    config.projectRoot = tmp;

    daemon = new SyncDaemon();

    // Create snapshot with one script
    const instances = [
      {
        guid: "r1",
        className: "Folder",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
      {
        guid: "m1",
        className: "Folder",
        name: "Modules",
        path: ["ReplicatedStorage", "Modules"],
      },
      {
        guid: "sdel",
        className: "ModuleScript",
        name: "ToDelete",
        path: ["ReplicatedStorage", "Modules", "ToDelete"],
        source: "print('bye')",
      },
    ];

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: instances,
    });
    const filePath = path.join(
      tmp,
      "ReplicatedStorage",
      "Modules",
      "ToDelete.luau",
    );
    assert.ok(fs.existsSync(filePath), "initial file exists");
    assert.ok(fs.existsSync(config.sourcemapPath), "sourcemap exists");

    // Send delete
    (daemon as any).handleStudioMessage({
      type: "deleted",
      data: { guid: "sdel" },
    });

    // File should be removed
    assert.strictEqual(fs.existsSync(filePath), false, "file was deleted");

    // Sourcemap writes are coalesced; force the pending write out before reading
    (daemon as any).sourcemapGenerator.flush();

    // Sourcemap should also be pruned for the deleted node/path
    const sourcemapRaw = fs.readFileSync(config.sourcemapPath, "utf8");
    const sourcemap = JSON.parse(sourcemapRaw);
    assert.notStrictEqual(sourcemapRaw.includes('"guid": "sdel"'), true);
    assert.notStrictEqual(sourcemapRaw.includes('"name": "ToDelete"'), true);
    const hasDeletedPath = (node: any, pathSegments: string[]): boolean => {
      if (!node || !Array.isArray(node.children)) return false;
      for (const child of node.children) {
        if (child.name === pathSegments[0]) {
          if (pathSegments.length === 1) return true;
          if (hasDeletedPath(child, pathSegments.slice(1))) return true;
        }
        if (hasDeletedPath(child, pathSegments)) return true;
      }
      return false;
    };
    assert.strictEqual(
      hasDeletedPath(sourcemap, ["ReplicatedStorage", "Modules", "ToDelete"]),
      false,
      "deleted path removed from sourcemap",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.projectRoot = prevProjectRoot;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("out-of-order and stale-parent updates never corrupt the tree", () => {
  const tree = new TreeManager();
  const inst = (guid: string, treePath: string[], parentGuid: string) => ({
    guid,
    className: "Folder" as const,
    name: treePath[treePath.length - 1],
    path: treePath,
    parentGuid,
  });

  tree.applyFullSnapshot([
    inst("svc", ["ReplicatedStorage"], "root"),
    inst("orig", ["ReplicatedStorage", "Model"], "svc"),
    inst("origChild", ["ReplicatedStorage", "Model", "Child"], "orig"),
  ]);

  // Duplicated model: the copy's child arrives before the copy itself. It
  // must wait for its real parent, not attach to the same-named original.
  tree.updateInstance(inst("copyChild", ["ReplicatedStorage", "Model", "Child"], "copy"));
  assert.equal(tree.getNode("copyChild")!.parent, undefined);
  tree.updateInstance(inst("copy", ["ReplicatedStorage", "Model"], "svc"));
  assert.equal(tree.getNode("copyChild")!.parent?.guid, "copy");
  assert.equal(tree.getNode("orig")!.children.size, 1);

  // Stale link: the daemon still thinks origChild is under orig when orig is
  // moved beneath it. Before the fix this closed a cycle and hung the daemon.
  tree.updateInstance(
    inst("orig", ["ReplicatedStorage", "Model", "Child", "Model"], "origChild"),
  );
  assert.equal(tree.getNode("orig")!.parent?.guid, "origChild");
  assert.equal(tree.getNode("origChild")!.parent, undefined);
  assert.deepEqual(tree.getDescendantScripts("orig"), []);
});
