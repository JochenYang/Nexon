// Real-window check of the settings surface: the no-provider entry, search locating a row on
// another page, tablist keyboard movement, the narrow layout and a provider load failure.
//
//   node desktop/scripts/settings-probe.js
//
// The app runs on its own home, folder and user data; every directory is removed first so a run
// starts clean. Prints one line per check plus a report path, and exits non-zero on any failure.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { spawn, execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const HOME = path.join(os.tmpdir(), "nexon-settings-probe-home");
const WORK = path.join(os.tmpdir(), "nexon-settings-probe-work");
const USER_DATA = path.join(os.tmpdir(), "nexon-settings-probe-userdata");
const REPORT = path.join(ROOT, ".devflow", "tmp", "settings-probe-report.json");
const SHOT = path.join(ROOT, ".devflow", "tmp", "settings-probe.png");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort(start, tries = 20) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", () => (tries > 0 ? resolve(freePort(start + 1, tries - 1)) : reject(new Error("no free port"))));
    server.listen(start, "127.0.0.1", () => server.close(() => resolve(start)));
  });
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function daemons() {
  try {
    const script = "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'electron.exe' -or $_.Name -eq 'node.exe') -and $_.CommandLine -match 'cli\\.js web --daemon' } | ForEach-Object { $_.ProcessId }";
    const out = execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", windowsHide: true });
    return out.split(/\r?\n/).map((line) => Number(line.trim())).filter((pid) => pid > 0);
  } catch {
    return [];
  }
}

function killTree(pid) {
  if (!pid) return;
  try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* already gone */ }
}

