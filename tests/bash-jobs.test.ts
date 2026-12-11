import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBash, filterEnv, truncateMiddle } from "../src/bash.js";

function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-bash-")); }

test("runBash: nohup background job survives after the command returns", async () => {
  const dir = tmp();
  const flag = path.join(dir, "done.flag");
  const log = path.join(dir, "bg.log");
  // Start a detached background writer; the harness must NOT kill the group
  // when the launching bash exits (the tool advertises this pattern).
  const r = await runBash(
    `nohup bash -c 'sleep 1; echo alive > "${flag}"' > "${log}" 2>&1 & echo started`,
    dir, 10, filterEnv(process.env, { inherit: "core" }),
  );
  assert.equal(r.exitCode, 0);
  assert.match(r.output, /started/);
  assert.equal(r.timedOut, false);
  // The background job must still be running after runBash resolved.
  await new Promise((res) => setTimeout(res, 1600));
  assert.ok(fs.existsSync(flag), "background job completed after runBash returned");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("runBash: a timed-out command is killed and reported", async () => {
  const dir = tmp();
  const r = await runBash("sleep 30", dir, 1, filterEnv(process.env, { inherit: "core" }));
  assert.equal(r.timedOut, true);
  assert.ok(r.durationMs < 5000);
  // The headless conhost Windows gave the stopped command can hold the folder for a moment.
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 });
});

test("filterEnv: inherit=core drops key-like vars but keeps PATH", () => {
  const e = filterEnv({ PATH: "/bin", MY_API_KEY: "secret", HOME: "/h" }, {
    inherit: "core", ignoreDefaultExcludes: false,
  });
  assert.equal(e.PATH, "/bin");
  assert.equal(e.HOME, "/h");
  assert.equal(e.MY_API_KEY, undefined);
});

test("filterEnv: drops password/credential/auth/cookie vars too", () => {
  const e = filterEnv({
    DB_PASSWORD: "p", AWS_SECRET_ACCESS_KEY: "s", AUTH_TOKEN: "t",
    SESSION_COOKIE: "c", PRIVATE_KEY: "k", CLIENT_CREDENTIALS: "x",
    KEEP_ME: "ok",
  }, { inherit: "all", ignoreDefaultExcludes: false });
  for (const k of ["DB_PASSWORD", "AWS_SECRET_ACCESS_KEY", "AUTH_TOKEN", "SESSION_COOKIE", "PRIVATE_KEY", "CLIENT_CREDENTIALS"]) {
    assert.equal(e[k], undefined, `${k} must be filtered`);
  }
  assert.equal(e.KEEP_ME, "ok");
});

test("filterEnv: keep is exact, yields to includeOnly, invents nothing, and set wins", () => {
  const base = { MY_KEY: "kept", MY_KEY_2: "glob-only", OTHER: "o", HOME: "/h" };

  const exact = filterEnv(base, { inherit: "all", ignoreDefaultExcludes: false, keep: ["MY_KEY"] });
  assert.equal(exact.MY_KEY, "kept", "the exact name is put back");
  assert.equal(exact.MY_KEY_2, undefined, "keep is not a glob");

  const overriding = filterEnv(base, { inherit: "all", exclude: ["MY_KEY"], keep: ["MY_KEY"] });
  assert.equal(overriding.MY_KEY, "kept", "keep overrides the caller's explicit exclude");

  const narrowed = filterEnv(base, {
    inherit: "all", ignoreDefaultExcludes: false, keep: ["MY_KEY"], includeOnly: ["OTHER"],
  });
  assert.equal(narrowed.MY_KEY, undefined, "includeOnly still has the last word");
  assert.equal(narrowed.OTHER, "o");

  const absent = filterEnv({ HOME: "/h" }, { inherit: "all", keep: ["ABSENT"] });
  assert.ok(!("ABSENT" in absent), "a name the base does not carry is not invented");

  const overridden = filterEnv(base, {
    inherit: "all", ignoreDefaultExcludes: false, keep: ["MY_KEY"], set: { MY_KEY: "set" },
  });
  assert.equal(overridden.MY_KEY, "set", "set is applied after keep");
});

test("truncateMiddle: result respects the hard length limit", () => {
  const text = "x".repeat(1000);
  const r = truncateMiddle(text, 200, "/tmp/full.txt");
  assert.equal(r.truncated, true);
  assert.ok(r.text.length <= 200, `result length ${r.text.length} should be <= 200`);
  assert.match(r.text, /full output: \/tmp\/full\.txt/);
  assert.match(r.text, /grep that file first, then read the range you need/);
});
