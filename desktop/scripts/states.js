// Drives a conversation into each state it can end up in and records what the page shows for it.
// The scripted service answers each state when the message names it (see mock-service.mjs).
// Run with NEXON_DESKTOP_STATES=1; the report goes to stdout with the rest of the smoke report.
"use strict";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The state probe. Every step records what it saw; a step that cannot find its target records why. */
async function runStates(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const wait = (expression, ms = 8000) => js(
    `new Promise(resolve => {const started = Date.now(); const check = () => (${expression}) `
    + `|| Date.now() - started > ${ms} ? resolve(Boolean(${expression})) : setTimeout(check, 60); check();})`,
  );
  const key = async (keyCode, modifiers = {}) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, ...modifiers });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, ...modifiers });
    await sleep(80);
  };
  /** Click the first button whose accessible name or text matches `re`. */
  const clickWords = (re) => js(
    `(() => { const el = [...document.querySelectorAll('button')].find(b => ${re}.test((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || ''))); `
    + `if (!el) return false; el.click(); return true; })()`,
  );
  /** Start a fresh conversation and send `text`, the way a person types it. */
  const say = async (text) => {
    await key("n", { modifiers: ["control"] });
    // A new conversation shows an empty thread. Waiting only for the thread to exist is not enough:
    // the one still on screen also has one, and the message would go to the previous conversation.
    await wait("document.querySelector('[data-testid=thread]') && (document.querySelector('[data-testid=thread]')?.innerText || '').trim() === ''", 8000);
    await sleep(500);
    await js(`(() => { const field = document.querySelector('textarea'); if (!field) return false; `
      + `const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; `
      + `set.call(field, ${JSON.stringify(text)}); field.dispatchEvent(new Event('input', { bubbles: true })); `
      + `document.querySelector('form button[type=submit]')?.click(); return true; })()`);
  };
  /** What the thread shows: its text, and the note and receipt rows the harness adds when a turn ends. */
  const thread = () => js(
    `(() => { const root = document.querySelector('[data-testid=thread]'); if (!root) return null; `
    + `const rows = (sel) => [...root.querySelectorAll(sel)].map(n => ({ text: (n.textContent || '').trim(), error: n.dataset.error ?? null, stopped: n.dataset.stopped ?? null })); `
    + `return { text: (root.innerText || '').replace(/\\s+/g, ' ').trim(), notes: rows('[data-testid=thread-note]'), receipts: rows('[data-testid=thread-receipt]') }; })()`,
  );
  /** Whether the composer is offering to stop the turn (it shows a stop button only while one runs). */
  const busy = () => js(`[...document.querySelectorAll('form button')].some(b => /^(stop|停止)/i.test((b.getAttribute('aria-label') || '').trim()))`);
  /**
   * Waits until the turn is over and the page has settled. A turn can be too quick to ever be seen
   * busy, so this does not wait for it to become busy first: it waits until no stop button is
   * showing, the same reading twice in a row, which a turn that is about to start does not give.
   */
  const settled = async (ms) => {
    const deadline = Date.now() + ms;
    let calm = 0;
    while (Date.now() < deadline) {
      calm = (await busy()) ? 0 : calm + 1;
      if (calm >= 3) return true;
      await sleep(120);
    }
    return false;
  };

  const steps = [];
  const step = async (name, run) => {
    const started = Date.now();
    try {
      const result = await run();
      const row = { step: name, ok: result?.ok !== false, ms: Date.now() - started, ...(result || {}) };
      steps.push(row);
      console.error(`[states] ${row.ok ? "ok " : "BAD"} ${name} ${row.ms}ms`);
      return row;
    } catch (error) {
      const row = { step: name, ok: false, ms: Date.now() - started, error: String(error?.message || error) };
      steps.push(row);
      console.error(`[states] BAD ${name} ${row.ms}ms ${row.error}`);
      return row;
    }
  };

  // A turn that fails: the thread says so in words a person can read, not in the harness's own marker.
  await step("error", async () => {
    await say("nexon-state-error");
    const shown = await wait("document.querySelector('[data-testid=thread-receipt][data-error=\"true\"]')", 15000);
    await sleep(300);
    const state = await thread();
    const last = (state?.receipts ?? []).pop();
    return {
      ok: shown && Boolean(last) && !/^\[nexon\]/.test(last.text) && /did not finish|没有完成/i.test(last.text) && /refused|simulated/i.test(last.text),
      shown, lastReceipt: last ?? null, tail: (state?.text ?? "").slice(-200),
    };
  });

  // A turn where the model replies with nothing: the thread says that, rather than showing an empty bubble.
  await step("emptyReply", async () => {
    await say("nexon-state-empty-reply");
    const shown = await wait("document.querySelector('[data-testid=thread-receipt]')", 15000);
    await sleep(300);
    const state = await thread();
    const last = (state?.receipts ?? []).pop();
    return {
      ok: shown && Boolean(last) && !/^\[nexon\]/.test(last.text) && /did not finish|没有完成/i.test(last.text) && /no assistant text|consecutive/i.test(last.text),
      shown, lastReceipt: last ?? null, tail: (state?.text ?? "").slice(-200),
    };
  });

  // A turn stopped while text is streaming: the text stays, and the thread says the turn was stopped.
  await step("interrupt", async () => {
    await say("nexon-state-interrupt");
    const streaming = await wait("document.querySelector('[data-testid=thread]')?.innerText.includes('streamed word 3 ')", 10000);
    await sleep(200);
    // While the turn runs, its activity card is the thread's last row: the work is the newest thing
    // on screen, and the reply it is producing shows above it.
    const order = await js(
      `(() => { const log = document.querySelector('[data-testid=thread] [role=log]'); if (!log) return null; `
      + `const rows = [...log.children].map(n => (n.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 50)); const last = rows[rows.length - 1] || ''; `
      + `return { last, activityLast: /次工具调用|tool call|正在处理|working|処理|처리 중|en cours|procesando/i.test(last), replyBefore: /streamed word/.test(rows[rows.length - 2] || ''), rows: rows.slice(-3) }; })()`,
    );
    // Every button the composer offers while the turn runs, as it is: the one that stops the turn is
    // the send button with another job, and its name is what a person using a screen reader gets.
    const buttons = await js(`[...document.querySelectorAll('form button')].map(b => ({ label: b.getAttribute('aria-label'), text: (b.textContent || '').trim(), type: b.getAttribute('type'), disabled: b.disabled }))`);
    const clicked = await js(`(() => { const b = [...document.querySelectorAll('form button')].pop(); if (!b || b.disabled) return false; b.click(); return true; })()`);
    const wordsAtStop = await js(`(document.querySelector('[data-testid=thread]')?.innerText.match(/streamed word/g) || []).length`);
    const shown = await wait("document.querySelector('[data-testid=thread-receipt][data-stopped=\"true\"]')", 10000);
    // Read as soon as the stopped line is there, and again a moment later: text that keeps arriving
    // after the turn was stopped would show as a rise between the two readings.
    const wordsAtEnd = await js(`(document.querySelector('[data-testid=thread]')?.innerText.match(/streamed word/g) || []).length`);
    await sleep(2500);
    const wordsLater = await js(`(document.querySelector('[data-testid=thread]')?.innerText.match(/streamed word/g) || []).length`);
    await sleep(300);
    const state = await thread();
    const text = state?.text ?? "";
    const last = (state?.receipts ?? []).pop();
    // Once the turn is over the card is still the last row of that turn: below the reply and the
    // line that says the turn was stopped.
    const orderAfter = await js(
      `(() => { const log = document.querySelector('[data-testid=thread] [role=log]'); if (!log) return null; `
      + `const rows = [...log.children].map(n => (n.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40)); return { last: rows[rows.length - 1] || '', activityLast: /次工具调用|tool call|處理|処理|처리|terminé|completed|完成/i.test(rows[rows.length - 1] || '') }; })()`,
    );
    return {
      ok: streaming && clicked && shown && wordsLater <= wordsAtEnd
        && /stopped|已按你的要求停止|停止/i.test(last?.text ?? "") && last.error !== "true"
        && order?.activityLast === true && order?.replyBefore === true
        && orderAfter?.activityLast === true,
      streaming, clicked, shown, wordsAtStop, wordsAtEnd, wordsLater, order, orderAfter, lastReceipt: last ?? null, tail: text.slice(-200),
    };
  });

  // A run of turns that get nowhere: the model keeps running the same command and nothing changes.
  // After a few such turns the harness adds a reminder for the model, and the thread says so.
  await step("stall", async () => {
    await say("nexon-state-stall");
    // The commands need approval first; each is allowed as the page asks, whichever language it is in.
    const allow = () => js(
      `(() => { const b = [...document.querySelectorAll('[data-testid=thread] button')].find(x => /^(allow once|允许一次|一度だけ許可|한 번 허용|autoriser une fois|permitir una vez)/i.test((x.textContent || '').trim())); `
      + `if (!b) return false; b.click(); return true; })()`,
    );
    const startedAt = Date.now();
    let allowed = 0;
    let calm = 0;
    // The harness does not stop a turn that is going round in circles: after a few turns with nothing
    // new it adds one reminder asking the model to finish, and leaves the rest to the model. The step
    // waits for the thread to say that, then for the turn to end however the model ends it.
    while (Date.now() - startedAt < 60000) {
      if (await allow()) allowed += 1;
      calm = (await busy()) ? 0 : calm + 1;
      if (calm >= 3) break;
      await sleep(300);
    }
    await sleep(400);
    const state = await thread();
    const notices = await js(`[...document.querySelectorAll('[data-testid=thread-note]')].map(n => ({ note: n.dataset.note ?? '', text: (n.textContent || '').trim() }))`);
    // The reply that ended the turn carries the library's reply actions: a copy button, named in
    // the page's language, that copies the reply's text. The reply container marks its own state
    // with `data-state`; a finished reply reads "complete". The turn's activity card is the thread's
    // last row and has a state of its own ("closed"), so only a completed reply is looked at.
    const lastReply = `[...document.querySelectorAll('[data-testid=thread] [data-state=complete]')].pop()`;
    const replyState = await js(`(() => { const last = ${lastReply}; `
      + `return last ? { state: last.dataset.state, busy: last.getAttribute('aria-busy'), actions: [...last.querySelectorAll('button')].map(b => (b.getAttribute('aria-label') || b.textContent || '').trim()).filter(Boolean) } : null; })()`);
    const replyActions = replyState?.actions ?? [];
    // After the turn has ended no reply may still look as if it were streaming.
    const pulsingAfterEnd = await js("document.querySelectorAll('[data-testid=thread] .animate-pulse').length");
    const copied = await js(`(() => { const last = ${lastReply}; `
      + `const b = [...(last?.querySelectorAll('button') ?? [])].find(x => /copy|复制|コピー|복사|copier|copiar/i.test((x.getAttribute('aria-label') || x.textContent || '').trim())); `
      + `if (!b) return null; b.click(); return true; })()`);
    await sleep(500);
    const copiedLabel = await js(`(() => { const last = ${lastReply}; `
      + `return [...(last?.querySelectorAll('button') ?? [])].map(b => (b.getAttribute('aria-label') || b.textContent || '').trim()).find(x => /copied|已复制|コピーしました|복사됨|copié|copiado/i.test(x)) ?? ''; })()`);
    return {
      ok: notices.some((row) => row.note === "stall-warning" && row.text.length > 0)
        && (state?.text ?? "").includes("still-looking")
        && pulsingAfterEnd === 0 && replyState?.state === "complete" && replyState.busy === "false"
        && replyActions.some((label) => /复制回复|copy reply/i.test(label)) && copied === true && copiedLabel.length > 0,
      replyState, pulsingAfterEnd, copied, copiedLabel, notices, receipts: state?.receipts ?? [], tail: (state?.text ?? "").slice(-160),
    };
  });

  // A turn that changes a file: the conversation's change card lists the file, and opening it shows
  // the diff line by line, the way the Git panel does, rather than a row of text.
  await step("fileDiff", async () => {
    await say("nexon-state-diff");
    // The scripted model writes the file with a command, which the page asks about first.
    const approved = await js(
      `new Promise(resolve => { const started = Date.now(); const check = () => { `
      + `const b = [...document.querySelectorAll('[data-testid=thread] button')].find(x => /allow|once|允许|許可|허용|autoriser|permitir/i.test((x.textContent || '').trim()) `
      + `&& !/always|deny|总是|拒绝|拒否|거부|toujours|siempre/i.test((x.textContent || '').trim())); `
      + `if (b) { b.click(); resolve(true); return; } Date.now() - started > 15000 ? resolve(false) : setTimeout(check, 80); }; check(); })`,
    );
    // The change card's rows are in the thread. The card itself is the library's tool-result block,
    // which does not pass a test id down, so what is waited for is a file row.
    // The probe's folder is not a Git repository: the list is read against the conversation's first
    // snapshot, and the diff is asked of the conversation.
    const card = await wait("document.querySelector('[data-testid=changed-file]')", 15000);
    await sleep(500);
    const files = await js(`[...document.querySelectorAll('[data-testid=changed-file]')].map(n => n.dataset.path)`);
    // The file this turn wrote is the one opened, wherever it sits in the list: a folder with other
    // uncommitted changes lists those too.
    const opened = await js(`(() => { const n = [...document.querySelectorAll('[data-testid=changed-file]')].find(x => /nexon-state-diff\\.txt$/.test(x.dataset.path || '')); `
      + `const b = n?.querySelector('button'); if (!b) return false; b.click(); return true; })()`);
    // The diff's lines, once the patch has been fetched and drawn: the three written lines, added.
    const drawn = await wait("/one/.test(document.querySelector('[data-testid=changed-file][data-path$=\"nexon-state-diff.txt\"]')?.innerText || '')", 10000);
    await sleep(400);
    const text = await js("document.querySelector('[data-testid=changed-file][data-path$=\"nexon-state-diff.txt\"]')?.innerText.replace(/\\s+/g, ' ').trim().slice(0, 300) || ''");
    return {
      ok: approved && card && opened && drawn && /two/.test(text) && /three/.test(text) && !/console\\.error/.test(text),
      approved, card, opened, files: files.filter((path) => /nexon-state-diff/.test(path)), drawn, shown: text,
    };
  });

  return steps;
}

module.exports = { runStates };
