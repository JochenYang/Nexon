// Real-window probe for the 3.1.0 onboarding upgrade path: three user samples (existing office
// mode, conversations without mode, brand-new user) each get their own NEXON_HOME and
// --user-data-dir; verifies the guide pops once, "later" keeps the current mode, restart does
// not pop again, and choosing a mode updates it. Run from repo root: node desktop/scripts/onboarding-probe.cjs
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..", "..");
const electron = path.join(root, "desktop", "node_modules", "electron", "dist", "electron.exe");
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-onboard-e2e-"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, timeoutMs = 60000) {
  const started = Date.now();
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {}
    if (Date.now() - started > timeoutMs) throw new Error(`timeout fetching ${url}`);
    await sleep(500);
  }
}

async function launchWindow(sampleDir, port) {
  const userData = path.join(sampleDir, "user-data");
  fs.mkdirSync(userData, { recursive: true });
  const child = spawn(electron, [
    path.join(root, "desktop"),
    `--user-data-dir=${userData}`,
    `--remote-debugging-port=${port}`,
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-features=CalculateNativeWinOcclusion",
    "--no-sandbox",
  ], {
    cwd: root,
    env: { ...process.env, NEXON_HOME: path.join(sampleDir, "home"), NEXON_CODE_CACHE: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const pages = await (async () => {
    const started = Date.now();
    for (;;) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const list = await res.json();
          if (Array.isArray(list) && list.some((t) => t.type === "page")) return list;
        }
      } catch {}
      if (Date.now() - started > 90000) throw new Error(`timeout waiting for page on ${port}`);
      await sleep(500);
    }
  })();
  const page = pages.find((target) => target.type === "page" && !target.url.includes("window=")) ?? pages[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitReadySettled = async () => {
    const deadline = Date.now() + 60000;
    for (;;) {
      // Sidebar mounts inside Workbench; sessionStorage splash flag means splash has finished.
      const ready = await evaluate(`sessionStorage.getItem('nexon.splashed') === '1' && !!document.querySelector('#session-search')`);
      if (ready) return;
      if (Date.now() > deadline) throw new Error("page did not settle past splash");
      await sleep(500);
    }
  };
  const waitGuide = async (expected) => {
    if (expected === false) await waitReadySettled();
    const deadline = Date.now() + 60000;
    for (;;) {
      const visible = await evaluate(`!!document.querySelector('[data-testid="work-mode-onboarding"]')`);
      if (visible === expected) return;
      if (Date.now() > deadline) throw new Error(`guide visible=${visible}, expected ${expected}`);
      await sleep(500);
    }
  };
  // After closing/after a restart: require service due=false and guide still absent across a watch window.
  const assertGuideStaysClosed = async () => {
    await waitGuide(false);
    const settings = await evaluate(`fetch('/api/settings').then(r => r.json()).then(d => ({ due: d.work_mode_onboarding_due, mode: d.values.work_mode, rev: d.values.work_mode_onboarding_version }))`);
    if (settings.due !== false) throw new Error(`expected due=false on settled page, got ${JSON.stringify(settings)}`);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(500);
      const visible = await evaluate(`!!document.querySelector('[data-testid="work-mode-onboarding"]')`);
      if (visible) throw new Error(`guide reappeared after close/restart: ${JSON.stringify(settings)}`);
    }
    return settings;
  };
  return {
    evaluate,
    waitGuide,
    assertGuideStaysClosed,
    async close() {
      try { ws.close(); } catch {}
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
      void stderr;
    },
  };
}

async function seedSessions(home) {
  // Create a session record through the kernel's own store so it is a real conversation record.
  const { SessionStore } = await import(pathToFileURL(path.join(root, "dist", "session.js")).href);
  const store = new SessionStore(home);
  store.create(path.join(home, "project"));
}

(async () => {
  const results = [];
  try {
    // Sample 1: existing office mode (work_mode already saved)
    const s1 = path.join(tmpBase, "office");
    fs.mkdirSync(path.join(s1, "home"), { recursive: true });
    const { saveSettings } = await import(pathToFileURL(path.join(root, "dist", "session.js")).href);
    saveSettings({ work_mode: "office" }, path.join(s1, "home"));
    const w1 = await launchWindow(s1, 19411);
    await w1.waitGuide(true);
    await w1.evaluate(`document.querySelector('[data-testid="work-mode-later"]').click()`);
    const mode1 = await w1.assertGuideStaysClosed();
    if (mode1.mode !== "office") throw new Error(`sample 1 skip changed mode: ${JSON.stringify(mode1)}`);
    await w1.close();
    const w1b = await launchWindow(s1, 19412);
    const after1 = await w1b.assertGuideStaysClosed();
    await w1b.close();
    results.push({ sample: "existing-office-later", afterRestartMode: after1.mode, ...mode1 });

    // Sample 2: conversations exist, work_mode never chosen -> pops; selecting code saves code
    const s2 = path.join(tmpBase, "existing-chats");
    fs.mkdirSync(path.join(s2, "home"), { recursive: true });
    await seedSessions(path.join(s2, "home"));
    const w2 = await launchWindow(s2, 19413);
    await w2.waitGuide(true);
    await w2.evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('编程') && b.textContent.includes('CODE') || b.textContent.includes('Code'))?.click()`);
    await w2.evaluate(`document.querySelector('[data-testid="work-mode-enter"]').click()`);
    const mode2 = await w2.assertGuideStaysClosed();
    if (mode2.mode !== "code") throw new Error(`sample 2 selection not saved: ${JSON.stringify(mode2)}`);
    await w2.close();
    const w2b = await launchWindow(s2, 19414);
    const after2 = await w2b.assertGuideStaysClosed();
    await w2b.close();
    results.push({ sample: "existing-chats-pick", afterRestartMode: after2.mode, ...mode2 });

    // Sample 3: brand-new install (fresh NEXON_HOME) -> pops
    const s3 = path.join(tmpBase, "fresh");
    fs.mkdirSync(path.join(s3, "home"), { recursive: true });
    const w3 = await launchWindow(s3, 19415);
    await w3.waitGuide(true);
    await w3.close();
    results.push({ sample: "fresh-install-pops", popped: true });
  } finally {
    // Kill any lingering children started for the probe by matching user-data-dir under tmpBase.
    const { execFileSync } = require("node:child_process");
    try {
      const out = execFileSync("powershell", ["-NoProfile", "-Command",
        `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tmpBase.replace(/\\/g, "\\\\")}*' } | Select-Object -ExpandProperty ProcessId`], { encoding: "utf8" });
      for (const line of out.split(/\r?\n/)) {
        const pid = Number(line.trim());
        if (pid > 0 && pid !== process.pid) { try { process.kill(pid); } catch {} }
      }
    } catch {}
  }
  console.log(JSON.stringify(results, null, 2));
})().catch((err) => {
  console.error("PROBE FAILED:", err);
  process.exitCode = 1;
});
