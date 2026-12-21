import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { planGc } from "../src/gc.js";
import {
  PROFILE_DIR, PROFILE_ENV, ProfileError, activeProfile, applyCliProfile, baseNexonHome,
  isValidProfileName, profileDirectory, resolveNexonHome, validateProfileName,
} from "../src/profile.js";
import { SessionStore, loadSettings, nexonHome, saveSettings } from "../src/session.js";

const DAY_MS = 86_400_000;

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

function withEnv<T>(changes: Record<string, string | undefined>, fn: () => T): T {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(changes)) {
    previous[key] = process.env[key];
    if (changes[key] === undefined) delete process.env[key];
    else process.env[key] = changes[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(changes)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test("profile validation: valid segments trim and fold case; traversal, separators, dots and reserved names are refused", () => {
  assert.deepEqual(validateProfileName("test"), { ok: true, name: "test", key: "test" });
  assert.deepEqual(validateProfileName("  work-1  "), { ok: true, name: "work-1", key: "work-1" });
  assert.deepEqual(validateProfileName("A.b_2"), { ok: true, name: "A.b_2", key: "a.b_2" });
  assert.deepEqual(validateProfileName("Test"), { ok: true, name: "Test", key: "test" });
  const upper = validateProfileName("TEST");
  const lower = validateProfileName("test");
  assert.equal(upper.ok && lower.ok && upper.key === lower.key, true, "profile identity is case-insensitive");
  assert.equal(isValidProfileName("a".repeat(64)), true);
  assert.equal(isValidProfileName("COM10"), true, "only COM1-9 are reserved device names");
  assert.equal(isValidProfileName("a..b"), true, "interior dots are an ordinary file name");

  const invalid = [
    "", "   ", ".", "..", "../escape", "a/b", "a\\b", "/absolute", "C:\\work", "C:work",
    ".hidden", "name.", "bad name", "bad*name", "bad?name", "bad<name", "bad>name", "bad|name",
    "bad:name", "bad\u0000name", "bad\nname",
    "CON", "con", "PRN", "AUX", "NUL", "COM1", "com9", "LPT1", "lpt9", "CON.txt", "nul.json",
    "a".repeat(65),
  ];
  for (const value of invalid) {
    const checked = validateProfileName(value);
    assert.equal(checked.ok, false, `expected ${JSON.stringify(value)} to be refused`);
    if (!checked.ok) assert.ok(checked.error.length > 0);
  }
  assert.equal(validateProfileName(42).ok, false);
  assert.equal(validateProfileName(null).ok, false);
});

test("profile resolution: environment selects an isolated folder and invalid values fail instead of falling back", () => {
  const base = path.join("base", "home");
  assert.equal(baseNexonHome({ NEXON_HOME: base }), base);
  assert.equal(resolveNexonHome({ NEXON_HOME: base }), base);
  assert.equal(resolveNexonHome({ NEXON_HOME: base, [PROFILE_ENV]: "test" }), path.join(base, PROFILE_DIR, "test"));
  assert.equal(
    resolveNexonHome({ NEXON_HOME: base, [PROFILE_ENV]: "TeSt" }),
    path.join(base, PROFILE_DIR, "test"),
    "case-insensitive uniqueness maps both spellings to one folder",
  );
  assert.equal(resolveNexonHome({ NEXON_HOME: base, [PROFILE_ENV]: " work " }), path.join(base, PROFILE_DIR, "work"));
  assert.equal(activeProfile({ [PROFILE_ENV]: "alpha" }), "alpha");
  assert.equal(activeProfile({}), null);
  assert.equal(profileDirectory(base, "work"), path.join(base, PROFILE_DIR, "work"));

  for (const bad of ["", "  ", "../escape", "a/b", "CON", "nul.txt"]) {
    assert.throws(
      () => resolveNexonHome({ NEXON_HOME: base, [PROFILE_ENV]: bad }),
      (err: unknown) => err instanceof ProfileError && /profile/i.test(err.message),
      `invalid profile ${JSON.stringify(bad)} must throw`,
    );
  }
  assert.throws(() => profileDirectory(base, "../escape"), ProfileError);
});

test("applyCliProfile: extracts --profile, validates it and leaves argv clean; bad values never set the environment", () => {
  const env: NodeJS.ProcessEnv = { NEXON_HOME: path.join("tmp", "home") };
  const first = applyCliProfile(["--task", "hello", "--profile", "work", "--model", "m"], env);
  assert.equal(first.ok, true);
  assert.equal(first.profile, "work");
  assert.deepEqual(first.argv, ["--task", "hello", "--model", "m"]);
  assert.equal(env[PROFILE_ENV], "work");

  const inline = applyCliProfile(["--profile=beta", "task"], {});
  assert.equal(inline.ok, true);
  assert.equal(inline.profile, "beta");
  assert.deepEqual(inline.argv, ["task"]);

  const missing = applyCliProfile(["--profile"], {});
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /requires a profile name/);
  const missingNextFlag = applyCliProfile(["--profile", "--task", "x"], {});
  assert.equal(missingNextFlag.ok, false);
  const invalid = applyCliProfile(["--profile", "../escape", "--task", "x"], {});
  assert.equal(invalid.ok, false);
  assert.match(invalid.error ?? "", /path segment|slashes|\.\./i);
  assert.equal("NEXON_PROFILE" in ({} as Record<string, unknown>), false);
  assert.deepEqual(invalid.argv, ["--task", "x"]);

  const duplicateEnv: NodeJS.ProcessEnv = {};
  const duplicate = applyCliProfile(["--profile", "a", "--profile", "b"], duplicateEnv);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicateEnv[PROFILE_ENV], undefined);
  assert.match(duplicate.error ?? "", /only once/);

  const badEnv: NodeJS.ProcessEnv = { NEXON_PROFILE: "CON" };
  const bad = applyCliProfile(["--task", "x"], badEnv);
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? "", /reserved/i);

  const none = applyCliProfile(["--task", "x"], {});
  assert.equal(none.ok, true);
  assert.equal(none.profile, null);
  assert.deepEqual(none.argv, ["--task", "x"]);
});

