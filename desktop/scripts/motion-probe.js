// A focused look at the session page's motion, driven from the main process against the real
// window: which way every disclosure triangle points, whether the plan's in-progress ring spins,
// which way the plan unfolds, and whether the About card leans as one surface.
//
// Run it with NEXON_DESKTOP_MOTION=1, NEXON_DESKTOP_MOCK=1 (the scripted model answers with a plan
// and a tool call) and NEXON_DESKTOP_SHOW=1: a hidden window throttles the frame loop to nothing,
// and a report that says "nothing moved" has to be able to say whether frames were running at all.
"use strict";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every triangle on the page: which way it points, and where the panel it opens sits. */
const AUDIT = `(() => {
  const NAMES = { 0: "right", 90: "down", 180: "left", 270: "up" };
  const BASE = { "chevron-down": 90, "chevron-up": 270, "chevron-right": 0, "chevron-left": 180 };
  // The rotation can sit on the icon or on a wrapper that animates it, so every transform between
  // the icon and its control counts.
  const angleOf = (el, stop) => {
    let total = 0;
    for (let node = el; node && node !== stop; node = node.parentElement) {
      const style = getComputedStyle(node);
      // Tailwind's rotate-* utilities set the CSS rotate property, not transform.
      const rotate = style.rotate && style.rotate !== "none" ? parseFloat(style.rotate) || 0 : 0;
      const matrix = style.transform;
      const turned = matrix && matrix !== "none"
        ? Math.atan2(new DOMMatrixReadOnly(matrix).b, new DOMMatrixReadOnly(matrix).a) * 180 / Math.PI
        : 0;
      total += rotate + turned;
    }
    return Math.round(total);
  };
  const pointing = (svg, trigger) => {
    const icon = [...svg.classList].map((name) => (name.match(/chevron-(down|up|right|left)/) || [])[0]).find(Boolean) || "";
    const angle = angleOf(svg, trigger);
    const quarter = ((((BASE[icon] ?? 90) + angle) % 360) + 360) % 360;
    return { icon, angle, points: NAMES[(Math.round(quarter / 90) * 90) % 360] ?? "?" };
  };
  return [...document.querySelectorAll('svg[class*="chevron"]')].map((svg) => {
    const trigger = svg.closest('button,[role=button],[role=menuitem],[role=tab]');
    const rect = trigger?.getBoundingClientRect();
    const controls = trigger?.getAttribute('aria-controls');
    const panel = controls ? document.getElementById(controls) : null;
    const panelRect = panel?.getBoundingClientRect();
    return {
      ...pointing(svg, trigger),
      expanded: trigger?.getAttribute('aria-expanded') ?? null,
      testid: trigger?.dataset?.testid || '',
      label: (trigger?.getAttribute('aria-label') || trigger?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 48),
      triggerTop: rect ? Math.round(rect.top) : null,
      panelTop: panelRect && panelRect.height > 0 ? Math.round(panelRect.top) : null,
      panelSide: !panelRect || !rect || panelRect.height === 0 ? null
        : panelRect.top >= rect.bottom - 1 ? 'below' : panelRect.bottom <= rect.top + 1 ? 'above' : 'over',
    };
  });
})()`;

/** Where an open menu sits relative to the control that opened it. */
const MENU_SIDE = `(() => {
  const menu = document.querySelector('[role=menu],[role=listbox]');
  const trigger = document.querySelector('[data-testid=mode-select]');
  if (!menu || !trigger) return null;
  const a = menu.getBoundingClientRect();
  const b = trigger.getBoundingClientRect();
  return { menuTop: Math.round(a.top), triggerTop: Math.round(b.top), side: a.bottom <= b.top + 1 ? 'above' : a.top >= b.bottom - 1 ? 'below' : 'over' };
})()`;

