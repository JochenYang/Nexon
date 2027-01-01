import fs from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

import { ThemeCommitController } from "../desktop/renderer/src/lib/theme-commit.js";

/** A controllable visual transition: records starts, skips and only commits on manual release. */
function makeEnv(opts: { domCommitDelayMs?: number; saveDelayMs?: number; saveFailsFor?: Set<string>; manualCallbacks?: boolean } = {}) {
  let domDark = false;
  let domPreset = "warm";
  let state: Record<string, unknown> = { web_theme: "light", theme_preset: "warm" };
  const serverStore: Record<string, unknown> = { web_theme: "light", theme_preset: "warm" };
  const log: string[] = [];

  const reveals: Array<{ skipped: boolean; fired: boolean; fire: () => void }> = [];
  const visual = (apply: () => void): Promise<boolean> => {
    const item = { skipped: false, fired: false, fire: () => {} };
    for (const prev of reveals) {
      // Under CSS View Transitions Level 1, skipping a transition still runs its queued callback.
      if (!prev.skipped && !prev.fired) {
        prev.skipped = true;
        log.push("skip-previous-reveal");
        queueMicrotask(() => prev.fire());
      }
    }
    reveals.push(item);
    return new Promise<boolean>((resolve) => {
      item.fire = () => {
        if (item.fired) return;
        item.fired = true;
        apply();
        resolve(!item.skipped);
      };
      if (!opts.manualCallbacks) setTimeout(() => item.fire(), opts.domCommitDelayMs ?? 25);
    });
  };

  const save = async (key: string, value: unknown): Promise<Record<string, unknown>> => {
    await new Promise((r) => setTimeout(r, opts.saveDelayMs ?? 5));
    if (opts.saveFailsFor?.has(`${key}=${value}`)) throw new Error(`refused ${key}`);
    serverStore[key] = value;
    return { values: { ...serverStore } };
  };

  const applyDom = (webTheme: unknown, preset: unknown) => {
    domDark = webTheme === "dark";
    domPreset = String(preset ?? "warm");
  };
  const commitState = (next: Record<string, unknown>) => { state = { ...next }; };
  const ctrl = new ThemeCommitController({ readState: () => state, applyVisual: visual, save, commitState, applyDom });
  return {
    ctrl, log, reveals,
    getState: () => state,
    getDom: () => ({ dark: domDark, preset: domPreset }),
    getServer: () => ({ ...serverStore }),
    fireAllRevealsNow: () => reveals.forEach((r) => r.fire()),
    fireRevealAt: (i: number) => reveals[i]?.fire(),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("fast local save response must never commit React state before the VT callback runs (no second reveal)", async () => {
  // Server responds in 5ms, browser VT callback runs in 30ms: save response must wait for callback.
  const env = makeEnv({ domCommitDelayMs: 30, saveDelayMs: 5 });
  const p = env.ctrl.set("web_theme", "dark");
  await sleep(15);
  // At 15ms the callback has NOT run yet: state and DOM must both still be light, and zero extra reveals started.
  assert.equal(env.getState().web_theme, "light", "save response must not commit React theme before VT callback");
  assert.equal(env.getDom().dark, false);
  assert.equal(env.reveals.length, 1);
  await p;
  assert.equal(env.reveals.length, 1, "one click starts exactly one reveal");
  assert.equal(env.getState().web_theme, "dark");
  assert.equal(env.getDom().dark, true);
});

test("A -> B -> A before the first callback runs: the first callback is superseded and must not write stale B", async () => {
  const env = makeEnv({ domCommitDelayMs: 40, saveDelayMs: 5 });
  const first = env.ctrl.set("theme_preset", "frost");
  await sleep(5); // DOM is still warm, first callback not run yet
  const second = env.ctrl.set("theme_preset", "warm"); // back to warm (same as current DOM)
  env.fireAllRevealsNow();
  await Promise.all([first, second]);
  assert.equal(env.getDom().preset, "warm", "final DOM palette is the last click, warm");
  assert.equal(env.getState().theme_preset, "warm");
  assert.equal(env.getServer().theme_preset, "warm", "server receives writes in click order and ends at warm");
});

test("cross-key saves never overwrite each other's newer values", async () => {
  const env = makeEnv({ domCommitDelayMs: 5, saveDelayMs: 20 });
  const first = env.ctrl.set("web_theme", "dark");
  await sleep(15); // first committed visually, now choose palette
  const second = env.ctrl.set("theme_preset", "frost");
  await Promise.all([first, second]);
  assert.deepEqual(env.getState(), { web_theme: "dark", theme_preset: "frost" });
  assert.deepEqual(env.getServer(), { web_theme: "dark", theme_preset: "frost" });
  assert.deepEqual(env.getDom(), { dark: true, preset: "frost" });
});

test("failed save rolls back to the last server-confirmed value without discarding another key", async () => {
  const env = makeEnv({ domCommitDelayMs: 5, saveDelayMs: 10, saveFailsFor: new Set(["web_theme=dark"]) });
  await env.ctrl.set("theme_preset", "moss");
  const reason = await env.ctrl.set("web_theme", "dark");
  assert.match(String(reason), /refused/);
  assert.equal(env.getState().web_theme, "light", "rolled back to last confirmed web_theme");
  assert.equal(env.getState().theme_preset, "moss", "confirmed theme_preset is kept");
  assert.equal(env.getDom().dark, false);
  assert.equal(env.getDom().preset, "moss");
});

test("cross-key supersede then failure: dark fails after frost already showed it, both roll back to light/frost", async () => {
  const env = makeEnv({ manualCallbacks: true, saveFailsFor: new Set(["web_theme=dark"]) });
  const first = env.ctrl.set("web_theme", "dark");
  const second = env.ctrl.set("theme_preset", "frost");
  env.fireRevealAt(1);
  await Promise.all([first, second]);
  assert.equal(env.getDom().dark, false, "failed dark is removed from DOM");
  assert.equal(env.getDom().preset, "frost", "confirmed frost stays on screen");
  assert.deepEqual(env.getState(), { web_theme: "light", theme_preset: "frost" });
  assert.deepEqual(env.getServer(), { web_theme: "light", theme_preset: "frost" });
});

test("cross-key failure lands before the second callback runs: late second callback never rewrites failed dark", async () => {
  const env = makeEnv({ manualCallbacks: true, saveDelayMs: 5, saveFailsFor: new Set(["web_theme=dark"]) });
  const first = env.ctrl.set("web_theme", "dark");
  const second = env.ctrl.set("theme_preset", "frost");
  await sleep(25); // dark POST failed and rolled back intent before second callback ran
  env.fireRevealAt(1);
  await Promise.all([first, second]);
  assert.deepEqual(env.getState(), { web_theme: "light", theme_preset: "frost" });
  assert.equal(env.getDom().dark, false);
  assert.equal(env.getDom().preset, "frost");
});

test("external refresh adopts a new external theme and a later palette click keeps that external theme", async () => {
  const env = makeEnv({ domCommitDelayMs: 5 });
  const merged = env.ctrl.mergeExternal({ web_theme: "dark", theme_preset: "moss" });
  assert.deepEqual(merged, { web_theme: "dark", theme_preset: "moss" });
  const p = env.ctrl.set("theme_preset", "frost");
  await p;
  assert.equal(env.getState().web_theme, "dark", "palette click keeps the externally-adopted dark theme");
  assert.equal(env.getState().theme_preset, "frost");
});

test("stale external snapshot arriving after a local theme click never overwrites the local choice", async () => {
  const env = makeEnv({ domCommitDelayMs: 5, saveDelayMs: 20 });
  const epochBeforeFetch = env.ctrl.currentEpoch();
  await env.ctrl.set("web_theme", "dark");
  const safe = env.ctrl.mergeExternal({ web_theme: "light", theme_preset: "warm" }, epochBeforeFetch);
  assert.equal(safe.web_theme, "dark", "late pre-click external snapshot cannot overwrite committed dark");
});

test("useThemeSurface merges dark and palette into one layout effect", () => {
  const app = fs.readFileSync(new URL("../desktop/renderer/src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /function useThemeSurface\(webTheme: string \| undefined, preset: string \| undefined/);
  assert.match(app, /\}, \[webTheme, preset\]\);/);
  assert.doesNotMatch(app, /function usePalettePreset\(/);
});

test("nested `values` shape: controller commits keep values.web_theme in sync so folding the sidebar cannot revert theme", async () => {
  let state: Record<string, unknown> = {
    web_theme: "light", sidebar_fold: {},
    values: { web_theme: "light", theme_preset: "warm", sidebar_fold: {} },
  };
  const serverStore: Record<string, unknown> = { web_theme: "light", theme_preset: "warm" };
  const ctrl = new ThemeCommitController({
    readState: () => state,
    applyVisual: (apply) => new Promise<boolean>((r) => setTimeout(() => { apply(); r(true); }, 5)),
    applyDom: () => {},
    commitState: (next) => { state = next; },
    save: async (key, value) => { serverStore[key] = value; return { values: { ...serverStore } }; },
  });
  await ctrl.set("web_theme", "dark");
  assert.equal(state.web_theme, "dark");
  assert.deepEqual((state.values as Record<string, unknown>).web_theme, "dark", "nested values.web_theme mirrors dark after save");

  // Simulate the sidebar's local patch spreading `settings` (now contains nested values) — no theme change.
  state = { ...state, sidebar_fold: { proj: true } };
  assert.equal(state.web_theme, "dark");
  assert.equal((state.values as Record<string, unknown>).web_theme, "dark");
});

test("cross-key both-succeed: a superseded click's early success response never commits React before the new VT callback", async () => {
  const env = makeEnv({ manualCallbacks: true, saveDelayMs: 5 });
  const first = env.ctrl.set("web_theme", "dark");
  const second = env.ctrl.set("theme_preset", "frost");
  await sleep(15); // first dark POST resolved (5ms) while VT2 callback is still pending (manual)
  assert.deepEqual(env.getState(), { web_theme: "light", theme_preset: "warm" }, "React state untouched by superseded VT1 response");
  assert.deepEqual(env.getDom(), { dark: false, preset: "warm" }, "DOM untouched by superseded VT1 response");
  env.fireRevealAt(1); // VT2 callback runs and presents both together
  await Promise.all([first, second]);
  assert.deepEqual(env.getState(), { web_theme: "dark", theme_preset: "frost" });
  assert.deepEqual(env.getDom(), { dark: true, preset: "frost" });
});

test("an external GET issued DURING a save does not overwrite the saved value when it returns late after save completes", async () => {
  const env = makeEnv({ domCommitDelayMs: 5, saveDelayMs: 30 });
  const clickP = env.ctrl.set("web_theme", "dark");
  await sleep(10); // click started; save still pending
  const midSaveEpoch = env.ctrl.currentEpoch();
  const midSaveFlags = env.ctrl.pendingFlags();
  assert.equal(midSaveFlags.web_theme, true, "pending flag captured while save in flight");
  await clickP; // save finishes (pendingCount drops to 0)
  const safe = env.ctrl.mergeExternal({ web_theme: "light", theme_preset: "warm" }, midSaveEpoch, midSaveFlags);
  assert.equal(safe.web_theme, "dark", "mid-save snapshot cannot overwrite dark after save finishes");
});

test("A->B->A on the same key with the first request failing and slow read-back: latest click is never rolled back", async () => {
  let resolveReadBack: ((v: Record<string, unknown>) => void) | null = null;
  let state: Record<string, unknown> = { web_theme: "light", theme_preset: "warm" };
  let domDark = false;
  const ctrl = new ThemeCommitController({
    readState: () => state,
    applyVisual: (apply) => new Promise<boolean>((r) => setTimeout(() => { apply(); r(true); }, 3)),
    applyDom: (w) => { domDark = w === "dark"; },
    commitState: (next) => { state = next; },
    save: async (_key, value) => {
      if (value === "dark") throw new Error("request timed out"); // first dark fails by timeout
      return { values: { web_theme: value, theme_preset: "warm" } };
    },
    readServer: () => new Promise((r) => { resolveReadBack = r; }),
  });
  const first = ctrl.set("web_theme", "dark"); // fails immediately by timeout, then awaits readServer
  await sleep(15);
  const second = ctrl.set("web_theme", "light"); // newer click to light while first read-back is pending
  await sleep(20);
  resolveReadBack?.({ values: { web_theme: "dark", theme_preset: "warm" } }); // old read-back says server had dark
  await Promise.all([first, second]);
  assert.equal(state.web_theme, "light", "latest light choice is never overwritten by the old read-back");
  assert.equal(domDark, false);
});

test("external palette snapshot arriving while local dark VT callback is pending updates intent without cancelling VT1", async () => {
  const env = makeEnv({ manualCallbacks: true, saveDelayMs: 10 });
  const clickP = env.ctrl.set("web_theme", "dark");
  // VT1 callback has not run yet; an external GET returns light/frost (adoptable for both keys by old rules).
  const merged = env.ctrl.mergeExternal({ web_theme: "light", theme_preset: "frost" });
  assert.equal(merged.web_theme, "light", "external merge does NOT publish light to React while local VT1 pending");
  assert.equal(merged.theme_preset, "warm", "external merge does NOT publish frost to React while local VT1 pending");
  assert.equal(env.getState().web_theme, "light", "React state still shows pre-click until VT1 runs");
  // Now VT1 callback runs: it must publish the combined intent dark/frost together.
  env.fireRevealAt(0);
  await clickP;
  assert.deepEqual(env.getDom(), { dark: true, preset: "frost" }, "DOM ends dark/frost from the single local callback");
  assert.deepEqual(env.getState(), { web_theme: "dark", theme_preset: "frost" });
  assert.deepEqual(env.getServer(), { web_theme: "dark", theme_preset: "warm" }, "server persisted dark; frost is internal intent adopted from snapshot");
});