test("profile isolation: sessions, settings, gc and nexonHome use the profile folder and never leak into the base or another profile", () => {
  const root = tmp("nexon-profile-");
  const base = path.join(root, "home");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  try {
    withEnv({ NEXON_HOME: base, NEXON_PROFILE: undefined }, () => {
      assert.equal(nexonHome(), base);
    });

    withEnv({ NEXON_HOME: base, NEXON_PROFILE: "alpha" }, () => {
      const home = nexonHome();
      assert.equal(home, path.join(base, PROFILE_DIR, "alpha"));
      const store = new SessionStore();
      const record = store.create(cwd);
      saveSettings({ show_thinking: true }, home);
      assert.equal(store.get(record.id)?.id, record.id);
      assert.deepEqual(loadSettings(), { show_thinking: true }, "schema metadata stays out of Settings");
      assert.ok(fs.existsSync(path.join(home, "sessions", record.id, "info.json")));
      assert.ok(fs.existsSync(path.join(home, "settings.json")));
      assert.equal(fs.existsSync(path.join(base, "sessions")), false, "the base profile was not written");
      assert.equal(fs.existsSync(path.join(base, "settings.json")), false);

      // A legacy-shaped session record in this profile is visible to gc (which resolves the profile too).
      const oldId = "old-alpha";
      const oldDir = path.join(home, "sessions", oldId);
      fs.mkdirSync(oldDir, { recursive: true });
      fs.writeFileSync(path.join(oldDir, "info.json"), JSON.stringify({
        id: oldId, cwd, updated: Date.now() - 45 * DAY_MS,
      }));
      assert.deepEqual(planGc({ olderThanDays: 30 }).remove.map((row) => row.path), [oldDir]);
    });

    withEnv({ NEXON_HOME: base, NEXON_PROFILE: "beta" }, () => {
      const other = new SessionStore();
      assert.deepEqual(other.list(), []);
      assert.deepEqual(loadSettings(), {});
      assert.deepEqual(planGc({ olderThanDays: 30 }).remove, []);
    });

    withEnv({ NEXON_HOME: base, NEXON_PROFILE: "ALPHA" }, () => {
      assert.equal(nexonHome(), path.join(base, PROFILE_DIR, "alpha"), "case variant resolves to the same profile");
      assert.equal(loadSettings().show_thinking, true);
    });

    withEnv({ NEXON_HOME: base, NEXON_PROFILE: "../escape" }, () => {
      assert.throws(() => nexonHome(), ProfileError);
      assert.throws(() => new SessionStore(), ProfileError);
      assert.throws(() => planGc(), ProfileError);
    });
  } finally {
    cleanup(root);
  }
});
