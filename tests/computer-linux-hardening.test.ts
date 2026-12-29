import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  elementIdRefusal,
  isKeyDown,
  launchDetached,
  lockCheckRefusal,
  lockedScreenReason,
  pointerMoved,
  takeoverReason,
  toScreenPoint,
} from "../src/computer-helper-linux.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

/** Splits a call's argument text at top-level commas so nested calls stay one argument. */
function argCount(text: string): number {
  if (!text.trim()) return 0;
  let depth = 0;
  let count = 1;
  for (const ch of text) {
    if (ch === "(" || ch === "{" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "}" || ch === "]") depth -= 1;
    else if (ch === "," && depth === 0) count += 1;
  }
  return count;
}

test("Linux XImage layout carries bitmap_bit_order between bitmap_unit and bitmap_pad", () => {
  const source = read("src/computer-helper-linux.mjs");
  const structAt = source.indexOf("XImageLite");
  assert.ok(structAt >= 0, "the XImageLite struct is declared");
  const structBlock = source.slice(structAt, source.indexOf("});", structAt));
  const unitAt = structBlock.indexOf("bitmapUnit");
  const orderAt = structBlock.indexOf("bitmapBitOrder");
  const padAt = structBlock.indexOf("bitmapPad");
  assert.ok(orderAt >= 0, "the struct declares bitmap_bit_order (bitmapBitOrder)");
  assert.ok(unitAt >= 0 && padAt >= 0, "the surrounding fields are present");
  assert.ok(unitAt < orderAt && orderAt < padAt, "bitmap_bit_order sits between bitmap_unit and bitmap_pad");
  assert.match(structBlock, /bitmapBitOrder:\s*"int"/, "bitmap_bit_order is a C int");
  assert.match(structBlock, /data:\s*"void\*"/, "the data pointer is a pointer");
  assert.match(structBlock, /redMask:\s*"uint64_t"/, "unsigned long masks are 64-bit on x86-64");
});

test("Linux absolute coordinates scale screenshot pixels back to screen pixels", () => {
  // Screenshot is scaled to at most maxWidth; a click at screenshot (320, 180) on a 1920x1080
  // screen at scale 0.5 lands at screen (640, 360).
  const scale = Math.min(1, 1280 / 1920);
  assert.deepEqual(toScreenPoint(320, 180, scale, 1920, 1080), { x: 480, y: 270 });
  assert.deepEqual(toScreenPoint(640, 360, 0.5, 1920, 1080), { x: 1280, y: 720 });
  assert.deepEqual(toScreenPoint(1919, 1079, 1, 1920, 1080), { x: 1919, y: 1079 });
  assert.deepEqual(toScreenPoint(-5, 5000, 0.5, 1920, 1080), { x: 0, y: 1079 }, "clamped to the screen");
  assert.deepEqual(toScreenPoint(100, 100, 1, 1920, 1080), { x: 100, y: 100 }, "unscaled frames keep coordinates");

  const source = read("src/computer-helper-linux.mjs");
  assert.match(source, /const toScreen = \(x, y\) => toScreenPoint\(x, y, scale, screenW, screenH\)/,
    "the helper uses the shared scaling function for absolute coordinates");
  assert.doesNotMatch(source, /x: Math\.round\(Math\.max\(0, Math\.min\(x, screenW - 1\)\)\)/,
    "the old unscaled clamp is gone");
});

