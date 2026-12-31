import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isWorkModeOnboardingOpen,
  settingWriteIsOptimistic,
  settingsAfterFailedWrite,
} from "../desktop/renderer/src/lib/onboarding-gate.js";

test("onboarding visibility waits for splash and only opens when due or replayed", () => {
  const base = { splashed: true, settingsLoaded: true, settingsLoadFailed: false, replayOpen: false, due: true };
  assert.equal(isWorkModeOnboardingOpen(base), true);
  assert.equal(isWorkModeOnboardingOpen({ ...base, splashed: false }), false);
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
