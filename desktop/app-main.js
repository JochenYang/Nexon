// Nexon's desktop app: a window around `nexon web`.
//
// The shell has no agent logic. It asks the bundled (or development) CLI for the browser interface's server running
// in the background (`nexon web --background`, which starts one when there is none), and shows its page. A daemon
// this app started is stopped when the app quits; a service the user already ran is left alone. Sessions,
// settings and credentials live under `~/.nexon`.
const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, shell, nativeImage, nativeTheme, clipboard, screen,
  globalShortcut, session, protocol, crashReporter, powerMonitor } = require("electron");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const execFileAsync = promisify(execFile);
const dns = require("node:dns");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const diagnostics = require("./diagnostics");
const { writeResponseToFile } = require("./file-export.js");
const { createExtensionBridge } = require("./browser-extension");
const browserTouch = require("./browser-touch");
const { decideCloseAction, normalizeCloseAction, createTrayController } = require("./tray");
const { createTaskbarBadge } = require("./taskbar-badge");
const { preStartBackground } = require("./window-paint");
const {
  browserAddress, isAddressLiteral, privateAddress, navigationRefusalReason,
  openLanded, openLoadFailed, historyStepRefused, historyStepOutcome,
} = require("./browser-guard");

/**
 * The state folder the shell reads: `NEXON_HOME` plus a valid `NEXON_PROFILE` applied the same
 * way as the kernel (`<base>/profiles/<lowercase>`). An invalid profile is left for the service
 * to refuse; shell-level reads stay on the base folder rather than inventing a nested path.
 */
function nexonHomeDir() {
  const base = process.env.NEXON_HOME || path.join(os.homedir(), ".nexon");
  const raw = process.env.NEXON_PROFILE;
  if (raw === undefined) return base;
  const name = String(raw).trim();
  if (!name || name.length > 64 || name === "." || name === ".." || /[\\/]/.test(name)
    || path.isAbsolute(name) || /^[A-Za-z]:/.test(name) || name.endsWith(".")
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name.split(".")[0])) return base;
  return path.join(base, "profiles", name.toLowerCase());
}

// The file viewer is served over a scheme of its own so its response carries the policy that forbids
// everything the page could load or run. The scheme has to be declared before the app is ready.
const FILE_SCHEME = "nexon-file";
// A file window shows text, never markup: no script, image, font or network request may load in
// it. Inline style is the one exception, for the page's own theme — the file's own text goes in as
// text, so a style element inside it is characters on the page, not a rule.
const FILE_POLICY = "default-src 'none'; style-src 'unsafe-inline'";
const FILE_TEXT_LIMIT = 8 * 1024 * 1024;
protocol.registerSchemesAsPrivileged([{ scheme: FILE_SCHEME, privileges: { standard: true, secure: true } }]);

const ICON = path.join(__dirname, "build", "icon.png");
const DEVELOPMENT = !app.isPackaged;
const SMOKE = process.env.NEXON_DESKTOP_SMOKE === "1";
// A walkthrough or a probe reads the page's motion, and Windows stops painting a window it decides
// is covered by another one: every animation driven from the page would then sit still. Only a
// smoke run turns that detection off.
if (SMOKE) app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
// Updates only exist for a packaged app with a feed; a development checkout updates from the repository.
const updateFlow = require("./update-flow");
const {
  feedCandidates, sourceKind, initialState, reduce, shouldAutoCheck, shouldNotifyReady, nextFallbackBase,
} = updateFlow;
const updater = app.isPackaged ? require("electron-updater").autoUpdater : null;
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const UPDATE_CHECK_THROTTLE_MS = 30 * 60_000;

let updateState = initialState();
let updateLastCheckedMs = 0;
let updateNotifiedVersion = "";
let updateActiveBase = "";
let updateDownloadFallbackUsed = false;

function updateSnapshot() {
  return { ...updateState, currentVersion: updateState.currentVersion || app.getVersion() };
}

function broadcastUpdateState() {
  const snapshot = updateSnapshot();
  if (win && !win.isDestroyed?.()) {
    try { win.webContents.send("update-state", snapshot); } catch { /* the window is going away */ }
  }
  return snapshot;
}

function setUpdateState(event) {
  updateState = reduce(updateState, event);
  return broadcastUpdateState();
}

if (updater) {
  // Downloads are started by checkForUpdate() once per version; letting electron-updater start them
  // itself re-downloads (and re-notifies) whenever a later check finds the same cached update.
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;
  // A feed lists its channel as a file: `latest.yml` for stable, `beta.yml` for beta. The address
  // stays the same and the channel picks the file, which is what both GitHub releases and a flat
  // ModelScope repository offer.
  updater.allowDowngrade = false;
  updater.on("download-progress", (progress) => {
    const percent = Math.round(Number(progress?.percent) || 0);
    setUpdateState({ type: "downloading", percent });
  });
  updater.on("update-downloaded", (info) => {
    markUpdateDownloaded(String(info?.version ?? ""));
  });
  updater.on("update-available", (info) => {
    console.log(`[nexon:desktop] update available: ${diagnostics.sanitize(String(info?.version ?? ""))}`);
  });
  updater.on("error", (error) => console.error(`[nexon:desktop] update failed: ${diagnostics.sanitize(error?.message ?? error)}`));
}

/** Move to downloaded once per version and send the ready toast at most once for it. */
function markUpdateDownloaded(version) {
  setUpdateState({ type: "downloaded", version });
  if (shouldNotifyReady(version, updateNotifiedVersion)) {
    updateNotifiedVersion = version;
    if (win && !win.isDestroyed?.()) win.webContents.send("command", "update-ready", version);
  }
}

/**
 * Where an update comes from and which channel file it reads. `NEXON_UPDATE_URL` and then
 * `update_url` in settings.json override the feed with a single base; otherwise ModelScope is tried
 * first and the GitHub release feed is the fallback. `update_channel` picks `beta.yml` over
 * `latest.yml`.
 */
function updateFeed() {
  let override = String(process.env.NEXON_UPDATE_URL || "").trim();
  let channel = "latest";
  try {
    const home = nexonHomeDir();
    const saved = JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8"));
    if (!override && typeof saved.update_url === "string" && saved.update_url.trim()) override = saved.update_url.trim();
    if (saved.update_channel === "beta") channel = "beta";
  } catch {
    // No settings yet: the defaults stand.
  }
  return { bases: feedCandidates(override), channel };
}

function applyUpdateFeed(base, channel) {
  updater.setFeedURL({ provider: "generic", url: base });
  // Setting the channel turns `allowDowngrade` on; keep it off so a beta-to-stable switch cannot
  // install an older build.
  updater.channel = channel;
  updater.allowDowngrade = false;
}

/** Download one version; on failure retry once on the next feed base before reporting an error. */
async function startDownload(version) {
  if (!updater || !version) return;
  if (updateState.status === "downloading" && updateState.version === version) return;
  if (updateState.status === "downloaded" && updateState.version === version) return;
  setUpdateState({ type: "downloading", percent: 0, version });
  try {
    await updater.downloadUpdate();
    if (updateState.status !== "downloaded" || updateState.version !== version) markUpdateDownloaded(version);
  } catch (failure) {
    const feed = updateFeed();
    const fallback = updateDownloadFallbackUsed ? null : nextFallbackBase(feed.bases, updateActiveBase);
    if (fallback) {
      updateDownloadFallbackUsed = true;
      updateActiveBase = fallback;
      applyUpdateFeed(fallback, feed.channel);
      try {
        const result = await updater.checkForUpdates();
        const found = String(result?.updateInfo?.version ?? "");
        if (result?.isUpdateAvailable && found) {
          setUpdateState({ type: "downloading", percent: 0, version: found });
          await updater.downloadUpdate();
          if (updateState.status !== "downloaded" || updateState.version !== found) markUpdateDownloaded(found);
          return;
        }
      } catch (retryFailure) {
        failure = retryFailure;
      }
    }
    setUpdateState({ type: "error", message: `The update download failed: ${diagnostics.sanitize(failure?.message ?? failure)}` });
  }
}

let updateCheckQueue = Promise.resolve();

/**
 * Check the feed candidates in order and return the result from the first one that answers.
 * Serialized so a timer check and a manual check never swap the feed under each other.
 */
function checkForUpdate() {
  if (!updater) {
    updateState = {
      ...updateSnapshot(),
      status: "dev",
      message: "Nexon desktop is a development build; update it from the repository.",
    };
    broadcastUpdateState();
    return Promise.resolve(null);
  }
  const run = async () => {
    if (updateState.status === "downloading") return null;
    const feed = updateFeed();
    let lastFailure = null;
    setUpdateState({ type: "checking" });
    for (const base of feed.bases) {
      applyUpdateFeed(base, feed.channel);
      try {
        const result = await updater.checkForUpdates();
        const version = String(result?.updateInfo?.version ?? "");
        const now = Date.now();
        updateLastCheckedMs = now;
        updateActiveBase = base;
        updateDownloadFallbackUsed = false;
        if (!(result?.isUpdateAvailable && version)) {
          setUpdateState({ type: "current", version, checkedAt: now, source: sourceKind(base), channel: feed.channel });
          return result;
        }
        setUpdateState({ type: "available", version, checkedAt: now, source: sourceKind(base), channel: feed.channel });
        if (!(updateState.status === "downloaded" && updateState.version === version)) {
          void startDownload(version);
        }
        return result;
      } catch (failure) {
        lastFailure = failure;
      }
    }
    const now = Date.now();
    updateLastCheckedMs = now;
    setUpdateState({ type: "error", message: `The update check failed: ${diagnostics.sanitize(lastFailure?.message ?? lastFailure)}` });
    throw lastFailure ?? new Error("No update feed could be checked.");
  };
  updateCheckQueue = updateCheckQueue.catch(() => {}).then(run);
  return updateCheckQueue;
}

/** Check when allowed: start-up, every six hours, and when a window regains focus or the system resumes. */
function maybeAutoCheck() {
  if (!updater) return;
  if (!shouldAutoCheck(updateState, Date.now(), updateLastCheckedMs, UPDATE_CHECK_THROTTLE_MS)) return;
  void checkForUpdate().catch(() => { /* the state carries the reason */ });
}

function startUpdateChecks() {
  if (!updater) return;
  const feed = updateFeed();
  applyUpdateFeed(feed.bases[0], feed.channel);
  const first = setTimeout(() => maybeAutoCheck(), 30_000);
  first.unref?.();
  const timer = setInterval(() => maybeAutoCheck(), UPDATE_CHECK_INTERVAL_MS);
  timer.unref?.();
  app.on("browser-window-focus", () => maybeAutoCheck());
  powerMonitor.on("resume", () => maybeAutoCheck());
}

const recovery = require("./recovery");
const { createNotices } = require("./notice");
const { createOverlay } = require("./overlay");
let win = null;
// Child windows. The approval window is modal to the main one and holds the request it was opened
// for; the quick window is a small always-on-top launcher; file windows only ever show text.
let approvalWin = null, approvalData = null, quickWin = null, quickShortcut = "";
const fileWindows = new Set();
const filePages = new Map();
let fileSession = null;
let unseenTurns = 0;
let serviceBin = null, restarting = null, serviceChild = null;
// The daemon behind `address`: stopped on quit only when this app started it, and only by its recorded pid.
let serviceStarted = false, servicePid = 0, serviceStartToken = "", stoppingService = null, startingService = null;
let address = null;
let allowedOrigin = null;
// The built-in browser: the one webview the page creates, and the control endpoint the model's
// tool reaches through the local service.
let browserContents = null;
let browserServer = null;
let browserToken = null;
// Snapshot revision for the built-in page read: the URL names the document; repeated reads of the
// same document increase the revision.
let browserReadDocument = "";
let browserReadRevision = 0;
const WRITE_BROWSER_ACTIONS = new Set(["click", "type", "press", "swipe", "stop"]);
/** The builtin backend's stable identity reported by page_state and checked by expectBackend. */
const BUILTIN_BACKEND_IDENTITY = "builtin";
/** Tag a builtin answer with the backend that actually handled it (for the write ledger and expectBackend). */
function markBuiltin(result) {
  return result && typeof result === "object" && !Array.isArray(result)
    ? { ...result, backendIdentity: BUILTIN_BACKEND_IDENTITY }
    : result;
}

/** A write whose checked page now belongs to another backend is refused before it is sent. */
function backendChangedResult() {
  return {
    ok: false,
    phase: "not-started",
    uncertain: false,
    note: "the browser changed since the page was checked; check the page again before retrying",
  };
}

/** Ensure every write action's answer carries an explicit phase and certainty. */
function normalizeWriteResult(action, result) {
  if (!WRITE_BROWSER_ACTIONS.has(action) || !result || typeof result !== "object" || Array.isArray(result)) return result;
  if (typeof result.phase === "string" && typeof result.uncertain === "boolean") return result;
  // Never invent "committed" for a success that omitted the phase: a missing phase or uncertain
  // field stays missing so the service classifies the write as uncertain. Only a result that
  // already says it is uncertain gets its missing phase named.
  if (result.uncertain === true && typeof result.phase !== "string") return { ...result, phase: "sent" };
  return result;
}
// The optional Chrome / Edge extension bridge. Created on first need, listens only on loopback.
let extensionBridge = null;
const BROWSER_PARTITION = "persist:nexon-browser";
// How many navigations the rule has held on each page, for `open` to tell a held redirect from a
// failed load: both end the load with the same error.
const heldNavigations = new WeakMap();
const holdsOn = (contents) => (contents ? heldNavigations.get(contents) ?? 0 : 0);
// Why the last navigation on a page was held, so an action that caused it reports the reason
// instead of leaving the refusal silent.
const refusedNavigations = new WeakMap();
const refusalsOn = (contents) => (contents ? refusedNavigations.get(contents)?.count ?? 0 : 0);
const lastRefusal = (contents) => (contents ? refusedNavigations.get(contents)?.last ?? null : null);

// How to run the CLI: NEXON_BIN names an entry file; a built checkout uses dist/cli.js; a source checkout uses tsx.
function findNexon() {
  if (process.env.NEXON_BIN) return { command: process.execPath, args: [process.env.NEXON_BIN, "web", "--background", "--exit-with-parent"] };
  const root = path.join(__dirname, "..");
  const compiled = path.join(root, "dist", "cli.js");
  if (fs.existsSync(compiled)) return { command: process.execPath, args: [compiled, "web", "--background", "--exit-with-parent"] };
  return { command: process.execPath, args: ["--import", "tsx", path.join(root, "src", "cli.ts"), "web", "--background", "--exit-with-parent"] };
}

const statePath = () => path.join(app.getPath("userData"), "state.json");

function readState() {
  try {
    const state = JSON.parse(fs.readFileSync(statePath(), "utf8"));
    return state && typeof state === "object" ? state : {};
  } catch {
    return {};
  }
}

function remember(changes) {
  try {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify({ ...readState(), ...changes }) + "\n");
  } catch {
    // not worth stopping for
  }
}

const isFolder = (folder) => {
  try { return typeof folder === "string" && fs.statSync(folder).isDirectory(); } catch { return false; }
};
const selectedFolder = () => {
  const { folder } = readState();
  return isFolder(folder) ? folder : null;
};
const lastFolder = () => selectedFolder() || os.homedir();
const rememberFolder = (folder) => { if (folder === null || isFolder(folder)) remember({ folder }); };

// Crash diagnostics. A record is written for every way a process can die that Electron reports, and the
// text in it is sanitized before it reaches disk. The last captured frame is the screenshot: the window
// is gone by the time `render-process-gone` arrives, so the frame has to be kept before the crash.
function appInfo() {
  return { name: app.getName(), version: app.getVersion(), electron: process.versions.electron,
    chrome: process.versions.chrome, node: process.versions.node, platform: process.platform, arch: process.arch };
}

function crashSecrets() {
  const secrets = [];
  try {
    if (address) {
      const token = new URL(address).searchParams.get("token");
      if (token) secrets.push(token);
    }
  } catch {
    // the address is only set after a successful start
  }
  return secrets;
}

