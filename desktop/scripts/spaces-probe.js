// Real-window check of the Spaces panel brief: the two sections above the editor render from
// context.md, and a save after another window wrote the brief keeps the person's draft, reports
// the conflict, and only replaces the file when the person saves again on the latest revision.
//
//   node desktop/scripts/spaces-probe.js
//
// The app runs on its own home and user data; every directory is removed first so a run starts
// clean. Prints one line per check plus a report path, and exits non-zero on any failure.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { spawn, execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const HOME = path.join(os.tmpdir(), "nexon-spaces-probe-home");
const WORK = path.join(os.tmpdir(), "nexon-spaces-probe-work");
const USER_DATA = path.join(os.tmpdir(), "nexon-spaces-probe-userdata");
const REPORT = path.join(ROOT, ".devflow", "tmp", "spaces-probe-report.json");
const SHOT = path.join(ROOT, ".devflow", "tmp", "spaces-probe.png");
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

function seedSpace() {
  const now = Date.now();
  const dir = path.join(HOME, "spaces", "demo");
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "space.json"), {
    version: 1, id: "demo", name: "发布计划", objective: "验证事项简报",
    projects: [WORK], sessions: [], created_at: now, updated_at: now,
  });
  fs.writeFileSync(path.join(dir, "context.md"), "## 最新进展\n已完成后端接入。\n\n## 推进建议\n下一步验证面板。\n", "utf8");
  writeJson(path.join(dir, "context.meta.json"), { version: 1, revision: 1, updated_at: now });
  writeJson(path.join(dir, "artifacts.json"), { version: 1, artifacts: [] });
}

async function main() {
  if (typeof WebSocket === "undefined") {
    console.error("spaces-probe needs Node 22+ (global WebSocket). This host reports " + process.version + ".");
    process.exit(1);
  }
  const report = { checks: [], notes: {} };
  const check = (name, ok, detail) => { report.checks.push({ name, ok: Boolean(ok), detail }); };
  let appPid = 0;
  let cdp = null;
  const before = new Set(daemons());
  try {
    const port = await freePort(9581);
    for (const dir of [HOME, WORK, USER_DATA]) fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(WORK, { recursive: true });
    writeJson(path.join(HOME, "settings.json"), { language: "zh-CN", next_question: false });
    writeJson(path.join(HOME, "trusted.json"), [fs.realpathSync.native(WORK)]);
    seedSpace();

    const electron = path.join(ROOT, "desktop", "node_modules", "electron", "dist", "electron.exe");
    const probeEnv = { ...process.env, NEXON_HOME: HOME };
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
    const key = async (keyName, code, vk, modifiers = 0) => {
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
      await wait(180);
    };

    await until(`document.querySelector("[data-testid=sidebar]")`, 60000, "the sidebar");
    await until(`!document.querySelector(".fixed.inset-0.z-50")`, 20000, "the splash to go");
    await wait(400);

    // Open the panel launcher with its shortcut, then choose Spaces.
    await key("B", "KeyB", 66, 10);
    await until(`document.querySelector("[data-testid=panel-launcher]") !== null`, 10000, "the panel launcher");
    await press("[data-testid=panel-open-spaces]");
    await until(`document.querySelector("[data-testid=spaces-panel]") !== null`, 15000, "the spaces panel");
    await until(`document.querySelector("[data-testid=space-row-demo]") !== null`, 10000, "the seeded space row");
    await press("[data-testid=space-row-demo]");
    await until(`document.querySelector("[data-testid=space-brief]") !== null`, 10000, "the brief sections");

    const brief = await evaluate(`(() => {
      const panel = document.querySelector("[data-testid=spaces-panel]");
      const progress = document.querySelector("[data-testid=space-brief-progress]");
      const advice = document.querySelector("[data-testid=space-brief-advice]");
      return {
        text: (panel?.innerText ?? "").slice(0, 600),
        progress: (progress?.innerText ?? "").trim(),
        advice: (advice?.innerText ?? "").trim(),
      };
    })()`);
    check("the Spaces panel shows the brief's progress and advice sections with their labels",
      brief.progress.includes("最新进展") && brief.progress.includes("已完成后端接入。")
      && brief.advice.includes("推进建议") && brief.advice.includes("下一步验证面板。"), brief);

    // The person types a draft, another window saves first, then the person presses save.
    const draft = "## 最新进展\n用户编辑的新进展。\n\n## 推进建议\n用户建议。";
    await evaluate(`document.querySelector("[data-testid=space-context]")?.focus()`);
    await key("a", "KeyA", 65, 2);
    await cdp.send("Input.insertText", { text: draft });
    await until(`document.querySelector("[data-testid=space-context]")?.value === ${JSON.stringify(draft)}`, 5000, "the draft in the editor");
    await until(`!document.querySelector("[data-testid=space-context-save]")?.disabled`, 5000, "the save button to enable");

    const contextDir = path.join(HOME, "spaces", "demo");
    fs.writeFileSync(path.join(contextDir, "context.md"), "## 最新进展\n另一窗口写入。\n", "utf8");
    writeJson(path.join(contextDir, "context.meta.json"), { version: 1, revision: 2, updated_at: Date.now() });

    await press("[data-testid=space-context-save]");
    await until(`document.querySelector("[data-testid=spaces-panel] [role=alert]") !== null`, 10000, "the conflict alert");
    const afterConflict = await evaluate(`(() => ({
      alert: document.querySelector("[data-testid=spaces-panel] [role=alert]")?.innerText ?? "",
      draft: document.querySelector("[data-testid=space-context]")?.value ?? "",
      revision: document.querySelector("[data-testid=space-context-revision]")?.innerText ?? "",
    }))()`);
    const fileAfterConflict = fs.readFileSync(path.join(contextDir, "context.md"), "utf8");
    check("a save after another window's write reports the conflict and keeps the person's draft without overwriting",
      /revision|版本|修订/i.test(afterConflict.alert) && afterConflict.draft === draft
      && fileAfterConflict.includes("另一窗口写入。") && !fileAfterConflict.includes("用户编辑的新进展"),
      { afterConflict, fileAfterConflict });

    // Saving again uses the refreshed revision and writes the person's draft.
    await press("[data-testid=space-context-save]");
    await until(`(document.querySelector("[data-testid=space-context-revision]")?.innerText ?? "").includes("3")`, 10000, "revision 3");
    await until(`document.querySelector("[data-testid=space-brief-progress]")?.innerText.includes("用户编辑的新进展。")`, 10000, "the updated brief preview");
    const fileAfterSave = fs.readFileSync(path.join(contextDir, "context.md"), "utf8");
    check("saving again writes the person's draft on the latest revision",
      fileAfterSave === draft, { fileAfterSave });

    fs.mkdirSync(path.dirname(SHOT), { recursive: true });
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
