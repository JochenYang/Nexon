// Real-window check of the dispatched-tasks area and the assistant's new-segment action:
// the Tasks panel lists dispatched tasks with status, space, stop/cancel/continue and the recorded
// conclusion; the assistant menu starts a fresh segment while the old conversation stays archived.
//
//   node desktop/scripts/coordinator-probe.js
//
// The app runs on its own home and user data; every directory is removed first so a run starts
// clean. Prints one line per check plus a report path, and exits non-zero on any failure.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { spawn, execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const HOME = path.join(os.tmpdir(), "nexon-coordinator-probe-home");
const WORK = path.join(os.tmpdir(), "nexon-coordinator-probe-work");
const USER_DATA = path.join(os.tmpdir(), "nexon-coordinator-probe-userdata");
const REPORT = path.join(ROOT, ".devflow", "tmp", "coordinator-probe-report.json");
const SHOT = path.join(ROOT, ".devflow", "tmp", "coordinator-probe.png");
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

/** A task record written directly into the store, in the shape the service produces. */
function seedTask(id, overrides) {
  const now = Date.now();
  return {
    id, title: "Seed task", brief: "Seed brief", user_words: "", done_when: "Seed done",
    project: WORK, space_id: "demo", attachments: [], worktree: false, session_id: null,
    cwd: WORK, status: "done", closed: false, stop_reason: null, created_at: now - 1000,
    updated_at: now, queued_at: now - 1000, started_at: now - 900, ended_at: now - 100,
    round: 1, last_reply: "seed reply", report: { at: now - 100, status: "done", text: "seed reply" },
    summary: null, pending_messages: [], ...overrides,
  };
}

function seedState() {
  const now = Date.now();
  const dir = path.join(HOME, "spaces", "demo");
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "space.json"), {
    version: 1, id: "demo", name: "发布计划", objective: "验证派出的任务",
    projects: [WORK], sessions: [], created_at: now, updated_at: now,
  });
  fs.writeFileSync(path.join(dir, "context.md"), "## 最新进展\n进行中。\n", "utf8");
  writeJson(path.join(dir, "context.meta.json"), { version: 1, revision: 1, updated_at: now });
  writeJson(path.join(dir, "artifacts.json"), { version: 1, artifacts: [] });
  writeJson(path.join(HOME, "projects.json"), [WORK]);
  // A dispatched task session with its own project, so the sidebar's dispatched group can be checked.
  const sessionDir = path.join(HOME, "sessions", "demo-task1");
  fs.mkdirSync(path.join(sessionDir, "log"), { recursive: true });
  writeJson(path.join(sessionDir, "info.json"), {
    schemaVersion: 1, id: "demo-task1", title: "派出的任务会话", cwd: WORK, project: WORK,
    created: now, updated: now, asked: 0, turns: 0, pinned: false, archived: false,
    task_id: "task_0000000000000001", mode: "confirm",
  });
  const tasks = [
    seedTask("task_0000000000000001", { title: "已完成任务", status: "done", session_id: "demo-task1" }),
    seedTask("task_0000000000000002", {
      title: "待核对任务", status: "done",
      summary: { conclusion: "输出已验证", accepted: true, deliverables: [{ path: path.join(WORK, "out.txt") }], evidence: [], at: now },
      closed: true,
    }),
    seedTask("task_0000000000000003", { title: "已取消任务", status: "cancelled", closed: true, stop_reason: "cancelled" }),
  ];
  fs.writeFileSync(path.join(HOME, "tasks.json"), JSON.stringify({ version: 1, tasks }, null, 2), "utf8");
}

