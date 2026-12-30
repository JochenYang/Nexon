import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  macCandidateId,
} from "../src/file-open-darwin.mjs";
import { isExecutableFilePath, filterCandidatesForPurpose } from "../src/file-apps.js";

test("macOS candidate id is a stable SHA-256 digest of the bundle path", () => {
  const a = macCandidateId("/Applications/Preview.app");
  const b = macCandidateId("/Applications/Preview.app");
  const c = macCandidateId("/Applications/Safari.app");
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, c);
});

test("macOS executable-like extensions (app bundles, scripts, packages) are gated while documents are not", () => {
  for (const name of ["Tool.app", "run.command", "script.scpt", "Setup.pkg", "auto.workflow"]) {
    assert.equal(isExecutableFilePath(name, "darwin"), true, name);
  }
  for (const name of ["photo.png", "notes.md", "code.ts"]) {
    assert.equal(isExecutableFilePath(name, "darwin"), false, name);
  }
});

test("Darwin runner and copy script are wired into the build and use argv arrays without shell strings", () => {
  const runner = fs.readFileSync("src/file-open-darwin.mjs", "utf8");
  assert.match(runner, /execFileAsync\("open", \["-a", found\.appPath, filePath\]/);
  assert.doesNotMatch(runner, /exec\(|execSync\(|spawnSync\([^\n]*shell:\s*true/);
  const copyScript = fs.readFileSync("scripts/copy-computer-helper.mjs", "utf8");
  assert.match(copyScript, /file-open-darwin\.mjs/);
});
