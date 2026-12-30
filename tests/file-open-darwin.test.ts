import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  macCandidateId,
} from "../src/file-open-darwin.mjs";
import { buildSystemOpenSpec } from "../src/server.js";
import { isExecutableFilePath, isMacAppBundlePath, filterCandidatesForPurpose } from "../src/file-apps.js";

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

test("Darwin JXA scripts return their JSON result so osascript prints it", () => {
  const runner = fs.readFileSync("src/file-open-darwin.mjs", "utf8");
  // LIST_SCRIPT and CHOOSE_SCRIPT both need an explicit `return` from run(argv); without it
  // osascript prints nothing and the host parses an empty result.
  const returns = runner.match(/return JSON\.stringify\(/g) ?? [];
  assert.ok(returns.length >= 3, "list result plus both chooser branches return JSON");
  assert.match(runner, /return JSON\.stringify\(\{ apps, defaultPath: defPath \|\| "" \}\);/);
  assert.match(runner, /return JSON\.stringify\(\{ ok: true, appPath: ObjC\.unwrap\(url\.path\) \}\);/);
  assert.match(runner, /return JSON\.stringify\(\{ ok: false, cancelled: true \}\);/);
  // Empty output is an error, not an empty list or a silent cancel.
  assert.match(runner, /macOS application enumeration returned no output/);
  assert.match(runner, /macOS application chooser returned no output/);
});

test("macOS app bundles are recognized separately from regular directories", () => {
  assert.equal(isMacAppBundlePath("/Applications/Tool.app", "darwin"), true);
  assert.equal(isMacAppBundlePath("/Applications/TOOL.APP", "darwin"), true);
  assert.equal(isMacAppBundlePath("/Applications/Notes", "darwin"), false);
  assert.equal(isMacAppBundlePath("C:\\Tool.app", "win32"), false);
});

test("buildSystemOpenSpec reveals a macOS .app bundle with -R instead of launching it", () => {
  assert.deepEqual(
    buildSystemOpenSpec("darwin", "reveal", "/Applications/Tool.app", true),
    { command: "open", args: ["-R", "/Applications/Tool.app"], windowsVerbatimArguments: false, windowsHide: false },
  );
  assert.deepEqual(
    buildSystemOpenSpec("darwin", "open", "/Applications/Tool.app", true),
    { command: "open", args: ["/Applications/Tool.app"], windowsVerbatimArguments: false, windowsHide: false },
  );
});
