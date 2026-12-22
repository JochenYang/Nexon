// A scripted walk through the app's features, driven from the main process
// against the real window. Every step records what it saw; a step that cannot
// find its target records why and the tour keeps going, so one broken feature
// never hides the rest.
//
// Controls are found by `data-testid`, and a Select's option by the value it reports
// (`data-listbox-id`), because the app follows the language of the machine: a tour that looked for
// English words would pass on an English desktop and fail on a Chinese one. The `language` step
// still switches the UI to English, so the text recorded in the report reads the same everywhere.
//
// Run it with `NEXON_DESKTOP_SHOW=1`: a hidden window reports no pointer, so the hover-only
// behaviour the `about` step checks (the card leans toward the pointer) would not be exercised.
// The composer meter needs a context window, so give the run a `config.json` in its `NEXON_HOME`
// with `{"contextWindow": 128000}`; without one the service reports no window and hides the meter.
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One step: never throws, always returns `{ ok, ... }`. */
async function runTour(win, context = {}) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const wait = (expression, ms = 6000) => js(
    `new Promise(resolve => {const started = Date.now(); const check = () => (${expression}) `
    + `|| Date.now() - started > ${ms} ? resolve(Boolean(${expression})) : setTimeout(check, 60); check();})`,
  );
  /** Click the first control whose text, aria-label or title contains `text`. */
  const clickText = (text, scope = "document") => js(
    `(() => { const t = ${JSON.stringify(text)}; const root = ${scope}; `
    + `const el = [...root.querySelectorAll('button,[role=button],[role=tab],[role=menuitem],[role=option],[role=checkbox],a')]`
    + `.find(n => (n.textContent || '').includes(t) || (n.getAttribute('aria-label') || '').includes(t) || (n.getAttribute('title') || '').includes(t)); `
    + `if (!el) return false; el.click(); return true; })()`,
  );
  /** Click the control carrying `testid`, optionally the one inside `within`. */
  const clickTest = (testid, within = "") => js(
    `(() => { const root = ${within ? `document.querySelector(${JSON.stringify(within)})` : "document"}; `
    + `const el = root?.querySelector('[data-testid=${testid}]'); if (!el) return false; el.click(); return true; })()`,
  );
  /** Click a sidebar entry: its mark is on the row's wrapper (beUI's menu button takes no extra attributes), the control is the button inside. */
  const clickNav = (testid) => js(
    `(() => { const el = document.querySelector('[data-testid=${testid}] button') || document.querySelector('[data-testid=${testid}]'); `
    + `if (!el) return false; el.click(); return true; })()`,
  );
  /** Move the real pointer over the centre of what `selector` matches, the way a hand would. */
  const hover = async (selector) => {
    const point = await js(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; `
      + `const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`,
    );
    if (!point) return null;
    win.webContents.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
    return point;
  };
  /** Click the real pointer over the centre of what `selector` matches. */
  const clickPointer = async (selector, button = "left") => {
    const point = await hover(selector);
    if (!point) return false;
    win.webContents.sendInputEvent({ type: "mouseDown", x: point.x, y: point.y, button, clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: point.x, y: point.y, button, clickCount: 1 });
    return true;
  };
  /** The buttons of the row menu open right now: the last menu in the document, since one that is closing stays in it for a moment. */
  const menuButtons = "[...([...document.querySelectorAll('[data-sidebar-resource-menu]')].at(-1)?.querySelectorAll('button') ?? [])]";
  const menuGone = "!document.querySelector('[data-sidebar-resource-menu]')";
  /** Put `value` into the input or textarea carrying `testid`, the way a person typing into it would. */
  const fillTest = (testid, value, within = "") => js(
    `(() => { const root = ${within ? `document.querySelector(${JSON.stringify(within)})` : "document"}; `
    + `const el = root?.querySelector('[data-testid=${testid}]'); if (!el) return false; `
    + `const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; `
    + `const set = Object.getOwnPropertyDescriptor(proto, 'value').set; `
    + `set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
  );
  const textOf = (selector) => js(
    `(document.querySelector(${JSON.stringify(selector)})?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200)`,
  );
  const key = async (keyCode, modifiers = {}) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, ...modifiers });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, ...modifiers });
    await sleep(60);
  };
  const type = async (value) => {
    for (const ch of value) {
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: ch });
      win.webContents.sendInputEvent({ type: "char", keyCode: ch });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: ch });
      await sleep(25);   // a shell reorders keys that arrive in one burst
    }
    await sleep(120);
  };
  /** The side panel currently open, if any: the right-hand column is expanded and shows a panel. */
  const panel = () => js(
    `(() => { const column = document.querySelector('[data-testid=right-column]'); `
    + `if (!column || column.dataset.state !== 'expanded') return null; `
    + `const el = [...column.querySelectorAll('aside')].find(n => !n.dataset.testid && n.querySelector('h2')); `
    + `if (!el) return null; return { title: el.querySelector('h2')?.textContent?.trim() || '', `
    + `tabs: el.querySelectorAll('[role=tab]').length, picker: el.querySelectorAll('[aria-haspopup="listbox"]').length, `
    + `xterm: Boolean(el.querySelector('.xterm')), `
    + `text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200) }; })()`,
  );
  /**
   * Open the beUI Select carrying `testid` and pick the option whose value is `value`. The trigger is
   * a button with `aria-haspopup="listbox"`; every option carries its value as `data-listbox-id`, so
   * the choice does not depend on how the option is worded.
   */
  const pickOption = async (testid, value) => {
    const opened = await clickTest(testid);
    if (!opened) return { ok: false, opened, chose: false, why: `no [data-testid=${testid}]` };
    const found = await wait(`document.querySelector('[role=option][data-listbox-id="${value}"]')`, 3000);
    const chose = found && await js(
      `(() => { const el = document.querySelector('[role=option][data-listbox-id="${value}"]'); `
      + `if (!el) return false; el.click(); return true; })()`,
    );
    await sleep(350);
    const shown = await js(
      `(() => { const el = document.querySelector('[data-testid=${testid}]'); return (el?.textContent || '').trim(); })()`,
    );
    return { ok: opened && chose, opened, chose, shown };
  };
  /** A settings value as the service holds it: the saved choices live under `values`. */
  const setting = (key) => js(
    `fetch('/api/settings', { cache: 'no-store' }).then(r => r.json())`
    + `.then(d => String(d.values?.[${JSON.stringify(key)}] ?? d[${JSON.stringify(key)}] ?? ''))`,
  );
  /** Every row of the sidebar's tree (beUI's resource tree), in the order it shows them. */
  const treeRows = "[...document.querySelectorAll('[data-testid=sidebar] [role=treeitem]')]";
  /** A tree row's conversation rows are at level 2, nested under their project's folder row. */
  const chats = `${treeRows}.filter(n => n.getAttribute('aria-level') === '2')`;
  /** A row's label: its first copy, so a label the marquee is scrolling still reads once. */
  const rowLabel = (row) => `((${row})?.querySelector('.w-max > span')?.textContent || '').trim()`;
  /** The conversation rows under the folder row whose label is `label`: the level-2 rows after it, up to the next folder. */
  const inFolder = (label) => (
    `(() => { const rows = ${treeRows}; const start = rows.findIndex(n => n.getAttribute('aria-level') === '1' `
    + `&& ${rowLabel("n")} === ${JSON.stringify(label)}); if (start < 0) return []; const out = []; `
    + `for (const row of rows.slice(start + 1)) { if (row.getAttribute('aria-level') !== '2') break; out.push(row); } `
    + `return out; })()`
  );

  const steps = [];
  const step = async (name, run) => {
    const started = Date.now();
    try {
      const result = await run();
      const row = { step: name, ok: result?.ok !== false, ms: Date.now() - started, ...(result || {}) };
      steps.push(row);
      // Progress on stderr, the report on stdout: a run that never reaches the report still says
      // which step it was in.
      console.error(`[tour] ${row.ok ? "ok " : "BAD"} ${name} ${row.ms}ms`);
      return row;
    } catch (error) {
      const row = { step: name, ok: false, ms: Date.now() - started, error: String(error?.message || error) };
      steps.push(row);
      console.error(`[tour] BAD ${name} ${row.ms}ms ${row.error}`);
      return row;
    }
  };

  // A skill the add-context panel can find. The home folder belongs to this run, so writing one
  // there is seen by every session the walkthrough opens and leaves nothing in the repository. It
  // has to exist before the first session is created: a session reads its skills once.
  const tourHome = process.env.NEXON_HOME || "";
  let seeded = false;
  if (tourHome) {
    try {
      const dir = path.join(tourHome, "skills", "tour-skill");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "SKILL.md"),
        "---\nname: tour-skill\ndescription: written by the walkthrough\n---\n\nThe walkthrough's own skill.\n",
        "utf8",
      );
      seeded = true;
    } catch {
      // The step below reports what it found; a missing skill is no reason to stop the walkthrough.
    }
  }

  await step("boot", async () => ({
    ok: await js(`Boolean(document.querySelector('#root')?.childElementCount) && window.__nexonReady === true`),
    title: await js("document.title"),
    bridge: await js("typeof window.nexonDesktop?.pickFolder"),
  }));

  // The language switch, both ways: to Chinese and back to English, so the report that follows reads
  // the same on every machine. The page names are read each time: a switch has to change the window.
  await step("language", async () => {
    await key(",", { modifiers: ["control"] });
    await wait("document.querySelector('[data-testid=settings-page]')");
    await clickTest("settings-page-general", "[data-testid=settings-page]");
    const names = () => js(
      `[...document.querySelectorAll('[data-testid^="settings-page-"]')].map(n => (n.textContent || '').trim()).join('|')`,
    );
    const before = await names();
    // The machine may already be Chinese, so the check is that the two languages differ from each
    // other and that coming back lands on the same names again.
    const toEnglish = await pickOption("language-select", "en");
    const english = await names();
    const englishSaved = await setting("language");
    const toChinese = await pickOption("language-select", "zh-CN");
    const chinese = await names();
    const chineseSaved = await setting("language");
    const back = await pickOption("language-select", "en");
    const again = await names();
    await key("Escape");
    const closed = await wait("!document.querySelector('[data-testid=settings-page]')", 3000);
    return {
      ...toChinese, toChinese: toChinese.ok, toEnglish: toEnglish.ok, back: back.ok, closed,
      before, english, chinese, again, chineseSaved, englishSaved,
      ok: toEnglish.ok && toChinese.ok && back.ok && englishSaved === "en" && chineseSaved === "zh-CN"
        && english !== chinese && again === english && closed,
    };
  });

  await step("chrome", async () => ({
    ok: await js(`Boolean(document.querySelector('[data-testid=title-bar]'))`),
    captionButtons: await js("document.querySelectorAll('[data-testid=caption-button]').length"),
    menus: await js("document.querySelectorAll('[data-testid=menu-trigger]').length"),
  }));

  await step("menus", async () => {
    await js("document.querySelector('[data-testid=menu-trigger]')?.click()");
    await sleep(250);
    const items = await js("document.querySelectorAll('[role=menuitem]').length");
    await key("Escape");
    await sleep(150);
    return { ok: items > 0, items };
  });

  await step("newSession", async () => {
    await key("n", { modifiers: ["control"] });
    const ready = await wait("document.querySelector('[data-testid=thread-header]')", 8000);
    return { ok: ready, header: await textOf("[data-testid=thread-header]") };
  });

  await step("sidebar", async () => {
    const before = await js("Boolean(document.querySelector('[data-testid=sidebar]'))");
    // The title bar's logo is the sidebar's one control, done the way the reference app does it: the
    // mark rests in place and the panel icon fades in over it on hover. The icon is measured before
    // anything is clicked: it has to sit exactly where the mark sits, whichever way it points.
    const logo = await wait("document.querySelector('[data-testid=titlebar-sidebar-toggle]')", 4000);
    const icon = await js(
      `(() => { const button = document.querySelector('[data-testid=titlebar-sidebar-toggle]'); `
      + `const svg = button?.querySelector('svg[class*="panel-left"]'); if (!button || !svg) return null; `
      + `const a = button.getBoundingClientRect(); const b = svg.getBoundingClientRect(); `
      + `return { dx: Math.abs((a.left + a.right) / 2 - (b.left + b.right) / 2), `
      + `dy: Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2), size: Math.round(b.width) }; })()`,
    );
    const overMark = await js(
      `(() => { const button = document.querySelector('[data-testid=titlebar-sidebar-toggle]'); `
      + `const svg = button?.querySelector('svg[class*="panel-left"]'); const brand = button?.querySelector('span svg'); `
      + `if (!button || !svg || !brand) return null; const a = brand.getBoundingClientRect(); const b = svg.getBoundingClientRect(); `
      + `return { dx: Math.abs(a.left + a.width / 2 - b.left - b.width / 2), dy: Math.abs(a.top + a.height / 2 - b.top - b.height / 2) }; })()`,
    );
    const centred = Boolean(icon && overMark && icon.dx <= 1 && icon.dy <= 1 && overMark.dx <= 1 && overMark.dy <= 1);
    // A real pointer, the way a person uses it: hovering the logo fades the mark out and the panel
    // icon in, the tooltip names the action, and a click collapses. The button sits in the title bar,
    // which drags the window unless a control is taken out of that region: a scripted click would
    // pass there, where a hand cannot reach the button at all.
    await hover("[data-testid=titlebar-sidebar-toggle]");
    await sleep(500);
    const fade = await js(
      `(() => { const button = document.querySelector('[data-testid=titlebar-sidebar-toggle]'); `
      + `const svg = button?.querySelector('svg[class*="panel-left"]'); const brand = button?.querySelector('span svg'); `
      + `if (!button || !svg || !brand) return null; `
      + `return { icon: Number(getComputedStyle(svg).opacity), mark: Number(getComputedStyle(brand.parentElement).opacity), `
      + `tooltip: (document.querySelector('[role=tooltip]')?.textContent || '').trim() }; })()`,
    );
    const hovered = Boolean(fade && fade.icon === 1 && fade.mark === 0 && fade.tooltip === "Collapse sidebar");
    await clickPointer("[data-testid=titlebar-sidebar-toggle]");
    const collapsed = await wait("document.querySelector('[data-testid=sidebar]')?.dataset.state === 'collapsed'", 4000);
    // The icon follows the state: a closed panel offers opening.
    const closedIcon = await js(
      "Boolean(document.querySelector('[data-testid=titlebar-sidebar-toggle] svg[class*=\"panel-left-open\"]'))",
    );
    await clickPointer("[data-testid=titlebar-sidebar-toggle]");
    const back = await wait("document.querySelector('[data-testid=sidebar]')?.dataset.state === 'expanded'", 4000);
    const openIcon = await js(
      "Boolean(document.querySelector('[data-testid=titlebar-sidebar-toggle] svg[class*=\"panel-left-close\"]'))",
    );
    // The pointer leaves the control for the title bar next to it: the mark is what rests there.
    win.webContents.sendInputEvent({ type: "mouseMove", x: 500, y: 18 });
    await sleep(500);
    const rested = await js(
      `(() => { const button = document.querySelector('[data-testid=titlebar-sidebar-toggle]'); `
      + `const svg = button?.querySelector('svg[class*="panel-left"]'); const brand = button?.querySelector('span svg'); `
      + `return Boolean(svg && brand && Number(getComputedStyle(svg).opacity) === 0 && Number(getComputedStyle(brand.parentElement).opacity) === 1); })()`,
    );
    // The sidebar is beUI's resource tree: the three entries on top, one tree in which a folder row is
    // a project and the nested rows its conversations, and settings at the bottom. No second toggle
    // inside the panel, no time labels, and rows stay where the service lists them (no dragging).
    const nav = await js(
      "document.querySelectorAll('[data-testid=nav-new], [data-testid=nav-schedules], [data-testid=nav-folder]').length",
    );
    const innerToggles = await js("document.querySelectorAll('[data-testid=sidebar-toggle]').length");
    const tree = await js("Boolean(document.querySelector('[data-testid=sidebar] [role=tree]'))");
    const folders = await js(`${treeRows}.filter(n => n.getAttribute('aria-level') === '1').length`);
    const rows = await js(`${chats}.length`);
    const draggable = await js(`${treeRows}.some(n => n.draggable)`);
    // The conversation just opened is the selected row, and it shows: its folder is the one open.
    const selected = await js(
      `(() => { const rows = ${treeRows}; const at = rows.findIndex(n => n.getAttribute('aria-selected') === 'true'); `
      + `if (at < 0) return false; const folder = rows.slice(0, at).reverse().find(n => n.getAttribute('aria-level') === '1'); `
      + `return rows[at].getAttribute('aria-level') === '2' && folder?.getAttribute('aria-expanded') === 'true'; })()`,
    );
    const oldList = await js("document.querySelectorAll('[data-testid=sidebar] [role=listitem]').length");
    // A time grouping would put an element whose whole text is a bucket name beside the rows.
    const grouped = await js(
      `(() => { const sidebar = document.querySelector('[data-testid=sidebar]'); if (!sidebar) return -1; `
      + `const labels = ['Today', 'Yesterday', 'This week', 'Earlier']; `
      + `return [...sidebar.querySelectorAll('div,p,span')].filter(n => labels.includes((n.textContent || '').trim()) `
      + `&& !n.closest('[role=treeitem]')).length; })()`,
    );
    const settings = await js("Boolean(document.querySelector('[data-testid=sidebar-settings]'))");
    return {
      ok: before && logo && centred && hovered && collapsed && closedIcon && back && openIcon && rested && nav === 3
        && innerToggles === 0 && tree && folders >= 1 && rows >= 1 && selected && !draggable && oldList === 0
        && settings && grouped === 0,
      before, logo, centred, icon, overMark, fade, hovered, collapsed, closedIcon, back, openIcon, rested, nav, innerToggles,
      tree, folders, rows, selected, draggable, oldList, settings, grouped,
    };
  });

  // The title bar's panel control opens the launcher that lists the panels; the header keeps the
  // session's actions.
  await step("headerMenus", async () => {
    const opened = await clickTest("titlebar-panels");
    const listed = await wait("document.querySelectorAll('[data-testid=panel-launcher] > li').length === 8", 3000);
    const panels = await js("document.querySelectorAll('[data-testid=panel-launcher] > li').length");
    // An entry opens its panel in the same column.
    const openedPanel = await clickTest("panel-open-files");
    const shown = await wait(
      `document.querySelector('[data-testid=right-column]')?.dataset.state === 'expanded' `
      + `&& [...document.querySelectorAll('[data-testid=right-column] aside')].some(n => n.querySelector('h2') `
      + `&& !n.querySelector('[data-testid=panel-launcher]'))`, 4000,
    );
    await key("1", { modifiers: ["alt"] });
    const closed = await wait("document.querySelector('[data-testid=right-column]')?.dataset.state === 'collapsed'", 4000);
    const more = await clickTest("session-actions");
    const actions = await js("document.querySelectorAll('[role=menu] [role=menuitem]').length");
    await key("Escape");
    await sleep(250);
    return {
      ok: opened && listed && openedPanel && shown && closed && more && actions === 5,
      panels, openedPanel, shown, closed, actions,
    };
  });

  // The composer: the mode menu lists four modes, each with a line saying what it does, and the
  // model menu sits at the row's right, just before the send button.
  await step("composer", async () => {
    const opened = await clickTest("mode-select");
    const rows = await wait("document.querySelectorAll('[role=menuitemradio]').length === 4", 3000);
    const described = await js(
      `[...document.querySelectorAll('[role=menuitemradio]')].every(row => (row.innerText || '').trim().split('\\n').length >= 2)`,
    );
    // One check mark, on the chosen row; every name stays on one line.
    const checked = await js(
      `[...document.querySelectorAll('[role=menuitemradio]')].filter(row => { `
      + `const mark = row.querySelector(':scope > span[aria-hidden="true"]:last-child > span'); `
      + `return Boolean(mark) && Number(getComputedStyle(mark).opacity) > 0.9; }).length`,
    );
    // One line, inside the row, with the check mark at the row's end still inside it: a name that
    // wrapped or a mark pushed out of the box is what this is here to catch. The row's first child
    // is the gliding highlight when the row is active, so the parts are found by shape, not index.
    const parts = `const spans = [...row.children].filter(child => child.tagName === 'SPAN'); `
      + `const text = spans.find(child => child.querySelectorAll(':scope > span').length === 2); `
      + `const name = text?.querySelector(':scope > span:first-child'); `
      + `const mark = spans[spans.length - 1];`;
    const singleLine = await js(
      `[...document.querySelectorAll('[role=menuitemradio]')].every(row => { ${parts} `
      + `if (!name || !mark) return false; `
      + `const box = row.getBoundingClientRect(); const nameBox = name.getBoundingClientRect(); `
      + `const markBox = mark.getBoundingClientRect(); `
      + `return name.getClientRects().length === 1 `
      + `&& nameBox.left >= box.left - 1 && nameBox.right <= box.right + 1 `
      + `&& markBox.right <= box.right + 1; })`,
    );
    // What the assertion measured, so a failure says which row and by how much.
    const metrics = await js(
      `[...document.querySelectorAll('[role=menuitemradio]')].map(row => { ${parts} `
      + `const box = row.getBoundingClientRect(); const n = name?.getBoundingClientRect(); `
      + `const m = mark?.getBoundingClientRect(); `
      + `return { name: (row.innerText || '').split('\\\\n')[0], `
      + `row: [Math.round(box.left), Math.round(box.right)], `
      + `nameBox: n ? [Math.round(n.left), Math.round(n.right), name.getClientRects().length] : null, `
      + `markBox: m ? [Math.round(m.left), Math.round(m.right)] : null, `
      + `scroll: row.scrollWidth, client: row.clientWidth }; })`,
    );
    const before = await textOf("[data-testid=mode-select]");
    const picked = await js(`(() => { const rows = [...document.querySelectorAll('[role=menuitemradio]')]; `
      + `const el = rows[rows.length - 1]; if (!el) return false; el.click(); return true; })()`);
    await sleep(500);
    const after = await textOf("[data-testid=mode-select]");
    // The approvals step needs the mode the session started with, so put it back.
    await clickTest("mode-select");
    await wait("document.querySelectorAll('[role=menuitemradio]').length === 4", 3000);
    const restored = await js(`(() => { const want = ${JSON.stringify(before)}; `
      + `const el = [...document.querySelectorAll('[role=menuitemradio]')]`
      + `.find(row => (row.innerText || '').trim().startsWith(want)); if (!el) return false; el.click(); return true; })()`);
    await sleep(500);
    const row = await js(
      `(() => { const form = document.querySelector('[data-testid=mode-select]')?.closest('form'); if (!form) return null; `
      + `return [...form.querySelectorAll('button')].map(b => { const r = b.getBoundingClientRect(); `
      + `return { text: (b.textContent || '').trim().slice(0, 24), left: Math.round(r.left), right: Math.round(r.right), `
      + `submit: b.type === 'submit', menu: b.getAttribute('aria-haspopup') === 'menu', testid: b.dataset.testid || '' }; }); })()`,
    );
    const first = row?.[0];
    const last = row?.[row.length - 1];
    // The mode chip opens a menu as well, so the model menu is the last one in the row.
    const model = row?.filter((button) => button.menu).pop();
    const placed = Boolean(first && last?.submit && model && model.right <= last.left && model.left >= first.right);
    // What can be added to the prompt comes before how it runs: the plus, then the mode chip. The
    // paperclip is gone — attachments are a row in the plus panel now.
    const plus = row?.find((button) => button.testid === "add-context");
    const clip = row?.find((button) => button.testid === "attachments-toggle");
    const chip = row?.find((button) => button.testid === "mode-select");
    const ordered = Boolean(plus && chip && plus.right <= chip.left && clip === undefined);
    return {
      ok: opened && rows && described && checked === 1 && singleLine && picked && after !== before && restored
        && placed && ordered,
      opened, rows, described, checked, singleLine, metrics, picked, before, after, restored, placed, ordered, row,
    };
  });

  // The plus opens a panel above the input: a file from this machine, or a skill the agent knows.
  // A skill goes into the prompt as `$name`; the attachment row hands over to the file picker.
  await step("addContext", async () => {
    const opened = await clickTest("add-context");
    const shown = await wait(
      `(() => { const el = document.querySelector('[data-testid=add-context-panel]'); if (!el) return false; `
      + `const box = el.closest('[aria-hidden]'); return Boolean(box) && box.getAttribute('aria-hidden') === 'false' `
      + `&& el.getBoundingClientRect().height > 0; })()`, 4000,
    );
    // Above the input, not over it: the panel's bottom edge sits at or above the form's top edge.
    const above = await js(
      `(() => { const el = document.querySelector('[data-testid=add-context-panel]'); `
      + `const form = document.querySelector('[data-testid=mode-select]')?.closest('form'); if (!el || !form) return false; `
      + `return el.getBoundingClientRect().bottom <= form.getBoundingClientRect().top + 1; })()`,
    );
    const attachRow = await wait("document.querySelector('[data-testid=add-context-attach]')", 3000);
    const skill = await wait(`document.querySelector('[data-testid="add-context-skill-tour-skill"]')`, 6000);
    // The search box narrows the list, and a search that matches nothing leaves no row.
    const search = async (value) => js(
      `(() => { const el = document.querySelector('[data-testid=add-context-panel] input'); if (!el) return false; `
      + `const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; `
      + `set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
    );
    const searched = await search("tour");
    const narrowed = await wait(`document.querySelectorAll('[data-testid^="add-context-skill-"]').length === 1`, 3000);
    const emptied = await search("zzz-no-such-skill");
    const noMatch = await wait(`document.querySelectorAll('[data-testid^="add-context-skill-"]').length === 0`, 3000);
    const restored = await search("");
    const picked = await clickTest("add-context-skill-tour-skill");
    const drafted = await wait(
      `(() => { const el = document.querySelector('form textarea'); return Boolean(el) && el.value.includes('$tour-skill'); })()`,
      3000,
    );
    const closed = await wait(
      `(() => { const box = document.querySelector('[data-testid=add-context-panel]')?.closest('[aria-hidden]'); `
      + `return !box || box.getAttribute('aria-hidden') === 'true'; })()`, 3000,
    );
    // The attachment row closes the panel and asks the system picker for a file at once: there is no
    // dropzone to show, so the file input's own click is what says the picker was asked for.
    await clickTest("add-context");
    await wait(`document.querySelector('[data-testid=add-context-attach]')`, 4000);
    const armed = await js(
      `(() => { const el = document.querySelector('[data-testid=attachment-input]'); if (!el) return false; `
      + `window.__pickerAsked = 0; const original = el.click.bind(el); `
      + `el.click = () => { window.__pickerAsked += 1; original(); }; return true; })()`,
    );
    const handed = await clickTest("add-context-attach");
    const picker = await wait("window.__pickerAsked > 0", 4000);
    const panelClosed = await wait(
      `(() => { const box = document.querySelector('[data-testid=add-context-panel]')?.closest('[aria-hidden]'); `
      + `return !box || box.getAttribute('aria-hidden') === 'true'; })()`, 3000,
    );
    // Leave the composer as the rest of the walkthrough expects it: no draft.
    const cleared = await js(
      `(() => { const el = document.querySelector('form textarea'); if (!el) return false; `
      + `const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; `
      + `set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
    );
    return {
      ok: seeded && opened && shown && above && attachRow && skill && searched && narrowed && emptied && noMatch
        && restored && picked && drafted && closed && armed && handed && picker && panelClosed && cleared,
      seeded, opened, shown, above, attachRow, skill, searched, narrowed, emptied, noMatch, restored,
      picked, drafted, closed, armed, handed, picker, panelClosed, cleared,
    };
  });

  // The Help menu holds About and Usage help. About is a centred modal whose card leans toward the
  // pointer; moving the pointer over it has to change the card's own transform.
  await step("about", async () => {
    const opened = await js(
      `(() => { const triggers = [...document.querySelectorAll('[data-testid=menu-trigger]')]; `
      + `const help = triggers[triggers.length - 1]; if (!help) return false; help.click(); return true; })()`,
    );
    await sleep(250);
    const items = await js("document.querySelectorAll('[role=menuitem]').length");
    const clicked = await js(
      `(() => { const item = [...document.querySelectorAll('[role=menuitem]')][0]; if (!item) return false; item.click(); return true; })()`,
    );
    const shown = await wait("document.querySelector('[role=dialog]')", 4000);
    const label = await js("document.querySelector('[role=dialog]')?.getAttribute('aria-label') || ''");
    // The whole card leans, so the transform is read from the dialog itself; a tilting box nested
    // inside it would be the old design and is reported as such.
    const tilt = `(() => { const dialog = document.querySelector('[role=dialog]'); if (!dialog) return { surface: '', inner: '' }; `
      + `const inner = [...dialog.querySelectorAll('*')].find(n => (n.style?.transform || '').includes('rotateX')); `
      + `return { surface: dialog.style.transform || '', inner: inner ? inner.style.transform : '' }; })()`;
    const hover = await js("matchMedia('(hover: hover) and (pointer: fine)').matches");
    const reduce = await js("matchMedia('(prefers-reduced-motion: reduce)').matches");
    // Frames per second, so a report that says the card did not lean can say whether the frame loop
    // was running at all: an occluded window throttles it to nothing. The timeout matters — a stalled
    // frame loop never calls back, and this probe must not be what hangs the walkthrough.
    const frames = await js(
      `new Promise(resolve => { let n = 0; const started = Date.now(); `
      + `const done = () => resolve(n * 2); `
      + `const tick = () => { n += 1; if (Date.now() - started < 500) requestAnimationFrame(tick); else done(); }; `
      + `requestAnimationFrame(tick); setTimeout(done, 1200); })`,
    );
    const before = await js(tilt);
    await js(
      `(() => { const dialog = document.querySelector('[role=dialog]'); if (!dialog) return false; `
      + `const r = dialog.getBoundingClientRect(); dialog.dispatchEvent(new MouseEvent('mousemove', `
      + `{ bubbles: true, clientX: r.left + r.width * 0.9, clientY: r.top + r.height * 0.1 })); return true; })()`,
    );
    await sleep(700);
    const after = await js(tilt);
    const leaning = (value) => Boolean(value) && !/rotateX\(0deg\) rotateY\(0deg\)/.test(value);
    const tilted = leaning(after?.surface) && after.surface !== before?.surface;
    await key("Escape");
    const closed = await wait("!document.querySelector('[role=dialog]')", 4000);
    return {
      ok: opened && items === 2 && clicked && shown && tilted && closed && !after?.inner,
      opened, items, clicked, shown, label, tilted, closed, before, after, hover, reduce, frames,
    };
  });

  await step("help", async () => {
    const opened = await js(
      `(() => { const triggers = [...document.querySelectorAll('[data-testid=menu-trigger]')]; `
      + `const help = triggers[triggers.length - 1]; if (!help) return false; help.click(); return true; })()`,
    );
    await sleep(250);
    const clicked = await js(
      `(() => { const item = [...document.querySelectorAll('[role=menuitem]')][1]; if (!item) return false; item.click(); return true; })()`,
    );
    const shown = await wait("document.querySelector('[role=dialog]')", 4000);
    const basics = await js("document.querySelectorAll('[role=dialog] ul li').length");
    const shortcuts = await js("document.querySelectorAll('[role=dialog] dl > div').length");
    await key("Escape");
    const closed = await wait("!document.querySelector('[role=dialog]')", 4000);
    return { ok: opened && clicked && shown && basics > 0 && shortcuts > 0 && closed, opened, clicked, shown, basics, shortcuts, closed };
  });

  // The settings window is a sidebar of pages; each page is a title, a line on what it is for, and
  // its settings as rows. Every page is opened in turn: a page that cannot be reached is a bug.
  // Settings is a page, not a dialog: it fills the window under the title bar, the workspace behind
  // it is out of reach, and the title bar stays in use.
  await step("settingsPages", async () => {
    await key(",", { modifiers: ["control"] });
    const shown = await wait("document.querySelector('[data-testid=settings-page]')", 4000);
    // Opening the page brings focus into it, so typing at once reaches the page and not the
    // workspace it covers. (The page mounts, then the page behind it turns inert and the browser
    // clears the focus off it, then the page takes the focus: read after that has settled.)
    await sleep(250);
    const focusedOnOpen = await js(
      `(() => { const active = document.activeElement; return Boolean(active && active.closest('[data-testid=settings-page]')); })()`,
    );
    const focusWhere = await js(
      `(() => { const a = document.activeElement; return a ? a.tagName + (a.dataset?.testid ? '#' + a.dataset.testid : '') : 'none'; })()`,
    );
    const layout = await js(
      `(() => { const page = document.querySelector('[data-testid=settings-page]'); const bar = document.querySelector('[data-testid=title-bar]'); `
      + `if (!page || !bar) return null; const p = page.getBoundingClientRect(); const b = bar.getBoundingClientRect(); `
      + `return { top: Math.round(p.top - b.bottom), right: Math.round(window.innerWidth - p.right), bottom: Math.round(window.innerHeight - p.bottom), `
      + `left: Math.round(p.left), modal: page.getAttribute('aria-modal'), dialog: Boolean(page.closest('[role=dialog]')), `
      + `workspaceInert: Boolean(document.querySelector('[data-testid=sidebar]')?.closest('[inert]')) }; })()`,
    );
    const fills = Boolean(layout && layout.top === 0 && layout.right === 0 && layout.bottom === 0 && layout.left === 0
      && layout.modal === null && !layout.dialog && layout.workspaceInert);
    const ids = await js(
      `[...document.querySelectorAll('[data-testid^="settings-page-"]')].map(n => n.getAttribute('data-testid'))`,
    );
    // The page must take a real pointer: only the workspace behind it is inert. A scripted click
    // reaches an inert element all the same, so the first page is opened with the real pointer.
    const realClick = await clickPointer(`[data-testid="${ids[2]}"]`);
    await sleep(300);
    const realSwitched = await js(`document.querySelector('[data-testid=${ids[2]}]')?.getAttribute('aria-current') === 'page'`);
    const seen = [];
    for (const id of ids) {
      await clickTest(id, "[data-testid=settings-page]");
      const current = await wait(`document.querySelector('[data-testid=${id}][aria-current="page"]')`, 3000);
      const head = await js(
        `(() => { const d = document.querySelector('[data-testid=settings-page]'); const h = d?.querySelector('h2'); `
        + `return { title: (h?.textContent || '').trim(), lede: (h?.nextElementSibling?.textContent || '').trim() }; })()`,
      );
      const rows = await js("document.querySelectorAll('[data-testid=settings-page] section').length");
      seen.push({ id, current, title: head.title, lede: head.lede.length > 0, rows });
    }
    return {
      ok: shown && focusedOnOpen && fills && realClick && realSwitched && ids.length === 8
        && seen.every((row) => row.current && row.lede && row.rows > 0),
      shown, focusedOnOpen, focusWhere, fills, realClick, realSwitched, layout, pages: ids.length, seen,
    };
  });

  // Settings is a page, so it traps nothing: Tab walks out of it into the title bar and back in,
  // and the title bar's own controls are reachable while settings are open.
  await step("settingsFocus", async () => {
    const starts = await js(
      "Boolean(document.querySelector('[data-testid=settings-page]')?.contains(document.activeElement))",
    );
    const seen = [];
    const where = [];
    // Enough presses to leave the page through its last control and reach the window's own buttons.
    for (let index = 0; index < 14; index += 1) {
      await key("Tab");
      const state = await js(
        `(() => { const page = document.querySelector('[data-testid=settings-page]'); const active = document.activeElement; `
        + `return { inside: Boolean(page && page.contains(active)), where: active ? active.tagName.toLowerCase() `
        + `+ (active.dataset?.testid ? '#' + active.dataset.testid : '') : 'none' }; })()`,
      );
      seen.push(state.inside);
      where.push(state.where);
    }
    const escaped = where.some((at) => /^button#(titlebar|caption|menu)/.test(at));
    return { ok: starts && escaped, starts, inside: seen.filter(Boolean).length, tabs: seen.length, escaped, where };
  });

  // The effort is picked by the value it reports, and checked where it lands: the service's settings.
  // The models page is the list of providers with the effort under it: a provider holds its own
  // connection and the model a conversation starts with, so no card sits above the list any more.
  await step("reasoningEffort", async () => {
    await js("document.querySelector('[data-testid=settings-page-models]')?.click()");
    const found = await wait("document.querySelector('[data-testid=effort-select]')", 4000);
    const cards = await js(
      `[...document.querySelectorAll('[data-testid=settings-page] section > h3')].map((n) => (n.textContent || '').trim())`,
    );
    // The one field that used to sit above the list, before the list itself.
    const legacy = await js("Boolean(document.querySelector('[data-testid=model-input]'))");
    const order = await js(
      `(() => { const list = document.querySelector('[data-testid=provider-add]'); const effort = document.querySelector('[data-testid=effort-select]'); `
      + `return list && effort ? list.getBoundingClientRect().top < effort.getBoundingClientRect().top : null; })()`,
    );
    const result = await pickOption("effort-select", "high");
    const saved = await setting("reasoning_effort");
    return {
      ...result, saved, cards, legacy, order,
      ok: found && result.ok && saved === "high" && cards.length === 2 && !legacy && order === true,
    };
  });

  // The providers page: two panes, the profiles on the left and on the right the catalogue of
  // built-in presets or the settings of the profile that is selected. Adding starts from the
  // catalogue, a key is written when the field is left, and the probe may answer with an error (the
  // endpoint here does not resolve): what matters is that the service answered and the page showed
  // it. A row left behind by an earlier run would make "the row just added" ambiguous, so rows with
  // this name are removed first and every row-local control is looked up inside the row the service
  // gave the new profile. (Menu items live in a portal, so they are not scoped.)
  await step("providers", async () => {
    const name = "tour-provider";
    const stale = await js(
      `fetch('/api/providers', { cache: 'no-store' }).then(r => r.json()).then(async (d) => { `
      + `const ids = (d.providers ?? []).filter(p => p.name === ${JSON.stringify(name)}).map(p => p.id); `
      + `for (const id of ids) await fetch('/api/providers/' + encodeURIComponent(id) + '?dropKey=1', { method: 'DELETE' }); `
      + `return ids.length; })`,
    );
    /** The service's own list, retried until `test` holds or the wait runs out. */
    const untilApi = (test, ms = 6000) => js(
      `new Promise(resolve => { const started = Date.now(); `
      + `const retry = () => (Date.now() - started > ${ms} ? resolve(false) : setTimeout(check, 150)); `
      + `const check = () => fetch('/api/providers', { cache: 'no-store' }).then(r => r.json())`
      + `.then(d => (${test} ? resolve(true) : retry())).catch(() => retry()); check(); })`,
    );

    const added = await clickTest("provider-add");
    // The catalogue: every built-in preset as one list (Nexon has no providers of its own, so nothing
    // is ranked as official), and the card for a profile with nothing preset behind it.
    const catalogue = await wait(`document.querySelectorAll('[data-testid^="provider-preset-"]').length >= 34`, 4000);
    const presets = await js(`document.querySelectorAll('[data-testid^="provider-preset-"]').length`);
    const shelves = await js(`document.querySelectorAll('[data-testid=settings-page] h4').length`);
    const known = await wait(`document.querySelector('[data-testid="provider-preset-deepseek"]')`, 3000);
    // The search narrows the list as it is typed, an unknown name leaves nothing, and clearing it
    // brings every preset back.
    const searched = await fillTest("provider-search", "deepseek");
    const narrowed = await wait(`document.querySelectorAll('[data-testid^="provider-preset-"]').length < ${presets}`, 3000);
    const hits = await js(`document.querySelectorAll('[data-testid^="provider-preset-"]').length`);
    await fillTest("provider-search", "zz-no-such-provider");
    const none = await wait(`document.querySelector('[data-testid=provider-no-matches]')`, 3000);
    await fillTest("provider-search", "");
    const restored = await wait(`document.querySelectorAll('[data-testid^="provider-preset-"]').length === ${presets}`, 3000);
    const custom = await clickTest("provider-preset-custom");
    const filled = (await fillTest("provider-name", name)) && (await fillTest("provider-endpoint", "https://api.example.test/v1"));
    const saved = await clickTest("provider-save");
    const made = await untilApi(`(d.providers ?? []).some(p => p.name === ${JSON.stringify(name)})`);
    const id = await js(
      `fetch('/api/providers', { cache: 'no-store' }).then(r => r.json())`
      + `.then(d => (d.providers ?? []).find(p => p.name === ${JSON.stringify(name)})?.id ?? '')`,
    );
    const row = id ? `[data-testid="provider-row-${id}"]` : "";
    const listed = id ? await wait(`document.querySelector(${JSON.stringify(row)})`, 5000) : false;
    // A profile that was just made is the one shown: its base URL is on the right.
    const baseShown = await wait(
      `(() => { const el = document.querySelector('[data-testid=provider-base-url]'); `
      + `return Boolean(el) && el.value.includes('api.example.test'); })()`, 4000,
    );
    const keyState = () => js(
      `(document.querySelector('${row} [data-testid=provider-key-state]')?.textContent || '').trim()`,
    );

    // The key is written when the field is left, so the walkthrough leaves it.
    const before = await keyState();
    const keyFilled = await fillTest("provider-key-input", "sk-tour-0123456789abcdef");
    const blurred = await js(
      `(() => { const el = document.querySelector('[data-testid=provider-key-input]'); if (!el) return false; `
      + `el.focus(); el.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); return true; })()`,
    );
    // The row must stop saying the key is missing, and the service must hold one.
    const keyShown = await wait(
      `(() => { const el = document.querySelector('${row} [data-testid=provider-key-state]'); `
      + `const now = (el?.textContent || '').trim(); return Boolean(now && now !== ${JSON.stringify(before)}); })()`, 5000,
    );
    const configured = await untilApi(`(d.providers ?? []).some(p => p.id === ${JSON.stringify(id)} && p.key?.configured === true)`);

    const tested = await clickTest("provider-test");
    const probed = await wait(`document.querySelector('[data-testid=provider-note]')`, 15000);
    const note = (await js(`document.querySelector('[data-testid=provider-note]')?.textContent || ''`)).slice(0, 120);

    // Discovering models has its own button. The endpoint does not resolve, so the service answers
    // with an error: the page has to say so. The line is compared with what it said before, so an
    // error left over from an earlier action cannot pass for this one.
    const errorBefore = (await js("document.querySelector('[data-testid=provider-error]')?.textContent || ''")).trim();
    const fetched = await clickTest("provider-fetch-models");
    const discovered = await wait(
      `(() => { const now = (document.querySelector('[data-testid=provider-error]')?.textContent || '').trim(); `
      + `return Boolean(now && now !== ${JSON.stringify(errorBefore)}); })()`, 15000,
    );
    const discoveryError = (await js("document.querySelector('[data-testid=provider-error]')?.textContent || ''")).slice(0, 160);

    // A profile can be switched off: the service must stop offering it, and switching it back on
    // must offer it again. The header's switch is the first one in the pane.
    const toggle = () => js(
      `(() => { const el = document.querySelectorAll('[role=switch]')[0]; if (!el) return false; el.click(); return true; })()`,
    );
    const off = await toggle();
    const disabled = await untilApi(`(d.providers ?? []).some(p => p.id === ${JSON.stringify(id)} && p.enabled === false)`);
    const on = await toggle();
    const enabled = await untilApi(`(d.providers ?? []).some(p => p.id === ${JSON.stringify(id)} && p.enabled !== false)`);

    // A model can be added by hand, with the context window the composer's meter will use.
    const addModel = await clickTest("provider-add-model");
    const modelFilled = (await fillTest("provider-model-id", "tour-model"))
      && (await fillTest("provider-model-context", "128000"));
    const modelSaved = await clickTest("provider-model-save");
    const modelListed = await wait(
      `(() => { const text = document.querySelector('[data-testid=settings-page]')?.innerText || ''; `
      + `return text.includes('tour-model') && text.includes('128K'); })()`, 5000,
    );
    const modelStored = await untilApi(
      `(d.providers ?? []).some(p => p.id === ${JSON.stringify(id)} `
      + `&& (p.models ?? []).some(m => m.id === 'tour-model' && m.contextWindow === 128000))`,
    );

    // The model a conversation starts with is the provider's own setting, picked from its models:
    // the row is marked, and the service holds the choice.
    const defaultPicked = await pickOption("provider-default-model", "tour-model");
    const defaultShown = await wait("document.querySelector('[data-testid=provider-model-default-tag]')", 3000);
    const defaultStored = await untilApi(
      `(d.providers ?? []).some(p => p.id === ${JSON.stringify(id)} && p.defaultModel === 'tour-model')`,
    );

    const menu = await clickTest("provider-menu");
    const itemOpen = await wait(`document.querySelector('[data-testid=provider-menu-delete]')`, 3000);
    const askedFor = await clickTest("provider-menu-delete");
    const asked = await wait(`document.querySelector('[data-testid=provider-delete-ask]')`, 3000);
    const dropped = await js(
      `(() => { const box = document.querySelector('[data-testid=provider-delete-drop-key] button'); if (!box) return false; box.click(); return true; })()`,
    );
    const confirmed = await clickTest("provider-delete-confirm");
    const gone = await wait(`!document.querySelector(${JSON.stringify(row)})`, 5000);

    return {
      ok: added && catalogue && shelves === 0 && known && searched && narrowed && hits > 0 && none && restored
        && custom && filled && saved && made && Boolean(id) && listed
        && baseShown && keyFilled && blurred && keyShown && configured && tested && probed && fetched && discovered
        && off && disabled && on && enabled && addModel && modelFilled && modelSaved && modelListed && modelStored
        && defaultPicked.ok && defaultShown && defaultStored
        && menu && itemOpen && askedFor && asked && dropped && confirmed && gone,
      stale, id, presets, shelves, added, catalogue, known, hits, none, restored, custom, filled, saved, made, listed, baseShown,
      keyFilled, blurred, keyShown, configured, tested, probed, note, fetched, discovered, discoveryError,
      off, disabled, on, enabled, addModel, modelFilled, modelSaved, modelListed, modelStored,
      defaultPicked, defaultShown, defaultStored,
      menu, itemOpen, askedFor, asked, confirmed, gone,
      text: (await textOf("[data-testid=settings-page]")).slice(0, 120),
    };
  });

  // Escape leaves the settings page when nothing is open on top of it, and the workspace is
  // reachable again.
  await step("updates", async () => {
    await clickTest("settings-page-general", "[data-testid=settings-page]");
    await sleep(400);
    const clicked = await clickTest("check-updates");
    await sleep(2500);
    const note = await textOf("[data-testid=settings-page]");
    await key("Escape");
    const closed = await wait("!document.querySelector('[data-testid=settings-page]')", 3000);
    const released = await js("document.querySelector('[data-testid=sidebar]')?.closest('[inert]') === null");
    return { ok: clicked && closed && released, clicked, closed, released, page: note.slice(0, 160) };
  });

  await step("palette", async () => {
    await key("k", { modifiers: ["control"] });
    const open = await wait("document.querySelector('[role=dialog], [cmdk-root], [data-slot=command]')", 4000);
    await type("files");
    await sleep(400);
    const hits = await js("document.querySelectorAll('[cmdk-item], [role=option]').length");
    await key("Escape");
    await sleep(200);
    return { ok: open, hits };
  });

  await step("search", async () => {
    const focused = await js(`(() => { const el = document.getElementById('session-search'); if (!el) return false; el.focus(); return true; })()`);
    const all = await js(`${chats}.length`);
    await type("tour");
    await sleep(400);
    const value = await js("document.getElementById('session-search')?.value || ''");
    // The tree keeps only what matches, a conversation by its title or its folder by its name, and
    // opens every folder that has a hit.
    const filtered = await js(
      `(() => { const rows = ${treeRows}; const wrong = ${chats}.filter(n => { const at = rows.indexOf(n); `
      + `const folder = rows.slice(0, at).reverse().find(m => m.getAttribute('aria-level') === '1'); `
      + `return !${rowLabel("n")}.toLowerCase().includes('tour') && !(folder ? ${rowLabel("folder")}.toLowerCase() : '').includes('tour'); }).length; `
      + `const closed = rows.filter(n => n.getAttribute('aria-level') === '1' && n.getAttribute('aria-expanded') !== 'true').length; `
      + `return { rows: ${chats}.length, folders: rows.length - ${chats}.length, wrong, closed }; })()`,
    );
    await js(`(() => { const el = document.getElementById('session-search'); if (!el) return; `
      + `const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; `
      + `set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    // Clearing the search hands the tree back the folders the person had open.
    const restored = await wait(`${chats}.length >= ${all}`, 4000);
    return {
      ok: focused && value.includes("tour") && filtered.wrong === 0 && filtered.closed === 0 && restored,
      focused, value, all, ...filtered, restored,
    };
  });

  await step("attachments", async () => {
    // The plus panel's file row opens the system picker; a chosen file waits above the composer
    // until the message goes out, and removing it there removes it in the service too.
    const openedPanel = await clickTest("add-context");
    const hasRow = await wait("document.querySelector('[data-testid=add-context-attach]')", 4000);
    const handed = await clickTest("add-context-attach");
    const hasInput = await wait("document.querySelector('[data-testid=attachment-input]')", 4000);
    const filled = await js(`(() => { const el = document.querySelector('[data-testid=attachment-input]'); if (!el) return false; `
      + `const dt = new DataTransfer(); dt.items.add(new File(['tour'], 'tour.txt', { type: 'text/plain' })); `
      + `el.files = dt.files; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    const shown = await wait(
      `document.querySelector('[data-testid=pending-attachments]')?.innerText.includes('tour.txt')`, 6000,
    );
    const pending = () => js(
      `fetch('/api/sessions/' + location.hash.slice(1) + '/attachments', { cache: 'no-store' })`
      + `.then(r => r.json()).then(d => (d.pending ?? []).length).catch(() => -1)`,
    );
    const inService = await pending();
    const removed = await js(
      `(() => { const el = document.querySelector('[data-testid=pending-attachments] button'); `
      + `if (!el) return false; el.click(); return true; })()`,
    );
    const gone = await wait("!document.querySelector('[data-testid=pending-attachments]')", 6000);
    const serviceGone = await pending();
    return {
      ok: openedPanel && hasRow && handed && hasInput && filled && shown && inService === 1 && removed && gone
        && serviceGone === 0,
      openedPanel, hasRow, handed, hasInput, filled, shown, inService, removed, gone, serviceGone,
    };
  });

  // Alt+1..8 open the panels in order; the order is the launcher's, so read the titles. Alt+3 is the
  // terminal, which is a dock at the bottom of the session page and not a column.
  const panelKeys = ["1", "2", "3", "4", "5", "6", "7", "8"];
  for (const [index, code] of panelKeys.entries()) {
    await step(`panel${index + 1}`, async () => {
      await key(code, { modifiers: ["alt"] });
      if (code === "3") {
        const opened = await wait(
          "document.querySelector('[data-testid=terminal-dock]')?.dataset.state === 'expanded'", 8000,
        );
        await sleep(700);
        const seen = await js(
          `({ tabs: document.querySelectorAll('[data-testid=terminal-dock] [role=tab]').length, `
          + `xterm: document.querySelectorAll('[data-testid=terminal-dock] .xterm').length })`,
        );
        const closed = await clickTest("terminal-close");
        const collapsed = await wait(
          "document.querySelector('[data-testid=terminal-dock]')?.dataset.state === 'collapsed'", 4000,
        );
        return { ok: opened && closed && collapsed && seen.xterm >= 1, opened, closed, collapsed, ...seen };
      }
      const opened = await wait(
        "document.querySelector('[data-testid=right-column]')?.dataset.state === 'expanded'", 8000,
      );
      await sleep(700);
      const seen = await panel();
      await key(code, { modifiers: ["alt"] });
      const closed = await wait(
        "document.querySelector('[data-testid=right-column]')?.dataset.state === 'collapsed'", 4000,
      );
      return { ok: opened && closed && Boolean(seen), opened, closed, ...(seen || {}) };
    });
  }

  await step("terminal", async () => {
    await key("3", { modifiers: ["alt"] });
    await wait("document.querySelector('[data-testid=terminal-dock]')?.dataset.state === 'expanded'", 8000);
    await sleep(1500);
    // The dock's header, as the reference terminal's reads: the panel's name, a tab named after the
    // shell it runs and the folder it runs in, and at the far end a new tab and the dock's close.
    // The shell is chosen in settings now, so the dock holds no picker of its own.
    const header = await js(
      `(() => { const dock = document.querySelector('[data-testid=terminal-dock]'); if (!dock) return null; `
      + `const head = dock.querySelector('[data-testid=terminal-header]'); const tab = dock.querySelector('[data-testid=terminal-tab]'); `
      + `const end = dock.querySelector('[data-testid=terminal-new]')?.getBoundingClientRect().left ?? 0; `
      + `const tabRight = tab?.getBoundingClientRect().right ?? 0; `
      + `return { title: (head?.querySelector('span')?.textContent || '').trim(), tabs: dock.querySelectorAll('[role=tab]').length, `
      + `shell: tab?.dataset.shell ?? '', folder: tab?.dataset.folder ?? '', tabClose: Boolean(tab?.querySelector('[data-testid=terminal-tab-close]')), `
      + `picker: dock.querySelectorAll('[aria-haspopup="listbox"]').length, toolbarButtons: dock.querySelectorAll('[data-testid=terminal-restart]').length, `
      + `newTab: Boolean(dock.querySelector('[data-testid=terminal-new]')), close: Boolean(dock.querySelector('[data-testid=terminal-close]')), `
      + `end: end > tabRight }; })()`,
    );
    const shells = await js(`fetch('/api/workbench/shells').then(r => r.json()).then(j => JSON.stringify(j).slice(0, 300)).catch(e => 'ERR ' + e)`);
    const focused = await js(`(() => { const el = document.querySelector('.xterm textarea'); if (!el) return false; el.focus(); return true; })()`);
    // Wait for the shell's own prompt before typing, then look for the output row, not the command line.
    // A cold PowerShell start on a busy machine can take well over ten seconds, so the first prompt
    // gets a long budget; the echo afterwards is quick.
    const prompted = await wait("document.querySelector('.xterm-rows')?.innerText.trim().length > 0", 20000);
    const active = () => js(
      `(() => { const el = document.activeElement; return el ? [el.tagName, el.className, el.getAttribute('aria-label') || ''].join(' ') : ''; })()`,
    );
    const activeBefore = await active();
    const surfaces = await js("document.querySelectorAll('.xterm').length");
    const boxes = await js("document.querySelectorAll('.xterm textarea').length");
    await type("echo tour-ok");
    await key("Enter");
    const echoed = await wait(
      `[...document.querySelectorAll('.xterm-rows > div')].some(r => (r.textContent || '').trim() === 'tour-ok')`, 15000,
    );
    const activeAfter = await active();
    const rows = await js(
      `[...document.querySelectorAll('.xterm-rows > div')].map(r => (r.textContent || '').trim()).slice(-6)`,
    );
    const composer = await js("document.querySelector('textarea')?.value || ''");
    // Settings is a page that takes the workspace's place while the workspace stays mounted: a
    // shell that is running keeps running behind it, and is the same shell when settings close.
    await key(",", { modifiers: ["control"] });
    const settingsShown = await wait("document.querySelector('[data-testid=settings-page]')", 4000);
    const hiddenBehind = await js("document.querySelector('[data-testid=terminal-dock]')?.closest('[inert]') !== null");
    await sleep(600);
    const stillMounted = await js("document.querySelectorAll('.xterm').length");
    await key("Escape");
    const settingsClosed = await wait("!document.querySelector('[data-testid=settings-page]')", 3000);
    const sameShell = await js(
      `[...document.querySelectorAll('.xterm-rows > div')].some(r => (r.textContent || '').trim() === 'tour-ok')`,
    );
    // The dock's own close button hides it; the shells keep running.
    const closed = await clickTest("terminal-close");
    const collapsed = await wait(
      "document.querySelector('[data-testid=terminal-dock]')?.dataset.state === 'collapsed'", 4000,
    );
    return {
      ok: focused && echoed && closed && collapsed && Boolean(header) && header.title === "Terminal" && header.tabs === 1
        && header.shell.length > 0 && header.folder.length > 0 && header.tabClose && header.newTab && header.close && header.end
        && header.picker === 0 && header.toolbarButtons === 0
        && settingsShown && hiddenBehind && stillMounted === surfaces && settingsClosed && sameShell,
      focused, echoed, closed, collapsed, header, shells, prompted, activeBefore, activeAfter, surfaces, boxes, rows, composer,
      settingsShown, hiddenBehind, stillMounted, settingsClosed, sameShell,
    };
  });

  // Every tab keeps its own shell: switching tabs, and leaving the panel for another one, must not
  // restart a shell that is already running.
  await step("terminalTabs", async () => {
    await js(`(() => { window.__starts = 0; const f = window.fetch; window.fetch = (...a) => {
      try { const body = a[1]?.body ? JSON.parse(a[1].body) : null; if (body?.action === 'start') window.__starts++; } catch {}
      return f(...a); }; })()`);
    const focusActive = () => js(`(() => { const p = [...document.querySelectorAll('[role=tabpanel]')].find(n => !n.hidden);
      const el = p?.querySelector('.xterm textarea'); if (!el) return false; el.focus(); return true; })()`);
    const rowShown = (marker) => wait(`(() => { const p = [...document.querySelectorAll('[role=tabpanel]')].find(n => !n.hidden);
      if (!p) return false; return [...p.querySelectorAll('.xterm-rows > div')].some(r => (r.textContent || '').trim() === '${marker}'); })()`, 15000);
    const clickTab = (index) => js(`[...document.querySelectorAll('[role=tab]')][${index}]?.click()`);

    await key("3", { modifiers: ["alt"] });
    await wait("document.querySelector('[data-testid=terminal-dock]')?.dataset.state === 'expanded'", 8000);
    await wait("document.querySelector('.xterm-rows')?.innerText.trim().length > 0", 20000);
    await focusActive();
    await type("echo tab-one");
    await key("Enter");
    const first = await rowShown("tab-one");

    // The tab's menu, opened with the real right button, clears the tab it was opened on: the line
    // that was on screen is gone afterwards. (A menu item that only looks right is not enough: an
    // earlier wiring handed a function to a state setter, the menu called nothing, and the screen
    // kept its text.) The line is looked for both before and after, so a screen that was empty to
    // begin with cannot pass for a cleared one.
    const onScreen = () => js(
      `(() => { const p = [...document.querySelectorAll('[role=tabpanel]')].find(n => !n.hidden); `
      + `return Boolean(p && (p.querySelector('.xterm-rows')?.innerText || '').includes('tab-one')); })()`,
    );
    const beforeClear = await onScreen();
    const rightOnTab = await clickPointer('[data-testid=terminal-dock] [role=tab][data-active="true"]', "right");
    const tabMenu = await wait("document.querySelectorAll('[role=menu] [role=menuitem]').length > 0", 3000);
    const menuWords = await js(`[...document.querySelectorAll('[role=menu] [role=menuitem]')].map(n => (n.textContent || '').trim())`);
    const clearItem = await js(
      `(() => { const item = [...document.querySelectorAll('[role=menu] [role=menuitem]')].find(n => /clear/i.test(n.textContent || '')); `
      + `if (!item) return false; item.click(); return true; })()`,
    );
    const cleared = beforeClear && await wait("!document.querySelector('[role=tabpanel]:not([hidden]) .xterm-rows')?.innerText.includes('tab-one')", 4000);
    const menuGoneAfter = await wait("document.querySelectorAll('[role=menu] [role=menuitem]').length === 0", 3000);
    await sleep(300);
    await focusActive();
    await type("echo tab-one");
    await key("Enter");
    const firstAgain = await rowShown("tab-one");

    const added = await clickTest("terminal-new");
    // Two tabs and two shells, or the markers below would all land in the first shell and pass for free.
    const twoTabs = await wait(
      "document.querySelectorAll('[role=tab]').length >= 2 && document.querySelectorAll('.xterm-rows').length >= 2", 15000,
    );
    await sleep(800);
    await focusActive();
    await type("echo tab-two");
    await key("Enter");
    const second = await rowShown("tab-two");

    await clickTab(0);
    await sleep(600);
    const backToFirst = await rowShown("tab-one");
    await clickTab(1);
    await sleep(600);
    const backToSecond = await rowShown("tab-two");

    // Hiding the dock and showing it again leaves the shells as they were.
    await clickTest("terminal-close");
    await wait("document.querySelector('[data-testid=terminal-dock]')?.dataset.state === 'collapsed'", 4000);
    await key("3", { modifiers: ["alt"] });
    await wait("document.querySelector('[data-testid=terminal-dock]')?.dataset.state === 'expanded'", 8000);
    await sleep(900);
    const afterPanel = await rowShown("tab-two");
    const starts = await js("window.__starts");
    await clickTest("terminal-close");
    return {
      // The first tab was opened by the `terminal` step, before this step counted starts: the second
      // tab is the one start this step may cause.
      ok: added && twoTabs && first && firstAgain && beforeClear && rightOnTab && tabMenu && clearItem && cleared && menuGoneAfter
        && second && backToFirst && backToSecond && afterPanel && starts === 1,
      added, twoTabs, first, firstAgain, beforeClear, rightOnTab, tabMenu, menuWords, clearItem, cleared, menuGoneAfter,
      second, backToFirst, backToSecond, afterPanel, starts,
    };
  });

  // The shell a new tab starts is chosen in settings, not in the dock: the page lists this
  // machine's shells, the service keeps the choice, and the next tab runs it.
  await step("terminalShell", async () => {
    const shells = await js(`fetch('/api/workbench/shells').then(r => r.json()).then(d => (d.shells ?? []).map(s => s.id))`);
    // A second shell, so the choice differs from the one the first tab already ran.
    const chosen = shells.find((id) => id !== "pwsh") ?? shells[1] ?? "";
    await key(",", { modifiers: ["control"] });
    await wait("document.querySelector('[data-testid=settings-page]')", 4000);
    await clickTest("settings-page-terminal", "[data-testid=settings-page]");
    const page = await wait("document.querySelector('[data-testid=terminal-shell]')", 4000);
    const picked = chosen ? await pickOption("terminal-shell", chosen) : { ok: false };
    const stored = await setting("terminal_shell");
    // An id that is not one of this machine's shells is refused, and changes nothing.
    const refused = await js(
      `fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, `
      + `body: JSON.stringify({ key: 'terminal_shell', value: 'no-such-shell' }) }).then(r => r.status)`,
    );
    const afterRefusal = await setting("terminal_shell");
    await key("Escape");
    await wait("!document.querySelector('[data-testid=settings-page]')", 3000);
    // A new tab starts the chosen shell and is named after it.
    await key("3", { modifiers: ["alt"] });
    await wait("document.querySelector('[data-testid=terminal-dock]')?.dataset.state === 'expanded'", 8000);
    const added = await clickTest("terminal-new");
    const chosenLabel = await js(
      `fetch('/api/workbench/shells').then(r => r.json()).then(d => (d.shells ?? []).find(s => s.id === ${JSON.stringify(chosen)})?.label ?? '')`,
    );
    // The tab is named once its shell has answered, so the wait is for that name: a tab still
    // starting is called "Terminal n" and says nothing about which shell it runs.
    const ran = await wait(
      `(() => { const tabs = [...document.querySelectorAll('[data-testid=terminal-tab]')]; `
      + `return tabs.some(t => t.dataset.active === 'true' && t.dataset.shell === ${JSON.stringify(chosenLabel)}); })()`, 30000,
    );
    const activeTab = await js(
      `[...document.querySelectorAll('[data-testid=terminal-tab]')].find(t => t.dataset.active === 'true')?.dataset.shell ?? ''`,
    );
    await clickTest("terminal-close");
    return {
      ok: page && Boolean(chosen) && picked.ok && stored === chosen && refused === 400 && afterRefusal === chosen
        && added && ran && activeTab === chosenLabel,
      shells, chosen, page, picked, stored, refused, afterRefusal, added, ran, activeTab, chosenLabel,
    };
  });

  // The three edges a pointer drags: the sidebar's width, the side panel's width and the terminal's
  // height. Each is dragged with the real pointer, is held to a range, and is what the next start
  // shows. A drag that goes past the limit stops there, so the conversation is never squeezed out.
  await step("resize", async () => {
    const width = (selector) => js(`Math.round(document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect().width ?? 0)`);
    const height = (selector) => js(`Math.round(document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect().height ?? 0)`);
    /** Press on the handle, move by `(dx, dy)` in steps, and release. */
    /** Press on the handle, move by `(dx, dy)` in steps, and release: the real pointer, the way a hand drags. */
    const drag = async (selector, dx, dy) => {
      // The region's opening spring may still be moving the handle: wait until it rests.
      let still = 0;
      let last = null;
      for (let tries = 0; tries < 20 && still < 2; tries += 1) {
        const now = await js(
          `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; `
          + `const r = el.getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; })()`,
        );
        if (now && last && now[0] === last[0] && now[1] === last[1]) still += 1;
        else still = 0;
        last = now;
        await sleep(120);
      }
      const point = last ? { x: last[0], y: last[1] } : null;
      if (!point) return false;
      win.webContents.sendInputEvent({ type: "mouseDown", x: point.x, y: point.y, button: "left", clickCount: 1 });
      await sleep(40);
      const steps = 8;
      for (let index = 1; index <= steps; index += 1) {
        win.webContents.sendInputEvent({ type: "mouseMove", x: point.x + Math.round(dx * index / steps), y: point.y + Math.round(dy * index / steps), button: "left", modifiers: ["leftButtonDown"] });
        await sleep(40);
      }
      await sleep(200);
      win.webContents.sendInputEvent({ type: "mouseUp", x: point.x + dx, y: point.y + dy, button: "left", clickCount: 1 });
      await sleep(600);
      return true;
    };
    const stored = () => js(`JSON.parse(localStorage.getItem('nexon.layout') ?? '{}')`);

    // The sidebar: wider by 80 px, and what the pointer asked for is what the service remembers.
    const sidebarBefore = await width("[data-testid=sidebar]");
    const sidebarDragged = await drag("[data-testid=sidebar] [data-testid=resize-right]", 80, 0);
    const sidebarAfter = await width("[data-testid=sidebar]");
    const sidebarKept = (await stored()).sidebarWidth;

    // The side panel: Alt+1 opens the first one, and its left edge drags it wider.
    await key("1", { modifiers: ["alt"] });
    await wait("document.querySelector('[data-testid=right-column]')?.dataset.state === 'expanded'", 8000);
    await sleep(500);
    const panelState = await js(
      `(() => { const el = document.querySelector('[data-testid=right-column]'); const handle = document.querySelector('[data-testid=right-column] [data-testid=resize-left]'); `
      + `return { state: el?.dataset.state ?? 'none', width: el ? Math.round(el.getBoundingClientRect().width) : 0, `
      + `handle: handle ? [Math.round(handle.getBoundingClientRect().left), Math.round(handle.getBoundingClientRect().width), Math.round(handle.getBoundingClientRect().height)] : null, `
      + `classes: document.documentElement.className }; })()`,
    );
    const panelBefore = await width("[data-testid=right-column]");
    const panelDragged = await drag("[data-testid=right-column] [data-testid=resize-left]", -70, 0);
    const panelAfter = await width("[data-testid=right-column]");
    const panelKept = (await stored()).panelWidth;
    // Dragged far past the limit, it stops at the limit: half the window, so the conversation keeps the other half.
    const panelOver = await drag("[data-testid=right-column] [data-testid=resize-left]", -4000, 0);
    const panelMax = await width("[data-testid=right-column]");
    const windowWidth = await js("window.innerWidth");
    const threadLeft = await js(`Math.round(document.querySelector('[data-testid=thread-header]')?.getBoundingClientRect().width ?? 0)`);
    await key("1", { modifiers: ["alt"] });

    // The terminal: taller by 60 px.
    await key("3", { modifiers: ["alt"] });
    await wait("document.querySelector('[data-testid=terminal-dock]')?.dataset.state === 'expanded'", 8000);
    await sleep(700);
    const dockBefore = await height("[data-testid=terminal-dock]");
    const dockDragged = await drag("[data-testid=terminal-dock] [data-testid=resize-top]", 0, -60);
    const dockAfter = await height("[data-testid=terminal-dock]");
    const dockKept = (await stored()).terminalHeight;
    await clickTest("terminal-close");

    return {
      ok: sidebarDragged && Math.abs(sidebarAfter - sidebarBefore - 80) <= 2 && sidebarKept === sidebarAfter
        && panelDragged && Math.abs(panelAfter - panelBefore - 70) <= 2 && panelKept === panelAfter
        // At the limit the panel is half the window; with the sidebar open beside it, the thread
        // still has the rest of that half to itself.
        && panelOver && Math.abs(panelMax - Math.round(windowWidth / 2)) <= 2 && threadLeft >= Math.round(windowWidth / 2) - sidebarAfter - 2
        && dockDragged && Math.abs(dockAfter - dockBefore - 60) <= 2 && dockKept === dockAfter,
      sidebarBefore, sidebarAfter, sidebarKept, panelState, panelBefore, panelAfter, panelKept, panelMax, windowWidth, threadLeft,
      dockBefore, dockAfter, dockKept,
    };
  });

  await step("trust", async () => {
    // The conversation here belongs to no project, so it runs in Nexon's own scratch folder: it
    // asks for no trust. Only a folder the person opened does, and it asks in a dialog.
    const dialog = await js(`Boolean(document.querySelector('[data-testid=trust-dialog]'))`);
    return { ok: dialog === false, dialog };
  });

  await step("window", async () => {
    const before = await js("window.nexonDesktop?.isWindowMaximized?.() ?? null");
    await js("window.nexonDesktop?.toggleMaximizeWindow?.()");
    await sleep(500);
    const after = await js("window.nexonDesktop?.isWindowMaximized?.() ?? null");
    await js("window.nexonDesktop?.toggleMaximizeWindow?.()");
    return { ok: before !== null && after !== null, before, after };
  });

  await step("turn", async () => {
    const sent = await js(`(() => { const field = document.querySelector('textarea'); if (!field) return false; `
      + `const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; `
      + `set.call(field, 'tour: reply with the word OK'); field.dispatchEvent(new Event('input', { bubbles: true })); `
      + `document.querySelector('form button[type=submit]')?.click(); return true; })()`);
    // The thread must echo the message; then we record whatever the turn produced.
    const echoed = await wait("document.body.innerText.includes('tour: reply with the word OK')", 6000);
    await sleep(8000);
    const tail = await js("document.body.innerText.replace(/\\s+/g, ' ').slice(-240)");
    const refused = /401|API key|no API key/i.test(tail);
    return { ok: sent && echoed, sent, echoed, refused, tail };
  });

  // Only the scripted model answers with a plan and a tool call, so this step belongs to mock runs.
  if (process.env.NEXON_DESKTOP_MOCK === "1") {
    await step("plan", async () => {
      // The list draws the plan as tasks, not as the fence the model wrote; a folded list still
      // shows its summary, so the titles are read from the session as well as from the page.
      const planned = await wait("document.body.innerText.includes('To-dos')", 8000);
      const titles = await js(
        `fetch('/api/sessions/' + (location.hash.slice(1) || ''), { cache: 'no-store' }).then(r => r.json())`
        + `.then(d => (d.state?.todos ?? []).map(row => row.title).join(' | ')).catch(() => '')`,
      );
      const text = await js("document.body.innerText.replace(/\\s+/g, ' ')");
      const jsonShown = /"status":/.test(text);
      const activity = /print a marker/.test(text);
      return {
        ok: planned && titles.includes("Check the folder") && !jsonShown && activity,
        planned, titles, jsonShown, activity,
      };
    });

    // The three paths the permission policy takes for a tool call: a network tool call and a read
    // outside the folder must wait for an approval card, and a credential read must be refused with
    // no card at all. The newest card's button is the one to click, so an older card cannot be hit.
    await step("approvals", async () => {
      const send = (text) => js(`(() => { const field = document.querySelector('textarea'); if (!field) return false; `
        + `const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; `
        + `set.call(field, ${JSON.stringify(text)}); field.dispatchEvent(new Event('input', { bubbles: true })); `
        + `document.querySelector('form button[type=submit]')?.click(); return true; })()`);
      const idle = () => wait(
        `(() => { const field = document.querySelector('textarea'); const button = document.querySelector('form button[type=submit]'); `
        + `return Boolean(field) && !field.disabled && (!button || !button.disabled); })()`, 8000,
      );
      const body = () => js("document.body.innerText.replace(/\\s+/g, ' ')");
      /** How many approval cards the thread shows: a pending card carries a Deny button. */
      const cards = () => js(
        `[...document.querySelectorAll('button,[role=button]')].filter(n => (n.textContent || '').includes('Deny')).length`,
      );
      const denyNewest = () => js(
        `(() => { const all = [...document.querySelectorAll('button,[role=button]')].filter(n => (n.textContent || '').includes('Deny')); `
        + `const el = all[all.length - 1]; if (!el) return false; el.click(); return true; })()`,
      );

      await idle();
      const networkSent = await send("tour: fetch the docs");
      const networkCard = await wait("document.body.innerText.includes('This sends a request out to the network')", 10000);
      const networkTool = (await body()).match(/fetch \{[^}]*\}/)?.[0] ?? "";
      const networkDenied = await denyNewest();
      const networkUnrun = await wait("document.body.innerText.includes('Not run')", 6000);

      await idle();
      const outsideSent = await send("tour: read something outside");
      const outsideCard = await wait("document.body.innerText.includes('This command reaches outside the working folder')", 10000);
      const outsideDenied = await denyNewest();
      await sleep(1200);

      await idle();
      const cardsBefore = await cards();
      const credentialSent = await send("tour: read the credential store");
      const credentialRefused = await wait("document.body.innerText.includes('reads a credential file')", 10000);
      const credentialCard = (await cards()) > cardsBefore;

      return {
        ok: networkSent && networkCard && networkDenied && networkUnrun
          && outsideSent && outsideCard && outsideDenied
          && credentialSent && credentialRefused && !credentialCard,
        networkSent, networkCard, networkTool, networkDenied, networkUnrun,
        outsideSent, outsideCard, outsideDenied,
        credentialSent, credentialRefused, credentialCard,
      };
    });
  }

  // The context meter sits in the composer: its pill opens the breakdown the settings page used to
  // carry, and folds back into the pill.
  await step("contextMeter", async () => {
    const pill = `document.querySelector('main [aria-label^="Context window:"]')`;
    const opened = await js(`(() => { const el = ${pill}; if (!el) return false; el.click(); return true; })()`);
    const breakdown = await wait(`document.querySelector('[aria-label="Hide context breakdown"]')`, 4000);
    const folded = await js(
      `(() => { const el = document.querySelector('[aria-label="Hide context breakdown"]'); if (!el) return false; el.click(); return true; })()`,
    );
    await sleep(400);
    const label = await js(`(${pill})?.getAttribute('aria-label') || ''`);
    return { ok: opened && breakdown && folded, opened, breakdown, folded, label };
  });

  // Memory and schedules are both behind the folder's trust, and nothing above needs the folder to
  // stay untrusted, so these two steps come last and trust it first. The folder is the one the
  // service was started in (the main process passes it); the page can be showing "no project"
  // while memory still belongs to it, so the session folders are trusted as well.
  await step("memory", async () => {
    const folders = await js(
      `fetch('/api/state', { cache: 'no-store' }).then(r => r.json()).then(d => { `
      + `const rows = [...(d.sessions ?? []), ...(d.no_project?.sessions ?? [])]; `
      + `const all = [${JSON.stringify(context.folder ?? "")}, d.cwd, d.project, ...rows.map(s => s.cwd)]; `
      + `return [...new Set(all.filter(p => typeof p === 'string' && p !== ''))]; })`,
    );
    const trusted = await js(
      `(async () => { let ok = ${JSON.stringify(folders.length > 0)}; `
      + `for (const path of ${JSON.stringify(folders)}) { `
      + `const res = await fetch('/api/trust', { method: 'POST', headers: { 'Content-Type': 'application/json' }, `
      + `body: JSON.stringify({ path }) }); if (!res.ok) ok = false; } return ok; })()`,
    );
    // Memory is kept per project, so the walkthrough makes sure the service's folder is one, and
    // that the page has read the list again: only a page action reloads the overview.
    const project = await js(
      `fetch('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, `
      + `body: JSON.stringify({ path: ${JSON.stringify(folders[0] ?? "")} }) }).then(r => r.ok)`,
    );
    await key("n", { modifiers: ["control"] });
    await wait("document.querySelector('[data-testid=thread-header]')", 8000);
    await sleep(500);
    const tree = await js(`${chats}.length`);
    await key(",", { modifiers: ["control"] });
    await wait("document.querySelector('[data-testid=settings-page]')");
    await clickTest("settings-page-memory", "[data-testid=settings-page]");
    const picker = await wait("document.querySelector('[data-testid=memory-project]')", 4000);
    const ready = await wait("document.querySelector('[data-testid=memory-add]')", 4000);

    const row = '[data-memory-name="tour-note"]';
    const added = await clickTest("memory-add");
    const filled = (await fillTest("memory-name", "tour-note"))
      && (await fillTest("memory-description", "written by the walkthrough"))
      && (await fillTest("memory-body", "The walkthrough wrote this entry."));
    const saved = await clickTest("memory-save");
    const listed = await wait(`document.querySelector('${row}')`, 5000);
    const asked = await clickTest("memory-delete", row)
      && await wait(`document.querySelector('${row} [data-testid=memory-delete-ask]')`, 3000);
    const confirmed = await clickTest("memory-delete-confirm", row);
    const gone = await wait(`!document.querySelector('${row}')`, 5000);
    const error = (await js("document.querySelector('[data-testid=memory-error]')?.textContent || ''")).slice(0, 200);
    // What the page looks like just before Escape: if the page does not close, this says why.
    const beforeEscape = await js(
      `(() => { const a = document.activeElement; return { focus: a ? a.tagName + (a.dataset?.testid ? '#' + a.dataset.testid : '') : 'none', `
      + `focusConnected: Boolean(a && a.isConnected), dialogs: document.querySelectorAll('[role=dialog]').length, menus: document.querySelectorAll('[role=menu]').length, `
      + `listboxes: document.querySelectorAll('[role=listbox]').length }; })()`,
    );
    // The trail of the next Escape: whether the key reached the page at all, where it stopped, and
    // whether anything marked it handled. (The page's own handler for leaving settings runs on
    // window, in the bubble phase, and only when nothing claims the key.)
    await js(
      `(() => { window.__esc = []; const mark = (at) => (event) => { if (event.key !== 'Escape') return; `
      + `window.__esc.push({ at, prevented: event.defaultPrevented, target: event.target ? event.target.tagName : 'none' }); }; `
      + `document.addEventListener('keydown', mark('document-capture'), true); document.addEventListener('keydown', mark('document-bubble')); `
      + `window.addEventListener('keydown', mark('window-bubble')); window.addEventListener('keydown', mark('window-after'), false); })()`,
    );
    await key("Escape");
    const escTrail = await js("JSON.stringify(window.__esc)");
    const closed = await wait("!document.querySelector('[data-testid=settings-page]')", 3000);
    // Diagnostics when it stayed open: whether a second press closes it, and what is on screen then.
    let second = null;
    if (!closed) {
      await key("Escape");
      const closedAgain = await wait("!document.querySelector('[data-testid=settings-page]')", 3000);
      const after = await js(
        `(() => { const a = document.activeElement; return { focus: a ? a.tagName + (a.dataset?.testid ? '#' + a.dataset.testid : '') : 'none', `
        + `dialogs: document.querySelectorAll('[role=dialog]').length, menus: document.querySelectorAll('[role=menu]').length, `
        + `listboxes: document.querySelectorAll('[role=listbox]').length, page: Boolean(document.querySelector('[data-testid=settings-page]')) }; })()`,
      );
      second = { closedAgain, ...after };
    }
    return {
      ok: trusted && project && tree > 0 && picker && ready && added && filled && saved && listed && asked && confirmed && gone && closed,
      folders, trusted, project, tree, picker, ready, added, filled, saved, listed, asked, confirmed, gone, closed, beforeEscape, escTrail, second, error,
    };
  });

  // A conversation started inside a project lands under that project's folder in the tree, and opens
  // the thread in that folder. The command palette is where a project is chosen now.
  await step("projectSession", async () => {
    const info = await js(
      `fetch('/api/state', { cache: 'no-store' }).then(r => r.json()).then(d => ({ `
      + `name: d.projects?.[0]?.name ?? '', path: d.projects?.[0]?.path ?? '' }))`,
    );
    // A folder shows its conversations only while it is open; the one just started opens it.
    const rows = () => js(`${inFolder(info.name)}.map(n => ${rowLabel("n")}.slice(0, 40))`);
    const before = (await rows()).length;
    await key("k", { modifiers: ["control"] });
    const opened = await wait("document.querySelector('[role=dialog], [cmdk-root], [data-slot=command]')", 4000);
    await type(info.name);
    await sleep(500);
    const chosen = await clickText(info.name, "document.querySelector('[role=dialog], [cmdk-root], [data-slot=command]')");
    await sleep(1500);
    const after = await rows();
    // The folder has one conversation more, and the one just started is the selected row inside it.
    const added = after.length - before;
    const selectedHere = await js(`${inFolder(info.name)}.some(n => n.getAttribute('aria-selected') === 'true')`);
    // The header is one line of title now, so the folder a conversation runs in is the folder row
    // above it rather than something the header says.
    const header = await textOf("[data-testid=thread-header]");
    return { ok: opened && chosen && added > 0 && selectedHere, opened, chosen, added, selectedHere, rows: after, header, info };
  });

  // A project's row menu starts a conversation inside that project, and a conversation's row renames
  // from its own menu, which the pointer's right button opens as well as the "…" button.
  await step("projectMenu", async () => {
    const info = await js(
      `fetch('/api/state', { cache: 'no-store' }).then(r => r.json()).then(d => ({ `
      + `name: d.projects?.[0]?.name ?? '', path: d.projects?.[0]?.path ?? '' }))`,
    );
    const folder = `${treeRows}.find(n => n.getAttribute('aria-level') === '1' && ${rowLabel("n")} === ${JSON.stringify(info.name)})`;
    const before = await js(`${inFolder(info.name)}.length`);
    const opened = await js(`(() => { const button = ${folder}?.querySelector('button'); if (!button) return false; button.click(); return true; })()`);
    const shown = await wait("document.querySelector('[data-sidebar-resource-menu]')", 3000);
    // A project's menu holds the one action.
    const items = await js(`${menuButtons}.map(n => (n.textContent || '').trim())`);
    const chose = await js(`(() => { const button = ${menuButtons}[0]; if (!button) return false; button.click(); return true; })()`);
    // The menu that is closing stays in the document for its exit: the next one is looked for once it is gone.
    const closed = await wait(menuGone, 3000);
    const grew = await wait(`${inFolder(info.name)}.length === ${before + 1}`, 8000);
    const selectedHere = await js(`${inFolder(info.name)}.some(n => n.getAttribute('aria-selected') === 'true')`);
    // Rename: the right button opens the new conversation's menu, Rename turns its row into an input,
    // and Enter saves the name, which the service holds afterwards.
    const rightClick = await clickPointer('[data-testid=sidebar] [role=treeitem][aria-selected="true"]', "right");
    const menuAgain = await wait(menuButtons + ".length > 0", 3000);
    const itemsAgain = await js(`${menuButtons}.map(n => (n.textContent || '').trim())`);
    const choseRename = await js(`(() => { const button = ${menuButtons}.find(n => /rename/i.test(n.textContent || '')); if (!button) return false; button.click(); return true; })()`);
    const editing = await wait("document.querySelector('[data-testid=sidebar] [role=treeitem] input')", 3000);
    const typed = await js(
      `(() => { const input = document.querySelector('[data-testid=sidebar] [role=treeitem] input'); if (!input) return false; `
      + `const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; `
      + `set.call(input, 'Renamed by the walkthrough'); input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
    );
    // Enter goes to whatever has the focus: the input has to hold it by now.
    const focused = await js(
      `(() => { const el = document.activeElement; return el ? el.tagName + ':' + (el.getAttribute('aria-label') || '').slice(0, 40) : 'none'; })()`,
    );
    const focusIsInput = focused.startsWith("INPUT:");
    await key("Enter");
    const inTree = await wait(`${chats}.some(n => ${rowLabel("n")} === 'Renamed by the walkthrough')`, 6000);
    const stillEditing = await js("Boolean(document.querySelector('[data-testid=sidebar] [role=treeitem] input'))");
    const stored = await js(
      `fetch('/api/state', { cache: 'no-store' }).then(r => r.json()).then(d => `
      + `[...(d.projects ?? []).flatMap(p => p.sessions ?? []), ...((d.no_project ?? {}).sessions ?? [])]`
      + `.some(s => s.title === 'Renamed by the walkthrough'))`,
    );
    return {
      ok: opened && shown && items.length === 1 && chose && closed && grew && selectedHere && rightClick && menuAgain
        && choseRename && editing && typed && focusIsInput && inTree && stored && !stillEditing,
      info, before, opened, shown, items, chose, closed, grew, selectedHere, rightClick, menuAgain, itemsAgain, choseRename,
      editing, typed, focused, focusIsInput, inTree, stillEditing, stored,
    };
  });

  await step("schedules", async () => {
    const prompt = "tour: say OK";
    // A task left behind by an earlier run would make "the row just added" ambiguous.
    const stale = await js(
      `fetch('/api/schedules', { cache: 'no-store' }).then(r => r.json()).then(async (d) => { `
      + `const ids = (d.schedules ?? []).filter(s => s.prompt === ${JSON.stringify(prompt)}).map(s => s.id); `
      + `for (const id of ids) await fetch('/api/schedules/' + encodeURIComponent(id), { method: 'DELETE' }); `
      + `return ids.length; })`,
    );
    // The sidebar's entry opens the tasks over the thread.
    const opened = await clickNav("nav-schedules");
    const view = await wait("document.querySelector('[data-testid=schedules-view]')", 4000);
    const ready = await wait("document.querySelector('[data-testid=schedule-add]')", 4000);

    const added = await clickTest("schedule-add");
    const filled = (await fillTest("schedule-prompt", prompt)) && (await fillTest("schedule-minutes", "60"));
    const saved = await clickTest("schedule-save");
    const listed = await wait(
      `[...document.querySelectorAll('[data-schedule-id]')].some(n => (n.textContent || '').includes(${JSON.stringify(prompt)}))`, 5000,
    );
    const row = await js(
      `[...document.querySelectorAll('[data-schedule-id]')].find(n => (n.textContent || '').includes(${JSON.stringify(prompt)}))`
      + `?.getAttribute('data-schedule-id') || ''`,
    );
    const before = await js(`(document.querySelector('[data-schedule-id="${row}"]')?.textContent || '').replace(/\\s+/g, ' ')`);
    // Run it once by hand: the row's last run moves off "never" once the turn has finished. Only the
    // scripted model can answer without a key, so a run without the mock is not part of the check.
    const mock = process.env.NEXON_DESKTOP_MOCK === "1";
    const ran = !mock || (row !== "" && await clickTest("schedule-run", `[data-schedule-id="${row}"]`));
    const ranThrough = !mock || await wait(
      `(() => { const el = document.querySelector('[data-schedule-id="${row}"]'); if (!el) return false; `
      + `const now = (el.textContent || '').replace(/\\s+/g, ' '); return Boolean(now) && now !== ${JSON.stringify(before)}; })()`, 30000,
    );
    const after = await js(
      `(document.querySelector('[data-schedule-id="${row}"]')?.textContent || '').replace(/\\s+/g, ' ')`,
    );
    const asked = row !== "" && await clickTest("schedule-delete", `[data-schedule-id="${row}"]`)
      && await wait(`document.querySelector('[data-schedule-id="${row}"] [data-testid=schedule-delete-ask]')`, 3000);
    const confirmed = row !== "" && await clickTest("schedule-delete-confirm", `[data-schedule-id="${row}"]`);
    const gone = await wait(
      `![...document.querySelectorAll('[data-schedule-id]')].some(n => (n.textContent || '').includes(${JSON.stringify(prompt)}))`, 5000,
    );
    const closed = await clickTest("schedules-close")
      && await wait("!document.querySelector('[data-testid=schedules-view]')", 3000);
    return {
      ok: opened && view && ready && added && filled && saved && listed && ran && ranThrough && asked && confirmed && gone && closed,
      stale, opened, view, ready, added, filled, saved, listed, ran, ranThrough, asked, confirmed, gone, closed,
      before, after,
      error: (await js("document.querySelector('[data-testid=schedule-error]')?.textContent || ''")).slice(0, 160),
    };
  });

  // The row menu's two-step delete: the "…" button opens the row's menu, the first click on Delete
  // only arms it and the menu stays open, the second one removes the row and closes the menu. A row
  // that is not the open conversation is the target, so the thread stays as it is.
  await step("sessionDelete", async () => {
    // A menu an earlier step left open would be the first one in the document: it is closed first.
    if (await js(`!(${menuGone})`)) {
      await key("Escape");
      await wait(menuGone, 3000);
    }
    const index = await js(
      `(() => { const rows = ${chats}; return rows.findIndex(n => n.getAttribute('aria-selected') !== 'true' && !n.querySelector('input')); })()`,
    );
    const count = () => js(`${chats}.length`);
    // The "…" button is the row's one button while it is not being renamed.
    const openMenu = () => js(
      `(() => { const row = ${chats}[${index}]; const button = row?.querySelector('button'); if (!button) return false; button.click(); return true; })()`,
    );
    // The menu is found by the mark beUI's tree gives it, and its items by their words: the page is
    // in English by now, so the delete item reads "Delete" and, once armed, "Confirm delete".
    const menu = () => js(`${menuButtons}.map(n => (n.textContent || '').trim())`);
    // beUI's row menu is a fixed 160px wide, so a label that does not fit is cut short: none may be.
    const fits = () => js(`${menuButtons}.map(n => n.querySelector('span')).every(n => n.scrollWidth <= n.clientWidth + 1)`);
    const clickDelete = () => js(
      `(() => { const button = ${menuButtons}.pop(); if (!button || !/delete/i.test(button.textContent || '')) return false; button.click(); return true; })()`,
    );
    const before = await count();
    const opened = await openMenu();
    const shown = await wait(menuButtons + ".length > 0", 3000);
    const labelsBefore = await menu();
    const labelsFit = await fits();
    const armed = await clickDelete();
    await sleep(400);
    const labelsArmed = await menu();
    const armedFits = await fits();
    const stillThere = (await count()) === before;
    const deleted = await clickDelete();
    const gone = await wait(`${chats}.length === ${before - 1}`, 6000);
    const closed = await wait(menuGone, 4000);
    return {
      ok: index >= 0 && opened && shown && labelsBefore.length >= 4 && labelsFit && armed && stillThere
        && labelsArmed.join("|") !== labelsBefore.join("|") && armedFits && deleted && gone && closed,
      index, before, opened, shown, labelsBefore, labelsFit, labelsArmed, armedFits, armed, stillThere, deleted, gone, closed,
    };
  });

  // A folder the person opened is asked about: the dialog stays until they trust it. This is the
  // other half of the `trust` step, which only proves that a conversation with no project is not.
  await step("projectTrust", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-tour-untrusted-"));
    const name = path.basename(folder);
    // A folder isolated after an unattended run found its `.nexon/` changed must not read as one that
    // was never trusted: its dialog says it was isolated. The record is written the way the service
    // writes it, so the conversation is opened already isolated; trusting the folder lifts it.
    const quarantineFile = tourHome ? path.join(tourHome, "quarantine.json") : "";
    const isolatedNow = () => {
      try {
        const rows = JSON.parse(fs.readFileSync(quarantineFile, "utf8"));
        return Array.isArray(rows) && rows.some((row) => row.path === folder);
      } catch {
        return false;
      }
    };
    let isolated = false;
    if (quarantineFile) {
      try {
        let rows = [];
        try { rows = JSON.parse(fs.readFileSync(quarantineFile, "utf8")); } catch { /* none yet */ }
        fs.writeFileSync(quarantineFile, JSON.stringify(
          [...(Array.isArray(rows) ? rows : []), { path: folder, reason: "walkthrough: a simulated tamper", at: Date.now() }], null, 1,
        ) + "\n");
        isolated = true;
      } catch {
        // The step reports what it saw; a home it cannot write to is no reason to stop the walkthrough.
      }
    }
    try {
      const added = await js(
        `fetch('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, `
        + `body: JSON.stringify({ path: ${JSON.stringify(folder)} }) }).then(r => r.ok).catch(() => false)`,
      );
      const made = await js(
        `fetch('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, `
        + `body: JSON.stringify({ cwd: ${JSON.stringify(folder)} }) }).then(r => r.json()).then(d => d.id || '').catch(() => '')`,
      );
      // The sidebar reads its list when the page does something, so a conversation made behind the
      // page's back stays invisible until then: a new conversation is the refresh a person causes.
      await key("n", { modifiers: ["control"] });
      // The project is a folder row in the tree: a click opens it, and its conversation is the row under it.
      const folderRow = `${treeRows}.find(n => n.getAttribute('aria-level') === '1' && ${rowLabel("n")} === ${JSON.stringify(name)})`;
      const listed = await wait(`Boolean(${folderRow})`, 8000);
      await js(`(() => { const row = ${folderRow}; if (row && row.getAttribute('aria-expanded') !== 'true') row.click(); })()`);
      const nested = await wait(`${inFolder(name)}.length > 0`, 4000);
      const opened = await js(`(() => { const row = ${inFolder(name)}[0]; if (!row) return false; row.click(); return true; })()`);
      const asked = await wait(`document.querySelector('[data-testid=trust-dialog]')`, 6000);
      // The isolated folder is told apart by what the dialog says, not only by its mark.
      const quarantineShown = await js(
        `document.querySelector('[data-testid=trust-dialog]')?.dataset.quarantined === 'true'`,
      );
      const dialogTitle = await js(
        `(document.querySelector('[data-testid=trust-dialog] h2')?.textContent || '').trim()`,
      );
      const clicked = (await clickText("Trust this folder")) || (await clickText("信任此文件夹"));
      // The dialog closes once the folder is trusted; nothing else carries those words.
      const gone = await wait(`!document.querySelector('[data-testid=trust-dialog]')`, 6000);
      const lifted = !isolatedNow();
      // Diagnostics: a shell left in this folder would keep the step's own temporary directory locked.
      const dock = await js(
        `(() => { const el = document.querySelector('[data-testid=terminal-dock]'); `
        + `return { state: el?.dataset.state ?? 'none', xterm: document.querySelectorAll('[data-testid=terminal-dock] .xterm').length }; })()`,
      );
      return {
        ok: added && Boolean(made) && listed && nested && opened && asked && clicked && gone
          && (!isolated || (quarantineShown && lifted)),
        added, made: Boolean(made), listed, nested, opened, asked, clicked, gone, dock,
        isolated, quarantineShown, dialogTitle, lifted,
      };
    } finally {
      // The folder is the walkthrough's own; a lock Windows still holds must not fail the step, so it is
      // retried and reported rather than thrown.
      try {
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      } catch (failure) {
        console.error(`[tour] note projectTrust cleanup: ${failure.code || failure.message}`);
      }
    }
  });

  return steps;
}

module.exports = { runTour };