function reportCrash(kind, details, windowKind) {
  // A utility or renderer process that was shut down in an orderly way is not a crash.
  if (details?.reason === "clean-exit") return null;
  try {
    const result = diagnostics.recordCrash({
      root: crashesRoot,
      kind,
      window: windowKind || "",
      reason: details?.reason,
      exitCode: details?.exitCode,
      details,
      app: appInfo(),
      screenshot: diagnostics.lastFrame(),
      frameFile: lastFramePath,
      crashDumps: crashDumpsPath,
      since: startedAt,
      secrets: crashSecrets(),
      now: new Date(),
    });
    // The renderer's dump is written by crashpad just after the event. The first copy above may see
    // nothing; this retry collects it, then prunes the raw staging area.
    const retry = setTimeout(() => {
      try {
        diagnostics.attachMinidumps(result.dir, {
          crashDumps: crashDumpsPath, since: startedAt, secrets: crashSecrets(), now: new Date(),
        });
        diagnostics.pruneDumps(crashDumpsPath);
        diagnostics.prune(crashesRoot);
      } catch (error) {
        console.error(`[nexon:desktop] crash dump collection failed: ${diagnostics.sanitize(error?.message ?? error)}`);
      }
    }, 3000);
    retry.unref?.();
    diagnostics.pruneDumps(crashDumpsPath);
    diagnostics.prune(crashesRoot);
    return result;
  } catch (error) {
    console.error(`[nexon:desktop] crash record failed: ${diagnostics.sanitize(error?.message ?? error)}`);
    return null;
  }
}

let frameTimer = null, frameBusy = false;
// The file windows are left out on purpose: they show a file's text, and a screenshot of that is not
// something a crash record should carry. The main, approval and quick windows are the app's own pages.
function visibleAppWindow() {
  for (const candidate of [quickWin, approvalWin, win]) {
    try {
      if (candidate && !candidate.isDestroyed() && candidate.isVisible() && !candidate.isMinimized()) return candidate;
    } catch {
      // a window that is going away has no frame
    }
  }
  return null;
}

async function captureCrashFrame() {
  if (frameBusy) return;
  // A smoke run keeps its window hidden; capturePage still paints it, which is what lets the crash
  // test check the screenshot path without showing a window.
  const target = visibleAppWindow() || (SMOKE && win && !win.isDestroyed() ? win : null);
  if (!target) {
    // A hidden or minimized window has no current picture. The frame is cleared here and from the
    // window's own hide/minimize/closed events so an old picture cannot travel with a later crash.
    diagnostics.clearFrame(lastFramePath);
    return;
  }
  frameBusy = true;
  try {
    const image = await target.webContents.capturePage();
    if (!image || image.isEmpty()) return;
    const size = image.getSize();
    const scaled = size.width > 1280 ? image.resize({ width: 1280 }) : image;
    const bytes = scaled.toJPEG(75);
    if (bytes.length) diagnostics.rememberFrame(bytes, Date.now(), lastFramePath);
  } catch {
    // a window that cannot be captured simply has no frame
  } finally {
    frameBusy = false;
  }
}

// The frame belongs to whatever was visible. Once that window is hidden, minimized or closed, the
// picture is stale; clear it immediately instead of waiting for the next capture tick.
function clearFrameWhenHidden(target) {
  const clear = () => {
    diagnostics.clearFrame(lastFramePath);
    if (target === win && frameTimer) {
      clearInterval(frameTimer);
      frameTimer = null;
    }
  };
  target.on("hide", clear);
  target.on("minimize", clear);
  target.on("blur", () => {
    if (target === win && frameTimer) {
      clearInterval(frameTimer);
      frameTimer = null;
    }
  });
  target.on("focus", () => { if (target === win) startCrashFrames(); });
  target.on("closed", clear);
}

function startCrashFrames() {
  if (frameTimer) return;
  if (!SMOKE && win && !win.isDestroyed() && !win.isFocused()) return;
  // Once a minute while focused: downscaled JPEG avoids waking the GPU for full-res PNG compression
  // when the window sits idle in the background.
  frameTimer = setInterval(() => { void captureCrashFrame(); }, 60_000);
  frameTimer.unref?.();
}

// The smoke run's crash check: capture the hidden window, crash its renderer, and report the record,
// the screenshot and the crashpad dump the shell collected. The window is never shown.
async function runCrashSmoke() {
  const before = new Set(diagnostics.listRecords(crashesRoot).map((dir) => path.basename(dir)));
  await captureCrashFrame();
  win.webContents.forcefullyCrashRenderer();
  const recordDeadline = Date.now() + 20000;
  let dir = null;
  while (Date.now() < recordDeadline) {
    dir = diagnostics.listRecords(crashesRoot).find((candidate) => !before.has(path.basename(candidate))) || null;
    if (dir) break;
    await delay(200);
  }
  if (!dir) return { ok: false, error: "no crash record was written" };
  let record = diagnostics.readRecord(dir);
  const dumpDeadline = Date.now() + 15000;
  while (Date.now() < dumpDeadline && (!record || !(record.minidumps || []).length)) {
    await delay(300);
    record = diagnostics.readRecord(dir);
  }
  return {
    ok: Boolean(record) && Boolean(record.screenshot) && (record.minidumps || []).length > 0,
    dir: path.basename(dir),
    files: fs.readdirSync(dir).sort(),
    reason: record?.reason ?? null,
    screenshot: record?.screenshot ?? null,
    minidumps: record?.minidumps ?? [],
    notes: record?.notes ?? [],
  };
}

// The export entry is the main-process menu and one IPC channel. The archive is written to the path the
// person picks; nothing here opens a socket. The confirmation exists because a screenshot and a dump are
// binary: known secrets are removed, but they cannot be redacted as reliably as text.
async function exportDiagnostics() {
  const parent = win && !win.isDestroyed() ? win : null;
  const message = (options) => (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
  const records = diagnostics.listRecords(crashesRoot);
  if (!records.length) {
    await message({ type: "info", title: "Diagnostics", message: "No crash reports to export",
      detail: "Nexon writes a record here when the app or one of its windows crashes." });
    return { ok: false, reason: "empty" };
  }
  const hasBinary = records.some((dir) => {
    const record = diagnostics.readRecord(dir);
    return Boolean(record?.screenshot) || (record?.minidumps || []).length > 0;
  });
  let includeBinary = true;
  if (hasBinary) {
    const answer = await message({
      type: "info", title: "Export diagnostics",
      message: "The archive includes a screenshot and crash dumps",
      detail: "These are binary files. Known secrets are removed, but they cannot be fully redacted. "
        + "The archive is written only to the location you choose; Nexon never uploads it.",
      buttons: ["Export", "Cancel"], defaultId: 0, cancelId: 1,
      checkboxLabel: "Include the screenshot and crash dumps", checkboxChecked: true,
    });
    if (answer.response !== 0) return { ok: false, canceled: true };
    includeBinary = answer.checkboxChecked !== false;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const suggested = path.join(app.getPath("documents"), `nexon-diagnostics-${stamp}.zip`);
  const chosen = parent
    ? await dialog.showSaveDialog(parent, { title: "Export diagnostics", defaultPath: suggested,
      filters: [{ name: "Zip archive", extensions: ["zip"] }] })
    : await dialog.showSaveDialog({ title: "Export diagnostics", defaultPath: suggested,
      filters: [{ name: "Zip archive", extensions: ["zip"] }] });
  if (chosen.canceled || !chosen.filePath) return { ok: false, canceled: true };
  const destination = /\.zip$/i.test(chosen.filePath) ? chosen.filePath : `${chosen.filePath}.zip`;
  try {
    const exported = await diagnostics.exportBundle({
      source: crashesRoot, destination, includeBinary, secrets: crashSecrets(),
    });
    return { ok: true, file: exported.file, bytes: exported.bytes };
  } catch (error) {
    console.error(`[nexon:desktop] diagnostics export failed: ${diagnostics.sanitize(error?.message ?? error)}`);
    await message({ type: "error", title: "Export diagnostics",
      message: "The diagnostics archive could not be written",
      detail: "The crash records are still in the app's data folder." });
    return { ok: false, error: "write-failed" };
  }
}

function startServer(bin) {
  return new Promise((resolve, reject) => {
    let out = "", err = "";
    // The child gets the resolved home (profile already applied) and no NEXON_PROFILE, so it does
    // not apply the profile a second time. An invalid profile stays in the environment so the
    // service reports the refusal itself.
    const baseHome = process.env.NEXON_HOME || path.join(os.homedir(), ".nexon");
    const serviceHome = nexonHomeDir();
    const serviceEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1", NEXON_HOME: serviceHome };
    if (process.env.NEXON_PROFILE !== undefined && serviceHome !== baseHome) delete serviceEnv.NEXON_PROFILE;
    const run = spawn(bin.command, bin.args, {
      // stdin is the pipe the service watches: when this app goes away, even by being killed, the
      // pipe closes and the service exits instead of staying behind holding the record.
      cwd: lastFolder(), stdio: ["pipe", "pipe", "pipe"],
      // On POSIX the service leads its own process group so a hard stop can end its whole tree;
      // Windows uses taskkill /T for the same thing.
      detached: process.platform !== "win32",
      // In a packaged app process.execPath is Electron itself; this makes it run the CLI as Node.
      env: serviceEnv,
    });
    serviceChild = run;
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      run.kill();
      finish(() => reject(new Error("Local service startup timed out (45 seconds).")));
    }, 45000);
    run.on("error", (error) => finish(() => reject(error)));
    run.stdout.on("data", (chunk) => {
      out += chunk;
      // The service may stay alive (a daemon that serves in this process): the address is the first line.
      const line = out.split("\n")[0];
      if (!line.trim().startsWith("{")) return;
      try {
        const server = JSON.parse(line);
        const url = new URL(server.url);
        if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.searchParams.get("token")) {
          throw new Error("The CLI returned an invalid local service address.");
        }
        finish(() => resolve({
          url: url.href,
          started: server.started === true,
          pid: Number(server.pid) || 0,
          startToken: typeof server.startToken === "string" ? server.startToken : "",
        }));
      } catch {
        // not the address yet
      }
    });
    run.stderr.on("data", (chunk) => { err = (err + chunk).slice(-4000); });
    run.on("exit", (code) => {
      if (settled) return;
      finish(() => reject(new Error(err.trim() || `nexon web --background exited with status ${code}`)));
    });
  });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

function readWebRecordRaw() {
  try {
    const home = nexonHomeDir();
    const raw = JSON.parse(fs.readFileSync(path.join(home, "web.json"), "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}

// Old records carry no token and are matched by pid; a record with a token names exactly one
// instance, so the same pid with another token is a different process that reused the pid.
function sameServiceInstance(record, pid, startToken) {
  if (!record || Number(record.pid) !== pid) return false;
  if (typeof record.startToken === "string" && record.startToken !== "") {
    return startToken === record.startToken;
  }
  return true;
}

function serviceProcessOwned(pid, startToken) {
  // A daemon this app spawned is tracked by its child handle: once it exited, a live pid is a
  // reused pid and must never be stopped.
  if (serviceChild && serviceChild.pid === pid) {
    if (serviceChild.exitCode !== null || serviceChild.signalCode !== null) return false;
    const record = readWebRecordRaw();
    if (record && Number(record.pid) === pid
      && typeof record.startToken === "string" && record.startToken !== ""
      && startToken && record.startToken !== startToken) return false;
    return true;
  }
  if (!startToken) return true;
  return sameServiceInstance(readWebRecordRaw(), pid, startToken);
}

// Ask the service to close its hub. This does not end the daemon process, so the pid check that follows decides.
async function requestShutdown(url) {
  try {
    const base = new URL(url);
    const reply = await fetch(`${base.origin}/api/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${base.searchParams.get("token")}`, "Content-Type": "application/json" },
      body: "{}", signal: AbortSignal.timeout(2000),
    });
    return reply.ok;
  } catch {
    return false;
  }
}

function killService(pid) {
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.on("error", resolve);
      killer.on("exit", resolve);
    });
  }
  return (async () => {
    // The daemon was spawned detached, so it leads its own process group: the group dies with it.
    try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
    await delay(500);
    if (!processAlive(pid)) return;
    try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  })();
}

// Stop the daemon only when this app started it. A service the user ran themselves must survive the app.
function stopService() {
  if (stoppingService) return stoppingService;
  const started = serviceStarted, pid = servicePid, url = address, startToken = serviceStartToken;
  serviceStarted = false;
  servicePid = 0;
  serviceStartToken = "";
  if (!started) return Promise.resolve();
  stoppingService = (async () => {
    const asked = url ? await requestShutdown(url) : false;
    if (asked) {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && processAlive(pid)) await delay(100);
    }
    if (processAlive(pid)) {
      if (!serviceProcessOwned(pid, startToken)) {
        console.error(`[nexon:desktop] not stopping pid ${pid}: it is no longer the service this app started`);
        return;
      }
      await killService(pid);
      if (processAlive(pid)) console.error(`[nexon:desktop] the local service (pid ${pid}) did not stop`);
    }
  })().catch((error) => {
    console.error(`[nexon:desktop] stopping the local service failed: ${diagnostics.sanitize(error?.message ?? error)}`);
  }).finally(() => { stoppingService = null; });
  return stoppingService;
}

// While the app is open it keeps the server alive and recovers it if it stops answering.
function keepServer(bin) {
  let misses = 0, checking = false;
  setInterval(async () => {
    if (!address || !win || restarting || checking) return;
    checking = true;
    try {
      const url = new URL(address);
      try {
        // Give the local service headroom during heavy git/stream work so it is not spuriously
        // restarted (which reloads the main window).
        const reply = await fetch(`${url.origin}/api/ping`, {
          headers: { Authorization: `Bearer ${url.searchParams.get("token")}` }, signal: AbortSignal.timeout(10_000),
        });
        if (reply.ok) {
          misses = 0;
        } else {
          misses += 1;
          console.error(`[nexon:desktop] service ping returned ${reply.status} (miss ${misses}/3)`);
        }
      } catch (error) {
        misses += 1;
        console.error(`[nexon:desktop] service ping missed (${misses}/3): ${diagnostics.sanitize(error?.message ?? error)}`);
      }
      // The three-miss grace is for a busy service, not for a dead one: a daemon this app started
      // that is gone will not come back by waiting, so a confirmed exit restarts at once instead of
      // costing three more minutes. Only a failed ping can mean the process is gone.
      const gone = misses > 0 && serviceStarted && servicePid > 0 && !processAlive(servicePid);
      const childExited = serviceStarted && serviceChild && serviceChild.pid === servicePid
        && (serviceChild.exitCode !== null || serviceChild.signalCode !== null);
      if (gone || childExited || misses >= 3) {
        misses = 0;
        console.error(gone || childExited
          ? "[nexon:desktop] restarting local service: its process is gone"
          : "[nexon:desktop] restarting local service after 3 consecutive missed pings");
        try { await restartService(bin); } catch { /* tried again in a minute */ }
      }
    } finally { checking = false; }
  }, 60_000);
}

const tell = (name, value) => { if (win && !win.isDestroyed?.()) win.webContents.send("command", name, value); };

