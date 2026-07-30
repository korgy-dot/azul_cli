import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  writeAgentDocs,
  AZUL_MD,
  CLAUDE_MD,
  AZUL_IMPORT_LINE,
} from "../fs/agentDocs.js";

function makeTempDir(prefix = "azul-docs-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const FACTS = {
  services: ["ReplicatedStorage", "ServerScriptService"],
  scriptCount: 12,
};

test("creates AZUL.md and a CLAUDE.md that imports it", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const result = writeAgentDocs(tmp, FACTS);

  assert.ok(result.azulMdChanged, "AZUL.md was created");
  assert.ok(result.claudeMdChanged, "CLAUDE.md was created");

  const azul = fs.readFileSync(path.join(tmp, AZUL_MD), "utf8");
  assert.match(azul, /azul exec/, "documents the exec command");
  assert.match(azul, /ReplicatedStorage/, "lists the synced services");
  assert.match(azul, /12/, "reports the script count");
  assert.match(azul, /Studio is the source of truth/);

  const claude = fs.readFileSync(path.join(tmp, CLAUDE_MD), "utf8");
  assert.ok(
    claude.includes(AZUL_IMPORT_LINE),
    "CLAUDE.md imports the generated reference",
  );
});

test("existing CLAUDE.md content is preserved, import is appended once", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const userContent = [
    "# My project",
    "",
    "Always run the linter before committing.",
    "Never touch src/legacy.",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(tmp, CLAUDE_MD), userContent, "utf8");

  writeAgentDocs(tmp, FACTS);

  const after = fs.readFileSync(path.join(tmp, CLAUDE_MD), "utf8");
  assert.ok(
    after.startsWith(userContent),
    "user's existing instructions are untouched at the top",
  );
  assert.match(after, /Always run the linter before committing\./);
  assert.match(after, /Never touch src\/legacy\./);
  assert.ok(after.includes(AZUL_IMPORT_LINE), "import was added");

  // A second sync must not append the import again
  const second = writeAgentDocs(tmp, FACTS);
  assert.strictEqual(second.claudeMdChanged, false, "second run is a no-op");

  const final = fs.readFileSync(path.join(tmp, CLAUDE_MD), "utf8");
  const occurrences = final.split(AZUL_IMPORT_LINE).length - 1;
  assert.strictEqual(occurrences, 1, "import appears exactly once");
});

test("notes outside the generated block in AZUL.md survive a refresh", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeAgentDocs(tmp, FACTS);

  const azulPath = path.join(tmp, AZUL_MD);
  const generated = fs.readFileSync(azulPath, "utf8");

  // User annotates above and below the generated block
  const annotated = `# Team notes\n\nAsk Dana before editing Workspace.\n\n${generated}\n## Appendix\n\nDeploy runbook lives in ops/.\n`;
  fs.writeFileSync(azulPath, annotated, "utf8");

  // Re-sync with different facts so the generated block genuinely changes
  const refreshed = writeAgentDocs(tmp, {
    services: ["Workspace"],
    scriptCount: 99,
  });
  assert.ok(refreshed.azulMdChanged, "block was refreshed");

  const after = fs.readFileSync(azulPath, "utf8");
  assert.match(after, /Ask Dana before editing Workspace\./, "preamble kept");
  assert.match(after, /Deploy runbook lives in ops\//, "appendix kept");
  assert.match(after, /99/, "generated block picked up the new script count");
  assert.ok(
    !after.includes("ServerScriptService"),
    "stale generated content was replaced, not duplicated",
  );

  const startMarkers = after.split("<!-- azul:generated:start -->").length - 1;
  assert.strictEqual(startMarkers, 1, "exactly one generated block remains");
});

test("re-running with unchanged facts does not rewrite files", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeAgentDocs(tmp, FACTS);
  const second = writeAgentDocs(tmp, FACTS);

  assert.strictEqual(second.azulMdChanged, false);
  assert.strictEqual(second.claudeMdChanged, false);
});
