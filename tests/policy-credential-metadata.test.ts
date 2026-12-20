import assert from "node:assert/strict";
import { test } from "node:test";

import { decide } from "../src/policy.js";

/**
 * Credential files may not be read, but checking their metadata is not reading
 * them. `stat`, `ls`, `test -w` and a name-only `find` were refused as credential
 * reads, which turned ordinary diagnostics into retry loops.
 */
test("metadata-only commands on credential files are not credential reads", () => {
  const cwd = "C:/work";
  const metadata = [
    "stat apps/api/.env",
    "ls -la apps/api/.env",
    "test -w apps/api/.env",
    "find . -maxdepth 4 -name '.env'",
    "find . -type f \\( -name '.env' -o -name '.env.*' \\)",
  ];
  for (const command of metadata) {
    const verdict = decide(command, "plan", cwd);
    assert.notEqual(verdict.reason, "credential", `${command}: metadata is not a credential read`);
    assert.equal(verdict.action, "allow", `${command}: a read-only command inside the folder`);
  }
});

test("commands that can read or reach credential content stay refused", () => {
  const cwd = "C:/work";
  const denied = [
    "cat .env",
    "grep -n secret .env",
    "awk -F= '{print $1}' .env",
    "find . -name '.env' -exec cat {} \\;",
    "ls $(cat .env)",
    "ls .env && cat .env",
    "head -5 apps/api/.env",
  ];
  for (const command of denied) {
    assert.deepEqual(decide(command, "plan", cwd), { action: "deny", reason: "credential" }, command);
    assert.deepEqual(decide(command, "confirm", cwd), { action: "deny", reason: "credential" }, command);
    assert.deepEqual(decide(command, "full", cwd), { action: "deny", reason: "credential" }, command);
  }
});