function readSavedSettings() {
  try {
    const home = nexonHomeDir();
    const saved = JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8"));
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

function showMainWindow() {
  if (!win || win.isDestroyed?.()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  trayCtrl.update();
}

function hideMainWindow() {
  if (!win || win.isDestroyed?.()) return;
  win.hide();
  trayCtrl.update();
}

function quitApp() {
  app.isQuitting = true;
  app.quit();
}

const trayCtrl = createTrayController({
  Tray,
  Menu,
  nativeImage,
  iconPath: ICON,
  platform: process.platform,
  getLocale: () => readSavedSettings().language || "system",
  getSystemLocale: () => {
    try { return app.getLocale?.() || Intl.DateTimeFormat().resolvedOptions().locale || "en"; } catch { return "en"; }
  },
  isWindowVisible: () => Boolean(win && !win.isDestroyed?.() && win.isVisible() && !win.isMinimized()),
  onShowWindow: () => showMainWindow(),
  onHideWindow: () => hideMainWindow(),
  onNewChat: () => { showMainWindow(); tell("new"); },
  onQuickWindow: () => { try { showQuickWindow(); } catch { /* not ready */ } },
  onSettings: () => { showMainWindow(); tell("settings"); },
  onCheckUpdates: () => { showMainWindow(); tell("settings", "updates"); void checkForUpdate(true); },
  onQuit: () => quitApp(),
});

async function pickFolder() {
  const picked = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"] });
  if (picked.canceled || !picked.filePaths.length) return null;
  rememberFolder(picked.filePaths[0]);
  return picked.filePaths[0];
}

// The keys the app starts with, following the conventions of editors and browsers (new, open,
// search, settings, sidebar). A saved `keybindings` map in settings.json overrides any of them.
const KEY_DEFAULTS = {
  new: "CmdOrCtrl+N",
  settings: "CmdOrCtrl+,",
  folder: "CmdOrCtrl+O",
  find: "CmdOrCtrl+K",
  sidebar: "CmdOrCtrl+B",
  panel: "CmdOrCtrl+Shift+B",
};

/** Whether a saved value looks like an Electron accelerator; a value that does not is ignored. */
function looksLikeAccelerator(value) {
  const key = /^(?:.+\+)?([A-Za-z0-9]|F(?:[1-9]|1[0-2])|Plus|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|,|\.|\/|;|'|\[|\]|\\|-|=|`)$/;
  return typeof value === "string" && value.length > 0 && value.length <= 80
    && /^(?:(?:CommandOrControl|CmdOrCtrl|Command|Cmd|Control|Ctrl|Alt|Option|Shift|Super)\+)+/.test(value)
    && key.test(value);
}

/** The accelerator for one command: the person's saved key when it is usable, else the default. */
function keyAccelerator(action) {
  try {
    const home = nexonHomeDir();
    const saved = JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8")).keybindings;
    const value = saved && typeof saved === "object" ? saved[action] : null;
    if (looksLikeAccelerator(value)) return value;
  } catch {
    // No settings yet, or one that cannot be read: the defaults stand.
  }
  return KEY_DEFAULTS[action];
}

function buildMenu() {
  const mac = process.platform === "darwin";
  const settings = { label: "Settings…", accelerator: keyAccelerator("settings"), click: () => tell("settings") };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: "appMenu", submenu: [{ label: "About Nexon", click: () => tell("about") },
      { type: "separator" }, settings,
      { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" },
      { type: "separator" }, { role: "quit" }] }] : []),
    { label: "File", submenu: [
      { label: "New Session", accelerator: keyAccelerator("new"), click: () => tell("new") },
      { label: "Open Folder…", accelerator: keyAccelerator("folder"),
        click: async () => { const folder = await pickFolder(); if (folder) tell("folder", folder); } },
      { label: "Go Anywhere…", accelerator: keyAccelerator("find"), click: () => tell("find") },
      ...(mac ? [] : [{ type: "separator" }, settings, { type: "separator" }, { role: "quit" }]),
    ] },
    { label: "Edit", submenu: [
      { role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" },
      { role: "paste" }, { role: "selectAll" }, { type: "separator" },
      { label: "Find…", accelerator: "CmdOrCtrl+F", click: () => tell("find") },
    ] },
    { label: "View", submenu: [
      // Keep the same panel order and Alt+1..9/Alt+0 assignments as `panels/index.tsx`.
      ...[["review", "Review", "Alt+1"], ["files", "Files", "Alt+2"], ["image", "Picture", "Alt+3"],
        ["git", "Git", "Alt+4"], ["terminal", "Terminal", "Alt+5"], ["context", "Context", "Alt+6"],
        ["activity", "Activity", "Alt+7"], ["mcp", "MCP", "Alt+8"], ["trace", "Call trace", "Alt+9"],
        ["snapshots", "Checkpoints", "Alt+0"], ["browser", "Browser", null], ["subagents", "Sub-agents", null]]
        .map(([key, label, fallback]) => ({
          label,
          ...(fallback ? { accelerator: fallback } : {}),
          click: () => tell("workbench", key),
        })),
      { type: "separator" },
      { label: "Toggle Sidebar", accelerator: keyAccelerator("sidebar"), click: () => tell("sidebar") },
      { label: "Toggle Side Panel", accelerator: keyAccelerator("panel"), click: () => tell("panel") },
      { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
      { type: "separator" }, { role: "togglefullscreen" },
    ] },
    { role: "windowMenu" },
    { label: "Help", submenu: [
      { label: "About Nexon", click: () => tell("about") },
      { label: "Usage Help", click: () => tell("help") },
      { label: "Check for Updates…", click: () => tell("check-updates") },
      { type: "separator" },
      { label: "Export Diagnostics…", click: () => {
        exportDiagnostics().catch((error) => {
          console.error(`[nexon:desktop] diagnostics export failed: ${diagnostics.sanitize(error?.message ?? error)}`);
        });
      } },
    ] },
  ]));
}

// The page's own address with one query parameter switched: the hash carries the open session, so the
// kind of window has to travel in the query instead. The token is left out on purpose — a token
// address answers with a redirect to `/` and the query would be dropped with it. The cookie the first
// load set is what signs the request, and every window shares it.
function windowURL(kind) {
  if (!address) return null;
  const url = new URL(address);
  url.search = "";
  url.hash = "";
  url.searchParams.set("window", kind);
  return url.href;
}

// A child window can be opened before the main page's tokened address has finished its redirect and
// set the cookie, so the shell writes the same sign-in first; then the window works either way.
async function signInForChildren(url) {
  const token = new URL(address).searchParams.get("token") || "";
  if (!url || !token) return;
  await session.defaultSession.cookies.set({ url: new URL(url).origin, name: "nexon", value: token,
    path: "/", httpOnly: true, sameSite: "strict" });
}

function childWebPreferences() {
  return { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false,
    sandbox: true };
}

function developerModeEnabled() {
  if (DEVELOPMENT || process.env.NEXON_DEVTOOLS === "1") return true;
  try {
    const home = nexonHomeDir();
    return JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8")).developer_mode === true;
  } catch {
    return false;
  }
}

// Every window shows the service's own page: none of them may leave it, and a link meant for the
// outside belongs to the browser rather than to a window of this app.
function guardNavigation(contents) {
  contents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const key = String(input.key || "");
    const lower = key.toLowerCase();
    const mod = input.control || input.meta;
    if (!DEVELOPMENT) {
      if (key === "F5" || (!input.alt && mod && lower === "r")) {
        event.preventDefault();
        return;
      }
    }
    const isDevtoolsKey = key === "F12" || (mod && input.shift && (lower === "i" || lower === "j"))
      || (process.platform === "darwin" && input.meta && input.alt && (lower === "i" || lower === "j"));
    if (isDevtoolsKey && !developerModeEnabled()) {
      event.preventDefault();
    }
  });
  contents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//.test(target)) shell.openExternal(target);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, target) => {
    let targetOrigin = "";
    try { targetOrigin = new URL(target).origin; } catch { targetOrigin = ""; }
    if (targetOrigin !== allowedOrigin) {
      event.preventDefault();
      if (/^https?:\/\//.test(target)) shell.openExternal(target);
    }
  });
}

/* ---------------------------------------------------------------- the built-in browser */

/**
 * The same question once a name has been resolved: a public-looking name can answer with a
 * loopback address (nip.io and its kin), and the browser would then load this machine.
 */
async function hostReachesPrivate(value) {
  if (privateAddress(value)) return true;
  let host;
  try { host = new URL(value).hostname.replace(/^\[|\]$/g, ""); } catch { return true; }
  if (isAddressLiteral(host)) return false;
  try {
    const rows = await dns.promises.lookup(host, { all: true });
    return rows.some((row) => privateAddress(`http://${row.address.includes(":") ? `[${row.address}]` : row.address}/`));
  } catch {
    // A name this process could not resolve is not shown to be safe: the browser resolves names
    // its own way, so "no answer here" says nothing about where it would connect. The call fails
    // with a reason, the same as a name that resolves into the machine.
    return true;
  }
}

/**
 * The page the browser actions work on. A panel that is not drawn yet is asked for: the renderer
 * shows the browser column, and the call waits for the page it creates.
 */
async function browserPage() {
  if (browserContents && !browserContents.isDestroyed()) return browserContents;
  // "browser-show" opens the panel without the toggle meaning of the column's own button: a tool
  // call needs the panel to exist, not to flip whatever the person had open.
  if (win && !win.isDestroyed()) win.webContents.send("command", "browser-show");
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (app.isQuitting) return null;
    if (browserContents && !browserContents.isDestroyed()) return browserContents;
    await delay(150);
  }
  return null;
}

/**
 * One browser action, as the model's tool asks for it. Every answer is a plain object: a failed
 * action says why in words instead of throwing across the endpoint.
 */