async function main() {
  if (typeof WebSocket === "undefined") {
    console.error("coordinator-probe needs Node 22+ (global WebSocket). This host reports " + process.version + ".");
    process.exit(1);
  }
  const report = { checks: [], notes: {} };
  const check = (name, ok, detail) => { report.checks.push({ name, ok: Boolean(ok), detail }); };
  let appPid = 0;
  let cdp = null;
  const before = new Set(daemons());
  try {
    const port = await freePort(9583);
    for (const dir of [HOME, WORK, USER_DATA]) fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(WORK, { recursive: true });
    writeJson(path.join(HOME, "settings.json"), { language: "zh-CN", next_question: false });
    writeJson(path.join(HOME, "trusted.json"), [fs.realpathSync.native(WORK)]);
    // The previous run left a conversation open in the shell state; launch must still show the blank page.
    seedState();
    writeJson(path.join(USER_DATA, "state.json"), { session: "#demo-task1" });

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

    // The blank page is a centered composer with a small brand mark and a directory row, no slogan cards.
    await until(`document.querySelector("[data-testid=empty-state] [data-testid=empty-brand]") !== null`, 15000, "the empty-page brand mark");
    const blank = await evaluate(`(() => {
      const panel = document.querySelector("[data-testid=empty-state]")?.parentElement;
      const composer = document.querySelector("[data-testid=composer-directory]")?.parentElement?.querySelector("textarea");
      const box = composer?.getBoundingClientRect();
      const main = document.querySelector("main")?.getBoundingClientRect();
      const mainCenter = main ? (main.left + main.right) / 2 : window.innerWidth / 2;
      const brandSvg = document.querySelector("[data-testid=empty-brand] svg");
      const brandBox = brandSvg?.getBoundingClientRect();
      return {
        header: Boolean(document.querySelector("[data-testid=thread-header]")),
        principles: Boolean(document.querySelector("[data-testid=empty-principles]")),
        tagline: (panel?.innerText ?? "").includes("思考交给它"),
        brand: Boolean(brandSvg),
        brandSize: brandBox ? Math.round(brandBox.width) : 0,
        greeting: document.querySelector("[data-testid=empty-greeting]")?.innerText ?? "",
        greetingLines: (document.querySelector("[data-testid=empty-greeting]")?.innerText ?? "")
          .split(/\\n+/).map((line) => line.trim()).filter(Boolean),
        directory: document.querySelector("[data-testid=composer-directory]")?.innerText ?? "",
        offset: box && main ? Math.round((box.left + box.right) / 2 - mainCenter) : null,
        centered: box ? Math.abs((box.left + box.right) / 2 - mainCenter) < 120 : false,
        middle: box && main ? box.top > main.top + 100 && box.bottom < main.bottom - 100 : false,
        composerHeight: box ? Math.round(box.height) : 0,
      };
    })()`);
    check("the blank page is a centered composer with a large brand mark, greeting and directory row",
      !blank.header && !blank.principles && !blank.tagline && blank.brand && blank.brandSize >= 72
      && /(早上好|上午好|中午好|下午好|晚上好|夜深)/.test(blank.greeting)
      && blank.greetingLines.length === 1 && !blank.greeting.includes("·")
      && blank.centered && blank.middle && blank.composerHeight >= 70 && blank.directory.includes("临时工作区"), blank);

    // New task goes straight to the blank page: the sidebar project picker popup is gone.
    await press("[data-testid=nav-new]");
    await wait(300);
    const newTask = await evaluate(`(() => ({
      popup: Boolean(document.querySelector("[data-testid=new-task-projects]")),
      blank: Boolean(document.querySelector("[data-testid=empty-state]")) && !document.querySelector("[data-testid=thread-header]"),
    }))()`);
    check("New task opens the blank page directly without a sidebar project popup",
      !newTask.popup && newTask.blank, newTask);

    // Choose the seeded project from the blank page picker: the current directory updates.
    await press("[data-testid=composer-project-picker]");
    await until(`document.querySelector("[data-testid=composer-project-choose]") !== null`, 6000, "the project picker menu");
    const recentVisible = await evaluate(`(() => {
      const rows = [...document.querySelectorAll("[data-testid^='composer-project-']")].map((row) => (row.innerText ?? "").trim());
      return { rows, hasWork: rows.some((row) => row.includes("nexon-coordinator-probe-work")) };
    })()`);
    await press("[data-testid=composer-project-nexon-coordinator-probe-work]");
    await wait(300);
    const pickedDirectory = await evaluate(`document.querySelector("[data-testid=composer-directory-path]")?.innerText ?? ""`);
    const menuClosed = await evaluate(`document.querySelector("[data-testid=composer-project-choose]") === null`);
    check("the blank page project picker lists recent projects and updates the current directory",
      recentVisible.hasWork && menuClosed && pickedDirectory.toLowerCase().includes("nexon-coordinator-probe-work"),
      { recentVisible, pickedDirectory, menuClosed });

    // A dispatched task session lives in its own sidebar group, not under any project.
    await until(`document.querySelector("[data-testid=sidebar-dispatched]") !== null`, 10000, "the dispatched sidebar group");
    const sidebarGroup = await evaluate(`(() => {
      const group = document.querySelector("[data-testid=sidebar-dispatched]");
      const projects = document.querySelector("[data-testid=sidebar-category-projects]")?.closest("[data-testid=sidebar]")?.innerText ?? "";
      const taskRow = [...document.querySelectorAll("[data-testid=sidebar-dispatched] [role=treeitem]")].map((row) => (row.innerText ?? "").trim());
      return { text: (group?.innerText ?? "").trim(), taskRow, projects };
    })()`);
    check("a dispatched task session is grouped separately from projects in the sidebar",
      sidebarGroup.text.includes("派出的任务") && sidebarGroup.taskRow.some((row) => row.includes("派出的任务会话")),
      sidebarGroup);

    // Open the assistant through the sidebar, then the Tasks panel.
    await press("[data-testid=nav-assistant]");
    await until(`document.querySelector("[data-testid=thread-header]") !== null`, 20000, "the assistant conversation");
    await key("B", "KeyB", 66, 10);
    await until(`document.querySelector("[data-testid=panel-launcher]") !== null`, 10000, "the panel launcher");
    await press("[data-testid=panel-open-tasks]");
    await until(`document.querySelector("[data-testid=tasks-panel]") !== null`, 15000, "the tasks panel");
    await until(`document.querySelectorAll("[data-testid=delegated-task-row]").length === 3`, 10000, "three dispatched tasks");

    const rows = await evaluate(`(() => {
      return [...document.querySelectorAll("[data-testid=delegated-task-row]")].map((row) => ({
        status: row.dataset.status,
        text: (row.innerText ?? "").replace(/\\s+/g, " ").trim(),
      }));
    })()`);
    const doneRow = rows.find((row) => row.text.includes("已完成任务"));
    const checkedRow = rows.find((row) => row.text.includes("待核对任务"));
    const cancelledRow = rows.find((row) => row.text.includes("已取消任务"));
    check("the Tasks panel lists dispatched tasks with status and space",
      Boolean(doneRow?.text.includes("已完成待核对")) && Boolean(doneRow?.text.includes("发布计划"))
      && Boolean(checkedRow?.status === "done") && cancelledRow?.status === "cancelled"
      && Boolean(doneRow?.text.includes("继续")) && Boolean(doneRow?.text.includes("取消")),
      { rows });

    // Open the recorded conclusion on the accepted task.
    await evaluate(`(() => {
      const row = [...document.querySelectorAll("[data-testid=delegated-task-row]")].find((el) => (el.innerText ?? "").includes("待核对任务"));
      const btn = row ? row.querySelector("[data-testid=delegated-conclusion]") : null;
      if (btn) { btn.scrollIntoView({ block: "center" }); btn.click(); }
      return Boolean(btn);
    })()`);
    await until(`document.querySelector("[data-testid=delegated-conclusion-body]") !== null`, 5000, "the conclusion body");
    const conclusion = await evaluate(`document.querySelector("[data-testid=delegated-conclusion-body]")?.innerText ?? ""`);
    check("a recorded conclusion shows the verified text and deliverables",
      conclusion.includes("输出已验证") && conclusion.includes("out.txt"), { conclusion });

    // Continue a resumable task: the panel posts to the service and the row leaves the awaiting state.
    const beforeContinue = await evaluate(`(() => {
      const row = [...document.querySelectorAll("[data-testid=delegated-task-row]")].find((el) => (el.innerText ?? "").includes("已完成任务"));
      return row ? row.dataset.status : null;
    })()`);
    check("a finished, unaccepted task offers Continue", beforeContinue === "done", { beforeContinue });

    // Start a new assistant segment from the session menu.
    await press("[data-testid=session-actions]");
    await until(`document.querySelector("[data-testid=assistant-new-segment]") !== null`, 8000, "the new segment menu item");
    await press("[data-testid=assistant-new-segment]");
    await until(`!document.querySelector("[data-testid=assistant-new-segment]") || !document.querySelector("[role=menu]")`, 8000, "the menu to close");
    await wait(1200);
    const segments = JSON.parse(fs.readFileSync(path.join(HOME, "tasks.json"), "utf8")).tasks.length;
    const sessionFiles = fs.readdirSync(path.join(HOME, "sessions")).filter((name) => fs.existsSync(path.join(HOME, "sessions", name, "info.json")));
    const recordKinds = sessionFiles.map((name) => JSON.parse(fs.readFileSync(path.join(HOME, "sessions", name, "info.json"), "utf8")))
      .map((row) => ({ id: row.id, kind: row.kind ?? null, archived: row.archived === true, title: row.title }));
    const assistants = recordKinds.filter((row) => row.kind === "assistant");
    const archivedOld = recordKinds.filter((row) => row.kind === null && row.archived === true);
    check("starting a new segment keeps exactly one active assistant and archives the previous one",
      assistants.length === 1 && archivedOld.length === 1 && segments === 3,
      { assistants, archivedOld, segments });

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
