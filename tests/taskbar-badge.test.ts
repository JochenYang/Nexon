import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

import {
  attentionCounts,
  createOverviewGate,
  emptyLedger,
  forget,
  markFinished,
  overviewRows,
  settleLedger,
  type AttentionRow,
} from "../desktop/renderer/src/lib/taskbar-badge.js";

const require = createRequire(import.meta.url);
const badge = require("../desktop/taskbar-badge.js");

const pixel = (buffer: Buffer, size: number, x: number, y: number) =>
  Array.from(buffer.subarray((y * size + x) * 4, (y * size + x) * 4 + 4));

test("the dot is drawn the size the taskbar shows it: small, in the middle of a 16-point overlay", () => {
  assert.deepEqual(badge.dotGeometry(1, "windows-11"), { size: 16, cx: 8, cy: 8, radius: 3.5 });
  assert.deepEqual(badge.dotGeometry(2, "windows-11"), { size: 32, cx: 16, cy: 16, radius: 7 });
  // The older taskbar anchors the overlay inside the button's own icon, towards its bottom right.
  assert.deepEqual(badge.dotGeometry(1, "windows-10"), { size: 16, cx: 11.25, cy: 11.25, radius: 3.5 });
  assert.equal(badge.overlayLayout("10.0.22631.4037"), "windows-11");
  assert.equal(badge.overlayLayout("10.0.19045.5007"), "windows-10");
  assert.equal(badge.overlayLayout(""), "windows-10", "an unknown release gets the older layout");
});

test("a drawn dot is its own colour, with a smooth edge and nothing else in the overlay", () => {
  const size = badge.OVERLAY_POINTS;
  assert.equal(size, 16);
  const drawn = badge.renderStatusDot(1, "done", "windows-11")!;
  assert.equal(drawn.length, size * size * 4);
  // --pen-green is #0b8f47: the middle of the dot is its colour, byte order B, G, R.
  assert.deepEqual(pixel(drawn, size, 8, 8), [0x47, 0x8f, 0x0b, 255]);
  // Three points out from the centre a pixel is only partly covered: the same colour, thinner.
  for (const [x, y] of [[4, 8], [11, 8], [8, 4], [8, 11]] as const) {
    const edge = pixel(drawn, size, x, y);
    const alpha = edge[3]!;
    assert.ok(alpha > 0 && alpha < 255, `${x},${y} alpha ${alpha}`);
    assert.ok(Math.abs(edge[0]! - Math.round(0x47 * alpha / 255)) <= 1, `${x},${y} blue thins with the coverage`);
    assert.ok(Math.abs(edge[1]! - Math.round(0x8f * alpha / 255)) <= 1, `${x},${y} green thins with the coverage`);
  }
  // Outside the dot the overlay is see-through.
  for (const [x, y] of [[0, 0], [3, 8], [12, 8], [8, 3], [8, 12], [15, 15]] as const) {
    assert.deepEqual(pixel(drawn, size, x, y), [0, 0, 0, 0], `${x},${y}`);
  }
  // The other two states are their own colours in the same place.
  assert.deepEqual(pixel(badge.renderStatusDot(1, "waiting")!, size, 8, 8), [0x0a, 0x56, 0xd4, 255]);
  assert.deepEqual(pixel(badge.renderStatusDot(1, "error")!, size, 8, 8), [0x6d, 0x33, 0xe6, 255]);
  // A display of twice the density gets the same dot at twice the size.
  const big = badge.renderStatusDot(2, "done")!;
  assert.equal(big.length, 32 * 32 * 4);
  assert.deepEqual(pixel(big, 32, 16, 16), [0x47, 0x8f, 0x0b, 255]);
  assert.deepEqual(pixel(big, 32, 0, 0), [0, 0, 0, 0]);
  // On the older taskbar the dot sits towards the bottom right instead.
  const older = badge.renderStatusDot(1, "done", "windows-10")!;
  assert.deepEqual(pixel(older, size, 11, 11), [0x47, 0x8f, 0x0b, 255]);
  assert.deepEqual(pixel(older, size, 6, 6), [0, 0, 0, 0]);
  assert.equal(badge.renderStatusDot(1, "running"), null);
  assert.equal(badge.renderStatusDot(3 as 1 | 2, "done"), null, "only the two sizes the taskbar shows are drawn");
});