async function runBrowserAction(action, args, control = {}) {
  if (typeof action !== "string" || action === "") return { ok: false, note: "no action was given" };
  const deadline = Number.isFinite(args.deadline_ms) ? Number(args.deadline_ms) : Date.now() + 40000;
  const cancelled = typeof control?.cancelled === "function" ? () => { try { return Boolean(control.cancelled()); } catch { return false; } } : () => false;
  const notStarted = (note) => ({ ok: false, note, phase: "not-started", uncertain: false });
  const sentUncertain = (note) => ({ ok: false, note, phase: "sent", uncertain: true });
  const committed = (extra = {}) => ({ ok: true, ...extra, phase: "committed", uncertain: false });
  const stoppedBeforeSend = (write) => {
    if (cancelled()) return write ? notStarted("the request was cancelled before the action was sent") : { ok: false, note: "the request was cancelled before the action was sent" };
    if (Date.now() >= deadline) return write ? notStarted("the request deadline passed before the action was sent") : { ok: false, note: "the request deadline passed before the action was sent" };
    return null;
  };
  const initialStop = stoppedBeforeSend(WRITE_BROWSER_ACTIONS.has(action));
  if (initialStop) return initialStop;

  if (action === "computer_overlay") {
    await computerOverlay.handle(args.event);
    return { ok: true };
  }

  if (action === "page_state") {
    // Whether the page can take input right now: a loading document is the signal the built-in
    // webview exposes. A read failure must not look writable; Electron's webview cannot observe
    // JavaScript dialogs here, so the answer says dialog support is unavailable. The answer names
    // this backend so the next write can refuse to run against a different browser.
    if (!browserContents) return { ok: true, loading: false, dialog: null, dialogSupported: false, backendIdentity: BUILTIN_BACKEND_IDENTITY };
    if (browserContents.isDestroyed()) {
      return { ok: false, error: "the browser page could not be read", note: "the browser page could not be read", dialogSupported: false, backendIdentity: BUILTIN_BACKEND_IDENTITY };
    }
    try {
      const url = browserContents.getURL();
      if (!url || url === "about:blank") return { ok: true, loading: false, dialog: null, dialogSupported: false, backendIdentity: BUILTIN_BACKEND_IDENTITY };
      return { ok: true, loading: browserContents.isLoading(), dialog: null, dialogSupported: false, backendIdentity: BUILTIN_BACKEND_IDENTITY };
    } catch (error) {
      return {
        ok: false,
        error: "the browser page could not be read",
        note: `the browser page could not be read: ${diagnostics.sanitize(error?.message ?? error)}`,
        dialogSupported: false,
        backendIdentity: BUILTIN_BACKEND_IDENTITY,
      };
    }
  }

  if (action === "open") {
    const url = browserAddress(args.url);
    if (url === null) return { ok: false, note: "only http and https addresses can be opened" };
    // The model may not aim the browser at this machine, the local network or a host outside the
    // network allowlist: a page reached that way can be an admin surface, or a cloud instance's
    // credentials. The address bar is the person's own way in and is not limited here. A name is
    // resolved first: a public-looking host that answers with a loopback address would load this
    // machine just the same.
    const refusedByRule = navigationRefusalReason(url);
    if (refusedByRule !== null) return { ok: false, note: refusedByRule };
    if (await hostReachesPrivate(url)) {
      return { ok: false, note: "the built-in browser will not open a local or private address, or a name that does not resolve" };
    }
    const contents = await browserPage();
    if (contents === null) return { ok: false, note: "the browser panel could not be opened" };
    // Loading is the navigation: it both goes to the address and waits for the page, so a second
    // open in an already-open panel moves it as well.
    const before = contents.getURL();
    const heldBefore = holdsOn(contents);
    try {
      await Promise.race([
        contents.loadURL(url),
        delay(Math.min(20000, Math.max(1, deadline - Date.now()))).then(() => Promise.reject(new Error("the page did not finish loading"))),
      ]);
    } catch (error) {
      // Where the page stands now and whether the rule held anything say what happened; the
      // cases are told apart in the rule module, where they can be tested without a window.
      return openLoadFailed({
        error: diagnostics.sanitize(error?.message ?? error),
        // Read from the error's own code: its message carries a URL the model chose.
        aborted: error?.code === "ERR_ABORTED" || error?.errno === -3,
        held: holdsOn(contents) > heldBefore,
        before,
        after: contents.isDestroyed() ? "" : contents.getURL(),
        title: contents.isDestroyed() ? "" : contents.getTitle(),
      });
    }
    if (contents.isDestroyed()) return { ok: false, note: "the browser closed while the page was loading" };
    // Where the page stands is read once more, the way a step through history is: a page can
    // replace what it was opened with.
    const landed = openLanded(contents.getURL(), contents.getTitle());
    if (landed.ok !== true) contents.stop();
    return landed;
  }

  const contents = await browserPage();
  if (contents === null) {
    return WRITE_BROWSER_ACTIONS.has(action)
      ? notStarted("the browser is not open")
      : { ok: false, note: "the browser is not open" };
  }

  if (action === "read") {
    const current = contents.getURL();
    if (!current || current === "about:blank") return { ok: false, note: "no page is open yet; open one first" };
    const beforeRead = stoppedBeforeSend(false);
    if (beforeRead) return beforeRead;
    const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const data = await contents.executeJavaScript(`(() => {
      const full = String(document.body ? document.body.innerText : "");
      const visible = (el) => {
        if (el.disabled || el.readOnly || el.getAttribute("aria-disabled") === "true") return false;
        if (!(el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable === true)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const nameOf = (el) => {
        const own = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "").trim();
        if (own) return own;
        if (el.id) {
          const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lab) return String(lab.innerText || "").trim();
        }
        const wrap = el.closest("label");
        if (wrap) return String(wrap.innerText || "").trim();
        return String(el.getAttribute("name") || el.getAttribute("type") || "text field").trim();
      };
      const inputs = [];
      for (const el of document.querySelectorAll('input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=tel],input[type=password],input[type=number],textarea,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"],[role="textbox"],[role="searchbox"]')) {
        if (!visible(el)) continue;
        const name = nameOf(el).replace(/\\s+/g, " ").trim().slice(0, 80);
        inputs.push(name);
        if (inputs.length >= 12) break;
      }
      const clickables = [];
      const seenClick = new Set();
      for (const el of document.querySelectorAll('a,button,[role="button"],[role="link"],[role="tab"],[role="menuitem"],input[type="submit"],input[type="button"],summary')) {
        if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const txt = String(el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\\s+/g, " ").trim().slice(0, 80);
        if (txt && !seenClick.has(txt)) { seenClick.add(txt); clickables.push(txt); }
        if (clickables.length >= 24) break;
      }
      return {
        url: location.href,
        title: document.title,
        total: full.length,
        text: full.slice(${offset}, ${offset + 20000}),
        controls: { inputs, clickables },
      };
    })()`, false);
    const documentId = String(data?.url ?? current);
    if (documentId !== browserReadDocument) {
      browserReadDocument = documentId;
      browserReadRevision = 0;
    }
    browserReadRevision += 1;
    return {
      ok: true,
      url: String(data?.url ?? "").slice(0, 300),
      title: String(data?.title ?? "").slice(0, 300),
      text: String(data?.text ?? ""),
      total: Number.isFinite(data?.total) ? Number(data.total) : undefined,
      controls: data?.controls,
      documentId: documentId.slice(0, 300),
      revision: browserReadRevision,
    };
  }

  if (action === "screenshot") {
    const current = contents.getURL();
    if (!current || current === "about:blank") return { ok: false, note: "no page is open yet; open one first" };
    const beforeShot = stoppedBeforeSend(false);
    if (beforeShot) return beforeShot;
    let shot = await contents.capturePage();
    if (contents.isDestroyed()) return { ok: false, note: "the browser closed while capturing" };
    // The page may have navigated while the capture was taken: the image belongs to the old page
    // and must be discarded rather than reported as the new target.
    if (contents.getURL() !== current) {
      return { ok: false, code: "target_changed", note: "the page changed while the screenshot was captured; the image was discarded" };
    }
    const size = shot.getSize();
    if (size.width > 1280) shot = shot.resize({ width: 1280 });
    const jpeg = shot.toJPEG(82);
    return {
      ok: true,
      url: contents.getURL().slice(0, 300),
      title: contents.getTitle().slice(0, 300),
      image: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
    };
  }

  if (action === "wait") {
    const current = contents.getURL();
    if (!current || current === "about:blank") return { ok: false, note: "no page is open yet; open one first" };
    const wanted = typeof args.text === "string" ? args.text.trim() : "";
    const explicitTimeout = typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms);
    const timeoutMs = explicitTimeout
      ? Math.max(200, Math.min(10000, Math.round(args.timeout_ms)))
      : (wanted ? 5000 : 1000);
    const waitDeadline = Math.min(Date.now() + timeoutMs, deadline);
    if (wanted) {
      while (!contents.isDestroyed() && Date.now() < waitDeadline) {
        const found = await contents.executeJavaScript(
          `String(document.body ? document.body.innerText : "").includes(${JSON.stringify(wanted)})`,
          false,
        ).catch(() => false);
        if (found) return { ok: true, url: contents.getURL(), observed: true };
        await delay(Math.min(150, Math.max(0, waitDeadline - Date.now())));
      }
      if (contents.isDestroyed()) return { ok: false, note: "the browser closed while waiting" };
      return { ok: false, note: Date.now() >= deadline ? "the request deadline passed while waiting" : `text did not appear within ${timeoutMs} ms` };
    }
    if (explicitTimeout) {
      while (!contents.isDestroyed() && Date.now() < waitDeadline) {
        await delay(Math.min(150, Math.max(0, waitDeadline - Date.now())));
      }
    } else {
      while (!contents.isDestroyed() && Date.now() < waitDeadline) {
        if (!contents.isLoading() && waitDeadline - Date.now() <= timeoutMs - 200) break;
        await delay(Math.min(150, Math.max(0, waitDeadline - Date.now())));
      }
    }
    if (contents.isDestroyed()) return { ok: false, note: "the browser closed while waiting" };
    return { ok: true, url: contents.getURL(), observed: true };
  }

  if (action === "click") {
    const text = typeof args.text === "string" ? args.text.slice(0, 500) : "";
    if (text.trim() === "") return notStarted("no text was given to click");
    const beforeClick = stoppedBeforeSend(true);
    if (beforeClick) return beforeClick;
    const before = contents.getURL();
    const heldBefore = holdsOn(contents);
    const result = await contents.executeJavaScript(`(() => {
      const norm = (s) => String(s || "")
        .replace(/[。．]/g, ".")
        .replace(/[，、]/g, ",")
        .replace(/[：]/g, ":")
        .replace(/[；]/g, ";")
        .replace(/[！]/g, "!")
        .replace(/[？]/g, "?")
        .replace(/[（]/g, "(")
        .replace(/[）]/g, ")")
        .replace(/\\s+/g, " ")
        .trim()
        .toLowerCase();
      const compact = (s) => norm(s).replace(/[\\s.,:;!?()'"\`]+/g, "");
      const wanted = norm(${JSON.stringify(text)});
      const wantedCompact = compact(${JSON.stringify(text)});
      const name = (el) => String(el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("title") || "").trim();
      const isUsable = (el) => {
        if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && name(el) !== "";
      };
      const primary = Array.from(document.querySelectorAll(
        'a,button,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[role="checkbox"],[role="radio"],input[type="submit"],input[type="button"],summary,label'
      )).filter(isUsable);
      const findHit = (list) =>
        list.find((el) => norm(name(el)) === wanted)
        ?? list.find((el) => norm(name(el)).includes(wanted))
        ?? (wantedCompact ? list.find((el) => compact(name(el)) === wantedCompact) ?? list.find((el) => compact(name(el)).includes(wantedCompact)) : null);
      let hit = findHit(primary);
      if (!hit) {
        const extra = Array.from(document.querySelectorAll('[tabindex]:not([tabindex="-1"]),[data-testid],[onclick],[aria-label]')).filter(isUsable);
        hit = findHit(extra);
      }
      if (!hit) return { ok: false, note: "nothing clickable says that" };
      hit.scrollIntoView({ block: "center", inline: "center" });
      hit.click();
      return { ok: true, text: name(hit).slice(0, 300) };
    })()`, true);
    if (!result || result.ok !== true) return notStarted(String(result?.note ?? "nothing clickable says that"));
    // Let any triggered navigation or SPA route settle briefly before returning, while enforcing
    // the same landing/redirect guard as history steps.
    await delay(Math.min(150, Math.max(0, deadline - Date.now())));
    if (Date.now() >= deadline) return sentUncertain("the click was sent but did not finish before the request deadline");
    for (const end = Math.min(Date.now() + 3000, deadline); !contents.isDestroyed() && contents.isLoading() && Date.now() < end;) {
      await delay(100);
    }
    if (contents.isDestroyed()) return sentUncertain("the browser closed while the click was running");
    const outcome = historyStepOutcome({ before, after: contents.getURL(), held: holdsOn(contents) - heldBefore });
    if (outcome.ok !== true) {
      contents.stop();
      return { ...outcome, phase: "committed", uncertain: false };
    }
    // Nothing of the page is echoed: the element's own label is page-written text, and the result
    // line the service writes already says what was asked for.
    return committed({ url: contents.getURL() });
  }

  if (action === "type") {
    const value = typeof args.text === "string" ? args.text : "";
    if (value === "") return notStarted("no text was given to type");
    const label = typeof args.label === "string" ? args.label.slice(0, 300) : "";
    const fieldIndex = typeof args.index === "number" && Number.isInteger(args.index) ? args.index : null;
    const beforeType = stoppedBeforeSend(true);
    if (beforeType) return beforeType;
    const result = await contents.executeJavaScript(`(() => {
      const value = ${JSON.stringify(value)};
      const wanted = ${JSON.stringify(label)}.trim().toLowerCase();
      const fieldIndex = ${fieldIndex === null ? "null" : fieldIndex};
      // Text fields only: a file input cannot take a value, and a checkbox would be checked by it.
      const fields = Array.from(document.querySelectorAll(
        'input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=tel],input[type=password],input[type=number],textarea,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"],[role="textbox"],[role="searchbox"]'
      )).filter((el) => {
        if (el.disabled || el.readOnly || el.getAttribute("aria-disabled") === "true") return false;
        if (!(el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable === true)) return false;
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      });
      const nameOf = (el) => {
        const own = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "").trim();
        if (own) return own;
        if (el.id) {
          const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (label) return String(label.innerText || "").trim();
        }
        const wrapping = el.closest("label");
        if (wrapping) return String(wrapping.innerText || "").trim();
        return String(el.getAttribute("name") || el.getAttribute("type") || "text field").trim();
      };
      const normName = (el) => nameOf(el).replace(/\\s+/g, " ").trim().toLowerCase();
      let field = null;
      if (fieldIndex !== null) {
        if (!Number.isInteger(fieldIndex) || fieldIndex < 0 || fieldIndex >= fields.length) {
          return { ok: false, phase: "not-started", uncertain: false, note: "there is no text field at index " + fieldIndex };
        }
        field = fields[fieldIndex];
        if (wanted && !normName(field).includes(wanted)) {
          return { ok: false, phase: "not-started", uncertain: false, note: "the text field at index " + fieldIndex + " is not named that" };
        }
      } else if (wanted) {
        const exact = fields.filter((el) => normName(el) === wanted);
        if (exact.length === 1) field = exact[0];
        else if (exact.length > 1) return { ok: false, phase: "not-started", uncertain: false, note: "more than one text field is named that; pass index to choose one" };
        else {
          const partial = fields.filter((el) => normName(el).includes(wanted));
          if (partial.length === 1) field = partial[0];
          else if (partial.length > 1) return { ok: false, phase: "not-started", uncertain: false, note: "more than one text field matches that; use an exact name or pass index" };
          else return { ok: false, phase: "not-started", uncertain: false, note: "no text field is named that" };
        }
      } else {
        const active = document.activeElement;
        field = active && fields.includes(active) ? active : null;
        if (!field) return { ok: false, phase: "not-started", uncertain: false, note: "no text field is focused; name the field or pass index" };
      }
      if (!field) return { ok: false, phase: "not-started", uncertain: false, note: "no text field is visible" };
      field.scrollIntoView({ block: "center", inline: "center" });
      field.focus();
      const normText = (s) => String(s || "").replace(/\\s+/g, " ").trim();
      if (field.isContentEditable || (field.getAttribute("role") === "textbox" && field.tagName !== "INPUT" && field.tagName !== "TEXTAREA")) {
        const probe = normText(value).slice(0, 24);
        const landed = () => !probe || normText(field.innerText || field.textContent || "").includes(probe);
        const selectWhole = () => {
          const sel = window.getSelection();
          if (!sel) return;
          const range = document.createRange();
          range.selectNodeContents(field);
          sel.removeAllRanges();
          sel.addRange(range);
        };
        selectWhole();
        document.execCommand("insertText", false, value);
        if (!landed()) {
          selectWhole();
          try {
            field.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: value, bubbles: true, cancelable: true }));
          } catch {}
        }
        if (!landed()) {
          selectWhole();
          try {
            const dt = new DataTransfer();
            dt.setData("text/plain", value);
            field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
          } catch {}
        }
        if (!landed()) {
          return { ok: false, phase: "sent", uncertain: true, note: "the rich text editor did not accept the text" };
        }
      } else {
        const proto = field.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(field, value); else field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.dispatchEvent(new Event("change", { bubbles: true }));
        if (field.value !== value && !(field.type === "number" && field.value !== "")) {
          return { ok: false, phase: "sent", uncertain: true, note: "the field did not take the text" };
        }
      }
      return { ok: true, text: nameOf(field).slice(0, 300) };
    })()`, true);
    if (!result || result.ok !== true) {
      const phase = result?.phase === "sent" ? "sent" : "not-started";
      return { ok: false, note: String(result?.note ?? "no text field is visible"), phase, uncertain: phase === "sent" };
    }
    // The field's own name is page-written text and is not echoed. Which field took the text is
    // said only when the model did not name one: the result line already names the field it asked for.
    return committed({ url: contents.getURL(), note: label ? "" : "into the field in focus" });
  }

  if (action === "scroll") {
    const current = contents.getURL();
    if (!current || current === "about:blank") return { ok: false, note: "no page is open yet; open one first" };
    const beforeScroll = stoppedBeforeSend(false);
    if (beforeScroll) return beforeScroll;
    const direction = typeof args.direction === "string" ? args.direction : "down";
    const pos = await contents.executeJavaScript(`(() => {
      const step = Math.max(240, Math.round(window.innerHeight * 0.8));
      if (${JSON.stringify(direction)} === "top") window.scrollTo(0, 0);
      else if (${JSON.stringify(direction)} === "bottom") window.scrollTo(0, document.documentElement.scrollHeight);
      else if (${JSON.stringify(direction)} === "up") window.scrollBy(0, -step);
      else window.scrollBy(0, step);
      return { y: Math.round(window.scrollY), max: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)) };
    })()`, true);
    const note = pos && typeof pos.y === "number" ? `(scroll ${pos.y}/${pos.max}px)` : "";
    return { ok: true, url: contents.getURL(), note };
  }

  if (action === "swipe") {
    const current = contents.getURL();
    if (!current || current === "about:blank") return notStarted("no page is open yet; open one first");
    const beforeSwipe = stoppedBeforeSend(true);
    if (beforeSwipe) return beforeSwipe;
    const direction = ["left", "right", "up", "down"].includes(String(args.direction))
      ? String(args.direction)
      : "left";
    const before = contents.getURL();
    const heldBefore = holdsOn(contents);
    const swiped = await browserTouch.swipe(contents, direction);
    if (!swiped.ok) {
      const outcome = historyStepOutcome({ before, after: contents.isDestroyed() ? "" : contents.getURL(), held: holdsOn(contents) - heldBefore });
      if (outcome.ok !== true) {
        if (!contents.isDestroyed()) contents.stop();
        return { ...outcome, phase: "sent", uncertain: true, note: outcome.note || swiped.note };
      }
      return swiped.uncertain
        ? sentUncertain(swiped.note || "the touch swipe could not be sent")
        : notStarted(swiped.note || "the touch swipe could not be sent");
    }
    await delay(Math.min(180, Math.max(0, deadline - Date.now())));
    if (contents.isDestroyed()) return sentUncertain("the browser closed while swiping");
    if (Date.now() >= deadline) return sentUncertain("the touch gesture was sent but did not finish before the request deadline");
    const outcome = historyStepOutcome({ before, after: contents.getURL(), held: holdsOn(contents) - heldBefore });
    if (outcome.ok !== true) {
      contents.stop();
      return { ...outcome, phase: "sent", uncertain: true };
    }
    // The gesture was sent but the page change was not observed: sent/uncertain, without claiming
    // an observation that did not happen.
    return { ok: true, url: contents.getURL(), note: swiped.note, phase: "sent", uncertain: true };
  }

  if (action === "press") {
    const current = contents.getURL();
    if (!current || current === "about:blank") return notStarted("no page is open yet; open one first");
    const beforePress = stoppedBeforeSend(true);
    if (beforePress) return beforePress;
    const rawKey = String(args.key ?? "");
    const before = contents.getURL();
    const heldBefore = holdsOn(contents);
    try { contents.focus(); } catch { /* focus is best effort */ }
    if (rawKey === "Ctrl+A") {
      const modifiers = [process.platform === "darwin" ? "meta" : "control"];
      contents.sendInputEvent({ type: "keyDown", keyCode: "A", modifiers });
      contents.sendInputEvent({ type: "keyUp", keyCode: "A", modifiers });
    } else {
      const keyCode = rawKey === "Enter" ? "Return" : rawKey;
      contents.sendInputEvent({ type: "keyDown", keyCode });
      if (keyCode === "Return") contents.sendInputEvent({ type: "char", keyCode: "\r" });
      else if (keyCode === "Space") contents.sendInputEvent({ type: "char", keyCode: " " });
      contents.sendInputEvent({ type: "keyUp", keyCode });
    }
    await delay(Math.min(150, Math.max(0, deadline - Date.now())));
    if (Date.now() >= deadline) return sentUncertain("the key was sent but did not finish before the request deadline");
    for (const end = Math.min(Date.now() + 3000, deadline); !contents.isDestroyed() && contents.isLoading() && Date.now() < end;) {
      await delay(100);
    }
    if (contents.isDestroyed()) return sentUncertain("the browser closed while pressing the key");
    const outcome = historyStepOutcome({ before, after: contents.getURL(), held: holdsOn(contents) - heldBefore });
    if (outcome.ok !== true) {
      contents.stop();
      return { ...outcome, phase: "committed", uncertain: false };
    }
    return committed({ url: contents.getURL() });
  }

  if (action === "back" || action === "forward") {
    const beforeHistory = stoppedBeforeSend(false);
    if (beforeHistory) return beforeHistory;
    const history = contents.navigationHistory;
    const can = action === "back" ? history.canGoBack() : history.canGoForward();
    if (!can) return { ok: false, note: action === "back" ? "there is no earlier page" : "there is no later page" };
    // The decisions live in the rule module, where they can be tested without a window: this
    // only reads what Electron knows and steps.
    const entry = history.getEntryAtIndex(history.getActiveIndex() + (action === "forward" ? 1 : -1));
    const refusal = historyStepRefused(entry !== null && entry !== undefined ? entry.url : "");
    if (refusal !== null) return { ok: false, note: refusal };
    const before = contents.getURL();
    const heldBefore = holdsOn(contents);
    if (action === "back") history.goBack(); else history.goForward();
    // The wait ends once the page shown changes, or once the rule holds something on the way: a
    // slow page gets a moment, not a fixed pause.
    for (const end = Date.now() + 2000; !contents.isDestroyed() && contents.getURL() === before
      && holdsOn(contents) === heldBefore && Date.now() < end;) await delay(100);
    if (contents.isDestroyed()) return { ok: false, note: "the browser closed on the way" };
    const outcome = historyStepOutcome({ before, after: contents.getURL(), held: holdsOn(contents) - heldBefore });
    if (outcome.ok !== true) contents.stop();
    return outcome;
  }

  if (action === "reload") {
    const beforeReload = stoppedBeforeSend(false);
    if (beforeReload) return beforeReload;
    contents.reload();
    return { ok: true, url: contents.getURL() };
  }

  if (action === "stop") {
    const beforeStop = stoppedBeforeSend(true);
    if (beforeStop) return beforeStop;
    contents.stop();
    return committed({ url: contents.getURL() });
  }

  return { ok: false, note: `unknown action: ${action}` };
}

