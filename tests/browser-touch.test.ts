import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const touch = require("../desktop/browser-touch.js") as {
  swipe: (contents: unknown, direction: string, options?: { stepMs?: number }) => Promise<{
    ok: boolean;
    mode?: string;
    note?: string;
    uncertain?: boolean;
  }>;
  swipePath: (width: number, height: number, direction: string) => {
    ok: boolean;
    direction?: string;
    startX?: number;
    startY?: number;
    endX?: number;
    endY?: number;
    note?: string;
  };
  syntheticSwipeScript: (path: { startX: number; startY: number; endX: number; endY: number }) => string;
};

interface FakeContents {
  contents: Record<string, unknown>;
  commands: Array<{ type: string; points: unknown[] }>;
  executed: Array<{ script: string; userGesture: boolean }>;
  attached: number;
  detached: number;
  attachCalls: number;
}

function fakeContents(options: {
  attached?: boolean;
  attachFails?: boolean;
  failOn?: string;
  url?: () => string;
  destroyed?: () => boolean;
  size?: { w: number; h: number };
} = {}): FakeContents {
  const state: FakeContents = {
    contents: {},
    commands: [],
    executed: [],
    attached: 0,
    detached: 0,
    attachCalls: 0,
  };
  const debuggerApi = {
    isAttached: () => options.attached === true,
    attach: () => {
      state.attachCalls += 1;
      if (options.attachFails) throw new Error("already attached");
    },
    detach: () => { state.detached += 1; },
    sendCommand: async (method: string, params: { type?: string; touchPoints?: unknown[] }) => {
      if (method !== "Input.dispatchTouchEvent") throw new Error("unexpected method");
      const type = String(params.type);
      state.commands.push({ type, points: params.touchPoints ?? [] });
      if (options.failOn === type) throw new Error("cdp failed");
    },
  };
  state.contents = {
    isDestroyed: options.destroyed ?? (() => false),
    getURL: options.url ?? (() => "https://example.com/reader"),
    debugger: debuggerApi,
    executeJavaScript: async (script: string, userGesture: boolean) => {
      state.executed.push({ script, userGesture });
      if (script.includes("window.innerWidth")) return options.size ?? { w: 390, h: 844 };
      return { ok: true, mode: "touch" };
    },
  };
  return state;
}

test("browser touch: swipe paths stay inside the viewport and refuse tiny pages", () => {
  const left = touch.swipePath(390, 844, "left");
  assert.equal(left.ok, true);
  assert.equal(left.direction, "left");
  assert.ok(left.startX! > left.endX!);
  assert.ok(left.startX! < 390 && left.endX! > 0);
  assert.equal(left.startY, left.endY);

  const right = touch.swipePath(390, 844, "right");
  assert.ok(right.startX! < right.endX!);
  const up = touch.swipePath(390, 844, "up");
  assert.ok(up.startY! > up.endY!);
  assert.equal(up.startX, up.endX);
  const down = touch.swipePath(390, 844, "down");
  assert.ok(down.startY! < down.endY!);

  for (const [w, h] of [[0, 0], [20, 600], [390, 10], [NaN, 600], [Infinity, 600]]) {
    const refused = touch.swipePath(w, h, "left");
    assert.equal(refused.ok, false, `${w}x${h}`);
    assert.match(String(refused.note), /no visible area/);
  }
});

test("browser touch: CDP sends one full touch sequence and detaches only its own connection", async () => {
  const state = fakeContents();
  const answer = await touch.swipe(state.contents, "up", { stepMs: 0 });
  assert.equal(answer.ok, true, answer.note);
  assert.equal(answer.mode, "cdp");
  assert.match(String(answer.note), /page change not confirmed/);
  assert.deepEqual(state.commands.map((row) => row.type), ["touchStart", "touchMove", "touchMove", "touchMove", "touchMove", "touchMove", "touchMove", "touchMove", "touchMove", "touchMove", "touchMove", "touchMove", "touchMove", "touchEnd"]);
  const first = state.commands[0].points[0] as { x: number; y: number; id: number };
  const lastMove = state.commands[12].points[0] as { x: number; y: number; id: number };
  assert.equal(first.id, 1);
  assert.ok(lastMove.y < first.y, "an up swipe moves the point up");
  assert.equal(state.attachCalls, 1);
  assert.equal(state.detached, 1);
  assert.equal(state.executed.some((row) => row.script.includes("TouchEvent")), false, "a CDP gesture does not also send synthetic events");
  assert.equal(state.executed.every((row) => row.userGesture === false), true, "measurement never claims a user gesture");
});