test("a report is reduced to counts and one line, and the most urgent state wins the dot", () => {
  assert.equal(badge.normalizeAttention(null), null);
  assert.equal(badge.normalizeAttention("done"), null);
  assert.equal(badge.normalizeAttention({}), null);
  assert.equal(badge.normalizeAttention({ counts: { waiting: 0, error: 0, done: 0 } }), null, "nothing to show");
  assert.deepEqual(badge.normalizeAttention({ counts: { done: 2 }, detail: "2 replied" }),
    { kind: "done", counts: { waiting: 0, error: 0, done: 2 }, detail: "2 replied" });
  assert.equal(badge.normalizeAttention({ counts: { waiting: 1, error: 1, done: 3 } })?.kind, "waiting");
  assert.equal(badge.normalizeAttention({ counts: { error: 1, done: 3 } })?.kind, "error");
  // Counts are whole and bounded; a bad one counts as none.
  assert.deepEqual(badge.normalizeAttention({ counts: { done: -1, error: "2", waiting: 1.5 } }), null);
  assert.equal(badge.normalizeAttention({ counts: { done: 100_000 } }), null, "too large to be a number of conversations");
  assert.deepEqual(badge.normalizeAttention({ counts: { done: 999 } })?.counts, { waiting: 0, error: 0, done: 999 });
  // The description is one line, without controls, and short.
  assert.equal(badge.normalizeAttention({ counts: { done: 1 }, detail: "  one\u0007\n\tline  " })?.detail, "one line");
  assert.equal(badge.normalizeAttention({ counts: { done: 1 }, detail: "x".repeat(400) })?.detail?.length, badge.MAX_DETAIL_CHARS);
  // The marks that reorder or disguise text are not a description either: a line read under a
  // pointer stays left to right and says only what it says.
  assert.equal(badge.normalizeAttention({ counts: { done: 1 }, detail: "1 a\u202Eb \u2028 c\u200b d\u2069 e\uFEFF" })?.detail, "1 a b c d e");
  assert.equal(badge.normalizeAttention({ counts: { done: 1 }, detail: "1\u200F" })?.detail, "1");
  assert.deepEqual(badge.normalizeAttention({ counts: { done: 1 } }), { kind: "done", counts: { waiting: 0, error: 0, done: 1 } });
});

test("two reports are the same when state, counts and line are", () => {
  assert.equal(badge.sameAttention(null, null), true);
  assert.equal(badge.sameAttention(null, badge.normalizeAttention({ counts: { done: 1 } })), false);
  const one = badge.normalizeAttention({ counts: { done: 1 }, detail: "1 replied" });
  assert.equal(badge.sameAttention(one, badge.normalizeAttention({ counts: { done: 1 }, detail: "1 replied" })), true);
  assert.equal(badge.sameAttention(one, badge.normalizeAttention({ counts: { done: 2 }, detail: "1 replied" })), false);
  assert.equal(badge.sameAttention(one, badge.normalizeAttention({ counts: { done: 1 }, detail: "2 replied" })), false);
});

type Representation = { scaleFactor: number; width: number; height: number; buffer: Buffer };
type Overlay = { representations: Representation[] };

/**
 * What Electron checks of `setOverlayIcon`: the icon and its description come together, and a
 * call with one alone is an error in the main process (shown to the person as a system dialog, on
 * every call). The stand-in for the window refuses the same way, so a call that would do that
 * fails here and not on the person's screen.
 */
const REAL_ARGUMENT_COUNT = 2;

/** A window that records what it is asked to lay over its taskbar button. */
function harness(options: { platform?: string; withWindow?: boolean; release?: string } = {}) {
  const calls: Array<{ icon: Overlay | null; description?: string }> = [];
  const win = options.withWindow === false ? null : {
    isDestroyed: () => false,
    setOverlayIcon(...args: [Overlay | null, string]) {
      if (args.length !== REAL_ARGUMENT_COUNT) {
        throw new TypeError("Insufficient number of arguments.");
      }
      const [icon, description] = args;
      calls.push({ icon, description });
    },
  };
  const nativeImage = {
    createEmpty: () => {
      const representations: Representation[] = [];
      return { representations, addRepresentation: (representation: Representation) => { representations.push(representation); } };
    },
  };
  const controller = badge.createTaskbarBadge({
    nativeImage, window: () => win, platform: options.platform ?? "win32", release: options.release ?? "10.0.22631.4037",
  });
  return { controller, calls };
}

const representations = (overlay: Overlay | null | undefined): Representation[] => {
  const list = overlay?.representations;
  assert.ok(list, "the overlay carries the two representations the taskbar chooses between");
  return list;
};

