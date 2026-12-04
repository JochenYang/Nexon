// Nexon's desktop app: a window around `nexon web`.
//
// The shell has no agent logic. It asks the bundled (or development) CLI for the browser interface's server running
// in the background (`nexon web --background`, which starts one when there is none), and shows its page. The server
// outlives the app: quitting it, or closing its window, leaves running turns running, and opening it again shows
// them. Sessions, settings and credentials live under `~/.nexon`.
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, nativeImage, nativeTheme } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ICON = path.join(__dirname, "build", "icon.png");
const DEVELOPMENT = !app.isPackaged;
const SMOKE = process.env.NEXON_DESKTOP_SMOKE === "1";
const recovery = require("./recovery");
const { createNotices } = require("./notice");
let win = null;
let unseenTurns = 0;
let serviceBin = null, restarting = null, serviceChild = null;
let address = null;
let allowedOrigin = null;

// How to run the CLI: NEXON_BIN names an entry file; a built checkout uses dist/cli.js; a source checkout uses tsx.
function findNexon() {
  if (process.env.NEXON_BIN) return { command: process.execPath, args: [process.env.NEXON_BIN, "web", "--background"] };
  const root = path.join(__dirname, "..");
  const compiled = path.join(root, "dist", "cli.js");
  if (fs.existsSync(compiled)) return { command: process.execPath, args: [compiled, "web", "--background"] };
  return { command: process.execPath, args: ["--import", "tsx", path.join(root, "src", "cli.ts"), "web", "--background"] };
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

function startServer(bin) {
  return new Promise((resolve, reject) => {
    let out = "", err = "";
    const run = spawn(bin.command, bin.args, {
      cwd: lastFolder(), stdio: ["ignore", "pipe", "pipe"],
      // In a packaged app process.execPath is Electron itself; this makes it run the CLI as Node.
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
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
        finish(() => resolve({ url: url.href }));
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

// While the app is open it keeps the server alive and recovers it if it stops answering.
function keepServer(bin) {
  let misses = 0, checking = false;
  setInterval(async () => {
    if (!address || !win || restarting || checking) return;
    checking = true;
    try {
      const url = new URL(address);
      try {
        const reply = await fetch(`${url.origin}/api/ping`, {
          headers: { Authorization: `Bearer ${url.searchParams.get("token")}` }, signal: AbortSignal.timeout(5000),
        });
        misses = reply.ok ? 0 : misses + 1;
      } catch {
        misses += 1;
      }
      if (misses >= 2) {
        misses = 0;
        try { await restartService(bin); } catch { /* tried again in a minute */ }
      }
    } finally { checking = false; }
  }, 60_000);
}

const tell = (name, value) => { if (win) win.webContents.send("command", name, value); };

async function pickFolder() {
  const picked = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"] });
  if (picked.canceled || !picked.filePaths.length) return null;
  rememberFolder(picked.filePaths[0]);
  return picked.filePaths[0];
}

function buildMenu() {
  const mac = process.platform === "darwin";
  const settings = { label: "Settings…", accelerator: "CmdOrCtrl+,", click: () => tell("settings") };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: "appMenu", submenu: [{ role: "about" }, { type: "separator" }, settings,
      { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" },
      { type: "separator" }, { role: "quit" }] }] : []),
    { label: "File", submenu: [
      { label: "New Session", accelerator: "CmdOrCtrl+N", click: () => tell("new") },
      { label: "Open Folder…", accelerator: "CmdOrCtrl+O",
        click: async () => { const folder = await pickFolder(); if (folder) tell("folder", folder); } },
      { label: "Go Anywhere…", accelerator: "CmdOrCtrl+K", click: () => tell("find") },
      ...(mac ? [] : [{ type: "separator" }, settings, { type: "separator" }, { role: "quit" }]),
    ] },
    { label: "Edit", submenu: [
      { role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" },
      { role: "paste" }, { role: "selectAll" }, { type: "separator" },
      { label: "Find…", accelerator: "CmdOrCtrl+F", click: () => tell("findtext") },
      { label: "Find Next", accelerator: "CmdOrCtrl+G", click: () => tell("findnext") },
      { label: "Find Previous", accelerator: "CmdOrCtrl+Shift+G", click: () => tell("findprev") },
    ] },
    { label: "View", submenu: [
      ...[["files", "Files", "Alt+1"], ["git", "Git", "Alt+2"], ["terminal", "Terminal", "Alt+3"],
        ["tasks", "Inbox", "Alt+4"], ["health", "Service Health", "Alt+5"]].map(([key, label, fallback]) => ({
          label, accelerator: fallback, click: () => tell("workbench", key),
        })),
      { type: "separator" }, { label: "Toggle Sidebar", accelerator: "CmdOrCtrl+B", click: () => tell("sidebar") },
      { type: "separator" }, { role: "reload" }, { role: "toggleDevTools" },
      { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
      { type: "separator" }, { role: "togglefullscreen" },
    ] },
    { role: "windowMenu" },
    { label: "Help", submenu: [{ label: "Service Health & Recovery", click: () => tell("workbench", "health") }] },
  ]));
}

function createWindow(url) {
  allowedOrigin = new URL(url).origin;
  const bounds = readState().bounds || {};
  win = new BrowserWindow({
    width: bounds.width || 1280, height: bounds.height || 860, x: bounds.x, y: bounds.y, minWidth: 420,
    minHeight: 480, show: false, title: "Nexon", icon: ICON,
    backgroundColor: nativeTheme?.shouldUseDarkColors ? "#0f0f11" : "#ffffff",
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false,
      sandbox: true },
  });
  win.on("close", () => { if (!SMOKE && !win.isFullScreen()) remember({ bounds: win.getNormalBounds() }); });
  win.on("focus", () => {
    notices.clear();
    unseenTurns = 0;
    win.flashFrame(false);
  });
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//.test(target)) shell.openExternal(target);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, target) => {
    let targetOrigin = "";
    try { targetOrigin = new URL(target).origin; } catch { targetOrigin = ""; }
    if (targetOrigin !== allowedOrigin) {
      event.preventDefault();
      if (/^https?:\/\//.test(target)) shell.openExternal(target);
    }
  });
  if (SMOKE) {
    win.webContents.once("did-finish-load", async () => {
      await win.webContents.executeJavaScript("new Promise(resolve => {const started = Date.now(); "
        + "const check = () => typeof view !== 'undefined' && view.overview || Date.now() - started > 15000 "
        + "? resolve() : setTimeout(check, 100); check();})");
      const report = await win.webContents.executeJavaScript(
        "({title: document.title, page: Boolean(document.getElementById('app')), "
        + "bridge: typeof window.freehandDesktop?.pickFolder, "
        + "ready: typeof view !== 'undefined' && Boolean(view.overview), "
        + "sessions: document.querySelectorAll('#conversation-list .row').length, "
        + "text: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 160)})");
      if (process.env.NEXON_DESKTOP_MOCK === "1") {   // a whole turn through the page, against the scripted model
        await win.webContents.executeJavaScript("setInput('hello from the desktop test'); send('steer')");
        await win.webContents.executeJavaScript("new Promise(resolve => {const started = Date.now(); "
          + "const check = () => (view.state && !view.state.busy "
          + "&& /hello-from-mock/.test(document.getElementById('log').textContent)) || Date.now() - started > 25000 "
          + "? resolve() : setTimeout(check, 100); check();})");
        report.turn = await win.webContents.executeJavaScript("({says: document.querySelectorAll('#log .say').length, "
          + "tools: document.querySelectorAll('#log details').length, "
          + "receipts: document.querySelectorAll('#log .receipt').length, "
          + "text: document.getElementById('log').innerText.replace(/\\s+/g, ' ').slice(-260)})");
      }
      if (process.env.NEXON_DESKTOP_SHOT) {        // a hidden window paints nothing on Windows: show it for the picture
        win.show();
        await new Promise((resolve) => setTimeout(resolve, process.env.NEXON_DESKTOP_MOCK === "1" ? 8000 : 2500));
        fs.writeFileSync(process.env.NEXON_DESKTOP_SHOT, (await win.webContents.capturePage()).toPNG());
      }
      console.log(JSON.stringify(report));
      // The scripted service is a child of this process; a smoke run must not leave it holding the console.
      if (process.env.NEXON_DESKTOP_MOCK === "1") { try { serviceChild?.kill(); } catch { /* gone */ } }
      app.exit(report.page && report.ready ? 0 : 1);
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
    console.error(`[nexon:desktop] load failed ${code} ${description} ${url}`);
  });
  win.webContents.on("console-message", (_event, level, message) => {
    if (SMOKE || level >= 2) console.error(`[nexon:page] ${message}`);
  });
  win.loadURL(url).catch((err) => console.error(`[nexon:desktop] ${err.message}`));
  win.webContents.on("did-navigate-in-page", (_event, target, isMainFrame) => {
    if (isMainFrame) {
      const url = new URL(target);
      if (url.origin === allowedOrigin) remember({ session: url.hash });
    }
  });
  win.on("closed", () => { win = null; });
}

ipcMain.handle("pick-folder", (event) => { assertTrusted(event); return pickFolder(); });
ipcMain.handle("last-folder", (event) => { assertTrusted(event); return selectedFolder(); });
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
    if (id) tell("session", id);
  } });
