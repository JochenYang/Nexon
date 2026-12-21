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
  // NEXON_STATES_STEPS=sshDraft,contextAnchor runs only the named steps: a focused check of one
  // area does not have to wait out every unrelated step in the full walk.
  const only = (process.env.NEXON_STATES_STEPS || "").split(",").map((name) => name.trim()).filter(Boolean);
  const step = async (name, run) => {
    if (only.length > 0 && !only.includes(name)) return { step: name, skipped: true };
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
    // While the turn runs the reply being streamed is the turn's last row. A turn that ran no tool
    // has no activity card, so nothing follows the reply until the turn ends. A turn is one message
    // of the agent's, so the rows are read inside the last message.
    const order = await js(
      `(() => { const log = document.querySelector('[data-testid=thread] [role=log]'); if (!log) return null; `
      + `const messages = [...log.querySelectorAll(':scope > [data-slot=message]')]; const last = messages[messages.length - 1]; `
      + `const rows = [...(last?.querySelector('[data-slot=message-content]')?.children ?? [])].map(n => (n.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 50)); const tail = rows[rows.length - 1] || ''; `
      + `return { last: tail, replyLast: /streamed word/.test(tail), rows: rows.slice(-3), from: last?.dataset.from }; })()`,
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
    // Once the turn is over the line that says it was stopped is the turn's last row.
    const orderAfter = await js(
      `(() => { const log = document.querySelector('[data-testid=thread] [role=log]'); if (!log) return null; `
      + `const messages = [...log.querySelectorAll(':scope > [data-slot=message]')]; const last = messages[messages.length - 1]; `
      + `const rows = [...(last?.querySelector('[data-slot=message-content]')?.children ?? [])].map(n => (n.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40)); const tail = rows[rows.length - 1] || ''; `
      + `return { last: tail, stoppedLast: /已按你的要求停止|stopped|停止|中止|중지|arrêté|detenid/i.test(tail) }; })()`,
    );
    return {
      ok: streaming && clicked && shown && wordsLater <= wordsAtEnd
        && /stopped|已按你的要求停止|停止/i.test(last?.text ?? "") && last.error !== "true"
        && order?.replyLast === true && order?.from === "assistant"
        && orderAfter?.stoppedLast === true,
      streaming, clicked, shown, wordsAtStop, wordsAtEnd, wordsLater, order, orderAfter, lastReceipt: last ?? null, tail: text.slice(-200),
    };
  });

  // A turn where the model thinks before it answers: the library's activity with text rows shows the
  // thought as it arrives (its state is "working"), then folds to "Thought for N s" once the model
  // moves on, and opens again when clicked. The thought stays in the turn it belongs to, and a turn
  // that ran no tool has no tool card.
  await step("thought", async () => {
    await say("nexon-state-thought");
    const block = "[data-testid=thread-reasoning] > [data-state]";
    const streaming = await wait(`(() => { const r = document.querySelector(${JSON.stringify(block)}); `
      + `return r && r.dataset.state === 'working' && /thought 5 /.test(r.textContent || ''); })()`, 15000);
    const whileThinking = await js(`(() => { const r = document.querySelector(${JSON.stringify(block)}); `
      + `return { state: r?.dataset.state ?? null, status: (r?.querySelector('[role=status]')?.innerText || '').trim().slice(0, 40) }; })()`);
    const foldedTitle = await wait(`(() => { const r = document.querySelector(${JSON.stringify(block)}); `
      + `return r && r.dataset.state === 'closed' && /思考了|Thought for/.test(r.querySelector('button')?.textContent || '') `
      + `&& /The answer after thinking/.test(document.querySelector('[data-testid=thread]')?.innerText || ''); })()`, 15000);
    const clicked = await js(`(() => { const b = document.querySelector(${JSON.stringify(block)})?.querySelector('button'); if (!b) return false; b.click(); return true; })()`);
    const opened = await wait(`document.querySelector(${JSON.stringify(block)})?.dataset.state === 'open'`, 5000);
    const text = await js(`(document.querySelector(${JSON.stringify(block)})?.textContent || '').replace(/\\s+/g, ' ').trim()`);
    await settled(15000);
    await sleep(400);
    const structure = await js(`(() => { const log = document.querySelector('[data-testid=thread] [role=log]'); const messages = [...log.querySelectorAll(':scope > [data-slot=message]')]; `
      + `const last = messages[messages.length - 1]; const rows = [...(last?.querySelector('[data-slot=message-content]')?.children ?? [])].map(c => c.querySelector('[data-testid]')?.dataset.testid ?? 'row'); `
      + `return { messages: messages.map(m => m.dataset.from), rows }; })()`);
    return {
      ok: streaming && foldedTitle && clicked && opened
        && whileThinking?.state === "working"
        && structure.messages.join(",") === "user,assistant"
        && structure.rows[0] === "thread-reasoning" && structure.rows.length === 2
        && /^思考了 \d+ 秒\s*thought 0 thought 1/.test(text) && /thought 23/.test(text),
      streaming, whileThinking, foldedTitle, clicked, opened, text: text.slice(0, 120), structure,
    };
  });

  // A command that fails: its card keeps what it printed, says that it failed, and the turn goes
  // on to the model's reply.
  await step("toolFailure", async () => {
    await say("nexon-state-fail");
    const approved = await js(
      `new Promise(resolve => { const started = Date.now(); const check = () => { `
      + `const b = [...document.querySelectorAll('[data-testid=thread] button')].find(x => /allow|once|允许|許可|허용|autoriser|permitir/i.test((x.textContent || '').trim()) `
      + `&& !/always|deny|总是|拒绝|拒否|거부|toujours|siempre/i.test((x.textContent || '').trim())); `
      + `if (b) { b.click(); resolve(true); return; } Date.now() - started > 15000 ? resolve(false) : setTimeout(check, 80); }; check(); })`,
    );
    await settled(15000);
    await sleep(500);
    const cards = await js(`[...document.querySelectorAll('[data-testid=thread] [data-state]')].map(n => ({ state: n.dataset.state, text: (n.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 90) }))`);
    const failed = cards.find((card) => /before the failure/.test(card.text) && /error|failed|失败|エラー|실패|échec|error/i.test(card.state + " " + card.text));
    const activity = await js(`(() => { const items = [...document.querySelectorAll('[data-testid=thread] [data-slot^=activity] [data-slot], [data-testid=thread] [data-slot=activity-tool], [data-testid=thread] [data-slot=activity-row]')]; return items.length; })()`);
    return { ok: approved && Boolean(failed), approved, failed: failed ?? null, cards: cards.slice(-4), activity };
  });

  // The call trace lists what each turn did, step by step: the conversation open now asked for a
  // command, ran it, and replied. Each step opens to say more; the requests are a second view.
  await step("traceTimeline", async () => {
    await key("7", { modifiers: ["alt"] });
    const shown = await wait("document.querySelector('[data-testid=trace-timeline] [data-testid=trace-turn]')", 12000);
    await sleep(600);
    const turns = await js(`[...document.querySelectorAll('[data-testid=trace-turn]')].map(n => ({ `
      + `steps: [...n.querySelectorAll('[data-testid^=trace-step-]')].filter(x => !x.dataset.testid.includes('detail')).map(x => x.dataset.testid.replace('trace-step-', '')), `
      + `end: n.querySelector('[data-testid=trace-turn-end]')?.textContent ?? '' }))`);
    const withTool = turns.find((row) => row.steps.join(",") === "model,approval,tool,model");
    // What the step says before it is opened: the command on the tool's line, and the time the model's call took.
    const lines = await js(`[...document.querySelectorAll('[data-testid=trace-step-model], [data-testid=trace-step-tool]')].map(n => (n.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 70))`);
    const opened = await js(`(() => { const b = [...document.querySelectorAll('[data-testid=trace-step-tool]')].pop(); if (!b) return false; b.click(); return true; })()`);
    await sleep(700);
    const detail = await js("document.querySelector('[data-testid=trace-step-detail-tool]')?.textContent?.replace(/\\s+/g, ' ').trim().slice(0, 80) ?? ''");
    const switched = await js(`(() => { const b = document.querySelector('[data-testid=trace-view-requests]'); if (!b) return false; b.click(); return true; })()`);
    const table = await wait("document.querySelector('table')", 8000);
    // The column closes with its own button, the last one in its heading, and slides out.
    const closed = await js(`(() => { const aside = document.querySelector('[data-testid=trace-view-timeline]')?.closest('aside'); const b = aside?.querySelector('header button:last-of-type'); if (!b) return false; b.click(); return true; })()`);
    const gone = await wait("!document.querySelector('[data-testid=trace-view-timeline]')", 6000);
    return {
      ok: shown && Boolean(withTool) && /完成|done|termin|完了|완료/i.test(withTool?.end ?? "")
        && lines.some((line) => /before the failure/.test(line)) && lines.some((line) => /ms|毫秒/.test(line))
        && opened && /before the failure/.test(detail) && switched && table && closed && gone,
      shown, turns: turns.slice(-2), lines: lines.slice(-3), opened, detail, switched, table, closed, gone,
    };
  });

  // Stopping while the model is still thinking: the thought stays, folded, and the turn says it
  // was stopped.
  await step("thoughtStop", async () => {
    await say("nexon-state-thought");
    const thinking = await wait("(() => { const r = document.querySelector('[data-testid=thread-reasoning] > [data-state]'); return r && r.dataset.state === 'working' && /thought 6 /.test(r.textContent || ''); })()", 15000);
    const clicked = await js(`(() => { const b = [...document.querySelectorAll('form button')].pop(); if (!b || b.disabled) return false; b.click(); return true; })()`);
    const shown = await wait("document.querySelector('[data-testid=thread-receipt][data-stopped=\"true\"]')", 10000);
    await sleep(600);
    const thought = await js(`(() => { const r = document.querySelector('[data-testid=thread-reasoning] > [data-state]'); return { state: r?.dataset.state ?? null, title: (r?.querySelector('button')?.textContent || '').trim(), text: (r?.textContent || '').replace(/\\s+/g, ' ').trim() }; })()`);
    const later = await js(`(() => { const r = document.querySelector('[data-testid=thread-reasoning] > [data-state]'); return (r?.textContent || '').replace(/\\s+/g, ' ').trim().length; })()`);
    await sleep(2500);
    const stillLater = await js(`(() => { const r = document.querySelector('[data-testid=thread-reasoning] > [data-state]'); return (r?.textContent || '').replace(/\\s+/g, ' ').trim().length; })()`);
    return {
      ok: thinking && clicked && shown && thought.state === "closed" && /thought 6 /.test(thought.text) && stillLater <= later,
      thinking, clicked, shown, thought: { ...thought, text: thought.text.slice(0, 60) }, later, stillLater,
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

  // A reply with a fenced block: the block is the library's code block, inside the turn's message,
  // with its language named and a copy button that says when it has copied.
  await step("codeBlock", async () => {
    await say("nexon-state-code");
    await settled(15000);
    await sleep(700);
    const blocks = await js(`[...document.querySelectorAll('[data-testid=thread] span.uppercase')].map(n => ({ language: (n.textContent || '').trim(), copy: n.parentElement?.querySelector('button[aria-label]')?.getAttribute('aria-label') ?? '', text: (n.parentElement?.parentElement?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 90), inReply: Boolean(n.closest('[data-state=complete]')) }))`);
    const block = blocks.find((row) => /typescript/i.test(row.language) && /const answer = 42/.test(row.text));
    const copied = await js(`(() => { const n = [...document.querySelectorAll('[data-testid=thread] span.uppercase')].find(x => /typescript/i.test(x.textContent || '')); `
      + `const b = n?.parentElement?.querySelector('button[aria-label]'); if (!b) return null; b.click(); return true; })()`);
    await sleep(700);
    const copiedLabel = await js(`(() => { const n = [...document.querySelectorAll('[data-testid=thread] span.uppercase')].find(x => /typescript/i.test(x.textContent || '')); `
      + `return n?.parentElement?.querySelector('button[aria-label]')?.getAttribute('aria-label') ?? ''; })()`);
    return {
      ok: Boolean(block) && block.copy.length > 0 && copied === true && copiedLabel.length > 0 && copiedLabel !== block.copy,
      block: block ?? null, blocks, copied, copiedLabel,
    };
  });

  // A conversation that is gone while it is the one open: the thread says so where the conversation
  // would be, with the two ways on, and nothing about it passes by in the corner.
  await step("missingConversation", async () => {
    // The conversation of the step before is the open one. It is removed the way the settings page
    // or another window removes it, and the page is opened on it again, as the window is on start.
    const removed = await js(`fetch('/api/sessions/' + encodeURIComponent(location.hash.slice(1)) + '/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.status)`);
    win.webContents.reload();
    await sleep(3000);
    const shown = await wait("document.querySelector('[data-testid=thread-failure][role=alert]')", 20000);
    await sleep(500);
    const notice = await js(`(() => { const n = document.querySelector('[data-testid=thread-failure]'); `
      + `return n ? { text: (n.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 160), retry: Boolean(n.querySelector('[data-testid=thread-failure-retry]')), fresh: Boolean(n.querySelector('[data-testid=thread-failure-new]')) } : null; })()`);
    // The notices of the corner are listed in a hidden region that reads them out.
    const corner = await js(`[...document.querySelectorAll('[aria-live=polite] p')].map(p => (p.textContent || '').trim()).filter(Boolean)`);
    // What the page asked of the conversation that is not there: the conversation itself, once,
    // and nothing beside it.
    const asked = await js(`(() => { const id = '/api/sessions/' + encodeURIComponent(location.hash.slice(1)); `
      + `return performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname).filter((p) => p === id || p.startsWith(id + '/')); })()`);
    // Reading it again keeps the notice, since the conversation is still gone; the other way on
    // leaves it for a new conversation.
    const again = await js(`(() => { const b = document.querySelector('[data-testid=thread-failure-retry]'); if (!b) return false; b.click(); return true; })()`);
    await sleep(800);
    const still = await js("Boolean(document.querySelector('[data-testid=thread-failure]'))");
    // Reading it again asks for it once more, and for nothing else.
    const askedAgain = await js(`(() => { const id = '/api/sessions/' + encodeURIComponent(location.hash.slice(1)); `
      + `return performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname).filter((p) => p === id || p.startsWith(id + '/')); })()`);
    const left = await js(`(() => { const b = document.querySelector('[data-testid=thread-failure-new]'); if (!b) return false; b.click(); return true; })()`);
    const empty = await wait("document.querySelector('[data-testid=empty-state]') && !document.querySelector('[data-testid=thread-failure]')", 10000);
    return {
      ok: removed === 200 && shown && notice?.retry === true && notice?.fresh === true && corner.length === 0 && again && still && left && empty
        && asked.length === 1 && askedAgain.length === 2,
      removed, shown, notice, corner, again, still, left, empty, asked, askedAgain,
    };
  });

  // The reasoning track offers what the model was said to have: a model with two levels has two
  // stops, and a saved level it has comes with no warning.
  await step("effortLevels", async () => {
    // This step adds a profile and changes settings: only ever in a home made for the check.
    if (!process.env.NEXON_HOME) return { ok: false, skipped: "NEXON_HOME is not set, so the step would write into the real home" };
    const made = await js(`fetch('/api/providers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, `
      + `body: JSON.stringify({ name: 'Levels probe', protocol: 'openai-chat', apiBase: 'https://levels.example.test/v1', defaultModel: 'narrow', models: [{ id: 'narrow', efforts: ['high', 'max'], inputs: ['text'] }] }) })`
      + `.then(r => r.json()).then(d => d.provider?.id ?? null)`);
    for (const [name, value] of [["provider", made], ["model", "narrow"], ["reasoning_effort", "high"]]) {
      await js(`fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: ${JSON.stringify(name)}, value: ${JSON.stringify(value)} }) }).then(r => r.status)`);
    }
    win.webContents.reload();
    await sleep(3000);
    await wait("window.__nexonReady === true", 20000);
    await sleep(800);
    const opened = await js(`(() => { const b = document.querySelector('[data-testid=model-picker]'); if (!b) return false; b.click(); return true; })()`);
    const track = await wait("document.querySelector('[data-testid=effort-slider]')", 10000);
    await sleep(500);
    const slider = await js(`(() => { const s = document.querySelector('[data-testid=effort-slider]'); `
      + `return s ? { levels: s.dataset.levels, stops: s.querySelectorAll('[data-testid^="effort-tick-"]').length, most: s.getAttribute('aria-valuemax'), level: s.dataset.level, dimmed: Boolean(s.querySelector('[data-testid=effort-knob]')?.className.includes('opacity-60')) } : null; })()`);
    const hint = await js("(document.querySelector('[data-testid=effort-hint]')?.textContent || '').trim()");
    await key("Escape");
    return {
      ok: made !== null && opened && track && slider?.levels === "off high max" && slider.stops === 3 && slider.most === "3"
        && slider.level === "high" && slider.dimmed === false && hint === "",
      made, opened, track, slider, hint,
    };
  });

  // On the blank page the SSH pick is a draft: it names the trigger, then binds the
  // conversation the first words make. The scripted answer is the empty-reply state on
  // purpose: it makes no tool call, so the fake host is never contacted.
  await step("sshDraft", async () => {
    if (!process.env.NEXON_HOME) return { ok: false, skipped: "NEXON_HOME is not set, so the step would write into the real home" };
    const longName = "Production Database Server With An Extremely Long Display Name For Overflow Check";
    const made = await js(`fetch('/api/ssh-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, `
      + `body: JSON.stringify({ name: ${JSON.stringify(longName)}, alias: 'deploy@long-host.example.invalid', remote_cwd: '/srv/a/very/long/remote/working/directory/path/that/must/not/leak/into/the/trigger', port: 2222 }) })`
      + `.then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }))`);
    const connectionId = made?.body?.connection?.id ?? null;
    // The saved name is capped at 80 characters; the long test name is longer on purpose.
    const storedName = made?.body?.connection?.name ?? longName;
    await key("n", { modifiers: ["control"] });
    const blank = await wait("document.querySelector('[data-testid=empty-state]')", 8000);
    await sleep(500);
    const opened = await js(`(() => { const b = document.querySelector('[data-testid=ssh-picker-button]'); if (!b) return false; b.click(); return true; })()`);
    const hostReady = await wait("document.querySelector('[data-testid=ssh-host]')", 8000);
    await sleep(300);
    const triggerOpened = await js(`(() => { const b = document.querySelector('[data-testid=ssh-host]'); if (!b) return false; b.click(); return true; })()`);
    const optionReady = await wait(`document.querySelector('[role=option][data-listbox-id="${connectionId}"]')`, 8000);
    const option = await js(`(() => { const o = document.querySelector('[role=option][data-listbox-id="${connectionId}"]'); `
      + `if (!o) return null; const r = o.getBoundingClientRect(); const lines = [...o.querySelectorAll('span')].map(n => (n.textContent || '').trim()).filter(Boolean); `
      + `return { text: (o.textContent || '').replace(/\\s+/g, ' ').trim(), lines, width: Math.round(r.width), height: Math.round(r.height) }; })()`);
    const picked = await js(`(() => { const o = document.querySelector('[role=option][data-listbox-id="${connectionId}"]'); if (!o) return false; o.click(); return true; })()`);
    const trigger = await js(`(() => { const b = document.querySelector('[data-testid=ssh-picker-button]'); `
      + `return b ? { text: (b.textContent || '').replace(/\\s+/g, ' ').trim(), label: b.getAttribute('aria-label') || '', width: Math.round(b.getBoundingClientRect().width) } : null; })()`);
    const triggerNamed = await wait(`(document.querySelector('[data-testid=ssh-picker-button]')?.textContent || '').includes(${JSON.stringify(longName.slice(0, 24))})`, 5000);
    await js(`(() => { const field = document.querySelector('textarea'); if (!field) return false; `
      + `const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; `
      + `set.call(field, 'nexon-state-empty-reply'); field.dispatchEvent(new Event('input', { bubbles: true })); `
      + `document.querySelector('form button[type=submit]')?.click(); return true; })()`);
    // The binding is written when the session is created; the scripted turn itself is not
    // what this step checks, so it only waits for the new session to appear.
    const settledTurn = await wait("Boolean(location.hash.slice(1))", 8000);
    await sleep(500);
    const bound = await js(`(async () => { const id = location.hash.slice(1); if (!id) return null; `
      + `const data = await fetch('/api/sessions/' + encodeURIComponent(id), { cache: 'no-store' }).then(r => r.json()).catch(() => null); `
      + `const c = data?.state?.ssh_connection ?? null; return c ? { id: c.id ?? '', name: c.name ?? '', alias: c.alias ?? '', remoteCwd: c.remoteCwd ?? '' } : null; })()`);
    const hashId = await js("location.hash.slice(1)");
    return {
      ok: made?.status === 200 && Boolean(connectionId) && blank && opened && hostReady && triggerOpened && optionReady && picked
        && triggerNamed && settledTurn && bound?.id === connectionId && bound?.name === storedName
        && trigger?.text === storedName && !trigger.text.includes("deploy@") && !trigger.text.includes("/srv/")
        && (option?.lines?.[0] ?? "").startsWith(storedName) && (option?.text ?? "").includes("/srv/a/very/long")
        && option.width <= 340,
      madeStatus: made?.status ?? null, connectionId, blank, opened, hostReady, triggerOpened, optionReady, option, picked, trigger, triggerNamed,
      settledTurn, hashId, bound,
    };
  });

  // The context pill and the percentage inside it stay in place while the panel opens and
  // closes: neither the trigger nor the open header may shift it by 2px or more.
  await step("contextAnchor", async () => {
    await say("nexon-state-empty-reply");
    const found = await wait(`(() => { const b = [...document.querySelectorAll('main button')].find(n => /^(Context window:|上下文窗口：)/.test(n.getAttribute('aria-label') || '') && n.getAttribute('aria-expanded') === 'false'); if (!b) return false; const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()`, 15000);
    const read = () => js(`(() => { const all = [...document.querySelectorAll('main button')]; `
      + `const trigger = all.find(n => /^(Context window:|上下文窗口：)/.test(n.getAttribute('aria-label') || '') && n.getAttribute('aria-expanded') === 'false'); `
      + `const header = all.find(n => /^(Hide context breakdown|隐藏上下文明细)$/.test(n.getAttribute('aria-label') || '')); `
      + `const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const span = [...el.querySelectorAll('span')].find(n => /%$/.test((n.textContent || '').trim())); const sr = span?.getBoundingClientRect(); `
      + `return { left: Math.round(r.left * 10) / 10, top: Math.round(r.top * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10, text: (el.textContent || '').replace(/\\s+/g, ' ').trim(), `
      + `percent: sr ? { cx: Math.round((sr.left + sr.width / 2) * 10) / 10, cy: Math.round((sr.top + sr.height / 2) * 10) / 10, text: (span.textContent || '').trim() } : null }; }; `
      + `return { trigger: box(trigger), header: box(header), open: Boolean(header) }; })()`);
    const center = (box) => box?.percent ? { x: box.percent.cx, y: box.percent.cy } : null;
    const drift = [];
    let before = await read();
    let maxDrift = 0;
    let openedCount = 0;
    let closedCount = 0;
    let panelSeen = false;
    const clickTrigger = () => js(`(() => { const b = [...document.querySelectorAll('main button')].find(n => /^(Context window:|上下文窗口：)/.test(n.getAttribute('aria-label') || '') && n.getAttribute('aria-expanded') === 'false'); if (!b) return false; b.click(); return true; })()`);
    const clickHeader = () => js(`(() => { const b = [...document.querySelectorAll('main button')].find(n => /^(Hide context breakdown|隐藏上下文明细)$/.test(n.getAttribute('aria-label') || '')); if (!b) return false; b.click(); return true; })()`);
    for (let round = 0; round < 3; round += 1) {
      const opened = await clickTrigger();
      if (opened) openedCount += 1;
      await sleep(70);
      const duringOpen = await read();
      if (duringOpen.header) panelSeen = true;
      const c1 = center(duringOpen.trigger) || center(duringOpen.header);
      const c0 = center(before.trigger);
      if (c1 && c0) maxDrift = Math.max(maxDrift, Math.abs(c1.x - c0.x), Math.abs(c1.y - c0.y));
      await sleep(450);
      const openState = await read();
      if (openState.header) panelSeen = true;
      const c2 = center(openState.header);
      if (c2 && c0) maxDrift = Math.max(maxDrift, Math.abs(c2.x - c0.x), Math.abs(c2.y - c0.y));
      const closed = await clickHeader();
      if (closed) closedCount += 1;
      await sleep(70);
      const duringClose = await read();
      const c3 = center(duringClose.header) || center(duringClose.trigger);
      if (c3 && c0) maxDrift = Math.max(maxDrift, Math.abs(c3.x - c0.x), Math.abs(c3.y - c0.y));
      await sleep(450);
      before = await read();
      const c4 = center(before.trigger);
      if (c4 && c0) maxDrift = Math.max(maxDrift, Math.abs(c4.x - c0.x), Math.abs(c4.y - c0.y));
      drift.push({ round, opened, closed, duringOpen: Boolean(duringOpen.header), open: Boolean(openState.header), duringCloseOpen: Boolean(duringClose.header), after: Boolean(before.trigger) });
    }
    return {
      ok: found && openedCount === 3 && closedCount === 3 && panelSeen && maxDrift < 0.6,
      found, openedCount, closedCount, panelSeen, maxDrift, drift, final: before,
    };
  });

  // The enhanced search switch lives on the Tools settings page, starts on, and persists both ways.
  await step("nativeSearchSetting", async () => {
    await key(",", { modifiers: ["control"] });
    const shown = await wait("document.querySelector('[data-testid=settings-page]')", 6000);
    await js("document.querySelector('[data-testid=settings-page-tools]')?.click()");
    await sleep(400);
    const sw = "document.querySelector('[data-testid=settings-page] [data-testid=native-search] [role=switch]')";
    const found = await wait(`Boolean(${sw})`, 6000);
    await sleep(300);
    const read = () => js(
      `(() => { const el = ${sw}; return { role: el?.getAttribute('role') || '', checked: el?.getAttribute('aria-checked'), label: el?.getAttribute('aria-label') || '' }; })()`,
    );
    const before = await read();
    const saved = () => js("fetch('/api/settings', { cache: 'no-store' }).then(r => r.json()).then(d => d.values?.native_search)");
    const toggled = await js(`(() => { const el = ${sw}; if (!el) return false; el.click(); return true; })()`);
    await sleep(600);
    const off = await saved();
    const after = await read();
    const restored = await js(`(() => { const el = ${sw}; if (!el) return false; el.click(); return true; })()`);
    await sleep(600);
    const on = await saved();
    await key("Escape");
    await sleep(300);
    const closed = await js("!document.querySelector('[data-testid=settings-page]')");
    return {
      ok: shown && found && before.role === "switch" && before.checked === "true" && before.label.length > 0
        && toggled && off === false && after.checked === "false" && restored && on === true && closed,
      shown, found, before, toggled, off, after, restored, on, closed,
    };
  });

  // A finished stretch reads as what it did and how long it took; a call's folded line says what it
  // was for, and only opening it shows the command and its output.
  await step("runRows", async () => {
    await say("nexon-state-run-rows");
    const replied = await wait("(document.querySelector('[data-testid=thread]')?.innerText || '').includes('Run rows verified.')", 25000);
    await wait("document.querySelector('[data-testid=step-group] [data-testid=group-summary]')", 8000);
    await sleep(250);
    const group = await js(
      `(() => { const box = [...document.querySelectorAll('[data-testid=step-group]')].pop(); if (!box) return null; `
      + `const line = box.querySelector('[data-testid=group-summary]'); const elapsed = box.querySelector('[data-testid=group-elapsed]'); `
      + `return { summary: (line?.textContent || '').trim(), elapsed: (elapsed?.textContent || '').trim() }; })()`,
    );
    const openedGroup = await js(
      `(() => { const box = [...document.querySelectorAll('[data-testid=step-group]')].pop(); `
      + `const button = box?.querySelector('button'); if (!button) return false; button.click(); return true; })()`,
    );
    const rowShown = await wait("document.querySelector('[data-testid=step-row]')", 6000);
    await sleep(350);
    const folded = await js(
      "(() => { const row = document.querySelector('[data-testid=step-row]'); return { text: (row?.querySelector('[data-line]')?.textContent || '').trim(), state: row?.dataset.state || '' }; })()",
    );
    const openedRow = await js(
      `(() => { const row = document.querySelector('[data-testid=step-row]'); const button = row?.querySelector('button'); `
      + `if (!button) return false; button.click(); return true; })()`,
    );
    const commandShown = await wait("document.querySelector('[data-testid=step-command]')", 6000);
    await sleep(350);
    const expanded = await js(
      `(() => { const row = document.querySelector('[data-testid=step-row]'); `
      + `return { command: (row?.querySelector('[data-testid=step-command]')?.textContent || '').trim(), `
      + `output: (row?.innerText || '').replace(/\\s+/g, ' ').trim() }; })()`,
    );
    return {
      ok: replied && Boolean(group) && /2/.test(group.summary)
        && openedGroup && rowShown && folded.text.includes("查看项目文件并运行测试")
        && !folded.text.includes("echo hello-from-mock") && folded.state === "success"
        && openedRow && commandShown && expanded.command.includes("$ echo hello-from-mock")
        && expanded.output.includes("hello-from-mock"),
      replied, group, openedGroup, rowShown, folded, openedRow, commandShown, expanded,
    };
  });

  // The `/` panel opens over the conversation from the composer: the conversation keeps its height.
  await step("slashFloats", async () => {
    const before = await js("document.querySelector('[data-testid=thread]')?.getBoundingClientRect().height ?? 0");
    // The prompt has the focus, as it does when a person types the slash: the keys that follow reach it.
    await js(`(() => { const field = document.querySelector('textarea'); if (!field) return false; field.focus(); `
      + `const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; `
      + `set.call(field, '/'); field.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const shown = await wait("document.querySelector('[data-testid=slash-panel]')", 8000);
    await sleep(700);
    const after = await js(`(() => { const thread = document.querySelector('[data-testid=thread]')?.getBoundingClientRect().height ?? 0; `
      + `const panel = document.querySelector('[data-testid=slash-panel]')?.getBoundingClientRect(); const form = document.querySelector('form')?.getBoundingClientRect(); `
      + `return { thread, gap: form && panel ? Math.round(form.top - panel.bottom) : null, above: form && panel ? panel.bottom <= form.top + 2 : false }; })()`);
    await key("Escape");
    await sleep(500);
    const closed = await js("!document.querySelector('[data-testid=slash-panel]')");
    return {
      ok: shown && Math.abs(after.thread - before) < 1.5 && after.above && after.gap !== null && after.gap <= 24 && closed,
      before, shown, after, closed,
    };
  });

  return steps;
}

module.exports = { runStates };