test("the taskbar button carries the dot the page reports, and is cleared when there is none", () => {
  const { controller, calls } = harness();
  assert.equal(controller.set({ counts: { done: 1 }, detail: "1 个已回复" }), true);
  assert.equal(calls.length, 1);
  const [one, two] = representations(calls[0]!.icon);
  assert.deepEqual([one.width, one.height, one.scaleFactor], [16, 16, 1], "a 1x display's overlay");
  assert.deepEqual([two.width, two.height, two.scaleFactor], [32, 32, 2], "a 2x display's overlay");
  assert.deepEqual(pixel(one.buffer, 16, 8, 8), [0x47, 0x8f, 0x0b, 255], "a reply: the green dot");
  assert.deepEqual(pixel(two.buffer, 32, 16, 16), [0x47, 0x8f, 0x0b, 255]);
  assert.equal(calls[0]!.description, "1 个已回复");
  assert.equal(controller.set({ counts: { done: 1 }, detail: "1 个已回复" }), false, "the same report draws nothing");
  assert.equal(calls.length, 1);

  assert.equal(controller.set({ counts: { waiting: 2, done: 1 }, detail: "2 个会话等你处理" }), true);
  assert.deepEqual(pixel(representations(calls[1]!.icon)[0].buffer, 16, 8, 8), [0x0a, 0x56, 0xd4, 255],
    "waiting on the person outranks a reply");

  assert.equal(controller.set(null), true);
  assert.equal(calls.length, 3);
  assert.equal(calls[2]!.icon, null, "cleared");
  assert.equal(typeof calls[2]!.description, "string", "a clear is a call like any other: both arguments, the icon empty");

  // A report that cannot be read clears the dot rather than drawing a guess.
  controller.set({ counts: { error: 1 }, detail: "1 个会话出错了" });
  assert.equal(controller.set({ counts: { error: "many" } }), true);
  assert.equal(calls.at(-1)!.icon, null);
});

test("the older taskbar gets its dot towards the bottom right of the overlay", () => {
  const { controller, calls } = harness({ release: "10.0.19045.5007" });
  controller.set({ counts: { done: 1 } });
  const one = representations(calls[0]!.icon)[0];
  assert.deepEqual(pixel(one.buffer, 16, 11, 11), [0x47, 0x8f, 0x0b, 255]);
  assert.deepEqual(pixel(one.buffer, 16, 6, 6), [0, 0, 0, 0]);
});

test("the shell remembers what it drew, so a report it was cleared underneath is drawn again on the next one", () => {
  const { controller, calls } = harness();
  const report = { counts: { done: 1 }, detail: "1 replied" };
  controller.set(report);
  controller.set(null);
  assert.equal(calls.at(-1)!.icon, null, "cleared by the page's own reload");
  // The page reports the same state on its next change; the shell's copy says nothing is drawn.
  assert.equal(controller.set(report), true);
  assert.equal(calls.length, 3);
  assert.ok(calls[2]!.icon, "the dot is back");
});

test("without the call, or without a window, a report is kept and nothing breaks", () => {
  const elsewhere = harness({ platform: "darwin" });
  assert.equal(elsewhere.controller.set({ counts: { done: 1 } }), true);
  assert.equal(elsewhere.calls.length, 0, "no overlay is set on a platform without it");
  const early = harness({ withWindow: false });
  assert.equal(early.controller.set({ counts: { done: 1 } }), true);
  assert.equal(early.calls.length, 0);
});

const row = (id: string, extra: Partial<AttentionRow> = {}): AttentionRow => ({ id, busy: false, ...extra });

test("a conversation that stopped running out of sight has something to read", () => {
  let ledger = settleLedger(emptyLedger(), [row("a", { busy: true }), row("b")], "b");
  assert.deepEqual(ledger, { running: { a: true }, unseen: {} }, "nothing ended yet");
  ledger = settleLedger(ledger, [row("a"), row("b")], "b");
  assert.deepEqual(ledger.unseen, { a: "done" });
  assert.deepEqual(attentionCounts(ledger, [row("a"), row("b")]), { waiting: 0, error: 0, done: 1 });
  // It stays to be read until it is opened, through however many looks at the overview.
  ledger = settleLedger(ledger, [row("a"), row("b")], "b");
  assert.deepEqual(ledger.unseen, { a: "done" });
  ledger = forget(ledger, "a");
  assert.deepEqual(ledger.unseen, {});
  assert.equal(forget(ledger, "a"), ledger, "nothing to forget: the same ledger, not a copy");
});

test("a conversation that ended in front of the person is not something to read", () => {
  const ledger = settleLedger({ running: { a: true }, unseen: {} }, [row("a")], "a");
  assert.deepEqual(ledger.unseen, {}, "it was the one being looked at");
  const hidden = settleLedger({ running: { a: true }, unseen: {} }, [row("a")], null);
  assert.deepEqual(hidden.unseen, { a: "done" }, "the window was out of sight");
});