async function main() {
  if (typeof WebSocket === "undefined") {
    console.error("settings-probe needs Node 22+ (global WebSocket). This host reports " + process.version + ".");
    process.exit(1);
  }
  const report = { checks: [], notes: {} };
  const check = (name, ok, detail) => { report.checks.push({ name, ok: Boolean(ok), detail }); };
  let appPid = 0;
  let cdp = null;
  const before = new Set(daemons());
  try {
    const port = await freePort(9571);
    for (const dir of [HOME, WORK, USER_DATA]) fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(WORK, { recursive: true });
    // No providers file on purpose: the first-run empty page offers the configure entry.
    writeJson(path.join(HOME, "settings.json"), { language: "en", next_question: false });
    writeJson(path.join(HOME, "trusted.json"), [fs.realpathSync.native(WORK)]);

    const electron = path.join(ROOT, "desktop", "node_modules", "electron", "dist", "electron.exe");
    const probeEnv = { ...process.env, NEXON_HOME: HOME };
    // The probe owns NEXON_HOME; an inherited profile would move the app's state into a nested folder.
    delete probeEnv.NEXON_PROFILE;
    const app = spawn(electron, [
      ".", `--remote-debugging-port=${port}`, `--user-data-dir=${USER_DATA}`,
      "--disable-features=CalculateNativeWinOcclusion", "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
    ], {
      cwd: path.join(ROOT, "desktop"),
      env: probeEnv,
      stdio: "ignore",
    });
    appPid = app.pid ?? 0;

    let target = null;
    for (const deadline = Date.now() + 90_000; Date.now() < deadline && !target;) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((row) => row.type === "page" && String(row.url).includes("127.0.0.1")) ?? null;
      } catch { /* not up yet */ }
      if (!target) await wait(400);
    }
    if (!target) throw new Error("the window's debugging port never answered");

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let next = 0;
    const pending = new Map();
    const pageEvents = [];
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const waiter = pending.get(message.id);
      if (!waiter) {
        if (message.method === "Runtime.exceptionThrown") {
          pageEvents.push({ kind: "exception", text: JSON.stringify(message.params?.exceptionDetails ?? {}).slice(0, 400) });
        } else if (message.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(message.params?.type)) {
          pageEvents.push({ kind: `console:${message.params.type}`, text: JSON.stringify(message.params.args ?? []).slice(0, 400) });
        }
        return;
      }
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    };
    cdp = {
      send(method, params = {}) {
        const id = ++next;
        ws.send(JSON.stringify({ id, method, params }));
        return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      },
      close() { ws.close(); },
    };
    await cdp.send("Runtime.enable");
    try { await cdp.send("Page.bringToFront"); } catch { /* older builds refuse */ }

    const evaluate = async (expression) => {
      const deadline = Date.now() + 25_000;
      for (;;) {
        try {
          const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
          if (result.exceptionDetails) throw new Error(`page error: ${JSON.stringify(result.exceptionDetails).slice(0, 600)}`);
          return result.result.value;
        } catch (error) {
          const text = String(error && error.message ? error.message : error);
          if (!/context|Context|detached|Inspected target/.test(text) || Date.now() > deadline) throw error;
          await wait(300);
        }
      }
    };
    const until = async (expression, ms = 30000, label = expression) => {
      const ok = await evaluate(`(async () => {
        const start = Date.now();
        while (!(${expression}) && Date.now() - start < ${ms}) await new Promise((r) => setTimeout(r, 100));
        return Boolean(${expression});
      })()`);
      if (!ok) throw new Error(`timed out waiting for ${label}`);
    };
    const point = (selector) => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(el === hit || el.contains(hit))) return { x, y, blocked: true, hit: hit ? (hit.getAttribute("data-testid") || hit.tagName) : null };
      return { x, y };
    })()`);
    const press = async (selector, label = selector) => {
      await evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: "center", inline: "nearest" })`);
      await wait(120);
      const at = await point(selector);
      if (!at) throw new Error(`nothing visible to press: ${label}`);
      if (at.blocked) throw new Error(`press blocked for ${label} by ${at.hit}`);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "left", clickCount: 1 });
      await wait(200);
    };
    const pressOption = async (text) => {
      const at = await evaluate(`(() => {
        for (const node of document.querySelectorAll('[role="option"]')) {
          if (!(node.innerText ?? "").includes(${JSON.stringify(text)})) continue;
          const r = node.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
        return null;
      })()`);
      if (!at) throw new Error(`no option containing ${text}`);
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "left", clickCount: 1 });
      await wait(200);
    };
    const typeInto = async (selector, text) => {
      await evaluate(`document.querySelector(${JSON.stringify(selector)})?.focus()`);
      await cdp.send("Input.insertText", { text });
      await wait(250);
    };
    const key = async (keyName, code, vk, modifiers = 0) => {
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
      await wait(180);
    };
    const pageNow = () => evaluate(`document.querySelector('[data-testid^="settings-page-"][aria-current="page"]')?.dataset.testid ?? null`);

    await until(`document.querySelector("[data-testid=sidebar]")`, 60000, "the sidebar");
    await until(`!document.querySelector(".fixed.inset-0.z-50")`, 20000, "the splash to go");
    await wait(400);

    // 1. No provider: the empty page offers the configure entry, which opens the provider tab.
    await until(`document.querySelector("[data-testid=empty-no-provider]") !== null`, 15000, "the no-provider entry");
    await press("[data-testid=empty-configure-provider]");
    await until(`document.querySelector("[data-testid=settings-page]") !== null`, 15000, "the settings page");
    await until(`document.querySelector("[data-testid=models-panel-providers]") !== null`, 10000, "the providers tab");
    check("the empty page's no-provider entry opens Settings on the providers tab",
      (await pageNow()) === "settings-page-models"
      && await evaluate(`document.querySelector("[data-testid=models-panel-providers]") !== null`),
      { page: await pageNow() });

    // 2. Tablist keyboard: focus the selected tab and move to the next one with the arrow key.
    const firstTab = await evaluate(`(() => {
      const list = document.querySelector('[role="tablist"]');
      const tabs = list ? [...list.querySelectorAll('[role="tab"]')] : [];
      const selected = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
      if (!selected) return null;
      selected.focus();
      return { count: tabs.length, selected: selected.innerText.trim() };
    })()`);
    await key("ArrowRight", "ArrowRight", 39);
    const afterArrow = await evaluate(`(() => {
      const list = document.querySelector('[role="tablist"]');
      const tabs = list ? [...list.querySelectorAll('[role="tab"]')] : [];
      const selected = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
      return { selected: selected ? selected.innerText.trim() : null, focused: document.activeElement === selected };
    })()`);
    check("the models tablist moves with the arrow key", firstTab && firstTab.count >= 2
      && afterArrow.selected !== firstTab.selected && afterArrow.focused, { firstTab, afterArrow });

    // 3. Search finds a setting on another page, opens that page and highlights its row.
    // Open the search palette and find "Token budget" (a General page setting).
    const searchButton = await evaluate(`document.querySelector("[data-testid=settings-search]") ? "[data-testid=settings-search]" : "[data-testid=settings-search-narrow]"`);
    await press(searchButton);
    await until(`document.querySelector('[role="dialog"] [role="combobox"]') !== null`, 10000, "the search palette");
    await typeInto('[role="dialog"] [role="combobox"]', "Token budget");
    await until(`[...document.querySelectorAll('[role="option"]')].some((node) => (node.innerText ?? "").includes("Token budget"))`, 10000, "the token budget result");
    await pressOption("Token budget");
    const located = await evaluate(`(async () => {
      const start = Date.now();
      while (Date.now() - start < 3000) {
        const row = document.querySelector('[data-settings-located="true"]');
        if (row) {
          const r = row.getBoundingClientRect();
          const style = getComputedStyle(row);
          return { page: document.querySelector('[data-testid^="settings-page-"][aria-current="page"]')?.dataset.testid ?? null,
            text: (row.innerText ?? '').slice(0, 60),
            inView: r.top >= 0 && r.bottom <= window.innerHeight + 1,
            outlineStyle: style.outlineStyle,
            outlineWidth: style.outlineWidth,
            outlineColor: style.outlineColor,
            background: style.backgroundColor };
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return null;
    })()`);
    const outlined = located
      && located.outlineStyle !== "none"
      && parseFloat(located.outlineWidth) >= 1
      && !/rgba?\([^)]*,\s*0(?:\.0+)?\)$/.test(located.outlineColor ?? "");
    check("a search result opens its page, scrolls to the setting and marks the row",
      located && located.page === "settings-page-general" && located.text.includes("Token budget") && located.inView && outlined,
      located);

    // 4. Narrow layout: 420px wide keeps the section picker, back and search reachable.
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 420, height: 800, deviceScaleFactor: 1, mobile: false });
    await wait(400);
    const narrow = await evaluate(`(() => {
      const picker = document.querySelector("[data-testid=settings-narrow-picker]");
      const back = document.querySelector("[data-testid=settings-back-narrow]");
      const search = document.querySelector("[data-testid=settings-search-narrow]");
      const sidebar = document.querySelector("aside");
      const visible = (el) => Boolean(el) && el.getBoundingClientRect().width > 0 && getComputedStyle(el).display !== "none";
      const page = document.querySelector("[data-testid=settings-page]");
      return {
        picker: visible(picker), back: visible(back), search: visible(search),
        sidebar: visible(sidebar),
        overflow: page ? page.scrollWidth - page.clientWidth : null,
      };
    })()`);
    check("at 420px the settings section picker, back and search stay reachable without the sidebar",
      narrow.picker && narrow.back && narrow.search && !narrow.sidebar && (narrow.overflow ?? 0) <= 2,
      narrow);
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await wait(300);

    // 5. A failed provider load shows an inline alert with a retry button.
    fs.writeFileSync(path.join(HOME, "providers.json"), "{ not json", "utf8");
    await press("[data-testid=settings-page-models]");
    await until(`document.querySelector("[data-testid=models-panel-default]") !== null`, 10000, "the models page");
    await until(`document.querySelector("[data-testid=providers-load-failed]") !== null`, 10000, "the provider load alert");
    const loadFailure = await evaluate(`(() => ({
      retry: Boolean(document.querySelector("[data-testid=providers-load-retry]")),
      alert: Boolean(document.querySelector("[data-testid=providers-load-failed]")),
    }))()`);
    check("a provider load failure is shown inline with a retry action",
      loadFailure.alert && loadFailure.retry, loadFailure);
    fs.rmSync(path.join(HOME, "providers.json"), { force: true });

    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(SHOT, Buffer.from(shot.data, "base64"));
    report.notes.screen = SHOT;
    check("the page raised no exception while it was walked",
      !pageEvents.some((row) => row.kind === "exception"), pageEvents.slice(0, 6));
  } catch (error) {
    report.error = String(error && error.stack ? error.stack : error).slice(0, 1500);
  } finally {
    try { cdp?.close(); } catch { /* already closed */ }
    killTree(appPid);
    for (let round = 0; round < 3; round++) {
      await wait(800);
      const fresh = daemons().filter((pid) => !before.has(pid));
      if (fresh.length === 0) break;
      for (const pid of fresh) killTree(pid);
    }
    report.notes.daemonsLeft = daemons().filter((pid) => !before.has(pid));
  }
  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`);
  for (const row of report.checks) {
    console.log(`${row.ok ? "ok  " : "FAIL"} ${row.name}${row.ok ? "" : ` ${JSON.stringify(row.detail ?? "no detail").slice(0, 500)}`}`);
  }
  if (report.error) console.log(`ERROR ${report.error}`);
  console.log(`daemons left: ${JSON.stringify(report.notes.daemonsLeft)}`);
  process.exit(report.error || report.checks.some((row) => !row.ok) ? 1 : 0);
}

void main();
