import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The desktop update flow: feed selection, state transitions, throttling and dedupe. */
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const flow = require("../desktop/update-flow.js") as {
  MIRROR_UPDATE_BASE: string;
  GITHUB_UPDATE_BASE: string;
  DEFAULT_UPDATE_BASES: string[];
  normalizeBase: (base: unknown) => string;
  feedCandidates: (override?: string) => string[];
  sourceKind: (base: string) => string;
  initialState: (currentVersion?: string) => Record<string, any>;
  reduce: (state: Record<string, any>, event: Record<string, any>) => Record<string, any>;
  shouldAutoCheck: (state: Record<string, any>, nowMs: number, lastCheckedMs: number, throttleMs: number) => boolean;
  shouldNotifyReady: (version: string, notifiedVersion: string) => boolean;
  nextFallbackBase: (bases: string[], currentBase: string) => string | null;
};
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

test("update feed: mirror first, GitHub fallback, overrides replace both", () => {
  assert.deepEqual(flow.feedCandidates(""), [flow.MIRROR_UPDATE_BASE, flow.GITHUB_UPDATE_BASE]);
  assert.deepEqual(flow.feedCandidates("https://example.test/feed/"), ["https://example.test/feed"]);
  assert.equal(flow.sourceKind(flow.MIRROR_UPDATE_BASE), "mirror");
  assert.equal(flow.sourceKind(flow.GITHUB_UPDATE_BASE), "github");
  assert.equal(flow.sourceKind("https://example.test/feed"), "custom");
  assert.equal(flow.nextFallbackBase(flow.DEFAULT_UPDATE_BASES, flow.MIRROR_UPDATE_BASE), flow.GITHUB_UPDATE_BASE);
  assert.equal(flow.nextFallbackBase(flow.DEFAULT_UPDATE_BASES, flow.GITHUB_UPDATE_BASE), null);
  assert.equal(flow.nextFallbackBase(["https://example.test/feed"], "https://example.test/feed"), null);
});

test("update state: transitions keep a download or ready install intact", () => {
  let state = flow.initialState("1.0.0");
  state = flow.reduce(state, { type: "checking" });
  assert.equal(state.status, "checking");
  state = flow.reduce(state, { type: "available", version: "1.2.0", checkedAt: 10, source: "mirror", channel: "latest" });
  assert.equal(state.status, "available");
  assert.equal(state.version, "1.2.0");
  state = flow.reduce(state, { type: "downloading", version: "1.2.0", percent: 40 });
  assert.equal(state.status, "downloading");
  assert.equal(state.percent, 40);
  // A timer/manual check must not wipe the download progress.
  assert.equal(flow.reduce(state, { type: "checking" }).status, "downloading");
  assert.equal(flow.reduce(state, { type: "available", version: "1.2.0" }).status, "downloading");
  assert.equal(flow.reduce(state, { type: "current", version: "1.2.0" }).status, "downloading");
  state = flow.reduce(state, { type: "downloaded", version: "1.2.0" });
  assert.equal(state.status, "downloaded");
  assert.equal(state.percent, 100);
  // A repeated check of the same version must keep the ready state, and an error must not hide it.
  const repeated = flow.reduce(state, { type: "available", version: "1.2.0", checkedAt: 20 });
  assert.equal(repeated.status, "downloaded");
  assert.equal(repeated.checkedAt, 20);
  assert.equal(flow.reduce(state, { type: "checking" }).status, "downloaded");
  assert.equal(flow.reduce(state, { type: "current", version: "1.2.0" }).status, "downloaded");
  assert.equal(flow.reduce(state, { type: "error", message: "boom" }).status, "downloaded");
  // A newer version arriving after a ready install is allowed to start over.
  assert.equal(flow.reduce(state, { type: "available", version: "1.3.0" }).status, "available");
});

test("auto-check throttling skips active states and respects the interval", () => {
  const idle = flow.initialState("1.0.0");
  const now = 10_000_000;
  assert.equal(flow.shouldAutoCheck(idle, now, 0, 30_000), true);
  assert.equal(flow.shouldAutoCheck(idle, now, now - 10_000, 30_000), false);
  assert.equal(flow.shouldAutoCheck(idle, now, now - 30_000, 30_000), true);
  for (const status of ["checking", "downloading", "downloaded"]) {
    assert.equal(flow.shouldAutoCheck({ ...idle, status }, now, 0, 30_000), false, `${status} must not trigger a check`);
  }
});

test("ready toast is deduped per version", () => {
  assert.equal(flow.shouldNotifyReady("1.2.0", ""), true);
  assert.equal(flow.shouldNotifyReady("1.2.0", "1.2.0"), false);
  assert.equal(flow.shouldNotifyReady("1.3.0", "1.2.0"), true);
  assert.equal(flow.shouldNotifyReady("", ""), false);
});

test("shell wiring: state broadcast, download control and dedupe stay in place", () => {
  const main = read("desktop/app-main.js");
  const preload = read("desktop/preload.js");
  const app = read("desktop/renderer/src/App.tsx");

  // Downloads are started once by our flow, not re-started by every check.
  assert.match(main, /updater\.autoDownload = false;/);
  assert.match(main, /async function startDownload\(version\)/);
  assert.match(main, /nextFallbackBase\(feed\.bases, updateActiveBase\)/);
  assert.match(main, /markUpdateDownloaded/);
  assert.match(main, /shouldNotifyReady\(version, updateNotifiedVersion\)/);
  assert.match(main, /webContents\.send\("update-state", snapshot\)/);
  assert.match(main, /ipcMain\.handle\("get-update-state"/);
  assert.match(main, /powerMonitor\.on\("resume"/);
  assert.match(main, /app\.on\("browser-window-focus"/);
  assert.match(main, /updater\.autoInstallOnAppQuit = true;/);
  assert.match(preload, /getUpdateState: \(\) => ipcRenderer\.invoke\("get-update-state"\)/);
  assert.match(preload, /onUpdateState:/);
  assert.match(app, /updateNotifiedRef/);
  assert.match(app, /updateNotifiedRef\.current === version/);
});