/**
 * The endpoint the local service reaches: a loopback address and a secret this app made, so no
 * other program on the machine can drive the browser. It answers one action per request.
 */
function startBrowserControl() {
  if (browserServer !== null) return;
  browserToken = crypto.randomBytes(24).toString("hex");
  browserServer = http.createServer((req, res) => {
    const reply = (status, body) => {
      if (res.writableEnded) return;
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };
    // The caller may go away while its request is still on the way in: nothing is answered then.
    req.on("error", () => { if (!res.writableEnded) res.destroy(); });
    if (req.method !== "POST" || req.url !== "/api/browser") return reply(404, { ok: false });
    const expected = Buffer.from(`Bearer ${browserToken}`);
    const given = Buffer.from(String(req.headers.authorization ?? ""));
    // Compared in a way whose time does not depend on where two values first differ.
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      return reply(403, { ok: false, note: "not this app" });
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > 65536) {
        tooLarge = true;
        reply(413, { ok: false, note: "the body is too large" });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return;
      let args = null;
      try { args = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return reply(400, { ok: false, note: "the body is not JSON" }); }
      if (!args || typeof args !== "object" || Array.isArray(args)) return reply(400, { ok: false, note: "the body is not an object" });
      const target = typeof args.target === "string" ? args.target : "builtin";
      // The caller going away (timeout or cancel) stops the built-in action before it sends input,
      // and tells the extension to cancel the command it may already have received.
      let cancelled = false;
      const controller = new AbortController();
      res.on("close", () => {
        if (res.writableEnded) return;
        cancelled = true;
        controller.abort();
      });
      const run = async () => {
        const expectBackend = typeof args.expectBackend === "string" && args.expectBackend ? args.expectBackend : "";
        if (args.action !== "computer_overlay" && (target === "chrome" || target === "edge" || target === "auto")) {
          ensureExtensionBridge();
          if (target === "auto") {
            // One backend is chosen for this request inside the bridge (the first ready extension),
            // and the built-in browser is used only when no extension was connected at all. The
            // bridge checks expectBackend against the extension it actually selected.
            const answer = await extensionBridge.request(args, "auto", { signal: controller.signal });
            if (answer?.ok || !/no .*extension is connected/i.test(String(answer?.note || ""))) {
              return normalizeWriteResult(args.action, answer);
            }
          }
          if (target === "chrome" || target === "edge") {
            return normalizeWriteResult(args.action, await extensionBridge.request(args, target, { signal: controller.signal }));
          }
        }
        // The built-in browser is the backend actually handling this request: a write checked
        // against an extension (or another backend) must not run here after a switch.
        if (expectBackend && expectBackend !== BUILTIN_BACKEND_IDENTITY && args.action !== "computer_overlay") {
          return backendChangedResult();
        }
        const contents = browserContents;
        const beforeRefusals = refusalsOn(contents);
        const result = await runBrowserAction(args.action, args, { cancelled: () => cancelled });
        const refused = refusalsOn(contents) > beforeRefusals ? lastRefusal(contents) : null;
        if (!refused || !result || typeof result !== "object" || Array.isArray(result)) {
          return markBuiltin(normalizeWriteResult(args.action, result));
        }
        const note = typeof result.note === "string" ? result.note : "";
        if (note.includes(refused.reason)) return markBuiltin(normalizeWriteResult(args.action, result));
        return markBuiltin(normalizeWriteResult(args.action, { ...result, note: note ? `${note}; ${refused.reason}` : refused.reason }));
      };
      void run().then(
        (result) => reply(200, result),
        (error) => reply(500, { ok: false, note: diagnostics.sanitize(error?.message ?? error) }),
      );
    });
  });
  browserServer.on("error", (error) => {
    console.error(`[nexon:desktop] browser control: ${diagnostics.sanitize(error?.message ?? error)}`);
  });
  // Match or slightly exceed the service-side 40s bridge timeout so opening + loading doesn't drop mid-call.
  browserServer.requestTimeout = 45000;
  browserServer.headersTimeout = 10000;
  browserServer.maxConnections = 8;
  browserServer.listen(0, "127.0.0.1");
  browserServer.unref?.();
}

function ensureExtensionBridge() {
  if (extensionBridge) return extensionBridge;
  extensionBridge = createExtensionBridge({
    userData: app.getPath("userData"),
    log: (message) => console.error(`[nexon:desktop] ${diagnostics.sanitize(message)}`),
    // A first connection is confirmed by the person in the desktop window, with the same one-time
    // code the extension popup shows.
    requestPairing: async ({ browser, version, code }) => {
      const name = browser === "edge" ? "Microsoft Edge" : "Google Chrome";
      const options = {
        type: "question",
        title: "Nexon browser extension",
        message: `Allow the ${name} extension to connect?`,
        detail: `The extension shows this pairing code: ${code}. Allow only if the code matches the one in the ${name} extension popup.${version ? ` (version ${version})` : ""}`,
        buttons: ["Allow", "Deny"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      };
      try {
        if (win && !win.isDestroyed()) {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
          const answer = await dialog.showMessageBox(win, options);
          return answer.response === 0;
        }
        const answer = await dialog.showMessageBox(options);
        return answer.response === 0;
      } catch {
        return false;
      }
    },
  });
  void extensionBridge.start();
  return extensionBridge;
}

/** Tells the service where this app's browser answers. A service that restarted needs it again. */
async function registerBrowserBridge() {
  startBrowserControl();
  ensureExtensionBridge();
  // The port is the one the system gave the listener, known only once it is listening.
  if (!browserServer.listening) await new Promise((resolve) => browserServer.once("listening", resolve));
  const port = browserServer.address()?.port ?? 0;
  if (!address || port === 0 || !browserToken) return;
  try {
    const service = new URL(address);
    const token = service.searchParams.get("token");
    if (!token) return;
    const reply = await fetch(`${service.origin}/api/browser/bridge`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ url: `http://127.0.0.1:${port}`, token: browserToken }),
    });
    if (!reply.ok) console.error(`[nexon:desktop] browser bridge: the service answered ${reply.status}`);
  } catch (error) {
    console.error(`[nexon:desktop] browser bridge failed: ${diagnostics.sanitize(error?.message ?? error)}`);
  }
}

/**
 * Every webview is the browser panel's page, and only it: one partition, no preload, no node, no
 * nested webview, no popup. Electron copies `params` into `webPreferences` before this event, so
 * the partition is forced there too: setting `params` alone would not reach the guest's session.
 */
function guardWebviewAttach(event, webPreferences, params) {
  delete webPreferences.preload;
  delete params.allowpopups;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.contextIsolation = true;
  webPreferences.sandbox = true;
  webPreferences.webSecurity = true;
  webPreferences.webviewTag = false;
  webPreferences.disablePopups = true;
  webPreferences.partition = BROWSER_PARTITION;
  params.partition = BROWSER_PARTITION;
  // An initial address goes through no navigation event; it is checked here instead with the
  // same rules the page's own navigations get (including the network allowlist).
  const src = String(params.src ?? "");
  if (src !== "" && src !== "about:blank" && navigationRefusalReason(src, false) !== null) {
    event.preventDefault();
  }
}

// The approval question is always the card in the conversation, in the main window. The separate
// window it used to open here was removed on 2026-12-13: it appeared whenever the main window was
// not focused and stayed up beside the card after the person came back.

// A small, borderless launcher over the screen the main window is on. Reopening it shows the same
// window instead of building a second one, and the caret goes back into its field.
const QUICK_FIELD = "(() => { const el = document.querySelector('[data-testid=quick-field]')"
  + " || document.querySelector('textarea, input'); if (el) { el.focus(); return true; } return false; })()";

function revealQuickWindow() {
  if (!quickWin || quickWin.isDestroyed()) return;
  cancelQuickIdleClose();
  // Asked for again on every raise, at the level that sits above everything else: a window that
  // has been put away and shown again is not always kept topmost by the system, and this one
  // exists to sit over whatever the person is doing.
  quickWin.setAlwaysOnTop(true, "screen-saver");
  quickWin.show();
  quickWin.moveTop();
  quickWin.focus();
  quickWin.webContents.focus();
  // The window may have been put away with its field no longer focused: give the field the caret
  // back. A page that has no such field simply keeps the document focus.
  quickWin.webContents.executeJavaScript(QUICK_FIELD).catch(() => {});
  // The page re-reads which conversation is open each time the window is raised: the main window
  // may have moved on while this one was away.
  quickWin.webContents.executeJavaScript("window.dispatchEvent(new Event('nexon-quick-shown'))").catch(() => {});
}

function showQuickWindow() {
  const url = windowURL("quick");
  if (!url) return { ok: false };
  if (quickWin && !quickWin.isDestroyed()) {
    if (quickWin.isMinimized()) quickWin.restore();
    revealQuickWindow();
    return { ok: true };
  }
  const reference = win && !win.isDestroyed()
    ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay();
  const area = reference.workArea;
  const width = Math.min(680, Math.max(420, area.width - 80));
  const height = 148;
  quickWin = new BrowserWindow({
    width, height,
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    show: false, frame: false, resizable: false, movable: true, minimizable: false, maximizable: false,
    fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, title: "Nexon",
    backgroundColor: preStartBackground(readSavedSettings(), nativeTheme?.shouldUseDarkColors),
    webPreferences: childWebPreferences(),
  });
  quickWin.setMenuBarVisibility(false);
  if (process.platform === "darwin") quickWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  quickWin.once("ready-to-show", revealQuickWindow);
  quickWin.on("closed", () => { quickWin = null; });
  clearFrameWhenHidden(quickWin);
  guardNavigation(quickWin.webContents);
  quickWin.webContents.on("render-process-gone", (_event, details) => reportCrash("renderer", details, "quick"));
  const opened = quickWin;
  signInForChildren(url).catch(() => {}).then(() => {
    if (!opened.isDestroyed()) return opened.loadURL(url);
  }).catch(
    (error) => console.error(`[nexon:desktop] quick window failed: ${diagnostics.sanitize(error?.message ?? error)}`));
  return { ok: true };
}

// A global shortcut is tried in order, so an accelerator another application already owns does not
// leave the quick window unreachable. Every candidate avoids the menus above and the page's own keys.
const QUICK_SHORTCUTS = ["CommandOrControl+Shift+Space",
  ...(process.platform === "darwin" ? ["CommandOrControl+Shift+J"] : ["CommandOrControl+Alt+Space"]),
  "CommandOrControl+Alt+J"];

function registerQuickShortcut() {
  for (const accelerator of QUICK_SHORTCUTS) {
    try {
      if (globalShortcut.register(accelerator, () => { showQuickWindow(); })) {
        quickShortcut = accelerator;
        break;
      }
    } catch {
      // an accelerator this runtime refuses is simply not the one to use
    }
  }
  if (quickShortcut) console.error(`[nexon:desktop] quick window shortcut: ${quickShortcut}`);
  else console.error("[nexon:desktop] no global shortcut for the quick window is available");
}

// The file viewer gets a session of its own, so its policy never applies to the app window and its
// storage goes away with the app. The handler answers only the ids this process put in the map.
/**
 * The page a file opens in: the text and nothing else. It has a theme of its own, given by the
 * caller, because the window's own background follows the system while the app may be on either
 * theme — an unstyled page on a dark system was a black window with white text beside a light app.
 */
function fileViewHtml(dark) {
  const bg = dark ? "#16181c" : "#fbfaf5";
  const fg = dark ? "#f5f2e8" : "#23262d";
  const edge = dark ? "#2b2f37" : "#e6e2d6";
  return "<!doctype html><html><head><meta charset=\"utf-8\"><title>Nexon</title>"
    + `<style>:root{color-scheme:${dark ? "dark" : "light"}}`
    + `html,body{margin:0;height:100%;background:${bg};color:${fg}}`
    + "body{padding:16px 20px;box-sizing:border-box}"
    + "#nexon-file-content{margin:0;font:12.5px/1.65 ui-monospace,SFMono-Regular,Consolas,monospace;"
    + "white-space:pre-wrap;overflow-wrap:anywhere;tab-size:2}"
    + `::selection{background:${dark ? "#3a4150" : "#d9d3c1"}}`
    + `@media (prefers-color-scheme: light){body{border-top:1px solid ${edge}}}`
    + "</style></head><body><pre id=\"nexon-file-content\"></pre></body></html>";
}

