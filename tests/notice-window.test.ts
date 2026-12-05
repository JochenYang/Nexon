import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createNotices } = require("../desktop/notice.js") as {
  createNotices: (deps: {
    BrowserWindow: new (options: Record<string, unknown>) => FakeWindow;
    screen: {
      getCursorScreenPoint: () => { x: number; y: number };
      getDisplayNearestPoint: () => { workArea: { x: number; y: number; width: number; height: number } };
    };
    platform?: string;
    onOpen?: (id: string) => void;
    setInterval?: (callback: () => void, ms: number) => { unref?: () => void };
    clearInterval?: (handle: unknown) => void;
  }) => {
    show: (note: Record<string, unknown>) => Promise<void>;
    resized: (sender: unknown, value: unknown) => void;
    bounds: (sender: unknown, rects: unknown) => void;
    clicked: (sender: unknown, id: unknown) => void;
    clear: () => void;
    window: FakeWindow | null;
  };
};

/** A BrowserWindow stand-in that records what the notice window was told. */
class FakeWindow {
  ignore: boolean | null = null;
  visible = false;
  hidden = false;
  /** Where `place()` puts it on a 1920×1040 work area: 1920 − 384 − 6, and 6 from the top. */
  box = { x: 0, y: 0, width: 384, height: 320 };
  sent: Array<{ channel: string; payload: unknown }> = [];
  readonly webContents = {
    send: (channel: string, payload: unknown) => { this.sent.push({ channel, payload }); },
    once: (_event: string, resolve: () => void) => resolve(),
  };
  constructor(_options: Record<string, unknown>) {}
  isDestroyed() { return false; }
  isVisible() { return this.visible; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; this.hidden = true; }
  setBounds(next: typeof this.box) { this.box = next; }
  getBounds() { return this.box; }
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setIgnoreMouseEvents(ignore: boolean) { this.ignore = ignore; }
  on() {}
  loadFile() {}
}

/** A card as the page reports it: 20 px from the window's left edge, 8 px from its top, 344×64. */
const CARD = { x: 20, y: 8, width: 344, height: 64 };
/** The same card on screen, once the window sits in the work area's top right corner. */
const ON_CARD = { x: 1530 + 20 + 100, y: 6 + 8 + 20 };
const OFF_CARD = { x: 1530 + 20 + 100, y: 6 + 200 };

function harness(
  cursor: { x: number; y: number },
  timers: { setInterval?: (callback: () => void, ms: number) => { unref?: () => void }; clearInterval?: (handle: unknown) => void } = {},
) {
  const opened: string[] = [];
  const notices = createNotices({
    BrowserWindow: FakeWindow,
    screen: {
      getCursorScreenPoint: () => cursor,
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    },
    platform: "win32",
    onOpen: (id) => opened.push(id),
    ...timers,
  });
  return { notices, opened };
}

test("notice window: a click lands on a card, and passes through anywhere else", async () => {
  const cursor = { ...OFF_CARD };
  const { notices, opened } = harness(cursor);
  await notices.show({ title: "New conversation", body: "Reply is ready", id: "s1", ok: true });
  const win = notices.window!;
  assert.ok(win, "the notice window exists");

  // The page says it has a card: the window shows, and from then on the pointer is compared with the cards.
  notices.resized(win.webContents, 1);
  assert.equal(win.visible, true, "the window shows once it has a card");
  assert.equal(win.ignore, true, "with the pointer away from every card the window is click-through");

  // The page reports where the card is, and the pointer moves onto it: the click now lands here.
  notices.bounds(win.webContents, [CARD]);
  cursor.x = ON_CARD.x; cursor.y = ON_CARD.y;
  notices.bounds(win.webContents, [CARD]);
  assert.equal(win.ignore, false, "a pointer over the card makes the window take the click");

  // The pointer leaves the card again.
  cursor.x = OFF_CARD.x; cursor.y = OFF_CARD.y;
  notices.bounds(win.webContents, [CARD]);
  assert.equal(win.ignore, true, "a pointer away from every card is click-through again");

  // A card click reaches the app; a message from another sender is refused.
  notices.clicked(win.webContents, "s1");
  assert.deepEqual(opened, ["s1"]);
  notices.clicked({}, "s2");
  assert.deepEqual(opened, ["s1"], "only the notice window's own page may open a session");

  // Nothing left to show: the window hides.
  notices.resized(win.webContents, 0);
  assert.equal(win.hidden, true, "an empty stack hides the window");
});

test("notice window: rectangles that are not cards are ignored", async () => {
  const cursor = { ...ON_CARD };
  const { notices } = harness(cursor);
  await notices.show({ title: "t", body: "b", id: "s1" });
  const win = notices.window!;
  notices.resized(win.webContents, 1);
  notices.bounds(win.webContents, [null, { x: 20, y: 8, width: 0, height: 64 }, "nope", CARD]);
  assert.equal(win.ignore, false, "the one real card still counts");
  notices.bounds(win.webContents, "not a list");
  assert.equal(win.ignore, true, "a malformed report leaves no card to click");
  notices.resized(win.webContents, 0);
});

test("notice window: the 100ms watch alone moves the click target", async () => {
  const cursor = { ...OFF_CARD };
  let tick: (() => void) | null = null;
  const { notices } = harness(cursor, {
    setInterval: (callback) => { tick = callback; return { unref() {} }; },
    clearInterval: () => { tick = null; },
  });
  await notices.show({ title: "t", body: "b", id: "s1" });
  const win = notices.window!;
  notices.resized(win.webContents, 1);
  // The page reported its card once; from here on only the pointer moves.
  notices.bounds(win.webContents, [CARD]);
  assert.equal(win.ignore, true, "the pointer starts away from the card");

  // No further `bounds()` call: the pointer moved, and only the watch runs.
  cursor.x = ON_CARD.x;
  cursor.y = ON_CARD.y;
  assert.equal(win.ignore, true, "nothing changes before the watch fires");
  assert.equal(typeof tick, "function");
  (tick as () => void)();
  assert.equal(win.ignore, false, "the watch takes the click when the pointer is over a card");

  cursor.x = OFF_CARD.x;
  cursor.y = OFF_CARD.y;
  (tick as () => void)();
  assert.equal(win.ignore, true, "and gives it back when the pointer leaves");
  notices.resized(win.webContents, 0);
});

test("notice window: only a session-id-shaped click is forwarded", async () => {
  const { notices, opened } = harness({ ...ON_CARD });
  await notices.show({ title: "t", body: "b", id: "s1" });
  const win = notices.window!;
  for (const id of ["../../etc/passwd", "a/b", "a".repeat(200), "", "has space"]) {
    notices.clicked(win.webContents, id);
  }
  assert.deepEqual(opened, [], "malformed ids are not forwarded");
  notices.clicked(win.webContents, "abc-123_x.y");
  assert.deepEqual(opened, ["abc-123_x.y"]);
  notices.resized(win.webContents, 0);
});
