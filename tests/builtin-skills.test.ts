import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parseComputerBatch } from "../src/computer.js";
import { expandSkill, listSkills, searchSkills } from "../src/skills.js";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

test("builtin skills: listed when opted in, searchable, expandable, and overridden by user skills", () => {
  const home = tmpDir("nexon-builtin-home");
  const cwd = tmpDir("nexon-builtin-cwd");
  try {
    assert.equal(listSkills({ home, cwd }).some((s) => s.source === "builtin"), false, "default listSkills keeps disk-only behavior for existing callers");

    const withBuiltin = listSkills({ home, cwd, includeBuiltin: true });
    const names = withBuiltin.map((s) => s.name);
    for (const expected of ["ui-design", "svg-diagram", "gui-drawing", "verify-work", "simplify", "plugin-creator", "github", "nexon-guide", "skill-creator", "pptx", "docx", "xlsx", "pdf"]) {
      assert.ok(names.includes(expected), `missing builtin skill ${expected}`);
    }
    const ui = withBuiltin.find((s) => s.name === "ui-design");
    assert.equal(ui?.source, "builtin");
    assert.equal(ui?.path, "builtin://ui-design");

    const hit = searchSkills(withBuiltin, { name: "gui-drawing" });
    assert.equal(hit.length, 1);
    assert.match(hit[0].body, /stroke/);

    const expanded = expandSkill("ui-design", "build a dashboard", { home, cwd });
    assert.ok(expanded && expanded.includes("ui-design") && expanded.includes("build a dashboard"));

    // User skill with the same name must override the built-in copy.
    const overrideDir = path.join(home, "skills", "ui-design");
    fs.mkdirSync(overrideDir, { recursive: true });
    fs.writeFileSync(path.join(overrideDir, "SKILL.md"), "---\ndescription: Custom override\n---\nUSER_OVERRIDE_BODY\n", "utf8");
    const overridden = listSkills({ home, cwd, includeBuiltin: true }).find((s) => s.name === "ui-design");
    assert.equal(overridden?.source, "nexon");
    assert.match(overridden?.body ?? "", /USER_OVERRIDE_BODY/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("computer: parseComputerBatch validates stroke paths cleanly", () => {
  const ok = parseComputerBatch({
    actions: [{ kind: "stroke", points: [{ x: 10, y: 20 }, { x: 40, y: 55 }, { x: 80, y: 30 }] }],
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.batch.actions[0].kind, "stroke");
    assert.equal(ok.batch.actions[0].points?.length, 3);
    assert.equal(ok.batch.actions[0].x, 10);
    assert.equal(ok.batch.actions[0].y, 20);
  }

  const tooFew = parseComputerBatch({ actions: [{ kind: "stroke", points: [{ x: 10, y: 20 }] }] });
  assert.equal(tooFew.ok, false);

  const negative = parseComputerBatch({
    actions: [{ kind: "stroke", points: [{ x: 10, y: 20 }, { x: -5, y: 30 }] }],
  });
  assert.equal(negative.ok, false);
});

test("github builtin skill keeps the gh preflight and write-confirmation rules", () => {
  const github = listSkills({ home: tmpDir("nexon-github-home"), cwd: tmpDir("nexon-github-cwd"), includeBuiltin: true })
    .find((skill) => skill.name === "github");
  assert.ok(github, "github built-in skill exists");
  assert.match(github.body, /gh auth status/, "preflight checks the gh login");
  assert.match(github.body, /confirmation/, "write actions wait for confirmation");
  assert.match(github.body, /gh pr create/, "names the common PR command");
  const guide = listSkills({ home: tmpDir("nexon-guide-home"), cwd: tmpDir("nexon-guide-cwd"), includeBuiltin: true })
    .find((skill) => skill.name === "nexon-guide");
  assert.ok(guide && guide.body.includes("connector:"), "nexon-guide names the connector namespace");
  const writer = listSkills({ home: tmpDir("nexon-writer-home"), cwd: tmpDir("nexon-writer-cwd"), includeBuiltin: true })
    .find((skill) => skill.name === "skill-creator");
  assert.ok(writer && writer.body.includes("SKILL.md"), "skill-creator explains the SKILL.md shape");
});