function viewSession() {
  if (fileSession) return fileSession;
  fileSession = session.fromPartition("nexon-file-view");
  fileSession.protocol.handle(FILE_SCHEME, (request) => {
    let id = "";
    try { id = new URL(request.url).hostname; } catch { id = ""; }
    const body = id ? filePages.get(id) : null;
    if (!body) {
      return new Response("Not found", { status: 404, headers: {
        "Content-Type": "text/plain; charset=utf-8", "Content-Security-Policy": FILE_POLICY } });
    }
    return new Response(body, { status: 200, headers: {
      "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": FILE_POLICY,
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  });
  return fileSession;
}

function openFileWindow(payload) {
  const title = typeof payload?.title === "string" && payload.title.trim()
    ? payload.title.slice(0, 300) : "Nexon";
  const text = typeof payload?.text === "string" ? payload.text : null;
  if (text === null) return { ok: false, error: "invalid" };
  if (text.length > FILE_TEXT_LIMIT) return { ok: false, error: "too-large" };
  const dark = payload?.dark === true;
  const id = crypto.randomUUID().toLowerCase();
  filePages.set(id, fileViewHtml(dark));
  const window = new BrowserWindow({
    width: 860, height: 640, minWidth: 360, minHeight: 240, show: false, title,
    autoHideMenuBar: true, backgroundColor: dark ? "#16181c" : "#fbfaf5",
    webPreferences: { session: viewSession(), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  fileWindows.add(window);
  window.setMenuBarVisibility(false);
  // The served document may not replace the name the caller gave this window.
  window.on("page-title-updated", (event) => event.preventDefault());
  window.on("closed", () => { filePages.delete(id); fileWindows.delete(window); });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("render-process-gone", (_event, details) => reportCrash("renderer", details, "file"));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.once("ready-to-show", () => { if (!window.isDestroyed()) window.show(); });
  // The file is text and only text: the value is handed to `textContent` as a JavaScript string
  // literal, so a `<script>` in the file arrives as characters and never becomes an element. Every
  // completed load gets the text again, so a reload of the view does not end up blank.
  const injection = "(() => { const node = document.getElementById(\"nexon-file-content\");"
    + " if (!node) return false; node.textContent = " + JSON.stringify(text) + "; return true; })()";
  window.webContents.on("did-finish-load", () => {
    if (window.isDestroyed()) return;
    window.webContents.executeJavaScript(injection).then((shown) => {
      if (!shown) console.error("[nexon:desktop] the file window has no content node");
    }).catch((error) => console.error(`[nexon:desktop] file window injection failed: ${diagnostics.sanitize(error?.message ?? error)}`));
  });
  window.loadURL(`${FILE_SCHEME}://${id}/`).catch((error) => {
    console.error(`[nexon:desktop] file window failed: ${diagnostics.sanitize(error?.message ?? error)}`);
  });
  return { ok: true };
}

function createWindow(url) {
  allowedOrigin = new URL(url).origin;
  // A first run has no remembered bounds: open a comfortably wide window, centred on the screen
  // and never larger than the screen's own work area. Remembered bounds win over all of it.
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(area.width, Math.max(1100, Math.min(1680, Math.round(area.width * 0.84))));
  const height = Math.min(area.height, Math.max(720, Math.min(1050, Math.round(area.height * 0.88))));
  const bounds = {
    width, height,
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.round((area.height - height) / 2),
    ...(readState().bounds || {}),
  };
  const mac = process.platform === "darwin";
  win = new BrowserWindow({
    width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y, minWidth: 420,
    minHeight: 480, show: false, title: "Nexon", icon: ICON,
    // The page's own theme decides the first frame; following the OS here made a light theme
    // flash dark on a dark system.
    backgroundColor: preStartBackground(readSavedSettings(), nativeTheme?.shouldUseDarkColors),
    // The page draws its own title bar, menus and caption buttons; macOS keeps its native
    // traffic lights and menu bar (hiddenInset), so only the bar itself is ours there.
    frame: mac,
    ...(mac ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 12 } } : {}),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false,
      // Chromium's own PDF viewer is the only plugin this build carries, and the files panel draws
      // a PDF in a frame of its own. The document is drawn by the viewer's plugin surface, with no
      // Node and no script access to this page.
      sandbox: true, webviewTag: true, plugins: true },
  });
  // The caption glyph follows the real window state, including the OS restoring a maximized window.
  win.on("maximize", () => win?.webContents.send("window-maximized", true));
  win.on("unmaximize", () => win?.webContents.send("window-maximized", false));
  win.on("close", (event) => {
    if (!SMOKE && !win.isFullScreen()) remember({ bounds: win.getNormalBounds() });
    const rendererReady = Boolean(win && !win.isDestroyed?.() && !win.webContents.isDestroyed?.() && !win.webContents.isCrashed?.());
    const decision = decideCloseAction({
      isQuitting: Boolean(app.isQuitting),
      smoke: SMOKE,
      closeAction: normalizeCloseAction(readSavedSettings().close_action),
      trayAvailable: trayCtrl.hasTray(),
      rendererReady,
    });
    if (decision === "allow") return;
    if (decision === "quit") {
      app.isQuitting = true;
      return;
    }
    if (decision === "minimize") {
      event.preventDefault();
      hideMainWindow();
      return;
    }
    event.preventDefault();
    if (decision === "ask") {
      showMainWindow();
      tell("confirm-close");
      return;
    }
    void dialog.showMessageBox(win, {
      type: "question",
      title: "Nexon",
      message: "Close Nexon?",
      detail: "Minimize to the system tray to keep background tasks running, or quit completely.",
      buttons: ["Minimize to tray", "Quit", "Cancel"],
      defaultId: 0,
      cancelId: 2,
    }).then((answer) => {
      if (answer.response === 0) hideMainWindow();
      else if (answer.response === 1) quitApp();
    }).catch(() => quitApp());
  });
  win.on("show", () => trayCtrl.update());
  win.on("hide", () => trayCtrl.update());
  win.on("minimize", () => trayCtrl.update());
  win.on("restore", () => trayCtrl.update());
  // A page that is loaded again reports the conversations afresh. A reload does not fire
  // did-start-loading, and switching conversations inside the page does (it moves the page's own
  // anchor), so the dot is cleared on a navigation that replaces the document, and only then.
  win.webContents.on("did-start-navigation", (details) => {
    // The same-document flag is the position arguments' `isInPlace`; the event's own fields are the
    // ones Electron keeps.
    if (details.isMainFrame && !details.isSameDocument) taskbarBadge.set(null);
  });
  // A hidden notice window is still a window: if it survived the main window, window-all-closed
  // would never fire and the app would keep running with nothing visible left to close.
  win.on("closed", () => { try { notices.dispose(); } catch { /* quitting */ } });
  win.on("focus", () => {
    notices.clear();
    unseenTurns = 0;
    win.flashFrame(false);
    // The main window draws the same card: a modal prompt must not stay up beside it. The child's own
    // focus is left alone, so a pseudo-modal window that still emits a parent focus event survives.
    if (approvalWin && !approvalWin.isDestroyed() && !approvalWin.isFocused()) approvalWin.close();
  });
  guardNavigation(win.webContents);
  win.webContents.on("will-attach-webview", guardWebviewAttach);
  win.webContents.on("render-process-gone", (_event, details) => reportCrash("renderer", details, "main"));
  startCrashFrames();
  clearFrameWhenHidden(win);
  win.webContents.once("did-finish-load", () => {
    const first = setTimeout(() => { void captureCrashFrame(); }, 1500);
    first.unref?.();
  });
  if (SMOKE) {
    // A smoke run must never hold the console: whatever happens, it reports and leaves.
    const watchdog = setTimeout(() => {
      console.error("[nexon:desktop] smoke watchdog: giving up");
      try { serviceChild?.kill(); } catch { /* gone */ }
      stopService().finally(() => app.exit(3));
    }, process.env.NEXON_DESKTOP_TOUR === "1" || process.env.NEXON_DESKTOP_MOTION === "1"
      || process.env.NEXON_DESKTOP_STATES === "1" || process.env.NEXON_DESKTOP_WINDOWS === "1" ? 300000 : 120000);
    win.webContents.once("did-finish-load", async () => {
      try {
      await win.webContents.executeJavaScript("new Promise(resolve => {const started = Date.now(); "
        + "const check = () => window.__nexonReady === true || Date.now() - started > 15000 "
        + "? resolve() : setTimeout(check, 100); check();})");
      const report = await win.webContents.executeJavaScript(
        "({title: document.title, page: Boolean(document.querySelector('#root')?.childElementCount), "
        + "bridge: typeof window.nexonDesktop?.pickFolder, "
        + "diagnosticsBridge: typeof window.nexonDesktop?.exportDiagnostics, "
        + "ready: window.__nexonReady === true, "
        + "sessions: document.querySelectorAll('aside button').length, "
        + "text: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 160)})");
      // A hidden window never dispatches focus events, so a step that leaves a field would look like a
      // broken blur handler. Show the window when a run needs the real focus behaviour.
      if (process.env.NEXON_DESKTOP_SHOW === "1") {
        win.show();
        win.focus();
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
      if (process.env.NEXON_DESKTOP_MOCK === "1") {   // a whole turn through the page, against the scripted model
        await win.webContents.executeJavaScript(`
          (() => {
            const field = document.querySelector("textarea");
            const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
            set.call(field, "hello from the desktop test");
            field.dispatchEvent(new Event("input", { bubbles: true }));
            document.querySelector("form button[type=submit]")?.click();
          })()`);
        await win.webContents.executeJavaScript("new Promise(resolve => {const started = Date.now(); "
          + "const check = () => /hello-from-mock/.test(document.body.innerText) || Date.now() - started > 25000 "
          + "? resolve() : setTimeout(check, 100); check();})");
        if (process.env.NEXON_DESKTOP_MOCK_MUTATE === "1") {   // the permission card: allow the change
          await win.webContents.executeJavaScript("new Promise(resolve => {const started = Date.now(); "
            + "const check = () => [...document.querySelectorAll('button')].some((b) => /允许一次|Allow once/.test(b.textContent || '')) "
            + "|| Date.now() - started > 15000 ? resolve() : setTimeout(check, 100); check();})");
          await win.webContents.executeJavaScript("(() => {"
            + "const button = [...document.querySelectorAll('button')].find((b) => /允许一次|Allow once/.test(b.textContent || ''));"
            + "button?.click(); })()");
          await win.webContents.executeJavaScript("new Promise(resolve => {const started = Date.now(); "
            + "const check = () => /Done/.test(document.body.innerText) || Date.now() - started > 20000 "
            + "? resolve() : setTimeout(check, 100); check();})");
        }
        report.turn = await win.webContents.executeJavaScript("({"
          + "text: document.body.innerText.replace(/\\s+/g, ' ').slice(-260), "
          // The plan is drawn once, from the session state; the fence the model wrote must not show as JSON.
          + "plan: /Check the folder/.test(document.body.innerText), "
          + "planJsonShown: /\"status\":/.test(document.body.innerText), "
          + "activity: /print a marker/.test(document.body.innerText)})");
      }
      if (process.env.NEXON_DESKTOP_SETTINGS === "1") {   // the settings page opens and shows its sections
        await win.webContents.executeJavaScript(
          "window.dispatchEvent(new KeyboardEvent('keydown', {key: ',', ctrlKey: true, bubbles: true}))");
        await win.webContents.executeJavaScript("new Promise(resolve => {const started = Date.now(); "
          + "const check = () => document.querySelector('[data-testid=settings-page]') || Date.now() - started > 5000 "
          + "? resolve() : setTimeout(check, 50); check();})");
        report.settings = await win.webContents.executeJavaScript(
          "document.querySelector('[data-testid=settings-page]')?.innerText.replace(/\\s+/g, ' ').slice(0, 240) || ''");
      }
      if (process.env.NEXON_DESKTOP_PROBE === "1") {   // the page's own chrome: title bar, sidebar, empty state, settings input
        const wait = (expression, ms = 5000) => win.webContents.executeJavaScript(
          `new Promise(resolve => {const started = Date.now(); const check = () => (${expression}) `
          + `|| Date.now() - started > ${ms} ? resolve(Boolean(${expression})) : setTimeout(check, 50); check();})`);
        const mark = (label) => console.error(`[probe] ${label}`);   // a stalled step names itself in the log
        mark("chrome");
        report.chrome = await win.webContents.executeJavaScript(`({
          titleBar: Boolean(document.querySelector('[data-testid=title-bar]')),
          captionButtons: document.querySelectorAll('[data-testid=caption-button]').length,
          menus: document.querySelectorAll('[data-testid=menu-trigger]').length,
          emptyState: document.querySelector('[data-testid=empty-state]')?.innerText.replace(/\\s+/g, ' ').trim() || '',
          sidebar: Boolean(document.querySelector('[data-testid=sidebar]')),
          tree: document.querySelectorAll('[data-testid=sidebar] [role=treeitem]').length,
        })`);
        // The title bar's logo is the sidebar's one control: a click collapses the panel, another brings it back.
        await win.webContents.executeJavaScript(
          "document.querySelector('[data-testid=titlebar-sidebar-toggle]')?.click()");
        await wait("document.querySelector('[data-testid=sidebar]')?.dataset.state === 'collapsed'");
        report.chrome.collapsed = await win.webContents.executeJavaScript(`({
          sidebar: Boolean(document.querySelector('[data-testid=sidebar]')),
          state: document.querySelector('[data-testid=sidebar]')?.dataset.state || '',
          headerText: document.querySelector('[data-testid=thread-header]')?.innerText.replace(/\\s+/g, ' ').trim() || '',
        })`);
        await win.webContents.executeJavaScript(
          "document.querySelector('[data-testid=titlebar-sidebar-toggle]')?.click()");
        await wait("document.querySelector('[data-testid=sidebar]')?.dataset.state === 'expanded'");
        // The side panels must render inside the app, not only type-check: Alt+1 opens the first one.
        mark("panel");
        await win.webContents.executeJavaScript(
          "window.dispatchEvent(new KeyboardEvent('keydown', {key: '1', altKey: true, bubbles: true}))");
        // Wait for the panel's own data, so the report shows what it renders and not its spinner.
        await wait("[...document.querySelectorAll('aside')].some(el => !el.dataset.testid && el.querySelector('h2') "
          + "&& !/加载中|Loading/.test(el.innerText))", 10000);
        report.chrome.panel = await win.webContents.executeJavaScript(`(() => {
          const panel = [...document.querySelectorAll('aside')].find(el => !el.dataset.testid && el.querySelector('h2'));
          if (!panel) return { missing: true };
          return {
            title: panel.querySelector('h2')?.textContent?.trim() || '',
            text: panel.innerText.replace(/\\s+/g, ' ').trim().slice(0, 200),
          };
        })()`);
        await win.webContents.executeJavaScript(
          "window.dispatchEvent(new KeyboardEvent('keydown', {key: '1', altKey: true, bubbles: true}))");
        // The terminal panel must be a real system terminal: a shell picker, tabs and an xterm surface.
        mark("terminal");
        await win.webContents.executeJavaScript(
          "window.dispatchEvent(new KeyboardEvent('keydown', {key: '3', altKey: true, bubbles: true}))");
        await wait("[...document.querySelectorAll('aside')].some(el => !el.dataset.testid && el.querySelector('h2') "
          + "&& !/加载中|Loading/.test(el.innerText))", 12000);
        report.chrome.terminal = await win.webContents.executeJavaScript(`(() => {
          const panel = [...document.querySelectorAll('aside')].find(el => !el.dataset.testid && el.querySelector('h2'));
          if (!panel) return { missing: true };
          return {
            title: panel.querySelector('h2')?.textContent?.trim() || '',
            tabs: panel.querySelectorAll('[role=tab]').length,
            picker: panel.querySelectorAll('[aria-haspopup="listbox"]').length,
            xterm: Boolean(panel.querySelector('.xterm')),
            text: panel.innerText.replace(/\\s+/g, ' ').trim().slice(0, 160),
          };
        })()`);
        await win.webContents.executeJavaScript(
          "window.dispatchEvent(new KeyboardEvent('keydown', {key: '3', altKey: true, bubbles: true}))");
        // A settings field must take real keystrokes, not only programmatic value changes. The models
        // page is the list of providers, so the field is the catalogue's search: letters narrow the
        // list as they arrive, and clearing the field brings every preset back.
        mark("model");
        await win.webContents.executeJavaScript(
          "window.dispatchEvent(new KeyboardEvent('keydown', {key: ',', ctrlKey: true, bubbles: true}))");
        await wait("document.querySelector('[data-testid=settings-page]')");
        await win.webContents.executeJavaScript(
          "document.querySelector('[data-testid=settings-page-models]')?.click()");
        await wait("document.querySelector('[data-testid=provider-search]')");
        const catalogue = "document.querySelectorAll('[data-testid^=\"provider-preset-\"]').length";
        const searchField = "document.querySelector('[data-testid=provider-search]')";
        report.chrome.model = await win.webContents.executeJavaScript(`(() => {
          const input = ${searchField};
          if (!input) return { missing: true };
          input.focus();
          return { focused: document.activeElement === input, readOnly: input.readOnly, disabled: input.disabled,
            inert: Boolean(document.body.inert), before: ${catalogue} };
        })()`);
        const typeKeys = async (keys) => {
          for (const key of keys) {
            win.webContents.sendInputEvent({ type: "keyDown", keyCode: key });
            win.webContents.sendInputEvent({ type: "char", keyCode: key });
            win.webContents.sendInputEvent({ type: "keyUp", keyCode: key });
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
        };
        const settle = () => new Promise((resolve) => setTimeout(resolve, 500));
        // Settings is a page, not a dialog: what stays open behind its own popups is the page itself.
        const dialogOpen = () => win.webContents.executeJavaScript("Boolean(document.querySelector('[data-testid=settings-page]'))");

        // Phase 1: what was typed narrows the list.
        await typeKeys(["d", "e", "e", "p"]);
        report.chrome.model.afterTyping = await win.webContents.executeJavaScript(
          `({ value: ${searchField}?.value ?? '', shown: ${catalogue} })`);

        // Phase 2: clearing the field the way a script does brings the list back.
        await win.webContents.executeJavaScript(`(() => { const el = ${searchField};
          if (!el) return; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        await settle();
        report.chrome.model.afterClear = await win.webContents.executeJavaScript(`({ value: ${searchField}?.value ?? '', shown: ${catalogue} })`);
        report.chrome.model.dialogOpen = await dialogOpen();
        // The walkthrough starts from the main window, so the settings page is left again here.
        win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
        win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
        await wait("!document.querySelector('[data-testid=settings-page]')", 3000);
        report.chrome.model.closedAfter = !(await dialogOpen());
        mark("model-done");
      }
      if (process.env.NEXON_DESKTOP_TOUR === "1") {   // a scripted walk through every feature, recorded step by step
        const { runTour } = require("./scripts/tour.js");
        // The walkthrough needs the folder the service was started in: the page can be showing
        // "no project" while memory and schedules still belong to that folder.
        report.tour = await runTour(win, { folder: lastFolder() });
      }
      if (process.env.NEXON_DESKTOP_MOTION === "1") {   // the session page's motion: triangles, the plan ring, the About card
        const { runMotionProbe } = require("./scripts/motion-probe.js");
        report.motion = await runMotionProbe(win);
      }
      if (process.env.NEXON_DESKTOP_STATES === "1") {   // what the page shows for each way a turn can end
        const { runStates } = require("./scripts/states.js");
        report.states = await runStates(win);
      }
      if (process.env.NEXON_DESKTOP_WINDOWS === "1") {   // the windows that are not the workspace
        const { runWindowsProbe } = require("./scripts/windows-probe.js");
        report.windows = await runWindowsProbe(win, {
          approvalWin: () => approvalWin,
          quickWin: () => quickWin,
          fileWindows,
        });
      }
      if (process.env.NEXON_DESKTOP_SHOT) {        // a hidden window paints nothing on Windows: show it for the picture
        win.show();
        await new Promise((resolve) => setTimeout(resolve, process.env.NEXON_DESKTOP_MOCK === "1" ? 4000 : 3000));
        fs.writeFileSync(process.env.NEXON_DESKTOP_SHOT, (await win.webContents.capturePage()).toPNG());
      }
      if (process.env.NEXON_DESKTOP_CRASH_TEST === "1") {   // a real renderer crash against the diagnostics path
        report.crash = await runCrashSmoke();
      }
      console.log(JSON.stringify(report));
      // The scripted service is a child of this process; a smoke run must not leave it holding the console.
      if (process.env.NEXON_DESKTOP_MOCK === "1") { try { serviceChild?.kill(); } catch { /* gone */ } }
      // app.exit skips before-quit: stop the daemon this run started before leaving.
      await stopService();
      const crashOk = process.env.NEXON_DESKTOP_CRASH_TEST === "1" ? report.crash?.ok === true : true;
      app.exit(report.page && report.ready && crashOk ? 0 : 1);
      } catch (failure) {
        console.error(`[nexon:desktop] smoke failed: ${diagnostics.sanitize(failure?.message || failure)}`);
        await stopService();
        app.exit(2);
      } finally {
        clearTimeout(watchdog);
      }
    });
  }
  if (!SMOKE) {
    let shown = false;
    const reveal = () => {
      if (shown || !win || win.isDestroyed()) return;
      shown = true;
      win.show();
    };
    win.once("ready-to-show", reveal);
    win.webContents.once("did-finish-load", reveal);
    win.webContents.once("did-fail-load", reveal);
  }
  win.webContents.on("did-fail-load", (_event, code, description, url) => {
    console.error(diagnostics.sanitize(`[nexon:desktop] load failed ${code} ${description} ${url}`));
    if (SMOKE) stopService().finally(() => app.exit(4));
  });
  win.webContents.on("console-message", (_event, level, message) => {
    if (SMOKE || level >= 2) console.error(`[nexon:page] ${diagnostics.sanitize(message)}`);
  });
  win.loadURL(url).catch((err) => console.error(`[nexon:desktop] ${diagnostics.sanitize(err.message)}`));
  win.webContents.on("did-navigate-in-page", (_event, target, isMainFrame) => {
    if (isMainFrame) {
      const url = new URL(target);
      if (url.origin === allowedOrigin) remember({ session: url.hash });
    }
  });
  win.on("closed", () => {
    win = null;
    // The main window is the application: its children must not outlive it, or a hidden launcher or a
    // file view would keep the process (and the local service) alive with no window of its own.
    try { computerOverlay.close(); } catch { /* quitting */ }
    for (const child of [approvalWin, quickWin, ...fileWindows]) {
      try { if (child && !child.isDestroyed()) child.destroy(); } catch { /* closing */ }
    }
    approvalWin = null; quickWin = null; approvalData = null;
    fileWindows.clear(); filePages.clear();
  });
}

ipcMain.handle("pick-folder", (event) => { assertTrusted(event); return pickFolder(); });

// The faces installed on this machine, for the Appearance page's font pickers. Read asynchronously
// once per run so the Electron main thread never stalls on `reg` / `fc-list`.
const FONT_STYLE_SUFFIX = /\s+(?:Bold Italic|Bold Oblique|Light Italic|Medium Italic|Heavy Italic|Semi ?Bold|Extra ?Light|Extra ?Bold|Regular|Italic|Oblique|Bold|Light|Medium|Thin|Heavy)$/i;
let systemFontsCache = null;
let systemFontsPending = null;
function normalizeFontFamily(raw) {
  const original = String(raw ?? "").trim();
  let name = original.replace(/\s*\((?:TrueType|OpenType|All res|TrueType Collection|Variable)\)\s*$/i, "").trim();
  if (!name) return "";
  let previous;
  do {
    previous = name;
    name = name.replace(FONT_STYLE_SUFFIX, "").trim();
  } while (name && name !== previous);
  return name || original;
}
async function listSystemFonts() {
  if (systemFontsCache) return systemFontsCache;
  if (systemFontsPending) return systemFontsPending;
  systemFontsPending = (async () => {
    const names = new Set();
    const add = (raw) => {
      const name = normalizeFontFamily(raw);
      if (name && name.length <= 80) names.add(name);
    };
    try {
      if (process.platform === "win32") {
        for (const root of ["HKLM", "HKCU"]) {
          let output = "";
          try {
            const res = await execFileAsync("reg", ["query", `${root}\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts`], {
              encoding: "utf8", timeout: 5000, windowsHide: true,
            });
            output = res.stdout ?? "";
          } catch { /* a root that has no font table contributes none */ }
          for (const line of output.split(/\r?\n/)) {
            const match = /^\s{4}(.+?)\s{2,}REG_SZ\s+/.exec(line);
            if (match) add(match[1]);
          }
        }
      } else if (process.platform === "darwin") {
        const dirs = ["/System/Library/Fonts", "/System/Library/Fonts/Supplemental", "/Library/Fonts", path.join(os.homedir(), "Library", "Fonts")];
        for (const dir of dirs) {
          try {
            for (const entry of await fs.promises.readdir(dir)) {
              if (!/\.(?:ttf|otf|ttc|dfont)$/i.test(entry)) continue;
              add(entry.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " "));
            }
          } catch { /* unreadable directory contributes none */ }
        }
      } else if (process.platform === "linux") {
        try {
          const res = await execFileAsync("fc-list", [":", "family"], { encoding: "utf8", timeout: 5000 });
          for (const line of (res.stdout ?? "").split(/\r?\n/)) {
            for (const part of line.split(",")) add(part);
          }
        } catch { /* fc-list absent: built-in choices remain */ }
      }
    } catch { /* an unreadable list leaves the built-in choices */ }
    systemFontsCache = [...names].sort((a, b) => a.localeCompare(b));
    return systemFontsCache;
  })().finally(() => { systemFontsPending = null; });
  return systemFontsPending;
}
ipcMain.handle("fonts:list", (event) => (trusted(event) ? listSystemFonts() : []));

// The extra windows. The file window is opened by the main window only; the quick window and the
// target it asks about may also come from the quick window itself. There is no approval window:
// the question is the card in the conversation.
let quickIdleTimer = null;
function scheduleQuickIdleClose() {
  if (quickIdleTimer) clearTimeout(quickIdleTimer);
  quickIdleTimer = setTimeout(() => {
    quickIdleTimer = null;
    if (quickWin && !quickWin.isDestroyed() && !quickWin.isVisible()) quickWin.close();
  }, 10 * 60_000);
  quickIdleTimer.unref?.();
}
function cancelQuickIdleClose() {
  if (!quickIdleTimer) return;
  clearTimeout(quickIdleTimer);
  quickIdleTimer = null;
}

ipcMain.handle("quick-window", (event) => {
  if (!knownWindow(event)) return { ok: false };
  cancelQuickIdleClose();
  return showQuickWindow();
});
ipcMain.handle("quick-target", (event) => {
  if (!knownWindow(event) || !win || win.isDestroyed()) return { sessionId: null };
  let hash = "";
  try { hash = new URL(win.webContents.getURL()).hash; } catch { hash = ""; }
  return { sessionId: hash.slice(1) || null };
});
ipcMain.handle("hide-window", (event) => {
  // The quick window is hidden and reused. A modal prompt is closed instead: a hidden modal would
  // leave the main window blocked by a parent nobody can see.
  if (approvalWin && !approvalWin.isDestroyed() && event.sender === approvalWin.webContents) {
    approvalWin.close();
    return { ok: true };
  }
  if (!quickWin || quickWin.isDestroyed() || event.sender !== quickWin.webContents) return { ok: false };
  quickWin.hide();
  scheduleQuickIdleClose();
  return { ok: true };
});
ipcMain.handle("open-file-window", (event, payload) => {
  assertTrusted(event);
  return openFileWindow(payload);
});

// A saved keybinding reaches the window's menu list only after it is rebuilt: the menu was built
// at start-up from the settings that existed then.
ipcMain.handle("menu-rebuild", (event) => {
  assertTrusted(event);
  buildMenu();
  return { ok: true };
});

// The page's own title bar: window controls, the handful of commands a self-drawn menu cannot do itself
// (reload, devtools, zoom, fullscreen, quit) and the clipboard, which the page may not read directly.
const PAGE_COMMANDS = {
  reload: () => {
    if (!DEVELOPMENT) return false;
    win?.webContents.reload();
    return true;
  },
  devtools: () => {
    if (!developerModeEnabled()) return false;
    win?.webContents.toggleDevTools();
    return true;
  },
  "zoom-in": () => { win?.webContents.setZoomLevel(win.webContents.getZoomLevel() + 0.5); return true; },
  "zoom-out": () => { win?.webContents.setZoomLevel(win.webContents.getZoomLevel() - 0.5); return true; },
  "zoom-reset": () => { win?.webContents.setZoomLevel(0); return true; },
  fullscreen: () => { win?.setFullScreen(!win.isFullScreen()); return true; },
  quit: () => { quitApp(); return true; },
};
ipcMain.handle("window-minimize", (event) => { if (trusted(event)) win?.minimize(); });
ipcMain.handle("window-toggle-maximize", (event) => {
  if (!trusted(event) || !win) return;
  if (win.isMaximized()) win.unmaximize(); else win.maximize();
});
// A window closes itself: the caption button of the main window, and the prompt's own "close" after
// it has been answered, must not close one another.
ipcMain.handle("window-close", (event) => {
  if (approvalWin && !approvalWin.isDestroyed() && event.sender === approvalWin.webContents) {
    approvalWin.close();
    return;
  }
  if (quickWin && !quickWin.isDestroyed() && event.sender === quickWin.webContents) {
    quickWin.close();
    return;
  }
  if (trusted(event)) win?.close();
});
ipcMain.handle("window-close-action", (event, action) => {
  if (!trusted(event)) return { ok: false };
  if (action === "minimize") {
    if (trayCtrl.hasTray()) {
      hideMainWindow();
      return { ok: true };
    }
    quitApp();
    return { ok: true };
  }
  if (action === "quit") {
    quitApp();
    return { ok: true };
  }
  return { ok: false };
});
ipcMain.handle("sync-tray", (event) => {
  if (!trusted(event)) return { ok: false };
  return { ok: trayCtrl.update() };
});
ipcMain.handle("window-is-maximized", (event) => (trusted(event) ? Boolean(win?.isMaximized()) : false));
ipcMain.handle("page-command", (event, name) => {
  if (!trusted(event)) return { ok: false };
  const run = PAGE_COMMANDS[String(name)];
  if (!run) return { ok: false };
  return { ok: run() !== false };
});
ipcMain.handle("pick-file", async (event) => {
  if (!trusted(event)) return null;
  const result = await dialog.showOpenDialog(win, { properties: ["openFile"] });
  return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
});
ipcMain.handle("pick-application", async (event) => {
  if (!trusted(event)) return null;
  const options = process.platform === "win32"
    ? { properties: ["openFile"], filters: [{ name: "Applications", extensions: ["exe"] }] }
    : process.platform === "darwin"
      ? { properties: ["openFile"], defaultPath: "/Applications" }
      : { properties: ["openFile"] };
  const result = await dialog.showOpenDialog(win, options);
  return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
});
ipcMain.handle("browser-clear-data", async (event) => {
  if (!trusted(event)) return { ok: false, reason: "not trusted" };
  const target = session.fromPartition(BROWSER_PARTITION);
  try {
    await target.clearStorageData();
    await target.cookies.flushStore();
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("browser-extension-status", (event) => (trusted(event) ? ensureExtensionBridge().status() : null));
ipcMain.handle("browser-extension-install", (event, browser) => {
  if (!trusted(event)) return { ok: false, note: "not trusted" };
  return ensureExtensionBridge().install(String(browser || ""));
});
ipcMain.handle("browser-extension-uninstall", (event, browser) => {
  if (!trusted(event)) return { ok: false, note: "not trusted" };
  return ensureExtensionBridge().uninstall(String(browser || ""));
});
ipcMain.handle("browser-extension-open-page", (event, browser) => {
  if (!trusted(event)) return { ok: false, note: "not trusted" };
  return ensureExtensionBridge().openExtensionsPage(String(browser || ""));
});
ipcMain.handle("browser-extension-open-folder", async (event, browser) => {
  if (!trusted(event)) return { ok: false, note: "not trusted" };
  const row = ensureExtensionBridge().status().browsers.find((item) => item.id === browser);
  if (!row?.extensionInstalled) return { ok: false, note: "the extension has not been installed yet" };
  try {
    const error = await shell.openPath(row.extensionPath);
    return error ? { ok: false, note: error } : { ok: true };
  } catch (error) {
    return { ok: false, note: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("clipboard-read-text", (event) => (trusted(event) ? clipboard.readText() : ""));
ipcMain.handle("clipboard-write-text", (event, text) => {
  if (trusted(event)) clipboard.writeText(String(text ?? "").slice(0, 1_000_000));
});
ipcMain.handle("open-external", (event, url) => {
  if (!trusted(event)) return false;
  const target = browserAddress(url);
  if (target === null) return false;
  void shell.openExternal(target);
  return true;
});
ipcMain.handle("open-image-system", async (event, payload) => {
  if (!trusted(event)) return { ok: false, note: "not trusted" };
  const dataUrl = typeof payload?.dataUrl === "string" ? payload.dataUrl : "";
  const match = /^data:image\/(png|jpeg|jpg|gif|webp|bmp);base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(dataUrl);
  if (!match) return { ok: false, note: "unsupported image data" };
  const ext = match[1].toLowerCase() === "jpeg" ? "jpg" : match[1].toLowerCase();
  const buf = Buffer.from(match[2], "base64");
  if (buf.length === 0 || buf.length > 32 * 1024 * 1024) return { ok: false, note: "image size out of range" };
  try {
    const dir = path.join(os.tmpdir(), "nexon-image-preview");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
    const filePath = path.join(dir, `nexon-${hash}.${ext}`);
    if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, buf, { mode: 0o600 });
    const error = await shell.openPath(filePath);
    return error ? { ok: false, note: error } : { ok: true };
  } catch (error) {
    return { ok: false, note: error instanceof Error ? error.message : String(error) };
  }
});
// The folder the service runs in: the one that was opened, or the home folder when none was. This is
// where a conversation started from the empty page begins, so it is what the page's side panels read.
// The quick window starts a conversation here when none is open, so it may ask too.
ipcMain.handle("last-folder", (event) => {
  if (!knownWindow(event)) throw new Error("Untrusted window");
  return lastFolder();
});
ipcMain.on("folder", (event, folder) => { if (trusted(event)) rememberFolder(folder); });
ipcMain.on("focus", (event) => {
  if (!trusted(event) || !win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});
const notices = createNotices({ BrowserWindow, screen: require("electron").screen, platform: process.platform,
  onOpen(id) {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (id === "__schedules__") tell("schedules");
    else if (id === "__automations__") tell("automations");
    else if (id === "__updates__") tell("settings", "updates");
    else if (id) tell("session", id);
  } });
const computerOverlay = createOverlay({ BrowserWindow, screen: require("electron").screen, platform: process.platform });
ipcMain.on("notify", (event, title, body, id, look) => {
  if (!trusted(event) || !win || win.isFocused()) return;
  look = look && typeof look === "object" ? look : {};
  void notices.show({ title: String(title || "Nexon").slice(0, 200), body: String(body || "").slice(0, 500),
    id: String(id || ""), ok: Boolean(look.ok), dark: Boolean(look.dark),
    lang: String(look.lang || "en").slice(0, 16),
    kind: String(look.kind || "reply") === "task" ? "task" : "reply",
    sound: look.sound !== false });
});
ipcMain.on("notice-resize", (event, height) => notices.resized(event.sender, height));
ipcMain.on("notice-open", (event, id) => notices.clicked(event.sender, id));
ipcMain.on("notice-bounds", (event, rects) => notices.bounds(event.sender, rects));
ipcMain.on("attention", (event) => {
  if (!trusted(event) || !win || win.isFocused()) return;
  unseenTurns += 1;
  win.flashFrame(true);
});
// What the page knows about the conversations, for the dot on the taskbar button: how many wait on the
// person, how many failed and how many replied, and one line describing it. Only the main page may say.
const taskbarBadge = createTaskbarBadge({ nativeImage, window: () => win, platform: process.platform });
ipcMain.on("taskbar-badge", (event, report) => {
  if (!trusted(event)) return;
  taskbarBadge.set(report);
});

if (SMOKE) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-smoke-"));
  app.setPath("userData", userData);
  // A smoke run that exercises a conversation can start in a small project folder instead of the
  // home directory, whose first snapshot would otherwise dominate the run.
  const folder = process.env.NEXON_DESKTOP_FOLDER;
  if (folder && isFolder(folder)) {
    try {
      fs.writeFileSync(path.join(userData, "state.json"), JSON.stringify({ folder }) + "\n");
    } catch {
      // A state that cannot be seeded only leaves the run on the default folder.
    }
  }
}
// Crash records live under the app's own data directory. The reporter starts before the app is ready so
// a crash during startup is collected too; `uploadToServer: false` is the whole outbound policy: Nexon
// never sends a report. The `ignoreSystemCrashHandler` option is set as well, but Electron documents
// that Windows ignores it; whether the OS's own reporting path runs is up to that machine's settings.
// The rolling frame is the screenshot a record uses when the crash takes the process before it can
// capture the window. A hidden or minimized window clears it, so an old picture is never attached to a
// later, unrelated crash.
const diagnosticsRoot = path.join(app.getPath("userData"), "diagnostics");
const crashesRoot = path.join(diagnosticsRoot, "crashes");
const crashDumpsPath = path.join(diagnosticsRoot, "minidumps");
const lastFramePath = path.join(diagnosticsRoot, "last-frame.png");
const startedAt = Date.now();
try {
  fs.mkdirSync(crashesRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(crashDumpsPath, { recursive: true, mode: 0o700 });
  app.setPath("crashDumps", crashDumpsPath);
} catch (error) {
  console.error(`[nexon:desktop] diagnostics directory failed: ${diagnostics.sanitize(error?.message ?? error)}`);
}
const crashReporterState = diagnostics.startCrashReporter(crashReporter, { version: app.getVersion() });
if (!crashReporterState.ok) {
  console.error(`[nexon:desktop] crash reporter failed: ${diagnostics.sanitize(crashReporterState.error)}`);
}
process.on("uncaughtExceptionMonitor", (error, origin) => {
  reportCrash("uncaught-exception", {
    name: error?.name, message: error?.message, stack: error?.stack, origin, value: String(error),
  }, "main");
});
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showMainWindow());
  app.on("child-process-gone", (_event, details) => reportCrash("child-process", details, details?.type || ""));
  // The browser panel's page is the only webview: it is kept as the page the tool drives, may not
  // open a window of its own (a link meant for the outside is opened from the panel's own button),
  // may only navigate to http and https, and is granted no permission a site asks for.
  app.on("web-contents-created", (_event, contents) => {
    if (contents.getType() !== "webview") return;
    browserContents = contents;
    // A page may not open a window, and its request is not passed on to the system browser either:
    // the handler is called without any press from the person (measured 2026-12-12), so passing the
    // address on would let a page open any address in the browser that holds the person's accounts.
    // A link meant for the outside is opened from the panel's own button.
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    // The page's own navigation — a link, a script, a redirect, an iframe, a step through history —
    // is held to the rule for the model's own open: http(s) only, and never this machine, the
    // network around it, or a cloud instance's credentials. The model can click and type on
    // whatever page is open, and a page can redirect by itself. `will-frame-navigate` covers the
    // main frame and every iframe (Electron fires it for both), so one listener decides every
    // navigation once; `will-navigate` would fire for the main frame again and count it twice. A
    // frame may load what has no address on any network (`data:`, a blob), which sites build frames
    // from. Where a navigation comes from is not read — the rule says why. The person's address bar
    // calls the webview's own loadURL, which is not a page navigation, so it is not decided here;
    // going back and forward fires neither event and is checked where the model asks for it.
    const guardPageNavigation = (event, navigationUrl) => {
      const target = event.url || navigationUrl;
      const reason = navigationRefusalReason(target, event.isMainFrame === false);
      if (reason === null) return;
      event.preventDefault();
      // Only the page's own navigation is counted: a frame of the page being held says nothing
      // about where the page itself was going.
      if (event.isMainFrame !== false) heldNavigations.set(contents, holdsOn(contents) + 1);
      const previous = refusedNavigations.get(contents);
      refusedNavigations.set(contents, {
        count: (previous?.count ?? 0) + 1,
        last: {
          url: String(target || "").slice(0, 300),
          reason,
          mainFrame: event.isMainFrame !== false,
          at: Date.now(),
        },
      });
    };
    contents.on("will-frame-navigate", guardPageNavigation);
    contents.on("will-redirect", guardPageNavigation);
    contents.on("destroyed", () => { if (browserContents === contents) browserContents = null; });
    // A page inside the browser may not create a webview of its own; the same rules apply to it.
    contents.on("will-attach-webview", guardWebviewAttach);
    contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    contents.session.setPermissionCheckHandler(() => false);
  });
  // Quitting is delayed while a startup, recovery restart or daemon stop is still settling.
  app.on("before-quit", (event) => {
    app.isQuitting = true;
    if (!serviceStarted && !startingService && !restarting && !stoppingService) return;
    event.preventDefault();
    (async () => {
      if (startingService) await startingService.catch(() => {});
      if (restarting) await restarting.catch(() => {});
      await stopService();
      // Last resort: if a window or child keeps Electron alive after cleanup, exit after a moment.
      const force = setTimeout(() => app.exit(0), 4000);
      force.unref?.();
      app.quit();
    })();
  });
  app.on("window-all-closed", () => {
    if (app.isQuitting || !trayCtrl.hasTray()) app.quit();
  });
  // A quit has to take the global shortcut, the extra windows and the rolling frame with it.
  app.on("will-quit", () => {
    if (frameTimer) { clearInterval(frameTimer); frameTimer = null; }
    // A normal quit needs no screenshot for a later crash; keeping it would leave window content on disk.
    diagnostics.clearFrame(lastFramePath);
    try { globalShortcut.unregisterAll(); } catch { /* already gone */ }
    try { trayCtrl.dispose(); } catch { /* quitting */ }
    try { computerOverlay.close(); } catch { /* quitting */ }
    try { notices.dispose(); } catch { /* quitting */ }
    for (const child of [approvalWin, quickWin, ...fileWindows]) {
      try { if (child && !child.isDestroyed()) child.destroy(); } catch { /* quitting */ }
    }
    approvalWin = null; quickWin = null; approvalData = null; quickShortcut = "";
    fileWindows.clear(); filePages.clear();
  });
  app.whenReady().then(async () => {
    // A crash that took the previous process left a crashpad dump and no record. Turn it into a record
    // before the first window, so the next export includes it.
    try {
      diagnostics.pruneDumps(crashDumpsPath);
      diagnostics.prune(crashesRoot);
      const imported = diagnostics.importOrphanDumps({
        root: crashesRoot, crashDumps: crashDumpsPath, frameFile: lastFramePath,
        app: appInfo(), secrets: crashSecrets(), now: new Date(),
      });
      if (imported.length) {
        console.error(`[nexon:desktop] imported ${imported.length} crash dump(s) from a previous run`);
      }
      // The frame has served the import (or there was no crash to pair it with): a stale picture of the
      // window must not stay on disk for the next run.
      diagnostics.clearFrame(lastFramePath);
      diagnostics.prune(crashesRoot);
    } catch (error) {
      console.error(`[nexon:desktop] crash import failed: ${diagnostics.sanitize(error?.message ?? error)}`);
    }
    buildMenu();
    registerQuickShortcut();
    await launchWithRecovery();
    startUpdateChecks();
  });
}

const recoveryPath = () => path.join(app.getPath("userData"), "draft-recovery.json");
function trustedOrigin(event) {
  const source = event?.senderFrame?.url || "";
  try { return new URL(source).origin === allowedOrigin; } catch { return false; }
}
function trusted(event) {
  // Only the main window's own page, in its main frame: a frame nested in that page shares its
  // address, and an address alone would let it speak for the page.
  return trustedOrigin(event) && event.sender === win?.webContents
    && (event.senderFrame == null || event.senderFrame === win.webContents.mainFrame);
}
// Any window this shell loaded from the service may ask for the quick launcher or its target; a
// message from anywhere else is not answered. The file windows are not in this set and can never
// be: they are loaded from `nexon-file:` and carry no preload, so they cannot send IPC at all.
function knownWindow(event) {
  if (!trustedOrigin(event) || !event?.sender) return false;
  if (win && !win.isDestroyed() && event.sender === win.webContents) return true;
  if (approvalWin && !approvalWin.isDestroyed() && event.sender === approvalWin.webContents) return true;
  if (quickWin && !quickWin.isDestroyed() && event.sender === quickWin.webContents) return true;
  return false;
}
function assertTrusted(event) {
  if (!trusted(event)) throw new Error("Untrusted window");
}
async function callService(route, body, url = address) {
  const base = new URL(url);
  const result = await fetch(base.origin + route, { method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${base.searchParams.get("token")}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
  const data = await result.json();
  if (!result.ok) throw new Error(data.error || "The local service refused this operation.");
  return data;
}
async function replayRecovery() {
  const changes = recovery.read(recoveryPath());
  if (Object.keys(changes).length) {
    await callService("/api/workbench/state", { changes });
    recovery.ack(recoveryPath(), changes);
  }
}
async function restartService() {
  if (restarting) return restarting;
  if (app.isQuitting) return;
  restarting = (async () => {
    if (app.isQuitting) return;
    const hash = win ? new URL(win.webContents.getURL()).hash : readState().session || "";
    if (win) await win.webContents.executeJavaScript(
      "keepDraft(); saveDrafts(); document.body.inert = true; notice('Reconnecting to the local service…'); "
      + "window.nexonStorage?.flush()").catch(() => {});
    if (address) {
      await stopService();
      await new Promise((resolve) => setTimeout(resolve, 750));
    }
    // A quit may have started while the old service was stopping: do not leave a new daemon behind.
    if (app.isQuitting) return;
    const server = await startServer(serviceBin);
    address = server.url;
    serviceStarted = server.started;
    servicePid = server.pid;
    serviceStartToken = server.startToken || "";
    if (app.isQuitting) { await stopService(); return; }
    allowedOrigin = new URL(address).origin;
    void registerBrowserBridge();
    await replayRecovery();
    // The old service's token is dead: a prompt tied to it cannot be answered, and the quick window
    // has to load the new address with the new sign-in. File windows hold text and need nothing.
    if (approvalWin && !approvalWin.isDestroyed()) approvalWin.close();
    if (win) await win.loadURL(address + hash);
    if (quickWin && !quickWin.isDestroyed()) {
      const quick = windowURL("quick");
      signInForChildren(quick).catch(() => {}).then(() => {
        if (quickWin && !quickWin.isDestroyed() && quick) return quickWin.loadURL(quick);
      }).catch(() => {});
    }
  })();
  try { await restarting; } finally {
    restarting = null;
    if (win) win.webContents.executeJavaScript("document.body.inert = false").catch(() => {});
  }
}
async function launchWithRecovery() {
  let error = "";
  for (;;) {
    serviceBin = findNexon();
    startingService = null;
    if (app.isQuitting) return;
    try {
      startingService = startServer(serviceBin);
      const server = await startingService;
      startingService = null;
      address = server.url;
      serviceStarted = server.started;
      servicePid = server.pid;
      serviceStartToken = server.startToken || "";
      if (app.isQuitting) { await stopService(); return; }
      void registerBrowserBridge();
      await replayRecovery();
      // Open a fresh conversation page on launch; reopening a conversation from the sidebar still loads it.
      createWindow(address);
      if (!SMOKE) trayCtrl.init();
      keepServer(serviceBin);
      return;
    } catch (failure) { startingService = null; error = failure.message; }
    if (app.isQuitting) return;
    // A smoke run must never wait on a dialog nobody can answer: report and leave.
    if (SMOKE) {
      console.error(`[nexon:desktop] smoke failed to start the local service: ${diagnostics.sanitize(error)}`);
      app.exit(5);
      return;
    }
    const answer = await dialog.showMessageBox({ type: "error", title: "Nexon recovery",
      message: "The local service could not start",
      detail: diagnostics.sanitize(error) + "\n\nConversations and credentials were not removed.",
      buttons: ["Retry", "Open data folder", "Quit"], defaultId: 0, cancelId: 2 });
    if (answer.response === 2) { app.quit(); return; }
    if (answer.response === 1) await shell.openPath(nexonHomeDir());
  }
}
ipcMain.handle("save-as", async (event, name) => {
  if (!trusted(event)) throw new Error("Untrusted window");
  const result = await dialog.showSaveDialog(win, { defaultPath: path.basename(String(name || "artifact")) });
  return result.canceled ? null : result.filePath;
});
ipcMain.handle("file:save-as", async (event, payload) => {
  assertTrusted(event);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid save request");
  const validPath = (value) => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0");
  if (!validPath(payload.cwd) || !validPath(payload.path)) throw new Error("Invalid save request");
  if (!address) throw new Error("The local service is not running");
  const result = await dialog.showSaveDialog(win, { defaultPath: path.basename(payload.path) });
  if (result.canceled || !result.filePath) return { ok: false, cancelled: true };
  const base = new URL(address);
  const route = "/api/workbench/download?cwd=" + encodeURIComponent(payload.cwd)
    + "&path=" + encodeURIComponent(payload.path);
  try {
    const reply = await fetch(base.origin + route, {
      headers: { Authorization: "Bearer " + base.searchParams.get("token") },
    });
    await writeResponseToFile(reply, result.filePath);
  } catch (err) {
    throw new Error("Saving the file failed: " + (err && err.message ? err.message : String(err)), { cause: err });
  }
  return { ok: true, path: result.filePath };
});
// The menu entry calls the same function; this channel exists for a page that has no menu of its own.
ipcMain.handle("export-diagnostics", async (event) => {
  assertTrusted(event);
  return exportDiagnostics();
});
ipcMain.handle("restart-service", async (event) => {
  if (!trusted(event)) throw new Error("Untrusted window");
  await restartService();
  return { ok: true };
});
ipcMain.handle("save-ui-state", (event, changes) => {
  if (!trusted(event)) throw new Error("Untrusted window");
  recovery.save(recoveryPath(), changes);
});
ipcMain.handle("ack-ui-state", (event, changes) => {
  if (!trusted(event)) throw new Error("Untrusted window");
  recovery.ack(recoveryPath(), changes);
});
ipcMain.handle("get-update-state", (event) => {
  if (!trusted(event)) throw new Error("Untrusted window");
  return updateSnapshot();
});
ipcMain.handle("check-updates", async (event) => {
  if (!trusted(event)) throw new Error("Untrusted window");
  if (!updater) {
    return { ...updateSnapshot(), status: "dev", message: "Nexon desktop is a development build; update it from the repository." };
  }
  // ModelScope first, GitHub fallback; an explicit update_url or NEXON_UPDATE_URL replaces both.
  try {
    await checkForUpdate();
  } catch {
    // checkForUpdate already put the reason in the update state.
  }
  return updateSnapshot();
});
ipcMain.handle("install-update", (event) => {
  if (!trusted(event)) throw new Error("Untrusted window");
  if (!updater || updateState.status !== "downloaded") return { ok: false };
  // Bypass close confirmation / minimize-to-tray so the installer can restart cleanly.
  app.isQuitting = true;
  updater.quitAndInstall();
  return { ok: true };
});
