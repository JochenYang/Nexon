// Nexon's desktop app: a window around `nexon web`.
//
// The shell has no agent logic. It asks the bundled (or development) CLI for the browser interface's server running
// in the background (`nexon web --background`, which starts one when there is none), and shows its page. A daemon
// this app started is stopped when the app quits; a service the user already ran is left alone. Sessions,
// settings and credentials live under `~/.nexon`.
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, nativeImage, nativeTheme, clipboard, screen } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ICON = path.join(__dirname, "build", "icon.png");
const DEVELOPMENT = !app.isPackaged;
const SMOKE = process.env.NEXON_DESKTOP_SMOKE === "1";
// A walkthrough or a probe reads the page's motion, and Windows stops painting a window it decides
// is covered by another one: every animation driven from the page would then sit still. Only a
// smoke run turns that detection off.
if (SMOKE) app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
// Updates only exist for a packaged app with a feed; a development checkout updates from the repository.
const updater = app.isPackaged ? require("electron-updater").autoUpdater : null;
if (updater) {
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on("update-downloaded", (info) => { if (win) win.webContents.send("command", "update-ready", String(info?.version ?? "")); });
  updater.on("error", (error) => console.error(`[nexon:desktop] update check failed: ${error?.message ?? error}`));
}
const recovery = require("./recovery");
const { createNotices } = require("./notice");
let win = null;
let unseenTurns = 0;
let serviceBin = null, restarting = null, serviceChild = null;
// The daemon behind `address`: stopped on quit only when this app started it, and only by its recorded pid.
let serviceStarted = false, servicePid = 0, stoppingService = null, startingService = null;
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

