import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

import { createOverlay, desktopBounds, rectToDip } from "../desktop/overlay.js";

/**
 * The overlay's geometry without a window: it spans every display, and a target rectangle given
 * in physical screen pixels is converted through Electron's own `screenToDipPoint`, then moved
 * into the overlay window's local coordinates.
 */

/** A display with its own scale factor, as Electron reports one: bounds in DIP, size in pixels. */
function display(bounds, scaleFactor) {
  return { bounds, size: { width: bounds.width * scaleFactor, height: bounds.height * scaleFactor }, scaleFactor };
}

/**
 * A screen whose conversion is the documented one and nothing more: a point is offset from the
 * chosen display's DIP origin and divided by that display's scale factor. Real mixed-DPI layouts
 * differ per OS; `rectToDip` deliberately delegates to Electron instead of re-modelling them, so
 * the fake only has to be self-consistent.
 */
function fakeScreen(displays, options = {}) {
  const screen = {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
  };
  if (options.noDipApi) return screen;
  screen.screenToDipPoint = (point) => {
    const chosen = displays.find((d) => {
      const dip = d.bounds;
      const physicalLeft = dip.x * d.scaleFactor;
      const physicalTop = dip.y * d.scaleFactor;
      return point.x >= physicalLeft && point.x < physicalLeft + dip.width * d.scaleFactor
        && point.y >= physicalTop && point.y < physicalTop + dip.height * d.scaleFactor;
    }) ?? displays[0];
    return {
      x: chosen.bounds.x + (point.x - chosen.bounds.x * chosen.scaleFactor) / chosen.scaleFactor,
      y: chosen.bounds.y + (point.y - chosen.bounds.y * chosen.scaleFactor) / chosen.scaleFactor,
    };
  };
  return screen;
}

test("overlay: the window spans every display, including the one to the left", () => {
  const single = fakeScreen([display({ x: 0, y: 0, width: 1920, height: 1080 }, 1)]);
  assert.deepEqual(desktopBounds(single), { x: 0, y: 0, width: 1920, height: 1080 });

  const two = fakeScreen([
    display({ x: 0, y: 0, width: 1280, height: 720 }, 1.5),
    display({ x: -1920, y: 200, width: 1920, height: 1080 }, 1),
  ]);
  // Left edge and vertical span: the second monitor hangs 200 DIP lower than the first.
  assert.deepEqual(desktopBounds(two), { x: -1920, y: 0, width: 3200, height: 1280 });

  // A screen without getAllDisplays falls back to the primary display alone.
  const bare = { getPrimaryDisplay: () => display({ x: 100, y: 50, width: 800, height: 600 }, 1) };
  assert.deepEqual(desktopBounds(bare), { x: 100, y: 50, width: 800, height: 600 });
});

test("overlay: a target on a scaled display is converted through Electron's own mapping", () => {
  const screen = fakeScreen([
    display({ x: 0, y: 0, width: 1280, height: 720 }, 1.5),
    display({ x: 1920, y: 0, width: 1920, height: 1080 }, 1),
  ]);
  // 900x600 physical pixels at 1.5x → 600x400 DIP from that display's origin.
  const first = rectToDip(screen, { x: 150, y: 300, w: 900, h: 600 });
  assert.ok(first);
  assert.deepEqual({
    x: Math.round(first.x), y: Math.round(first.y), w: Math.round(first.w), h: Math.round(first.h),
  }, { x: 100, y: 200, w: 600, h: 400 });

  // A window on the unscaled second display keeps its own pixels.
  const second = rectToDip(screen, { x: 2020, y: 120, w: 800, h: 600 });
  assert.deepEqual(second && {
    x: Math.round(second.x), y: Math.round(second.y), w: Math.round(second.w), h: Math.round(second.h),
  }, { x: 2020, y: 120, w: 800, h: 600 });

  assert.equal(rectToDip(screen, null), null);
  assert.equal(rectToDip(screen, { x: 0, y: 0, w: 0, h: 100 }), null);
});

test("overlay: without screenToDipPoint the primary display's ratio is used", () => {
  const only = display({ x: 0, y: 0, width: 1280, height: 720 }, 1.5);
  const screen = fakeScreen([only], { noDipApi: true });
  const box = rectToDip(screen, { x: 300, y: 150, w: 600, h: 300 });
  assert.ok(box);
  assert.deepEqual([Math.round(box.x), Math.round(box.y), Math.round(box.w), Math.round(box.h)], [200, 100, 400, 200]);
});

/** A BrowserWindow stand-in: records what the overlay sends and where it places itself. */
function fakeBrowserWindow() {
  const instances: Array<Record<string, unknown>> = [];
  class FakeWindow {
    options: Record<string, unknown>;
    sent: Array<Record<string, unknown>> = [];
    bounds: Record<string, number>;
    visible = false;
    destroyed = false;
    handlers: Record<string, () => void> = {};
    webContents: Record<string, unknown>;
    constructor(options: Record<string, unknown>) {
      this.options = options;
      this.bounds = { x: Number(options.x), y: Number(options.y), width: Number(options.width), height: Number(options.height) };
      this.webContents = {
        send: (_channel: string, payload: Record<string, unknown>) => { this.sent.push(payload); },
        once: (event: string, callback: () => void) => { if (event === "did-finish-load") setImmediate(callback); },
      };
      instances.push(this as unknown as Record<string, unknown>);
    }
    on(event: string, callback: () => void) { this.handlers[event] = callback; }
    loadFile() { return Promise.resolve(); }
    setAlwaysOnTop() {}
    setIgnoreMouseEvents() {}
    setContentProtection(on: boolean) { (this.options as Record<string, unknown>).contentProtection = on; }
    setVisibleOnAllWorkspaces() {}
    setBounds(bounds: Record<string, number>) { this.bounds = bounds; }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    close() { this.destroyed = true; }
  }
  return { FakeWindow, instances };
}