test("browser touch: an existing debugger or failed attach falls back to synthetic events without detaching", async () => {
  for (const options of [{ attached: true }, { attachFails: true }]) {
    const state = fakeContents(options);
    const answer = await touch.swipe(state.contents, "left", { stepMs: 0 });
    assert.equal(answer.ok, true, answer.note);
    assert.equal(answer.mode, "synthetic-touch");
    assert.equal(state.commands.length, 0, "no CDP input when the connection is not ours");
    assert.equal(state.detached, 0, "a connection the helper did not attach is never detached");
    assert.equal(state.executed.filter((row) => row.script.includes("TouchEvent")).length, 1);
  }
});

test("browser touch: a failed touchStart may fall back, a gesture that already started is cancelled and never replayed", async () => {
  const startFailed = fakeContents({ failOn: "touchStart" });
  const started = await touch.swipe(startFailed.contents, "left", { stepMs: 0 });
  assert.equal(started.ok, true, started.note);
  assert.equal(started.mode, "synthetic-touch");
  assert.equal(startFailed.executed.some((row) => row.script.includes("TouchEvent")), true, "safe fallback when no touch was sent");
  assert.equal(startFailed.detached, 1);

  const moveFailed = fakeContents({ failOn: "touchMove" });
  const partial = await touch.swipe(moveFailed.contents, "left", { stepMs: 0 });
  assert.equal(partial.ok, false);
  assert.equal(partial.uncertain, true);
  assert.match(String(partial.note), /interrupted after it started/);
  assert.equal(moveFailed.commands.at(-1)?.type, "touchCancel", "the partially sent touch is cancelled");
  assert.equal(moveFailed.executed.some((row) => row.script.includes("TouchEvent")), false, "a started gesture is not replayed in the page");
  assert.equal(moveFailed.detached, 1);
});

test("browser touch: a page change mid-gesture cancels the touch and reports an uncertain result", async () => {
  let stateRef: FakeContents | null = null;
  const state = fakeContents({
    // The gesture starts on the reader and the page changes once the touch is already down.
    url: () => (stateRef && stateRef.commands.length > 0 ? "https://example.com/next" : "https://example.com/reader"),
  });
  stateRef = state;
  const answer = await touch.swipe(state.contents, "left", { stepMs: 0 });
  assert.equal(answer.ok, false);
  assert.equal(answer.uncertain, true);
  assert.match(String(answer.note), /page changed while the touch gesture was in progress/);
  assert.equal(state.commands.some((row) => row.type === "touchCancel"), true);
  assert.equal(state.commands.some((row) => row.type === "touchEnd"), false);
  assert.equal(state.executed.some((row) => row.script.includes("TouchEvent")), false);
});

test("browser touch: a destroyed page or tiny viewport refuses before attaching", async () => {
  const tiny = fakeContents({ size: { w: 20, h: 20 } });
  const refusedTiny = await touch.swipe(tiny.contents, "left", { stepMs: 0 });
  assert.equal(refusedTiny.ok, false);
  assert.equal(tiny.attachCalls, 0);

  const destroyed = fakeContents({ destroyed: () => true });
  const refusedDestroyed = await touch.swipe(destroyed.contents, "left", { stepMs: 0 });
  assert.equal(refusedDestroyed.ok, false);
  assert.equal(destroyed.attachCalls, 0);
});