ipcMain.on("notify", (event, title, body, id, look) => {
  if (!trusted(event) || !win || win.isFocused()) return;
  look = look && typeof look === "object" ? look : {};
  void notices.show({ title: String(title || "Nexon").slice(0, 200), body: String(body || "").slice(0, 500),
    id: String(id || ""), ok: Boolean(look.ok), dark: Boolean(look.dark),
    lang: String(look.lang || "en").slice(0, 16) });
});
ipcMain.on("notice-resize", (event, height) => notices.resized(event.sender, height));
ipcMain.on("notice-open", (event, id) => notices.clicked(event.sender, id));
ipcMain.on("notice-pointer", (event, over) => notices.pointer(event.sender, over));
ipcMain.on("attention", (event) => {
  if (!trusted(event) || !win || win.isFocused()) return;
  unseenTurns += 1;
  win.flashFrame(true);
});

if (SMOKE) app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "nexon-smoke-")));
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.on("before-quit", () => { app.isQuitting = true; });
  app.on("window-all-closed", () => app.quit());
  app.whenReady().then(async () => {
    buildMenu();
    await launchWithRecovery();
  });
}

const recoveryPath = () => path.join(app.getPath("userData"), "draft-recovery.json");
function trusted(event) {
  const source = event?.senderFrame?.url || "";
  try { return event.sender === win?.webContents && new URL(source).origin === allowedOrigin; } catch { return false; }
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
  restarting = (async () => {
    const hash = win ? new URL(win.webContents.getURL()).hash : readState().session || "";
    if (win) await win.webContents.executeJavaScript(
      "keepDraft(); saveDrafts(); document.body.inert = true; notice('Reconnecting to the local service…'); "
      + "window.freehandStorage?.flush()").catch(() => {});
    if (address) {
      await callService("/api/shutdown", {}).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 750));
    }
    const server = await startServer(serviceBin);
    address = server.url;
    allowedOrigin = new URL(address).origin;
    await replayRecovery();
    if (win) await win.loadURL(address + hash);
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
    try {
      const server = await startServer(serviceBin);
      address = server.url;
      await replayRecovery();
      createWindow(address + (readState().session || ""));
      keepServer(serviceBin);
      return;
    } catch (failure) { error = failure.message; }
    const answer = await dialog.showMessageBox({ type: "error", title: "Nexon recovery",
      message: "The local service could not start",
      detail: error + "\n\nConversations and credentials were not removed.",
      buttons: ["Retry", "Open data folder", "Quit"], defaultId: 0, cancelId: 2 });
    if (answer.response === 2) { app.quit(); return; }
    if (answer.response === 1) await shell.openPath(process.env.NEXON_HOME || path.join(os.homedir(), ".nexon"));
  }
}
ipcMain.handle("save-as", async (event, name) => {
  if (!trusted(event)) throw new Error("Untrusted window");
  const result = await dialog.showSaveDialog(win, { defaultPath: path.basename(String(name || "artifact")) });
  return result.canceled ? null : result.filePath;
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
ipcMain.handle("check-updates", (event) => {
  if (!trusted(event)) throw new Error("Untrusted window");
  return { message: "Nexon desktop is a development build; update it from the repository." };
});
ipcMain.handle("set-shortcuts", (event, keys) => {
  if (!trusted(event) || !keys || typeof keys !== "object") throw new Error("Untrusted shortcut request");
  remember({ shortcuts: keys });
});
