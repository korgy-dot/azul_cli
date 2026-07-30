import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildRbxmx } from "../rbxmx.js";
import { SnapshotBuilder } from "../snapshot.js";
import { PluginCommand, findPluginSource, PLUGIN_FILE_NAME } from "../plugin.js";

function makeTempDir(prefix = "azul-plugin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("rbxmx nests children and tags script classes correctly", () => {
  const xml = buildRbxmx([
    { guid: "1", className: "Folder", name: "Root", path: ["Root"] },
    {
      guid: "2",
      className: "Script",
      name: "Main",
      path: ["Root", "Main"],
      source: "print('hi')",
    },
    {
      guid: "3",
      className: "ModuleScript",
      name: "Util",
      path: ["Root", "Util"],
      source: "return {}",
    },
    {
      guid: "4",
      className: "LocalScript",
      name: "Client",
      path: ["Root", "Nested", "Client"],
      source: "print('client')",
    },
    { guid: "5", className: "Folder", name: "Nested", path: ["Root", "Nested"] },
  ]);

  assert.match(xml, /^<roblox /m, "has a roblox root element");
  assert.match(xml, /<Item class="Script" referent="RBX\d+">/);
  assert.match(xml, /<Item class="ModuleScript" referent="RBX\d+">/);
  assert.match(xml, /<Item class="LocalScript" referent="RBX\d+">/);
  assert.match(xml, /<ProtectedString name="Source"><!\[CDATA\[print\('hi'\)\]\]><\/ProtectedString>/);

  // Folders carry no Source property
  const folderBlock = xml.slice(xml.indexOf('class="Folder"'));
  const firstItemEnd = folderBlock.indexOf("</Properties>");
  assert.ok(
    !folderBlock.slice(0, firstItemEnd).includes("ProtectedString"),
    "Folder has no Source",
  );

  // Client is nested inside Nested, which is nested inside Root
  const rootIndex = xml.indexOf('name="Name">Root<');
  const nestedIndex = xml.indexOf('name="Name">Nested<');
  const clientIndex = xml.indexOf('name="Name">Client<');
  assert.ok(
    rootIndex < nestedIndex && nestedIndex < clientIndex,
    "hierarchy is emitted in nesting order",
  );

  // Every opened Item is closed
  const opens = (xml.match(/<Item /g) ?? []).length;
  const closes = (xml.match(/<\/Item>/g) ?? []).length;
  assert.strictEqual(opens, closes, "balanced Item tags");
  assert.strictEqual(opens, 5, "one Item per instance");
});

test("rbxmx escapes names and survives ]]> inside source", () => {
  const xml = buildRbxmx([
    {
      guid: "1",
      className: "ModuleScript",
      name: 'Odd & <Name>"',
      path: ["Odd"],
      // A long-string close followed by '>' would otherwise end the CDATA early
      source: "local s = [[text]]>\nreturn s",
    },
  ]);

  assert.match(xml, /name="Name">Odd &amp; &lt;Name&gt;&quot;</);
  assert.ok(
    !xml.includes("[[text]]>\n"),
    "raw ]]> is not left inside the CDATA section",
  );
  assert.ok(
    xml.includes("]]]]><![CDATA[>"),
    "]]> was split across two CDATA blocks",
  );

  // Exactly one Source property, so the split did not create a stray element
  assert.strictEqual((xml.match(/<ProtectedString/g) ?? []).length, 1);
});

test("a script with a sibling directory becomes one instance with children", async () => {
  const tmp = makeTempDir();
  try {
    // Mirrors the Wally layout: Pkg.luau plus a Pkg/ folder of children
    fs.writeFileSync(path.join(tmp, "Pkg.luau"), "return 1", "utf8");
    fs.mkdirSync(path.join(tmp, "Pkg"));
    fs.writeFileSync(path.join(tmp, "Pkg", "Child.luau"), "return 2", "utf8");

    const instances = await new SnapshotBuilder({
      sourceDir: tmp,
      destPrefix: ["Root"],
    }).build();

    const pkgEntries = instances.filter(
      (instance) => instance.path.join("/") === "Root/Pkg",
    );
    assert.strictEqual(pkgEntries.length, 1, "Pkg is a single instance");
    assert.strictEqual(
      pkgEntries[0].className,
      "ModuleScript",
      "Pkg stayed a ModuleScript rather than becoming a Folder",
    );

    const child = instances.find(
      (instance) => instance.path.join("/") === "Root/Pkg/Child",
    );
    assert.ok(child, "child is parented under the script");

    const xml = buildRbxmx(instances);
    const pkgIndex = xml.indexOf('name="Name">Pkg<');
    const childIndex = xml.indexOf('name="Name">Child<');
    assert.ok(pkgIndex < childIndex, "child is emitted inside Pkg");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("plugin build writes a model Studio can parse", async () => {
  const tmp = makeTempDir();
  try {
    const outputPath = path.join(tmp, PLUGIN_FILE_NAME);

    const exitCode = await new PluginCommand({
      output: outputPath,
      buildOnly: true,
    }).run();

    assert.strictEqual(exitCode, 0, "build succeeded");
    assert.ok(fs.existsSync(outputPath), "model file was written");

    const xml = fs.readFileSync(outputPath, "utf8");
    assert.match(xml, /^<roblox /);
    assert.match(xml, /<\/roblox>\n$/);
    assert.match(
      xml,
      /name="Name">AzulCompanionPlugin</,
      "root instance is the plugin folder",
    );
    // AzulSync.server.luau must land as a Script so Studio runs it
    assert.match(xml, /<Item class="Script"/, "plugin entry point is a Script");
    assert.match(xml, /name="Name">AzulSync</);

    const opens = (xml.match(/<Item /g) ?? []).length;
    const closes = (xml.match(/<\/Item>/g) ?? []).length;
    assert.strictEqual(opens, closes, "balanced Item tags in the real plugin");
    assert.ok(opens > 50, `bundled the whole plugin tree (${opens} instances)`);

    // No temp file left behind next to the output
    const leftovers = fs
      .readdirSync(tmp)
      .filter((name) => name.includes(".tmp"));
    assert.deepStrictEqual(leftovers, [], "temp file was renamed away");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("plugin source is discoverable from the package layout", () => {
  const source = findPluginSource();
  assert.ok(source, "bundled plugin source was found");
  assert.ok(
    fs.existsSync(path.join(source!, "AzulSync.server.luau")),
    "found directory really is the plugin root",
  );
});

test("plugin build fails cleanly on a bad source path", async () => {
  const exitCode = await new PluginCommand({
    source: path.join(os.tmpdir(), "azul-does-not-exist-xyz"),
    buildOnly: true,
  }).run();

  assert.strictEqual(exitCode, 1, "missing source exits non-zero");
});