test("browser touch: two swipes on one page never interleave", async () => {
  const events: string[] = [];
  let releaseFirst: (() => void) | null = null;
  const state = fakeContents();
  const debuggerApi = (state.contents as { debugger: { sendCommand: (method: string, params: { type?: string }) => Promise<void> } }).debugger;
  debuggerApi.sendCommand = async (method: string, params: { type?: string }) => {
    events.push(`first:${params.type}`);
    const type = String(params.type);
    if (type === "touchStart" && releaseFirst === null) {
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
    }
  };
  const first = touch.swipe(state.contents, "left", { stepMs: 0 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(events[0], "first:touchStart");
  const second = touch.swipe(state.contents, "right", { stepMs: 0 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(events.length, 1, "the second swipe waits for the first");
  assert.ok(releaseFirst);
  (releaseFirst as () => void)();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(events[0], "first:touchStart", "the first gesture starts before the second is allowed to run");
});

test("browser touch: a queued swipe is dropped when the page changes before it runs", async () => {
  const events: string[] = [];
  let releaseFirst: (() => void) | null = null;
  let currentUrl = "https://example.com/reader";
  const state = fakeContents();
  const debuggerApi = (state.contents as { debugger: { sendCommand: (method: string, params: { type?: string }) => Promise<void> } }).debugger;
  debuggerApi.sendCommand = async (method: string, params: { type?: string }) => {
    events.push(String(params.type));
    const type = String(params.type);
    if (type === "touchStart" && releaseFirst === null) {
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
    }
  };
  const contents = {
    ...state.contents,
    getURL: () => currentUrl,
  };
  const first = touch.swipe(contents, "left", { stepMs: 0 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(events, ["touchStart"]);
  const queued = touch.swipe(contents, "left", { stepMs: 0 });
  currentUrl = "https://example.com/other";
  (releaseFirst as (() => void))();
  const [firstAnswer, queuedAnswer] = await Promise.all([first, queued]);
  assert.equal(firstAnswer.ok, false, "the running gesture notices the page changed");
  assert.equal(firstAnswer.uncertain, true);
  assert.equal(queuedAnswer.ok, false);
  assert.match(String(queuedAnswer.note), /page changed before the swipe started/);
  assert.equal(events.filter((type) => type === "touchStart").length, 1, "the queued gesture never starts on the new page");
});

test("browser touch: the page-side fallback script sends one touch sequence and reports pointer fallback", async () => {
  const runScript = (globals: Record<string, unknown>) =>
    vm.runInNewContext(touch.syntheticSwipeScript({ startX: 300, startY: 400, endX: 60, endY: 400 }), {
      window: { scrollX: 0, scrollY: 0 },
      document: { elementFromPoint: () => target },
      Date,
      Number,
      Math,
      Promise,
      setInterval: (callback: () => void) => {
        for (let step = 0; step < 12; step += 1) callback();
        return 1;
      },
      clearInterval: () => {},
      ...globals,
    });
  const dispatched: string[] = [];
  const target = { dispatchEvent: (event: { type: string }) => { dispatched.push(event.type); return true; } };

  class FakeTouch {
    constructor(readonly init: Record<string, unknown>) {}
  }
  class FakeTouchEvent {
    constructor(readonly type: string, readonly init: Record<string, unknown>) {}
  }
  const touchResult = await runScript({ Touch: FakeTouch, TouchEvent: FakeTouchEvent });
  assert.equal(touchResult.ok, true);
  assert.equal(touchResult.mode, "touch");
  assert.equal(dispatched.filter((type) => type === "touchstart").length, 1);
  assert.equal(dispatched.filter((type) => type === "touchmove").length, 12);
  assert.equal(dispatched.filter((type) => type === "touchend").length, 1);

  dispatched.length = 0;
  class FakePointerEvent {
    constructor(readonly type: string, readonly init: Record<string, unknown>) {}
  }
  const pointerResult = await runScript({ PointerEvent: FakePointerEvent });
  assert.equal(pointerResult.ok, true);
  assert.equal(pointerResult.mode, "pointer");
  assert.equal(dispatched.filter((type) => type === "pointerdown").length, 1);
  assert.equal(dispatched.filter((type) => type === "pointermove").length, 12);
  assert.equal(dispatched.filter((type) => type === "pointerup").length, 1);

  const none = await runScript({});
  assert.equal(none.ok, false);
  assert.match(String(none.note), /does not support touch gestures/);
});

function extensionTouchHarness() {
  const source = fs.readFileSync(path.join(process.cwd(), "desktop", "extension", "touch.js"), "utf8");
  const events: Array<{ type: string; target?: unknown }> = [];
  let timerCallback: (() => void) | null = null;
  let timerCleared = false;
  const body = { tagName: "BODY", parentElement: null, getAttribute: () => null };
  const root = {
    tagName: "HTML",
    parentElement: body,
    scrollHeight: 2400,
    clientHeight: 800,
    scrollTop: 0,
    scrollLeft: 0,
    dispatchEvent: (event: { type: string }) => { events.push({ type: event.type }); return true; },
    getAttribute: () => null,
  };
  const inner = {
    tagName: "DIV",
    parentElement: root,
    scrollHeight: 2000,
    clientHeight: 500,
    scrollTop: 0,
    scrollLeft: 0,
    style: { overflowY: "auto" },
    dispatchEvent: (event: { type: string }) => { events.push({ type: event.type, target: inner }); return true; },
    scrollBy: (_x: number, y: number) => {
      inner.scrollTop = Math.max(0, Math.min(inner.scrollHeight - inner.clientHeight, inner.scrollTop + y));
    },
    getAttribute: () => null,
  };
  const window = {
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    scrollBy: (_x: number, y: number) => {
      window.scrollY = Math.max(0, Math.min(root.scrollHeight - window.innerHeight, window.scrollY + y));
    },
    scrollTo: (_x: number, y: number) => {
      window.scrollY = Math.max(0, Math.min(root.scrollHeight - window.innerHeight, y));
    },
  };
  const document = {
    body,
    documentElement: root,
    scrollingElement: root,
    activeElement: inner,
    elementFromPoint: () => inner,
    getSelection: () => null,
  };
  class FakeKeyboardEvent {
    constructor(readonly type: string, readonly init: Record<string, unknown>) {}
  }
  const dispatchedTo: string[] = [];
  inner.dispatchEvent = (event: { type: string }) => {
    events.push({ type: event.type, target: inner });
    dispatchedTo.push(event.type);
    return true;
  };
  root.dispatchEvent = (event: { type: string }) => {
    events.push({ type: event.type, target: root });
    return true;
  };
  const touchCtor: unknown = class {
    constructor(readonly init: Record<string, unknown>) {}
  };
  const touchEventCtor: unknown = class {
    constructor(readonly type: string, readonly init: Record<string, unknown>) {}
  };
  const pointerCtor: unknown = class {
    constructor(readonly type: string, readonly init: Record<string, unknown>) {}
  };
  const sandbox = {
    window,
    document,
    getComputedStyle: (node: { style?: { overflowY?: string } }) => ({ overflowY: node.style?.overflowY ?? "visible" }),
    KeyboardEvent: FakeKeyboardEvent,
    Touch: touchCtor,
    TouchEvent: touchEventCtor,
    PointerEvent: pointerCtor,
    setInterval: (callback: () => void) => {
      timerCallback = callback;
      timerCleared = false;
      return 1;
    },
    clearInterval: () => { timerCleared = true; },
    Date,
    Number,
    Math,
    Promise,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context);
  return {
    api: (context as { NexonTouch: { pressPage: (key: string) => { ok: boolean }; swipePage: (direction: string) => Promise<{ ok: boolean; mode?: string; note?: string }> } }).NexonTouch,
    sandbox,
    window,
    root,
    inner,
    events,
    dispatchedTo,
    tick: (times: number) => { for (let i = 0; i < times; i += 1) timerCallback?.(); },
    timerCleared: () => timerCleared,
    setTouch: (value: unknown, eventValue: unknown) => { sandbox.Touch = value; sandbox.TouchEvent = eventValue; },
    setPointer: (value: unknown) => { sandbox.PointerEvent = value; },
  };
}

test("extension touch: swipePage sends one touch sequence and finishes even after the last move", async () => {
  const harness = extensionTouchHarness();
  const pending = harness.api.swipePage("left");
  await Promise.resolve();
  harness.tick(12);
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.mode, "touch");
  assert.equal(harness.events.filter((row) => row.type === "touchstart").length, 1);
  assert.equal(harness.events.filter((row) => row.type === "touchmove").length, 12);
  assert.equal(harness.events.filter((row) => row.type === "touchend").length, 1);
  assert.equal(harness.timerCleared(), true);
});

test("extension touch: swipePage falls back to pointer events without Touch constructors and fails when neither exists", async () => {
  const pointerHarness = extensionTouchHarness();
  pointerHarness.setTouch(undefined, undefined);
  const pending = pointerHarness.api.swipePage("right");
  await Promise.resolve();
  pointerHarness.tick(12);
  const pointerResult = await pending;
  assert.equal(pointerResult.ok, true);
  assert.equal(pointerResult.mode, "pointer");
  assert.equal(pointerHarness.events.filter((row) => row.type === "pointerdown").length, 1);
  assert.equal(pointerHarness.events.filter((row) => row.type === "pointermove").length, 12);
  assert.equal(pointerHarness.events.filter((row) => row.type === "pointerup").length, 1);

  const noneHarness = extensionTouchHarness();
  noneHarness.setTouch(undefined, undefined);
  noneHarness.setPointer(undefined);
  const refused = await noneHarness.api.swipePage("left");
  assert.equal(refused.ok, false);
  assert.match(String(refused.note), /does not support touch gestures/);

  const tiny = extensionTouchHarness();
  tiny.window.innerWidth = 20;
  const tinyResult = await tiny.api.swipePage("left");
  assert.equal(tinyResult.ok, false);
  assert.match(String(tinyResult.note), /no visible area/);
});

test("extension touch: PageDown scrolls only the nearest container that can move", () => {
  const harness = extensionTouchHarness();
  const result = harness.api.pressPage("PageDown");
  assert.equal(result.ok, true);
  assert.equal(harness.inner.scrollTop, 450, "the inner reader moves by its own visible height");
  assert.equal(harness.window.scrollY, 0, "the outer page does not move while the inner one can");

  // Inner reader reaches its end after four steps; the next PageDown moves the outer page instead.
  harness.api.pressPage("PageDown");
  harness.api.pressPage("PageDown");
  harness.api.pressPage("PageDown");
  assert.equal(harness.inner.scrollTop, harness.inner.scrollHeight - harness.inner.clientHeight);
  assert.equal(harness.window.scrollY, 0, "the outer page still has not moved");
  harness.api.pressPage("PageDown");
  assert.ok(harness.window.scrollY > 700, "once the inner reader is at its end the outer page moves");
  const outerBefore = harness.window.scrollY;
  const innerBefore = harness.inner.scrollTop;
  harness.api.pressPage("PageUp");
  assert.equal(harness.window.scrollY, outerBefore, "PageUp moves the inner reader first, not the outer page");
  assert.ok(harness.inner.scrollTop < innerBefore, "the inner reader scrolls up");
});

test("extension touch: arrow keys scroll a fixed 60px step and smooth scrolling does not move two containers", () => {
  const harness = extensionTouchHarness();
  harness.api.pressPage("ArrowDown");
  assert.equal(harness.inner.scrollTop, 60, "ArrowDown keeps its 60px step");
  harness.api.pressPage("ArrowUp");
  assert.equal(harness.inner.scrollTop, 0, "ArrowUp returns by the same 60px step");

  // A smooth-scrolling inner container may not update scrollTop synchronously; the outer page
  // must still stay put and the inner container is the one the key targets.
  const smooth = extensionTouchHarness();
  const calls: Array<{ target: string; value: unknown }> = [];
  smooth.inner.scrollTo = (...args: unknown[]) => {
    calls.push({ target: "inner", value: args[1] ?? args[0] });
  };
  smooth.window.scrollTo = (...args: unknown[]) => {
    calls.push({ target: "outer", value: args[1] ?? args[0] });
  };
  smooth.api.pressPage("PageDown");
  assert.equal(calls.length, 1, "only one container is told to scroll");
  assert.equal(calls[0].target, "inner");
  assert.equal(calls[0].value, 450);
  assert.equal(smooth.window.scrollY, 0, "the outer page stays still");
});

test("extension touch: a cancelled keydown and a non-scroll key leave the page alone", () => {
  const harness = extensionTouchHarness();
  harness.inner.dispatchEvent = (event: { type: string }) => {
    harness.events.push({ type: event.type });
    return event.type !== "keydown";
  };
  harness.api.pressPage("PageDown");
  assert.equal(harness.inner.scrollTop, 0);
  assert.equal(harness.window.scrollY, 0);
  assert.equal(harness.api.pressPage("Escape").ok, true);
  assert.equal(harness.inner.scrollTop, 0);
});

test("extension touch: a cancelled Enter does not submit the form or click the button a second time", () => {
  // The page handled the Enter itself and cancelled keydown: the synthetic path must not submit.
  const events: string[] = [];
  const form = {
    requestSubmit: () => { events.push("submit"); },
    submit: () => { events.push("submit"); },
  };
  const input = {
    tagName: "INPUT",
    form,
    getAttribute: () => null,
    dispatchEvent: (event: { type: string }) => {
      events.push(event.type);
      return event.type !== "keydown";
    },
  };
  const button = {
    tagName: "BUTTON",
    getAttribute: () => null,
    click: () => { events.push("click"); },
    dispatchEvent: (event: { type: string }) => {
      events.push(event.type);
      return event.type !== "keydown";
    },
  };
  const source = fs.readFileSync(path.join(process.cwd(), "desktop", "extension", "touch.js"), "utf8");
  const run = (target: unknown) => {
    const sandbox = {
      window: { innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0, scrollTo: () => {} },
      document: { body: { tagName: "BODY" }, documentElement: { scrollHeight: 600, clientHeight: 600 }, scrollingElement: null, activeElement: target, getSelection: () => null },
      getComputedStyle: () => ({ overflowY: "visible" }),
      KeyboardEvent: class { constructor(readonly type: string, readonly init: unknown) {} },
      Date, Number, Math, Promise, setInterval, clearInterval,
    };
    const context = vm.createContext(sandbox);
    vm.runInContext(source, context);
    return (context as { NexonTouch: { pressPage: (key: string) => { ok: boolean } } }).NexonTouch;
  };
  events.length = 0;
  run(input).pressPage("Enter");
  assert.ok(!events.includes("submit"), `a cancelled Enter must not submit the form (${events.join(" ")})`);
  events.length = 0;
  run(button).pressPage("Enter");
  assert.ok(!events.includes("click"), `a cancelled Enter must not click the button (${events.join(" ")})`);
});