async function runMotionProbe(win) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const wait = (expression, ms = 6000) => js(
    `new Promise(resolve => {const started = Date.now(); const check = () => (${expression}) `
    + `|| Date.now() - started > ${ms} ? resolve(Boolean(${expression})) : setTimeout(check, 60); check();})`,
  );
  const key = async (keyCode, modifiers = {}) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, ...modifiers });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, ...modifiers });
    await sleep(60);
  };

  const steps = [];
  const step = async (name, run) => {
    const started = Date.now();
    try {
      const result = await run();
      const row = { step: name, ok: result?.ok !== false, ms: Date.now() - started, ...(result || {}) };
      steps.push(row);
      console.error(`[motion] ${row.ok ? "ok " : "BAD"} ${name} ${row.ms}ms`);
      return row;
    } catch (error) {
      const row = { step: name, ok: false, ms: Date.now() - started, error: String(error?.message || error) };
      steps.push(row);
      console.error(`[motion] BAD ${name} ${row.ms}ms ${row.error}`);
      return row;
    }
  };

  // The report reads the same on every machine: the walkthrough switches the page to English
  // first, since the controls are found by role and test id but their names are read in the report.
  await step("language", async () => {
    await key(",", { modifiers: ["control"] });
    await wait("document.querySelector('[role=dialog]')", 4000);
    await js("document.querySelector('[data-testid=settings-page-general]')?.click()");
    const opened = await js("Boolean(document.querySelector('[data-testid=language-select]'))");
    await wait(`document.querySelector('[role=option][data-listbox-id="en"]')`, 3000);
    const chose = await js(
      `(() => { const el = document.querySelector('[role=option][data-listbox-id="en"]'); if (!el) return false; el.click(); return true; })()`,
    );
    await sleep(350);
    await key("Escape");
    const closed = await wait("!document.querySelector('[role=dialog]')", 3000);
    const saved = await js(
      `fetch('/api/settings', { cache: 'no-store' }).then(r => r.json()).then(d => String(d.values?.language ?? d.language ?? ''))`,
    );
    return { ok: Boolean(opened) && chose && closed && saved === "en", opened: Boolean(opened), chose, closed, saved };
  });

  await step("frames", async () => {
    const fps = await js(
      `new Promise(resolve => { let n = 0; const started = Date.now(); `
      + `const done = () => resolve(n * 2); `
      + `const tick = () => { n += 1; if (Date.now() - started < 500) requestAnimationFrame(tick); else done(); }; `
      + `requestAnimationFrame(tick); setTimeout(done, 1200); })`,
    );
    const reduce = await js("matchMedia('(prefers-reduced-motion: reduce)').matches");
    const hover = await js("matchMedia('(hover: hover) and (pointer: fine)').matches");
    return { ok: fps > 20, fps, reduce, hover };
  });

  // The scripted model answers with a plan and a tool call, so a turn gives the page a todo list,
  // a thinking state and a tool card. A sampler runs across the turn and keeps what moved.
  await step("turn", async () => {
    await key("n", { modifiers: ["control"] });
    const ready = await wait("document.querySelector('[data-testid=thread-header]')", 8000);
    await js(`(() => {
      const samples = [];
      const timer = setInterval(() => {
        const arcs = [...document.querySelectorAll('circle[pathLength]')].map((arc) => {
          const row = arc.closest('li');
          const style = getComputedStyle(arc);
          return { row: (row?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 32),
            transform: style.transform, opacity: style.opacity,
            // What the runtime actually wrote, for a ring that does not move.
            attr: arc.getAttribute('transform') || '', inline: arc.style.transform || '',
            rotate: style.rotate || '', dash: style.strokeDasharray + '/' + style.strokeDashoffset,
            animations: arc.getAnimations().map((a) => a.playState).join(',') };
        });
        const shimmer = [...document.querySelectorAll('.beui-text-shimmer')].map((el) => getComputedStyle(el).backgroundPosition);
        samples.push({ at: Date.now(), arcs, shimmer, status: document.querySelector('[role=status]')?.textContent?.trim() || '' });
      }, 150);
      window.__motion = { samples, stop: () => clearInterval(timer) };
    })()`);
    const sent = await js(`(() => { const field = document.querySelector('textarea'); if (!field) return false; `
      + `const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; `
      + `set.call(field, 'motion: reply with the word OK'); field.dispatchEvent(new Event('input', { bubbles: true })); `
      + `document.querySelector('form button[type=submit]')?.click(); return true; })()`);
    const planned = await wait("document.body.innerText.includes('To-dos')", 10000);
    // The list's rows have to be on the page before anything is read from them.
    const rows = await wait(`[...document.querySelectorAll('circle[pathLength]')].some((arc) => arc.closest('li'))`, 6000);
    await sleep(2500);
    const samples = await js("(() => { window.__motion.stop(); return window.__motion.samples; })()");
    const moved = (values) => new Set(values.filter(Boolean)).size > 1;
    const arcRows = [...new Set(samples.flatMap((s) => s.arcs.map((a) => a.row)))];
    const arcs = arcRows.map((row) => {
      const rows = samples.flatMap((s) => s.arcs.filter((a) => a.row === row));
      const values = rows.map((a) => a.transform);
      const opacity = rows.map((a) => a.opacity);
      const last = rows[rows.length - 1] || {};
      return { row, spins: moved(values), visible: opacity.some((o) => Number(o) > 0.5), distinct: new Set(values).size, first: values[0] || '', last: values[values.length - 1] || '',
        attr: last.attr, inline: last.inline, rotate: last.rotate, dash: last.dash, animations: last.animations };
    });
    const shimmer = samples.flatMap((s) => s.shimmer);
    return {
      ok: ready && sent && planned && rows,
      ready, sent, planned, rows,
      arcs,
      shimmerMoved: moved(shimmer),
      shimmerSamples: new Set(shimmer).size,
      statuses: [...new Set(samples.map((s) => s.status).filter(Boolean))].slice(0, 6),
    };
  });

  // The ring of the task in progress has to keep turning, including for a row that mounted already
  // in progress, which is how a plan arrives.
  await step("todoRing", async () => {
    await wait(`[...document.querySelectorAll('circle[pathLength]')].some((arc) => arc.closest('li'))`, 6000);
    const rows = await js(`new Promise((resolve) => {
      const rows = new Map();
      const read = () => [...document.querySelectorAll('circle[pathLength]')].forEach((arc) => {
        const row = (arc.closest('li')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 32);
        if (!row) return;
        if (!rows.has(row)) rows.set(row, []);
        // The turn can be written as a transform or as the CSS rotate property; both are read.
        rows.get(row).push(getComputedStyle(arc).transform + '|' + (getComputedStyle(arc).rotate || ''));
      });
      let n = 0;
      const timer = setInterval(() => { read(); n += 1; if (n >= 12) { clearInterval(timer); resolve([...rows].map(([row, values]) => ({ row, distinct: new Set(values).size, spins: new Set(values).size > 1, first: values[0], last: values[values.length - 1] }))); } }, 120);
    })`);
    const active = rows.filter((row) => /in progress/i.test(row.row));
    return { ok: active.length > 0 && active.every((row) => row.spins), rows };
  });

  await step("chevronsIdle", async () => {
    const rows = await js(AUDIT);
    return { ok: rows.length > 0, rows };
  });

  // Do transform animations run at all? A triangle that turns over a few frames proves they do; one
  // that is already at its end proves motion is skipping them (which would explain a still ring).
  // The turn is read off the icon itself, adding up every transform and rotate between it and its
  // control, so an implementation that turns the icon, a wrapper or both reads the same.
  await step("transformMotion", async () => {
    const sample = (selector, action) => js(`new Promise((resolve) => {
      const icon = document.querySelector(${JSON.stringify(selector)});
      const out = [];
      if (!icon) { resolve(out); return; }
      const angle = () => {
        let total = 0;
        for (let node = icon; node && node.tagName !== 'BUTTON'; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.rotate && style.rotate !== 'none') total += parseFloat(style.rotate) || 0;
          if (style.transform && style.transform !== 'none') {
            const m = new DOMMatrixReadOnly(style.transform);
            total += Math.atan2(m.b, m.a) * 180 / Math.PI;
          }
        }
        return Math.round(total * 10) / 10;
      };
      out.push(angle());
      ${action}
      const started = Date.now();
      const timer = setInterval(() => { out.push(angle()); if (Date.now() - started > 600) { clearInterval(timer); resolve(out); } }, 40);
    })`);
    const reduceQuery = await js("matchMedia('(prefers-reduced-motion)').matches");
    const modeFirst = await sample('[data-testid=mode-select] svg[class*="chevron"]', "document.querySelector('[data-testid=mode-select]').click();");
    await key("Escape");
    await sleep(300);
    const mode = await sample('[data-testid=mode-select] svg[class*="chevron"]', "document.querySelector('[data-testid=mode-select]').click();");
    await key("Escape");
    await sleep(300);
    const todo = await sample('[aria-label="Agent task list"] button[aria-expanded] svg[class*="chevron"]', "document.querySelector('[aria-label=\"Agent task list\"] button[aria-expanded]').click();");
    await sleep(300);
    // Put the list back the way it was.
    await js("document.querySelector('[aria-label=\"Agent task list\"] button[aria-expanded]')?.click()");
    await sleep(400);
    return {
      ok: new Set(mode).size > 2,
      reduceQuery,
      modeFirstStates: new Set(modeFirst).size,
      modeStates: new Set(mode).size,
      todoStates: new Set(todo).size,
      modeFirst: modeFirst.slice(0, 6),
      mode: mode.slice(0, 6),
      todo: todo.slice(0, 6),
    };
  });

  await step("chevronsOpen", async () => {
    const out = {};
    // The permission menu opens above the composer.
    await js("document.querySelector('[data-testid=mode-select]')?.click()");
    await wait("document.querySelector('[role=menu]')", 3000);
    await sleep(500);   // let the triangle's spring settle before it is read
    out.modeMenu = await js(MENU_SIDE);
    out.modeChevron = (await js(AUDIT)).find((row) => row.testid === "mode-select") || null;
    await key("Escape");
    await sleep(250);

    // The context meter folds out above the composer too.
    const meter = await js(`(() => { const el = [...document.querySelectorAll('button')].find((n) => /%/.test(n.textContent || '') && n.getAttribute('aria-controls')); if (!el) return false; el.click(); return true; })()`);
    await sleep(700);
    out.meterOpened = meter;
    out.meterChevrons = (await js(AUDIT)).filter((row) => row.panelSide !== null || row.expanded === "true");
    await key("Escape");
    await sleep(300);

    // The plan list: folded and unfolded.
    out.todoFolded = await js(`(() => {
      const header = document.querySelector('[aria-label="Agent task list"] button[aria-expanded]');
      if (!header) return null;
      if (header.getAttribute('aria-expanded') === 'true') header.click();
      const rect = header.getBoundingClientRect();
      return { expanded: header.getAttribute('aria-expanded'), top: Math.round(rect.top), bottom: Math.round(rect.bottom) };
    })()`);
    await sleep(700);
    out.todoChevronFolded = (await js(AUDIT)).find((row) => /To-dos|tasks/i.test(row.label)) || null;
    out.todoUnfolded = await js(`(() => {
      const header = document.querySelector('[aria-label="Agent task list"] button[aria-expanded]');
      if (!header) return null;
      if (header.getAttribute('aria-expanded') === 'false') header.click();
      const composer = document.querySelector('form');
      const before = { header: Math.round(header.getBoundingClientRect().top), composer: composer ? Math.round(composer.getBoundingClientRect().top) : null };
      return { expanded: header.getAttribute('aria-expanded'), before };
    })()`);
    await sleep(900);
    out.todoAfter = await js(`(() => {
      const root = document.querySelector('[aria-label="Agent task list"]');
      const header = root?.querySelector('button[aria-expanded]');
      const list = root?.querySelector('ol');
      const composer = document.querySelector('form');
      const rect = (el) => { const r = el?.getBoundingClientRect(); return r ? { top: Math.round(r.top), bottom: Math.round(r.bottom) } : null; };
      return { header: rect(header), list: rect(list), composer: rect(composer), expanded: header?.getAttribute('aria-expanded') };
    })()`);
    out.todoChevronUnfolded = (await js(AUDIT)).find((row) => /To-dos|tasks/i.test(row.label)) || null;
    const header = out.todoAfter?.header;
    const list = out.todoAfter?.list;
    out.listSide = !header || !list ? null : list.top >= header.bottom - 1 ? "below" : list.bottom <= header.top + 1 ? "above" : "over";
    out.headerMoved = out.todoUnfolded && header ? header.top !== out.todoUnfolded.before.header : null;
    out.composerMoved = out.todoUnfolded && out.todoAfter?.composer ? out.todoAfter.composer.top !== out.todoUnfolded.before.composer : null;
    return {
      // A menu's mark shows where the menu opens and keeps the library's way; a disclosure's
      // triangle points along its row while it is closed and down while it is open. The plan
      // unfolds above its header without moving it or the composer. The meter has to have opened
      // for its triangle to count.
      ok: out.modeMenu?.side === "above"
        && out.modeChevron?.expanded === "true" && out.modeChevron?.points === "up"
        && out.meterOpened === true && out.meterChevrons.some((row) => row.expanded === "true")
        && out.meterChevrons.every((row) => row.expanded !== "true" || row.points === "up")
        && out.todoChevronUnfolded?.points === "down"
        && out.listSide === "above" && out.headerMoved === false && out.composerMoved === false,
      ...out,
    };
  });

  // The transcript's own disclosures: a closed row's triangle points along the row, an open one's
  // points down at the panel below it.
  await step("transcript", async () => {
    const before = await js(AUDIT);
    const targets = await js(`(() => [...document.querySelectorAll('button[aria-expanded="false"]')]
      .filter((n) => n.querySelector('svg[class*="chevron"]') && !n.closest('form') && !n.dataset.testid)
      .slice(0, 3)
      .map((n) => (n.getAttribute('aria-label') || n.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 48)))()`);
    const closedPoints = before.filter((row) => targets.includes(row.label)).map((row) => row.points);
    const opened = await js(`(() => {
      const triggers = [...document.querySelectorAll('button[aria-expanded="false"]')]
        .filter((n) => n.querySelector('svg[class*="chevron"]') && !n.closest('form') && !n.dataset.testid);
      triggers.slice(0, 3).forEach((n) => n.click());
      return triggers.length;
    })()`);
    await sleep(800);
    const after = await js(AUDIT);
    const rows = after.filter((row) => targets.includes(row.label));
    return {
      ok: opened > 0 && rows.length > 0
        && closedPoints.every((points) => points === "right")
        && rows.every((row) => row.expanded === "true" && row.points === "down" && row.panelSide === "below"),
      opened, targets, closedPoints, rows,
    };
  });

  await step("about", async () => {
    const opened = await js(
      `(() => { const triggers = [...document.querySelectorAll('[data-testid=menu-trigger]')]; `
      + `const help = triggers[triggers.length - 1]; if (!help) return false; help.click(); return true; })()`,
    );
    await sleep(250);
    const clicked = await js(
      `(() => { const item = [...document.querySelectorAll('[role=menuitem]')][0]; if (!item) return false; item.click(); return true; })()`,
    );
    const shown = await wait("document.querySelector('[role=dialog]')", 4000);
    const read = `(() => { const dialog = document.querySelector('[role=dialog]'); if (!dialog) return null; `
      + `const inner = [...dialog.querySelectorAll('*')].find((n) => (n.style?.transform || '').includes('rotateX')); `
      + `const rect = dialog.getBoundingClientRect(); `
      + `return { surface: dialog.style.transform || '', inner: inner?.style.transform || '', `
      + `innerTag: inner ? inner.tagName + '.' + String(inner.className).slice(0, 40) : '', `
      + `rect: { top: Math.round(rect.top), left: Math.round(rect.left), width: Math.round(rect.width), height: Math.round(rect.height) } }; })()`;
    const before = await js(read);
    await js(`(() => { const dialog = document.querySelector('[role=dialog]'); if (!dialog) return false; `
      + `const r = dialog.getBoundingClientRect(); dialog.dispatchEvent(new MouseEvent('mousemove', `
      + `{ bubbles: true, clientX: r.left + r.width * 0.9, clientY: r.top + r.height * 0.1 })); return true; })()`);
    await sleep(800);
    const after = await js(read);
    const leaning = (value) => Boolean(value) && !/rotateX\(0deg\) rotateY\(0deg\)/.test(value) && value !== "none";
    await key("Escape");
    const closed = await wait("!document.querySelector('[role=dialog]')", 4000);
    return {
      ok: opened && clicked && shown && closed && leaning(after?.surface) && !leaning(after?.inner),
      opened, clicked, shown, closed,
      surfaceLeans: leaning(after?.surface),
      innerLeans: leaning(after?.inner),
      before, after,
    };
  });

  // What the page shows while the model is thinking: the progress glyph in the activity card has to
  // pulse. The scripted model answers at once unless NEXON_MOCK_DELAY_MS holds it. The thinking
  // shimmer and the reasoning phrase only show between steps, when no activity card and no live
  // answer are on the page, so this run records them instead of requiring them.
  await step("loading", async () => {
    await key("n", { modifiers: ["control"] });
    await wait("document.querySelector('[data-testid=thread-header]')", 8000);
    await js(`(() => {
      const samples = [];
      const timer = setInterval(() => {
        const shimmer = [...document.querySelectorAll('.beui-text-shimmer')].map((el) => getComputedStyle(el).backgroundPosition);
        const cells = [...document.querySelectorAll('[role=status] span.grid > span')].map((el) => getComputedStyle(el).opacity + '|' + getComputedStyle(el).transform);
        samples.push({ shimmer, cells, status: document.querySelector('[role=status]')?.textContent?.trim() || '' });
      }, 120);
      window.__loading = { samples, stop: () => clearInterval(timer) };
    })()`);
    const sent = await js(`(() => { const field = document.querySelector('textarea'); if (!field) return false; `
      + `const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; `
      + `set.call(field, 'motion: think for a moment'); field.dispatchEvent(new Event('input', { bubbles: true })); `
      + `document.querySelector('form button[type=submit]')?.click(); return true; })()`);
    await sleep(2600);
    const samples = await js("(() => { window.__loading.stop(); return window.__loading.samples; })()");
    const shimmer = samples.flatMap((s) => s.shimmer);
    const cells = samples.flatMap((s) => s.cells);
    const status = samples.map((s) => s.status).filter(Boolean);
    return {
      ok: sent && new Set(cells).size > 1,
      sent,
      shimmerSamples: shimmer.length,
      shimmerPositions: new Set(shimmer).size,
      cellSamples: cells.length,
      cellStates: new Set(cells).size,
      statuses: [...new Set(status)].slice(0, 4),
    };
  });

  const failed = steps.filter((row) => !row.ok).map((row) => row.step);
  return { ok: failed.length === 0, failed, steps };
}

module.exports = { runMotionProbe };
