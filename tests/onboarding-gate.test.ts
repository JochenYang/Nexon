import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isWorkModeOnboardingOpen,
  loadSettingsWithTimeout,
  settingWriteIsOptimistic,
  settingsAfterFailedWrite,
  splashExitTiming,
} from "../desktop/renderer/src/lib/onboarding-gate.js";

test("onboarding mounts under the splash once settings load, only when due or replayed", () => {
  const base = { settingsLoaded: true, settingsLoadFailed: false, replayOpen: false, due: true };
  assert.equal(isWorkModeOnboardingOpen(base), true);
  assert.equal(isWorkModeOnboardingOpen({ ...base, settingsLoaded: false }), false);
  assert.equal(isWorkModeOnboardingOpen({ ...base, settingsLoadFailed: true }), false);
  assert.equal(isWorkModeOnboardingOpen({ ...base, due: false }), false);
  assert.equal(isWorkModeOnboardingOpen({ ...base, due: false, replayOpen: true }), true);
});

test("onboarding writes are never optimistic and retry after POST+GET failure still sends", () => {
  assert.equal(settingWriteIsOptimistic("work_mode"), false);
  assert.equal(settingWriteIsOptimistic("work_mode_onboarding_version"), false);
  assert.equal(settingWriteIsOptimistic("notify"), true);

  // Simulate a write + rollback lifecycle with a fake server that fails once.
  const server = { work_mode: "office", work_mode_onboarding_version: "" };
  let local = { ...server };
  let failNetwork = true;
  const write = (key: string, value: string): string | null => {
    const previous = local;
    const optimistic = settingWriteIsOptimistic(key);
    if (optimistic) local = { ...local, [key]: value };
    if (failNetwork) {
      local = settingsAfterFailedWrite(previous, local, key);
      return "network down";
    }
    server[key as keyof typeof server] = value;
    local = { ...server };
    return null;
  };

  assert.ok(write("work_mode_onboarding_version", "1") !== null);
  assert.equal(local.work_mode_onboarding_version, "", "failed revision write must not stick locally");
  assert.equal(server.work_mode_onboarding_version, "");

  // Retrying the same value must still reach the server (not skipped as "already equal").
  failNetwork = false;
  assert.equal(write("work_mode_onboarding_version", "1"), null);
  assert.equal(server.work_mode_onboarding_version, "1");
  assert.equal(local.work_mode_onboarding_version, "1");

  // Optimistic settings still roll back when a failure happens.
  failNetwork = true;
  assert.ok(write("notify", "off") !== null);
  assert.equal(local.notify, server.notify);
});

test("settings read resolves within the deadline and rejects after it", async () => {
  const resolved = await loadSettingsWithTimeout(() => Promise.resolve({ work_mode: "office" }), 50);
  assert.deepEqual(resolved, { ok: true, data: { work_mode: "office" } });

  const failed = await loadSettingsWithTimeout(() => Promise.reject(new Error("offline")), 50);
  assert.deepEqual(failed, { ok: false });

  // Hung read: the deadline turns it into the recoverable failed state.
  const hung = await loadSettingsWithTimeout(() => new Promise<never>(() => undefined), 15);
  assert.deepEqual(hung, { ok: false });
});

test("a slow settings read that arrives after the deadline is ignored", async () => {
  const started = Date.now();
  const outcome = await loadSettingsWithTimeout(
    () => new Promise<{ due: boolean }>((resolve) => setTimeout(() => resolve({ due: true }), 60)),
    15,
  );
  assert.deepEqual(outcome, { ok: false });
  assert.ok(Date.now() - started < 60, "deadline wins before the slow response arrives");
  assert.equal("data" in outcome, false, "the late value is not surfaced");
});

test("splash exit timing shortens for reduced motion and keeps both phases positive", () => {
  const normal = splashExitTiming(false);
  const reduced = splashExitTiming(true);
  assert.ok(normal.holdMs > 0 && normal.fadeMs > 0);
  assert.ok(reduced.holdMs > 0 && reduced.fadeMs > 0);
  assert.ok(reduced.holdMs < normal.holdMs && reduced.fadeMs < normal.fadeMs);
});