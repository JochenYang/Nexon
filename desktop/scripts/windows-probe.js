// Drives the windows that are not the workspace, against the scripted service, and records what
// each one did: the queue strip's drag and send-now, the approval window, the quick window, the
// file window, the stale approval card and the settings skill switch.
// Run with NEXON_DESKTOP_WINDOWS=1; the rows go into the smoke report as `windows`.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ALLOW = "/Allow once|允许一次/";
const SKILL_NAME = "opt-in-probe";

/**
 * The probe. `children` hands it the windows the shell opened: `approvalWin()` and `quickWin()`
 * are null until one exists, and `fileWindows` is the set of file windows.
 */
async function runWindowsProbe(win, children) {
  const rows = [];
  const step = async (name, work) => {
    const started = Date.now();
    try {
      const detail = await work();
      rows.push({ step: name, ok: true, ms: Date.now() - started, ...(detail === undefined ? {} : { detail }) });
    } catch (error) {
      rows.push({ step: name, ok: false, ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) });
    }
  };
  const js = (code, target = win) => target.webContents.executeJavaScript(code);
  /** Waits for a condition in a page; the expression is evaluated there, so it must be self-contained. */
  const waitFor = async (expression, ms = 12000, target = win) => {
    const ok = await js(
      `new Promise(resolve => {const started = Date.now(); const check = () => (${expression}) || Date.now() - started > ${ms}`
      + ` ? resolve(Boolean(${expression})) : setTimeout(check, 60); check();})`,
      target,
    );
    if (!ok) throw new Error(`timed out waiting for ${expression}`);
  };
  /** Waits for a condition here, in the shell. */
  const waitHere = async (condition, ms = 8000) => {
    const started = Date.now();
    while (!condition()) {
      if (Date.now() - started > ms) throw new Error("timed out waiting for the shell");
      await sleep(60);
    }
  };
  const post = (route, body) => js(
    `(async () => { const res = await fetch(${JSON.stringify(route)}, { method: "POST",`
    + ` headers: { "Content-Type": "application/json" }, body: JSON.stringify(${JSON.stringify(body)}) });`
    + ` return { status: res.status, body: await res.json().catch(() => ({})) }; })()`,
  );
  const sessionState = (id) => js(`(async () => (await (await fetch("/api/sessions/${id}")).json()).state)()`);
  /** Opens a conversation in the page the way a person does: its id in the address. */
  const openSession = async (id) => {
    const base = win.webContents.getURL().split("#")[0];
    await win.webContents.loadURL(`${base}#${id}`);
    // Only the hash differs, so the page is not fetched again; the conversation is read at load,
    // which is what a reload does.
    await win.webContents.reload();
    await waitFor(`location.hash === ${JSON.stringify(`#${id}`)} && document.querySelector('[data-testid=thread]')`, 15000);
  };
  const queueTexts = () => js(
    "[...document.querySelectorAll('[data-testid=queued-strip] li')].map(li => (li.textContent || '').trim())",
  );
  /**
   * Whether Windows holds this window topmost (WS_EX_TOPMOST in GWL_EXSTYLE). Electron's own
   * `isAlwaysOnTop()` has reported a window that the system does not hold topmost, so the system
   * is asked directly; Electron's report is recorded beside it.
   */
  const topmost = (child) => {
    const hwnd = child.getNativeWindowHandle().readUInt32LE(0);
    const script = "(Add-Type -Name W -Namespace N -MemberDefinition '"
      + '[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);'
      + `' -PassThru)::GetWindowLong([IntPtr]${hwnd}, -20)`;
    const run = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", timeout: 15000 });
    const value = Number(String(run.stdout || "").trim());
    return {
      topmost: Number.isFinite(value) ? (value & 0x8) !== 0 : null,
      electron: child.isAlwaysOnTop(),
    };
  };
  /** Drags the first queued row past the last one and lets go, the way a pointer does. */
  const dragFirstToEnd = () => js(`(() => {
    const rows = [...document.querySelectorAll('[data-testid=queued-strip] li')];
    const first = rows[0].getBoundingClientRect();
    const last = rows[rows.length - 1].getBoundingClientRect();
    const x = first.left + 40;
    const startY = first.top + first.height / 2;
    const endY = last.top + last.height / 2 + 4;
    rows[0].dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: x, clientY: startY }));
    window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x, clientY: startY + 8 }));
    window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x, clientY: endY }));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: x, clientY: endY }));
    return true;
  })()`);

  // The skill is written before any conversation exists: a conversation keeps the list it was made
  // with, so one written afterwards would not be in it.
  const home = process.env.NEXON_HOME;
  if (home) {
    const dir = path.join(home, "skills", SKILL_NAME);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"),
      `---\nname: ${SKILL_NAME}\ndescription: Stays out of the prompt until it is turned on.\ntier: default_false\n---\n\nBody.\n`);
  }

  let sessionId = null;

  await step("with no conversation open the quick window starts one and goes on in it", async () => {
    // The folders the service keeps its conversations in: the page's overview files them by
    // project, and a conversation made in a folder the page has not opened is not always listed.
    const homeSessions = () => (home ? fs.readdirSync(path.join(home, "sessions")) : []);
    const before = homeSessions();
    const targetBefore = await js("window.nexonDesktop.quickTarget()");
    await js("window.nexonDesktop.quickWindow()");
    const child = children.quickWin();
    if (!child) throw new Error("the shell opened no quick window");
    await waitFor("document.querySelector('[data-testid=quick-field]')", 12000, child);
    const fresh = { visible: child.isVisible(), ...topmost(child) };
    const hintBefore = await js("(document.querySelector('[data-testid=quick-hint]')?.textContent || '').trim()", child);
    const send = async (text) => {
      await js(`(() => {
        const field = document.querySelector('[data-testid=quick-field]');
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        set.call(field, ${JSON.stringify(text)});
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        return true;
      })()`, child);
      await waitHere(() => children.quickWin()?.isVisible() === false, 8000);
    };
    await send("first from the quick window");
    // Raised again: the window is reused, and the conversation it started is the one it goes on in.
    await js("window.nexonDesktop.quickWindow()");
    await waitFor("document.querySelector('[data-testid=quick-field]')", 8000, child);
    const hintAfter = await js("(document.querySelector('[data-testid=quick-hint]')?.textContent || '').trim()", child);
    // The window is reused rather than rebuilt; what the system reports about it is recorded here.
    const reused = { visible: child.isVisible(), destroyed: child.isDestroyed(), ...topmost(child) };
    await send("second from the quick window");
    const after = homeSessions();
    const made = after.filter((id) => !before.includes(id));
    const failure = await js("document.querySelector('[data-testid=quick-failure]')?.textContent ?? null", child);
    if (made.length !== 1) {
      throw new Error(`the quick window made ${made.length} conversations, expected one: `
        + JSON.stringify({ failure, reused, fresh, targetBefore, before, after }));
    }
    const history = await js(`(async () => (await (await fetch("/api/sessions/" + ${JSON.stringify(made[0])})).json()).history || [])()`);
    const text = JSON.stringify(history);
    if (!text.includes("first from the quick window") || !text.includes("second from the quick window")) {
      throw new Error(`the two messages did not both reach the one conversation: ${text.slice(-400)}`);
    }
    if (hintBefore === hintAfter) throw new Error("the hint did not change once the window had a conversation of its own");
    return { made: made[0], hintBefore, hintAfter, fresh, reused };
  });

  await step("a scratch conversation opens", async () => {
    const made = await post("/api/sessions", { no_project: true });
    if (!made.body?.id) throw new Error(`the service refused the conversation: ${JSON.stringify(made)}`);
    sessionId = made.body.id;
    await openSession(sessionId);
    return { sessionId };
  });
  if (!sessionId) return rows;

  await step("the queue can be dragged into a new order", async () => {
    await post(`/api/sessions/${sessionId}/message`, { text: "nexon-state-hold" });
    for (const text of ["one", "two", "three"]) {
      await post(`/api/sessions/${sessionId}/message`, { text, mode: "queue" });
    }
    await waitFor("document.querySelectorAll('[data-testid=queued-strip] li').length === 3");
    const before = await queueTexts();
    // The row itself is the drag source: press on it, move past the middle of the last row, let go.
    await js(`(() => {
      const rows = [...document.querySelectorAll('[data-testid=queued-strip] li')];
      const first = rows[0].getBoundingClientRect();
      const last = rows[rows.length - 1].getBoundingClientRect();
      const x = first.left + 40;
      const startY = first.top + first.height / 2;
      const endY = last.top + last.height / 2 + 4;
      rows[0].dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: x, clientY: startY }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x, clientY: startY + 8 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x, clientY: endY }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: x, clientY: endY }));
      return true;
    })()`);
    await sleep(700);
    const after = await queueTexts();
    const expected = [before[1], before[2], before[0]];
    if (JSON.stringify(after) !== JSON.stringify(expected)) {
      throw new Error(`the strip shows ${JSON.stringify(after)}, expected ${JSON.stringify(expected)}`);
    }
    const held = ((await sessionState(sessionId)).queued_messages || []).map((entry) => entry.text);
    if (JSON.stringify(held) !== JSON.stringify(expected)) {
      throw new Error(`the service holds ${JSON.stringify(held)}, expected ${JSON.stringify(expected)}`);
    }
    return { before, after };
  });

  await step("the new order survives a reload", async () => {
    const before = await queueTexts();
    await win.webContents.reload();
    await waitFor("document.querySelectorAll('[data-testid=queued-strip] li').length === 3", 15000);
    const after = await queueTexts();
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      throw new Error(`after a reload the strip shows ${JSON.stringify(after)}, expected ${JSON.stringify(before)}`);
    }
    return { after };
  });

  await step("send now takes one queued message into the running turn", async () => {
    const before = await queueTexts();
    await js("document.querySelector('[data-testid=queued-strip] li [data-testid=queued-send-now]').click()");
    await waitFor("document.querySelectorAll('[data-testid=queued-strip] li').length === 2", 8000);
    const after = await queueTexts();
    await waitFor(`document.body.innerText.includes(${JSON.stringify(before[0])})`, 8000);
    if (after.includes(before[0])) throw new Error(`${before[0]} is still queued`);
    return { sent: before[0], left: after };
  });

  await step("the held turn is stopped", async () => {
    // The scripted model is inside one call that does not return until its hold ends, so nothing
    // here can prove the turn stopped; what it can show is what the stop did to the queue.
    await post(`/api/sessions/${sessionId}/interrupt`, {});
    await sleep(1200);
    const state = await sessionState(sessionId);
    return { busy: state.busy, stillQueued: (state.queued_messages || []).map((entry) => entry.text) };
  });

  await step("a refused order keeps its note on screen", async () => {
    // A turn that is still held would answer the next message instead of queueing it.
    const started = Date.now();
    while ((await sessionState(sessionId)).busy) {
      if (Date.now() - started > 40000) throw new Error("the first turn did not end");
      await sleep(200);
    }
    await post(`/api/sessions/${sessionId}/message`, { text: "nexon-state-hold" });
    for (const text of ["alpha", "beta", "gamma"]) {
      await post(`/api/sessions/${sessionId}/message`, { text, mode: "queue" });
    }
    await waitFor("document.querySelectorAll('[data-testid=queued-strip] li').length === 3");
    const before = await queueTexts();
    // The service refuses this order, as it refuses one sent from a queue that has moved on.
    await js(`(() => {
      const real = window.fetch.bind(window);
      window.__realFetch = real;
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : String(input?.url ?? '');
        if (url.includes('/reorder')) {
          return Promise.resolve(new Response(JSON.stringify({
            code: 'queue-mismatch', error: 'The order must list every queued message exactly once.',
          }), { status: 409, headers: { 'Content-Type': 'application/json' } }));
        }
        return real(input, init);
      };
      return true;
    })()`);
    try {
      await dragFirstToEnd();
      await waitFor("document.querySelector('[data-testid=queued-note]')", 8000);
      // The page re-reads the queue after a refusal; that re-read is the change the note explains.
      await sleep(900);
      const after = await js(`({
        texts: [...document.querySelectorAll('[data-testid=queued-strip] li')].map(li => (li.textContent || '').trim()),
        note: (document.querySelector('[data-testid=queued-note]')?.textContent || '').trim(),
      })`);
      if (JSON.stringify(after.texts) !== JSON.stringify(before)) {
        throw new Error(`the rows show ${JSON.stringify(after.texts)}, expected the service's ${JSON.stringify(before)}`);
      }
      if (!after.note) throw new Error("the note was gone once the re-read had landed");
      return { before, after };
    } finally {
      await js("(() => { if (window.__realFetch) { window.fetch = window.__realFetch; delete window.__realFetch; } return true; })()");
      await post(`/api/sessions/${sessionId}/interrupt`, {});
    }
  });

  await step("an approval whose content changed says so", async () => {
    const made = await post("/api/sessions", { no_project: true });
    const id = made.body?.id;
    if (!id) throw new Error("the service refused the second conversation");
    await openSession(id);
    /** The turn is over when the service says so; the card leaving the page is not that. */
    const idle = async (ms = 20000) => {
      const started = Date.now();
      while ((await sessionState(id)).busy) {
        if (Date.now() - started > ms) throw new Error("the turn did not end");
        await sleep(150);
      }
    };
    const answer = (pattern) => js(`(() => { const b = [...document.querySelectorAll('button')].find(b => ${pattern}.test(b.textContent || '')); b?.click(); return Boolean(b); })()`);
    await post(`/api/sessions/${id}/message`, { text: "nexon-state-stale" });
    await waitFor(`[...document.querySelectorAll('button')].some(b => ${ALLOW}.test(b.textContent || ''))`, 15000);
    const first = await js("Boolean(document.querySelector('[data-testid=approval-stale]'))");
    await answer(ALLOW);
    await idle();
    const state = await sessionState(id);
    const wrote = fs.existsSync(path.join(state.cwd, "nexon-state-stale.txt"));
    await post(`/api/sessions/${id}/message`, { text: "nexon-state-stale" });
    await waitFor(`[...document.querySelectorAll('button')].some(b => ${ALLOW}.test(b.textContent || ''))`, 15000);
    const second = await js(`({
      stale: Boolean(document.querySelector('[data-testid=approval-stale]')),
      text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(-300),
    })`);
    // Answered, so the next step starts with nothing waiting for a person.
    await answer("/Deny|拒绝/");
    await idle();
    if (!second.stale) {
      throw new Error(`the second question did not say the content changed: ${JSON.stringify({ first, wrote, second })}`);
    }
    return { firstCardStale: first, commandWroteTheFile: wrote, second };
  });

  await step("the approval window holds Allow until the explanation is opened", async () => {
    await js(`window.nexonDesktop.openApprovalWindow(${JSON.stringify({
      approvalId: "probe-approval", sessionId, command: "rm -rf build", reason: "confirm", stale: true,
      preview: { kind: "edit", path: "src/a.ts", blocks: [{ before: "old", after: "new" }] },
    })})`);
    const child = children.approvalWin();
    if (!child) throw new Error("the shell opened no approval window");
    await waitFor("document.querySelector('[data-testid=approval-window-allow]')", 12000, child);
    const before = await js(`({
      title: document.title,
      stale: Boolean(document.querySelector('[data-testid=approval-window-stale]')),
      hint: Boolean(document.querySelector('[data-testid=approval-window-hint]')),
      allowDisabled: document.querySelector('[data-testid=approval-window-allow]').disabled,
      // The card only shows the question here; the window answers it with its own controls.
      cardButtons: document.querySelectorAll('[data-testid=approval-window] [data-state=pending] button').length,
    })`, child);
    if (!before.allowDisabled) throw new Error("Allow could be pressed before the explanation was opened");
    if (before.cardButtons !== 0) throw new Error(`the card drew ${before.cardButtons} buttons of its own that do nothing`);
    await js("document.querySelector('[data-testid=approval-window-explain]').click()", child);
    await waitFor("!document.querySelector('[data-testid=approval-window-allow]').disabled", 5000, child);
    const after = await js(`({
      allowDisabled: document.querySelector('[data-testid=approval-window-allow]').disabled,
      preview: Boolean(document.querySelector('[data-testid=approval-window-preview]')),
    })`, child);
    await js("document.querySelector('[data-testid=approval-window-deny]').click()", child);
    await waitHere(() => children.approvalWin() === null, 8000);
    return { before, after, closed: true };
  });

  await step("the quick window comes to the front and sends", async () => {
    const target = await js("window.nexonDesktop.quickTarget()");
    const id = target?.sessionId ?? "";
    if (!id) throw new Error("the main window has no conversation for the quick window to send to");
    // Nothing running, so what is sent starts a turn of its own and is written to the record.
    const started = Date.now();
    while ((await sessionState(id)).busy) {
      if (Date.now() - started > 20000) throw new Error("the conversation is still running");
      await sleep(150);
    }
    await js("window.nexonDesktop.quickWindow()");
    const child = children.quickWin();
    if (!child) throw new Error("the shell opened no quick window");
    await waitFor("document.querySelector('[data-testid=quick-field]')", 12000, child);
    const before = await js(`({
      focused: document.activeElement?.getAttribute('data-testid') === 'quick-field',
      hint: (document.querySelector('[data-testid=quick-hint]')?.textContent || '').trim().length > 0,
    })`, child);
    const onTop = topmost(child);
    if (onTop.topmost !== true) {
      throw new Error(`the quick window is not always on top: ${JSON.stringify({
        ...onTop, visible: child.isVisible(), destroyed: child.isDestroyed(), id: child.id,
      })}`);
    }
    if (!before.focused) throw new Error("the quick window's field did not take the focus");
    // Typed the way a person types it, then Enter: no tool call, so the turn answers without asking.
    const visibleBefore = child.isVisible();
    await js(`(() => {
      const field = document.querySelector('[data-testid=quick-field]');
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(field, 'nexon-state-empty-reply from the quick window');
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return true;
    })()`, child);
    // The message is written to the record by the service; the window puts itself away once the
    // send has come back, which can be before or after that write is visible here.
    const arrived = await js(`new Promise(resolve => {const started = Date.now(); const check = async () => {
      const data = await (await fetch("/api/sessions/" + ${JSON.stringify(id)})).json();
      const hit = JSON.stringify(data.history || []).includes("from the quick window");
      if (hit || Date.now() - started > 10000) resolve(hit); else setTimeout(check, 150);
    }; check();})`);
    await waitHere(() => children.quickWin()?.isVisible() === false, 8000);
    const failure = await js("document.querySelector('[data-testid=quick-failure]')?.textContent ?? null", child);
    if (!arrived) {
      throw new Error(`the message did not reach the conversation: ${JSON.stringify({ target, visibleBefore, failure, arrived })}`);
    }
    return { onTop, ...before, visibleBefore, hidden: true, sentTo: id };
  });

  await step("the file window shows text and runs nothing", async () => {
    await js(`window.nexonDesktop.openFileWindow(${JSON.stringify({
      title: "probe.txt", text: "<script>window.__pwned = true; document.title = 'pwned';</script>",
    })})`);
    const child = [...children.fileWindows].pop();
    if (!child) throw new Error("the shell opened no file window");
    await waitFor("document.readyState === 'complete'", 8000, child);
    const seen = await js(`({
      pageTitle: document.title,
      ran: window.__pwned === true,
      showsText: document.body.innerText.includes('<script>'),
      scripts: document.querySelectorAll('script').length,
    })`, child);
    const title = child.getTitle();
    child.close();
    if (seen.ran || title !== "probe.txt") throw new Error(`the file window is wrong: ${JSON.stringify({ ...seen, title })}`);
    return { ...seen, title };
  });

  await step("a skill that is off by default can be switched on and stays on", async () => {
    if (!home) throw new Error("NEXON_HOME is not set, so the probe has nowhere of its own to put a skill");
    /** What the settings page shows, for a step that could not find what it came for. */
    const settingsSeen = () => js(`({
      page: Boolean(document.querySelector('[data-testid=settings-page]')),
      tabs: [...document.querySelectorAll('[data-testid^=tools-tab-]')].map(n => n.getAttribute('data-testid')),
      failure: document.querySelector('[data-testid=tools-failure]')?.textContent ?? null,
      hasRow: [...document.querySelectorAll('[data-testid=settings-page] *')].some(n => (n.textContent || '').trim() === ${JSON.stringify(SKILL_NAME)}),
      text: (document.querySelector('[data-testid=settings-page]')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 300),
    })`);
    const openSettings = async () => {
      try {
        await js("window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true }))");
        await waitFor("document.querySelector('[data-testid=settings-page]')", 10000);
        await js("document.querySelector('[data-testid=settings-page-tools]').click()");
        await waitFor("document.querySelector('[data-testid=tools-tab-skills]')", 10000);
        await js("document.querySelector('[data-testid=tools-tab-skills]').click()");
        await waitFor(`[...document.querySelectorAll('[data-testid=settings-page] *')].some(n => (n.textContent || '').trim() === ${JSON.stringify(SKILL_NAME)})`, 10000);
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : String(error)} — ${JSON.stringify(await settingsSeen())}`);
      }
    };
    const rowSwitch = () => js(`(() => {
      const row = [...document.querySelectorAll('[data-testid=settings-page] div')].find(d =>
        (d.querySelector('p')?.textContent || '').trim() === ${JSON.stringify(SKILL_NAME)} && d.querySelector('button[role=switch]'));
      const sw = row?.querySelector('button[role=switch]');
      return sw ? { found: true, checked: sw.getAttribute('aria-checked') === 'true' } : { found: false, checked: false };
    })()`);
    await openSettings();
    const before = await rowSwitch();
    if (!before.found) throw new Error(`the skill row has no switch — ${JSON.stringify(await settingsSeen())}`);
    if (before.checked) throw new Error("the skill was on before it was switched on");
    await js(`(() => {
      const row = [...document.querySelectorAll('[data-testid=settings-page] div')].find(d =>
        (d.querySelector('p')?.textContent || '').trim() === ${JSON.stringify(SKILL_NAME)} && d.querySelector('button[role=switch]'));
      row.querySelector('button[role=switch]').click();
      return true;
    })()`);
    await waitFor(`(async () => (await (await fetch('/api/settings')).json()).values?.enabled_skills?.includes(${JSON.stringify(SKILL_NAME)}))()`, 10000);
    const saved = await js(`(async () => (await (await fetch('/api/settings')).json()).values?.enabled_skills)()`);
    await win.webContents.reload();
    await waitFor("document.querySelector('textarea')", 15000);
    await openSettings();
    const after = await rowSwitch();
    if (!after.checked) throw new Error("the switch is off again after a reload");
    await js("document.querySelector('[data-testid=settings-back]')?.click()");
    return { before, saved, after };
  });

  return rows;
}

module.exports = { runWindowsProbe };