test("Linux relative motion declaration matches the XTest header and the call passes four arguments", () => {
  const source = read("src/computer-helper-linux.mjs");
  const decl = /XTestFakeRelativeMotionEvent\s*=\s*xtest\.func\("([^"]+)"\)/.exec(source);
  assert.ok(decl, "XTestFakeRelativeMotionEvent is declared");
  const signature = decl[1];
  assert.match(signature, /^int XTestFakeRelativeMotionEvent\(/, "the return type is int");
  const params = /\((.*)\)$/.exec(signature)?.[1] ?? "";
  const paramList = params.split(",").map((part) => part.trim());
  assert.equal(paramList.length, 4, `header takes (Display*, int dx, int dy, unsigned long delay), got: ${signature}`);
  assert.match(paramList[0], /^void\* display$/, "first parameter is the Display*");
  assert.match(paramList[1], /^int dx$/, "second parameter is dx");
  assert.match(paramList[2], /^int dy$/, "third parameter is dy");
  assert.match(paramList[3], /^uint64_t delay$/, "fourth parameter is unsigned long delay (64-bit)");

  const callMatch = /XTestFakeRelativeMotionEvent\(([^;\n]*)\)/.exec(source.replace(decl[0], ""));
  assert.ok(callMatch, "the helper calls XTestFakeRelativeMotionEvent");
  assert.equal(argCount(callMatch[1]), 4, `the call passes four arguments, got: ${callMatch[1]}`);
  assert.doesNotMatch(callMatch[1], /\b0\s*,\s*Math\.round\(action\.dx/, "no stray screen number argument");
});

test("Linux rejects element_id actions with an explicit explanation", () => {
  assert.equal(elementIdRefusal([{ kind: "click", x: 1, y: 2 }]), null);
  assert.equal(elementIdRefusal([{ kind: "move", dx: 3, dy: 4 }]), null);
  const click = elementIdRefusal([{ kind: "click", element_id: "#3" }]);
  assert.ok(click, "element_id click is refused");
  assert.match(click, /element_id/);
  assert.match(click, /Linux/i);
  assert.match(click, /coordinate|Windows/i);
  assert.match(String(elementIdRefusal([{ kind: "type", element_id: "#1", text: "hi" }])), /element_id/);
  assert.match(String(elementIdRefusal([{ kind: "invoke", element_id: "#1" }])), /element_id/);
  assert.equal(elementIdRefusal([{ kind: "screenshot" }, { kind: "click", element_id: "   " }]), null,
    "a blank element_id is not an element action");
  assert.match(String(elementIdRefusal([{ kind: "screenshot" }, { kind: "click", element_id: "#2" }])), /element_id/,
    "a non-empty element_id anywhere in the batch refuses the batch");

  const source = read("src/computer-helper-linux.mjs");
  assert.match(source, /elementIdRefusal\(actions\)/, "the helper checks the batch before running it");
  assert.match(source, /elementIdRefusal/, "the refusal is reported to the caller");
});

test("Linux takeover detection: Esc keymap bit and pointer jump", () => {
  // XQueryKeymap: keycode k is bit (k % 8) of byte floor(k / 8). Escape is keycode 9.
  const keys = Buffer.alloc(32);
  assert.equal(isKeyDown(keys, 9), false);
  keys[9 >> 3] |= 1 << (9 & 7);
  assert.equal(isKeyDown(keys, 9), true, "Esc bit is detected");
  assert.equal(isKeyDown(keys, 10), false, "neighbouring keycode is not");
  assert.equal(isKeyDown(Buffer.alloc(1), 9), false, "a short keymap does not throw");

  assert.equal(takeoverReason({ escDown: false, pointerJumped: false }), null);
  assert.match(String(takeoverReason({ escDown: true, pointerJumped: false })), /esc/i);
  assert.match(String(takeoverReason({ escDown: false, pointerJumped: true })), /pointer|mouse/i);

  assert.equal(pointerMoved({ x: 100, y: 100 }, { x: 100, y: 100 }), false);
  assert.equal(pointerMoved({ x: 101, y: 101 }, { x: 100, y: 100 }), false, "within tolerance");
  assert.equal(pointerMoved({ x: 140, y: 100 }, { x: 100, y: 100 }), true, "a jump is detected");
  assert.equal(pointerMoved({ x: 100, y: 100 }, null), false, "no baseline means no jump");

  const source = read("src/computer-helper-linux.mjs");
  assert.match(source, /XQueryKeymap/, "Esc is read from the X keymap");
  assert.match(source, /XQueryPointer/, "the pointer position is queried");
  assert.match(source, /takeover:\s*/, "the result reports takeover");
  assert.match(source, /interrupted: user took over control/, "the error names takeover");
});

test("Linux lock/input desktop check refuses input when it cannot be verified", () => {
  assert.match(String(lockedScreenReason({ screenSaverAvailable: true, screenSaverState: 1, pointerOk: true })), /lock/i);
  assert.match(String(lockedScreenReason({ screenSaverAvailable: true, screenSaverState: 2, pointerOk: true })), /lock/i);
  assert.equal(lockedScreenReason({ screenSaverAvailable: true, screenSaverState: 0, pointerOk: true }), null);
  assert.match(String(lockedScreenReason({ screenSaverAvailable: false, screenSaverState: null, pointerOk: false })), /input desktop|locked/i);

  assert.match(String(lockCheckRefusal({ screenSaverAvailable: false, pointerOk: true })), /lock|verify|refus/i);
  assert.equal(lockCheckRefusal({ screenSaverAvailable: true, pointerOk: true }), null);

  const source = read("src/computer-helper-linux.mjs");
  assert.match(source, /libXss\.so\.1|XScreenSaverQueryInfo/, "the screen saver state is queried when available");
  assert.match(source, /lockCheckRefusal\(/, "unverifiable lock state refuses input actions");
});

test("Linux launch failure is reported instead of silently succeeding", async () => {
  const missing = path.join(os.tmpdir(), `nexon-missing-launch-${process.pid}-${Date.now()}`);
  const real = await launchDetached({ path: missing });
  assert.equal(real.ok, false, "a nonexistent program reports a failure");
  assert.ok(real.error && real.error.length > 0, "the failure carries a reason");

  const failing = new EventEmitter() as EventEmitter & { unref?: () => void };
  let unreffed = false;
  failing.unref = () => { unreffed = true; };
  const fakeSpawnFail = () => {
    setImmediate(() => failing.emit("error", new Error("spawn EACCES")));
    return failing as unknown as ReturnType<typeof import("node:child_process").spawn>;
  };
  const failed = await launchDetached({ path: "/opt/app", args: ["--flag"] }, fakeSpawnFail);
  assert.equal(failed.ok, false);
  assert.match(String(failed.error), /EACCES/);
  assert.equal(unreffed, false, "a failed spawn is not unref'd as running");

  const spawned = new EventEmitter() as EventEmitter & { unref?: () => void };
  let unrefCalled = false;
  spawned.unref = () => { unrefCalled = true; };
  const fakeSpawnOk = () => {
    setImmediate(() => spawned.emit("spawn"));
    return spawned as unknown as ReturnType<typeof import("node:child_process").spawn>;
  };
  const ok = await launchDetached({ path: "/opt/app", args: ["--flag"] }, fakeSpawnOk);
  assert.equal(ok.ok, true);
  assert.equal(unrefCalled, true, "a running child is detached with unref");

  const source = read("src/computer-helper-linux.mjs");
  assert.match(source, /launchDetached\(action\)/, "the batch awaits the launch result");
  assert.match(source, /launch could not start/, "launch failure stops the batch with an error");
});

test("W29: Linux long type/stroke loops yield to the event loop and release held input on stop", () => {
  const source = read("src/computer-helper-linux.mjs");
  assert.match(source, /const yieldToEventLoop = \(\) => new Promise\(\(resolve\) => setImmediate\(resolve\)\)/,
    "the helper defines an event-loop yield for long input loops");
  const strokeAt = source.indexOf('} else if (kind === "stroke") {');
  const scrollAt = source.indexOf('} else if (kind === "scroll") {', strokeAt);
  assert.ok(strokeAt > 0 && scrollAt > strokeAt, "the stroke loop is present");
  const strokeBlock = source.slice(strokeAt, scrollAt);
  assert.match(strokeBlock, /await yieldToEventLoop\(\);[\s\S]*?midInterrupt\(\)/,
    "the stroke loop yields before rechecking stop/takeover");
  assert.match(strokeBlock, /if \(interrupted\) \{[\s\S]*?XTestFakeButtonEvent\(display, buttonNumber\(action\.button\), 0, 0\)/,
    "an interrupted stroke releases the held mouse button");

  const typeAt = source.indexOf('} else if (kind === "type") {');
  const keyAt = source.indexOf('} else if (kind === "key") {', typeAt);
  assert.ok(typeAt > 0 && keyAt > typeAt, "the type loop is present");
  const typeBlock = source.slice(typeAt, keyAt);
  assert.match(typeBlock, /await yieldToEventLoop\(\);[\s\S]*?midInterrupt\(\)/,
    "the type loop yields before rechecking stop/takeover");
  assert.match(typeBlock, /if \(step\.needShift\) XTestFakeKeyEvent\(display, shiftKeycode, 0, 0\)/,
    "shift is released within each character step before the next yield");
});

test("importing the Linux helper does not start the X11 helper process", () => {
  const source = read("src/computer-helper-linux.mjs");
  assert.match(source, /import\.meta\.url/, "main only runs when the file is the entry point");
  assert.match(source, /pathToFileURL\(process\.argv\[1\]\)/, "entry detection compares the invoked script path");
});