test("overlay handle: a window on the left monitor maps to its own coordinates and the HUD stays on the primary", async () => {
  const displays = [
    display({ x: 0, y: 0, width: 1920, height: 1080 }, 1),
    display({ x: -1920, y: 0, width: 1920, height: 1080 }, 1),
  ];
  const screen = fakeScreen(displays);
  const { FakeWindow, instances } = fakeBrowserWindow();
  const overlay = createOverlay({ BrowserWindow: FakeWindow, screen, platform: "win32" });
  try {
    // Target on the left monitor: its border is 100px from that monitor's left edge.
    await overlay.handle({
      kind: "start", screenW: 3840, screenH: 1080, outW: 1920, outH: 1080, actionsCount: 1,
      target: { x: -1920 + 100, y: 50, w: 800, h: 600 },
    });
    const win = instances[0] as unknown as { bounds: Record<string, number>; sent: Array<Record<string, unknown>> };
    assert.deepEqual(win.bounds, { x: -1920, y: 0, width: 3840, height: 1080 });
    const start = win.sent.at(-1)!;
    assert.deepEqual(start.target, { x: 100, y: 50, w: 800, h: 600 });
    assert.equal(start.hudX, 2880, "primary centre 960 minus the union origin -1920");

    await overlay.handle({
      kind: "action", action: { kind: "click", x: 480, y: 50 },
      screenW: 3840, screenH: 1080, outW: 1920, outH: 1080,
    });
    const action = win.sent.at(-1)!;
    assert.deepEqual(action.action, { kind: "click", x: 2880, y: 50 }, "480 screenshot pixels = 960 physical = 2880 from the union origin");

    await overlay.handle({ kind: "paused", reason: "approval" });
    assert.equal(win.sent.at(-1)!.hudX, 2880, "paused events also carry the HUD offset");
  } finally {
    overlay.close();
  }
});

test("overlay page: a new batch cancels the previous turn's hide timers and end hides only the border", () => {
  const html = fs.readFileSync(path.join(process.cwd(), "desktop", "overlay.html"), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const script = scripts.at(-1)![1]!;
  const makeElement = () => {
    const classes = new Set<string>();
    return {
      classList: {
        add: (...names: string[]) => names.forEach((name) => classes.add(name)),
        remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
        contains: (name: string) => classes.has(name),
      },
      style: { left: "" } as Record<string, string>,
      textContent: "",
      appendChild() {},
      remove() {},
    };
  };
  const elements: Record<string, ReturnType<typeof makeElement>> = {
    hud: makeElement(), label: makeElement(), tag: makeElement(), hint: makeElement(), stage: makeElement(), frame: makeElement(),
  };
  let listener: ((event: Record<string, unknown>) => void) | null = null;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 1;
  const context = {
    document: {
      getElementById: (id: string) => elements[id] ?? null,
      createElement: () => makeElement(),
      createElementNS: () => ({ setAttribute() {} }),
      body: { appendChild() {} },
    },
    window: { nexonOverlay: { onEvent: (fn: (event: Record<string, unknown>) => void) => { listener = fn; } } },
    navigator: { language: "zh-CN" },
    setTimeout: (fn: () => void, ms: number) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    console,
  };
  vm.runInNewContext(script, context);
  assert.ok(listener, "the page registered its event listener");
  const send = (event: Record<string, unknown>) => listener!(event);

  send({ kind: "start", target: { x: 0, y: 0, w: 100, h: 80 }, hudX: 500 });
  assert.equal(elements.frame.classList.contains("visible"), true);
  assert.equal(elements.hud.style.left, "500px");

  send({ kind: "session_end" });
  assert.ok(timers.size >= 2, "session_end schedules HUD and border hiding");
  send({ kind: "start", target: { x: 10, y: 10, w: 100, h: 80 }, hudX: 500 });
  assert.deepEqual([...timers.values()].filter((timer) => timer.ms === 450), [], "a new batch cancelled the old hide timers");
  assert.equal(elements.frame.classList.contains("visible"), true);

  send({ kind: "end" });
  assert.equal(elements.frame.classList.contains("visible"), false, "between batches the border is gone");
  assert.equal(elements.hud.classList.contains("visible"), true, "the HUD stays while the model thinks");

  send({ kind: "start", target: { x: 20, y: 20, w: 100, h: 80 }, hudX: 500 });
  send({ kind: "takeover" });
  send({ kind: "start", target: { x: 30, y: 30, w: 100, h: 80 }, hudX: 500 });
  assert.deepEqual([...timers.values()].filter((timer) => timer.ms === 1400), [], "a new batch cancelled a takeover hide timer");
  assert.equal(elements.frame.classList.contains("visible"), true);
});