// The service address carries its token: no log line or dialog may repeat it.
const redact = (value) => String(value).replace(/(token=)[^&#\s'"]+/gi, "$1***");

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
        finish(() => resolve({ url: url.href, started: server.started === true, pid: Number(server.pid) || 0 }));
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
  const started = serviceStarted, pid = servicePid, url = address;
  serviceStarted = false;
  servicePid = 0;
  if (!started) return Promise.resolve();
  stoppingService = (async () => {
    const asked = url ? await requestShutdown(url) : false;
    if (asked) {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && processAlive(pid)) await delay(100);
    }
    if (processAlive(pid)) {
      await killService(pid);
      if (processAlive(pid)) console.error(`[nexon:desktop] the local service (pid ${pid}) did not stop`);
    }
  })().catch((error) => {
    console.error(`[nexon:desktop] stopping the local service failed: ${error?.message ?? error}`);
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
    ...(mac ? [{ role: "appMenu", submenu: [{ label: "About Nexon", click: () => tell("about") },
      { type: "separator" }, settings,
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
        ["context", "Context", "Alt+4"], ["activity", "Activity", "Alt+5"], ["mcp", "MCP", "Alt+6"],
        ["trace", "Call trace", "Alt+7"], ["snapshots", "Checkpoints", "Alt+8"]].map(([key, label, fallback]) => ({
          label, accelerator: fallback, click: () => tell("workbench", key),
        })),
      { type: "separator" }, { label: "Toggle Sidebar", accelerator: "CmdOrCtrl+B", click: () => tell("sidebar") },
      { type: "separator" }, { role: "reload" }, { role: "toggleDevTools" },
      { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
      { type: "separator" }, { role: "togglefullscreen" },
    ] },
    { role: "windowMenu" },
    { label: "Help", submenu: [
      { label: "About Nexon", click: () => tell("about") },
      { label: "Usage Help", click: () => tell("help") },
    ] },
  ]));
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
    backgroundColor: nativeTheme?.shouldUseDarkColors ? "#16181c" : "#f6f3ea",
    // The page draws its own title bar, menus and caption buttons; macOS keeps its native
    // traffic lights and menu bar (hiddenInset), so only the bar itself is ours there.
    frame: mac,
    ...(mac ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 12 } } : {}),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false,
      sandbox: true },
  });
  // The caption glyph follows the real window state, including the OS restoring a maximized window.
  win.on("maximize", () => win?.webContents.send("window-maximized", true));
  win.on("unmaximize", () => win?.webContents.send("window-maximized", false));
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
    // A smoke run must never hold the console: whatever happens, it reports and leaves.
    const watchdog = setTimeout(() => {
      console.error("[nexon:desktop] smoke watchdog: giving up");
      try { serviceChild?.kill(); } catch { /* gone */ }
      stopService().finally(() => app.exit(3));
    }, process.env.NEXON_DESKTOP_TOUR === "1" || process.env.NEXON_DESKTOP_MOTION === "1"
      || process.env.NEXON_DESKTOP_STATES === "1" ? 300000 : 120000);
    win.webContents.once("did-finish-load", async () => {
      try {
      await win.webContents.executeJavaScript("new Promise(resolve => {const started = Date.now(); "
        + "const check = () => window.__nexonReady === true || Date.now() - started > 15000 "
        + "? resolve() : setTimeout(check, 100); check();})");
      const report = await win.webContents.executeJavaScript(
        "({title: document.title, page: Boolean(document.querySelector('#root')?.childElementCount), "
        + "bridge: typeof window.nexonDesktop?.pickFolder, "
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
      if (process.env.NEXON_DESKTOP_SHOT) {        // a hidden window paints nothing on Windows: show it for the picture
        win.show();
        await new Promise((resolve) => setTimeout(resolve, process.env.NEXON_DESKTOP_MOCK === "1" ? 4000 : 3000));
        fs.writeFileSync(process.env.NEXON_DESKTOP_SHOT, (await win.webContents.capturePage()).toPNG());
      }
      console.log(JSON.stringify(report));
      // The scripted service is a child of this process; a smoke run must not leave it holding the console.
      if (process.env.NEXON_DESKTOP_MOCK === "1") { try { serviceChild?.kill(); } catch { /* gone */ } }
      // app.exit skips before-quit: stop the daemon this run started before leaving.
      await stopService();
      app.exit(report.page && report.ready ? 0 : 1);
      } catch (failure) {
        console.error(`[nexon:desktop] smoke failed: ${failure?.message || failure}`);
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
    console.error(`[nexon:desktop] load failed ${code} ${description} ${redact(url)}`);
    if (SMOKE) stopService().finally(() => app.exit(4));
  });
  win.webContents.on("console-message", (_event, level, message) => {
    if (SMOKE || level >= 2) console.error(`[nexon:page] ${redact(message)}`);
  });
  win.loadURL(url).catch((err) => console.error(`[nexon:desktop] ${redact(err.message)}`));
  win.webContents.on("did-navigate-in-page", (_event, target, isMainFrame) => {
    if (isMainFrame) {
      const url = new URL(target);
      if (url.origin === allowedOrigin) remember({ session: url.hash });
    }
  });
  win.on("closed", () => { win = null; });
}

ipcMain.handle("pick-folder", (event) => { assertTrusted(event); return pickFolder(); });

// The page's own title bar: window controls, the handful of commands a self-drawn menu cannot do itself
// (reload, devtools, zoom, fullscreen, quit) and the clipboard, which the page may not read directly.
const PAGE_COMMANDS = {
  reload: () => win?.webContents.reload(),
  devtools: () => win?.webContents.toggleDevTools(),
  "zoom-in": () => win?.webContents.setZoomLevel(win.webContents.getZoomLevel() + 0.5),
  "zoom-out": () => win?.webContents.setZoomLevel(win.webContents.getZoomLevel() - 0.5),
  "zoom-reset": () => win?.webContents.setZoomLevel(0),
  fullscreen: () => win?.setFullScreen(!win.isFullScreen()),
  quit: () => app.quit(),
};
ipcMain.handle("window-minimize", (event) => { if (trusted(event)) win?.minimize(); });
ipcMain.handle("window-toggle-maximize", (event) => {
  if (!trusted(event) || !win) return;
  if (win.isMaximized()) win.unmaximize(); else win.maximize();
});
ipcMain.handle("window-close", (event) => { if (trusted(event)) win?.close(); });
ipcMain.handle("window-is-maximized", (event) => (trusted(event) ? Boolean(win?.isMaximized()) : false));
ipcMain.handle("page-command", (event, name) => {
  if (!trusted(event)) return { ok: false };
  const run = PAGE_COMMANDS[String(name)];
  if (!run) return { ok: false };
  run();
  return { ok: true };
});
ipcMain.handle("clipboard-read-text", (event) => (trusted(event) ? clipboard.readText() : ""));
ipcMain.handle("clipboard-write-text", (event, text) => {
  if (trusted(event)) clipboard.writeText(String(text ?? "").slice(0, 1_000_000));
});
// The folder the service runs in: the one that was opened, or the home folder when none was. This is
// where a conversation started from the empty page begins, so it is what the page's side panels read.
ipcMain.handle("last-folder", (event) => { assertTrusted(event); return lastFolder(); });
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
ipcMain.on("notice-bounds", (event, rects) => notices.bounds(event.sender, rects));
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
  // Quitting is delayed while a startup, recovery restart or daemon stop is still settling.
  app.on("before-quit", (event) => {
    app.isQuitting = true;
    if (!serviceStarted && !startingService && !restarting && !stoppingService) return;
    event.preventDefault();
    (async () => {
      if (startingService) await startingService.catch(() => {});
      if (restarting) await restarting.catch(() => {});
      await stopService();
      app.quit();
    })();
  });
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
    if (app.isQuitting) { await stopService(); return; }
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
    startingService = null;
    if (app.isQuitting) return;
    try {
      startingService = startServer(serviceBin);
      const server = await startingService;
      startingService = null;
      address = server.url;
      serviceStarted = server.started;
      servicePid = server.pid;
      if (app.isQuitting) { await stopService(); return; }
      await replayRecovery();
      createWindow(address + (readState().session || ""));
      keepServer(serviceBin);
      return;
    } catch (failure) { startingService = null; error = failure.message; }
    if (app.isQuitting) return;
    const answer = await dialog.showMessageBox({ type: "error", title: "Nexon recovery",
      message: "The local service could not start",
      detail: redact(error) + "\n\nConversations and credentials were not removed.",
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
ipcMain.handle("check-updates", async (event) => {
  if (!trusted(event)) throw new Error("Untrusted window");
  if (!updater) return { status: "dev", message: "Nexon desktop is a development build; update it from the repository." };
  try {
    const result = await updater.checkForUpdates();
    const version = String(result?.updateInfo?.version ?? "");
    return version
      ? { status: "available", version, message: `Nexon ${version} is available.` }
      : { status: "current", message: "Nexon is up to date." };
  } catch (failure) {
    return { status: "error", message: `The update check failed: ${failure?.message ?? failure}` };
  }
});
ipcMain.handle("install-update", (event) => {
  if (!trusted(event)) throw new Error("Untrusted window");
  if (!updater) return { ok: false };
  updater.quitAndInstall();
  return { ok: true };
});
ipcMain.handle("set-shortcuts", (event, keys) => {
  if (!trusted(event) || !keys || typeof keys !== "object") throw new Error("Untrusted shortcut request");
  remember({ shortcuts: keys });
});