test("how a conversation ended decides its colour, and running again clears what it left", () => {
  const ledger = settleLedger({ running: { a: true, b: true }, unseen: {} }, [row("a", { status: "error" }), row("b")], null);
  assert.deepEqual(ledger.unseen, { a: "error", b: "done" });
  assert.deepEqual(attentionCounts(ledger, []), { waiting: 0, error: 1, done: 1 });
  const again = settleLedger(ledger, [row("a", { busy: true })], null);
  assert.deepEqual(again.unseen, {}, "a is running again and b is gone from the overview");
  // A stopped or interrupted turn still left a reply to read.
  const settled = settleLedger({ running: { c: true }, unseen: {} }, [row("c", { status: "idle" })], null);
  assert.deepEqual(settled.unseen, { c: "done" });
});

test("the conversation the page watched end out of sight is marked by the page itself", () => {
  const ledger = markFinished({ running: { a: true }, unseen: { b: "done" } }, "a", "error");
  assert.deepEqual(ledger, { running: {}, unseen: { b: "done", a: "error" } });
  // The overview's next look agrees with it rather than recording the end a second time.
  assert.deepEqual(settleLedger(ledger, [row("a"), row("b")], "a").unseen, { b: "done", a: "error" });
});

test("waiting on the person is what the overview says, each conversation once", () => {
  const rows = [row("a", { pending_approvals: 2 }), row("b", { pending_approvals: 1 }), row("c")];
  assert.deepEqual(attentionCounts(emptyLedger(), rows), { waiting: 2, error: 0, done: 0 });
  // The open conversation's question card counts it too, and never twice.
  assert.equal(attentionCounts(emptyLedger(), rows, ["a", "c"]).waiting, 3);
  assert.deepEqual(attentionCounts(emptyLedger(), []), { waiting: 0, error: 0, done: 0 });
});

test("a task the assistant dispatched keeps what it left to be read across looks at the overview", () => {
  // Dispatched tasks are listed apart from the projects. Left out of the rows, one reads as gone
  // from the overview on the very next look, and what it left to be read goes with it.
  const overview = {
    no_project: { sessions: [row("loose", { busy: true })] },
    projects: [{ sessions: [row("in-project"), row("loose", { busy: true })] }],
    dispatched: [row("task-1"), row("task-2", { busy: true })],
  };
  assert.deepEqual(overviewRows(overview).map((item) => item.id), ["loose", "in-project", "task-1", "task-2"],
    "every conversation once, the dispatched ones included");
  assert.deepEqual(overviewRows(null), []);
  assert.deepEqual(overviewRows({}), []);
  assert.deepEqual(overviewRows({ projects: [{}, { sessions: [] }] }), []);

  let ledger = settleLedger(emptyLedger(), overviewRows(overview), null);
  assert.deepEqual(ledger.running, { loose: true, "task-2": true });
  ledger = settleLedger(ledger, overviewRows({ ...overview, dispatched: [row("task-1"), row("task-2")] }), null);
  assert.deepEqual(ledger.unseen, { "task-2": "done" }, "the dispatched task that ended is something to read");
  // It stays until it is opened, through a look that has not changed.
  ledger = settleLedger(ledger, overviewRows({ ...overview, dispatched: [row("task-1"), row("task-2")] }), "loose");
  assert.deepEqual(ledger.unseen, { "task-2": "done" });
  ledger = forget(ledger, "task-2");
  assert.deepEqual(ledger.unseen, {});

  // A conversation that is not the one being looked at, counted twice in the overview, waits once.
  assert.equal(attentionCounts(emptyLedger(), overviewRows({
    ...overview,
    projects: [{ sessions: [{ ...row("in-project"), pending_approvals: 1 }] }],
    dispatched: [{ ...row("task-1"), pending_approvals: 3 }],
  })).waiting, 2);
});

test("an older answer to a look at the overview does not count once a newer one is asked for", () => {
  const gate = createOverviewGate();
  const first = gate.begin();
  const second = gate.begin();
  assert.equal(gate.isCurrent(first), false, "a newer look was started while the first was out");
  assert.equal(gate.isCurrent(second), true);
  // What the two answers say, taken in the order they arrive.
  const running = [row("a", { busy: true })];
  const betweenTurns = [row("a")];
  let ledger = settleLedger(emptyLedger(), running, null);
  assert.deepEqual(settleLedger(ledger, betweenTurns, null).unseen, { a: "done" },
    "taken late, the older answer would call a running conversation finished");
  assert.deepEqual(settleLedger(ledger, running, null).unseen, {}, "the newer answer, taken alone, knows it is still running");
});
