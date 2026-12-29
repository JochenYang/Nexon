/**
 * The Linux desktop helper for the `computer` tool: one resident process, one JSON line per
 * batch, the same protocol as the Windows helper it mirrors.
 *
 * X11 is the only supported seat. XTest injects motion, buttons and keys; the screenshot is the
 * root window through XGetImage. Wayland has no equivalent injection path (it is designed that
 * way), so a Wayland session is answered with that fact instead of a pretence.
 *
 * Coordinates are screenshot pixels, like the Windows helper: the caller scales them here by
 * the ratio between the screen and the frame that was returned.
 */
"use strict";

import fs from "node:fs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { clampMaxWidth, deadlineReached, encodePng, MAX_REQUEST_LINE_BYTES } from "./computer-helper.mjs";
import { launchForbiddenReason, normalizeKeyChord, normalizeKeyName, unknownKeyError } from "./computer-keys.mjs";

const reply = (value) => process.stdout.write(JSON.stringify(value) + "\n");

// Long synchronous input loops would starve stdin, so a stop request could never be read.
// Yielding between segments lets the data handler run and set stopRequested before we recheck.
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

const KEY_SYM = {
  pageup: "Prior", pagedown: "Next", left: "Left", up: "Up", right: "Right", down: "Down",
  esc: "Escape", back: "BackSpace", enter: "Return", tab: "Tab", space: "space",
  shift: "Shift_L", ctrl: "Control_L", alt: "Alt_L", win: "Super_L", del: "Delete", home: "Home", end: "End",
  num0: "KP_0", num1: "KP_1", num2: "KP_2", num3: "KP_3", num4: "KP_4",
  num5: "KP_5", num6: "KP_6", num7: "KP_7", num8: "KP_8", num9: "KP_9",
  numadd: "KP_Add", numsubtract: "KP_Subtract", nummultiply: "KP_Multiply", numdivide: "KP_Divide", numdecimal: "KP_Decimal",
  "-": "minus", "=": "equal", ",": "comma", ".": "period", "/": "slash", ";": "semicolon",
  "'": "apostrophe", "[": "bracketleft", "]": "bracketright", "\\": "backslash", "`": "grave",
};

// `type` receives literal characters rather than chord names: keep spaces and symbols exact,
// and hold shift for the upper half of a US layout.
// Layout assumption: this helper assumes a US (QWERTY) keyboard layout. SHIFTED_CHARS is the US
// shifted-punctuation table and keysym lookup follows US positions; on another layout the same
// keycodes produce different characters. A character the assumed layout cannot produce is refused
// with the layout named rather than silently typing the wrong text.
const SHIFTED_CHARS = {
  "~": "`", "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
  "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", '"': "'", "<": ",", ">": ".", "?": "/",
};

export function typeKeysymName(ch) {
  if (ch === " ") return "space";
  if (KEY_SYM[ch] !== undefined) return KEY_SYM[ch];
  if (/^[a-z0-9]$/.test(ch)) return ch;
  return ch;
}

/**
 * Plans the key events for a literal text, or reports the first character this keyboard cannot
 * press. Planning the whole text before sending means an unsupported character refuses the batch
 * instead of leaving half the text typed.
 */
export function planTypeText(text, typeKeycode, shiftKeycode = 1) {
  const steps = [];
  for (const ch of String(text ?? "")) {
    const shifted = SHIFTED_CHARS[ch];
    const upper = ch >= "A" && ch <= "Z";
    const base = shifted ?? (upper ? ch.toLowerCase() : ch);
    const code = typeKeycode(base);
    if (!code) return { error: `type cannot press ${JSON.stringify(ch)} on this keyboard (the helper assumes a US keyboard layout)` };
    const needShift = Boolean(shifted) || upper;
    if (needShift && !shiftKeycode) return { error: `type cannot press the shift key for ${JSON.stringify(ch)} on this keyboard (the helper assumes a US keyboard layout)` };
    steps.push({ code, needShift });
  }
  return { steps };
}

/** Plans a key chord, refusing unknown keys before anything is sent. */
export function keyChordPlan(keys, keycodeFor) {
  const parts = normalizeKeyChord(keys);
  const codes = parts.map(keycodeFor);
  if (parts.length === 0 || codes.some((code) => code === 0)) return { error: unknownKeyError(keys) };
  return { codes };
}

/** Validates every type/key action in a batch before the first synthetic event is sent. */
export function precheckInputs(actions, callbacks) {
  const typeKeycode = callbacks?.typeKeycode;
  const keycodeFor = callbacks?.keycodeFor;
  const shiftKeycode = callbacks?.shiftKeycode ?? 1;
  for (const action of Array.isArray(actions) ? actions : []) {
    if (!action || typeof action !== "object") continue;
    if (action.kind === "type") {
      const plan = planTypeText(action.text, typeKeycode, shiftKeycode);
      if (plan.error) return plan.error;
    } else if (action.kind === "key") {
      const plan = keyChordPlan(action.keys, keycodeFor);
      if (plan.error) return plan.error;
    }
  }
  return null;
}

/** Screenshot pixel -> screen pixel, clamped to the screen. Callers pass coordinates in the frame they got. */
export function toScreenPoint(x, y, scale, screenW, screenH) {
  const safeScale = scale > 0 ? scale : 1;
  return {
    x: Math.max(0, Math.min(Math.round((Number(x) || 0) / safeScale), screenW - 1)),
    y: Math.max(0, Math.min(Math.round((Number(y) || 0) / safeScale), screenH - 1)),
  };
}

/** Actions that inject pointer or keyboard input and so depend on an unlocked input desktop. */
export const INPUT_KINDS = new Set(["click", "double_click", "move", "drag", "stroke", "scroll", "type", "key"]);

/**
 * Element ids come from the Windows UI Automation element table. X11 has no equivalent table, so
 * an action naming an element_id is refused before the batch starts rather than silently ignored.
 */
export function elementIdRefusal(actions) {
  const list = Array.isArray(actions) ? actions : [];
  const offending = list.find((action) =>
    action && typeof action === "object"
    && typeof action.element_id === "string" && action.element_id.trim() !== "");
  if (!offending) return null;
  return `${String(offending.kind)} with element_id is not supported on Linux: element ids come from the Windows UI Automation element table. Use x/y coordinates from the screenshot on Linux, or run the batch on Windows`;
}

/** XQueryKeymap packs each keycode as one bit: byte floor(keycode/8), bit keycode%8. */
export function isKeyDown(keymap, keycode) {
  if (!keymap || !Number.isInteger(keycode) || keycode <= 0) return false;
  const byte = keymap[Math.floor(keycode / 8)];
  if (byte === undefined) return false;
  return (byte & (1 << (keycode % 8))) !== 0;
}

export function pointerMoved(actual, expected, tolerance = 2) {
  if (!actual || !expected) return false;
  return Math.abs(actual.x - expected.x) > tolerance || Math.abs(actual.y - expected.y) > tolerance;
}

export function takeoverReason({ escDown = false, pointerJumped = false, keymapOk = true } = {}) {
  // A failed XQueryKeymap is not "no keys pressed": without the keymap we cannot tell whether the
  // person is holding Esc, so input is stopped conservatively instead of being sent blind.
  if (!keymapOk) return "the keyboard state could not be queried; stopped to avoid sending input blind";
  if (escDown) return "Esc key pressed";
  if (pointerJumped) return "the user moved the pointer";
  return null;
}

export function lockedScreenReason({ screenSaverAvailable = false, screenSaverState = null, pointerOk = true } = {}) {
  if (!pointerOk) return "the input desktop could not be queried; the screen may be locked";
  // ScreenSaverOn (1) or ScreenSaverCycle (2): the screen is blanked/covered.
  if (screenSaverAvailable && (screenSaverState === 1 || screenSaverState === 2)) {
    return "the screen is locked or the screen saver is active";
  }
  return null;
}

/** When lock state cannot be verified, input actions are refused instead of sent blind. */
export function lockCheckRefusal({ screenSaverAvailable = false, pointerOk = true } = {}) {
  if (!pointerOk) return "the input desktop could not be queried; the screen may be locked";
  if (!screenSaverAvailable) {
    return "the lock-screen state cannot be verified on this X server (the XScreenSaver extension is unavailable), so input actions were refused to avoid typing into a locked screen";
  }
  return null;
}

/**
 * Starts a detached program and waits for the spawn outcome. A failed spawn (missing or
 * non-executable path) reports an error instead of looking like a successful launch.
 */
export async function launchDetached(action, spawnImpl = spawn) {
  const program = String(action?.path ?? "");
  if (!program.trim()) return { ok: false, error: "launch needs a program path" };
  const args = Array.isArray(action?.args) ? action.args.map(String) : [];
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawnImpl(program, args, { detached: true, stdio: "ignore", env: { ...process.env } });
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    child.once("error", (error) => finish({ ok: false, error: error?.message ?? String(error) }));
    child.once("spawn", () => {
      try { child.unref(); } catch { /* already detached */ }
      finish({ ok: true });
    });
  });
}

async function main() {
  if (process.env.WAYLAND_DISPLAY && !process.env.DISPLAY) {
    reply({ ok: false, error: "Wayland sessions cannot receive synthetic input; run the desktop under X11 (DISPLAY set) for computer use" });
    return;
  }
  if (!process.env.DISPLAY) {
    reply({ ok: false, error: "no DISPLAY is set; there is no desktop here to drive" });
    return;
  }
  let koffi;
  try {
    koffi = (await import("koffi")).default;
  } catch {
    reply({ ok: false, error: "the desktop helper's native binding (koffi) is not installed on this computer" });
    return;
  }
  const x11 = koffi.load("libX11.so.6");
  const xtest = koffi.load("libXtst.so.6");
  const XOpenDisplay = x11.func("void* XOpenDisplay(const char* displayName)");
  const XCloseDisplay = x11.func("int XCloseDisplay(void* display)");
  const XDefaultRootWindow = x11.func("void* XDefaultRootWindow(void* display)");
  const XDisplayWidth = x11.func("int XDisplayWidth(void* display, int screenNumber)");
  const XDisplayHeight = x11.func("int XDisplayHeight(void* display, int screenNumber)");
  const XGetImage = x11.func("void* XGetImage(void* display, void* d, int x, int y, uint32_t width, uint32_t height, uint64_t planeMask, int format)");
  const XDestroyImage = x11.func("int XDestroyImage(void* image)");
  const XKeysymToKeycode = x11.func("uint8_t XKeysymToKeycode(void* display, uint64_t keysym)");
  const XStringToKeysym = x11.func("uint64_t XStringToKeysym(const char* name)");
  const XFlush = x11.func("int XFlush(void* display)");
  const XQueryKeymap = x11.func("int XQueryKeymap(void* display, void* keysReturn)");
  const XQueryPointer = x11.func("int XQueryPointer(void* display, void* window, void* rootReturn, void* childReturn, void* rootX, void* rootY, void* winX, void* winY, void* maskReturn)");
  const XTestFakeMotionEvent = xtest.func("int XTestFakeMotionEvent(void* display, int screenNumber, int x, int y, uint32_t delay)");
  // XTest header: int XTestFakeRelativeMotionEvent(Display*, int dx, int dy, unsigned long delay).
  const XTestFakeRelativeMotionEvent = xtest.func("int XTestFakeRelativeMotionEvent(void* display, int dx, int dy, uint64_t delay)");
  const XTestFakeButtonEvent = xtest.func("int XTestFakeButtonEvent(void* display, uint32_t button, int isPress, uint32_t delay)");
  const XTestFakeKeyEvent = xtest.func("int XTestFakeKeyEvent(void* display, uint32_t keycode, int isPress, uint32_t delay)");

  // Optional XScreenSaver probe: the core X11 protocol has no lock-screen query, so the screen
  // saver extension is the best available signal. Without it, input actions are refused.
  let xss = null;
  try {
    const lib = koffi.load("libXss.so.1");
    xss = {
      queryInfo: lib.func("int XScreenSaverQueryInfo(void* display, void* drawable, void* info)"),
      info: koffi.struct("XScreenSaverInfoLite", {
        window: "uint64_t", state: "int", kind: "int",
        tilOrSince: "uint64_t", idle: "uint64_t", eventMask: "uint64_t",
      }),
    };
  } catch {
    xss = null;
  }

  const display = XOpenDisplay(null);
  if (!display) {
    reply({ ok: false, error: "the X server could not be opened (DISPLAY=" + process.env.DISPLAY + ")" });
    return;
  }
  const screenW = XDisplayWidth(display, 0) || 1920;
  const screenH = XDisplayHeight(display, 0) || 1080;
  const root = XDefaultRootWindow(display);

  const IMAGE = koffi.struct("XImageLite", {
    width: "int", height: "int", xoffset: "int", format: "int",
    data: "void*", byteOrder: "int", bitmapUnit: "int",
    // XImage order on x86-64: bitmap_bit_order sits between bitmap_unit and bitmap_pad. Omitting
    // it shifted bitmap_pad, depth, bytes_per_line, bits_per_pixel and the masks by one int.
    bitmapBitOrder: "int", bitmapPad: "int", depth: "int",
    bytesPerLine: "int", bitsPerPixel: "int",
    redMask: "uint64_t", greenMask: "uint64_t", blueMask: "uint64_t",
  });

  const keycodeFor = (rawName) => {
    const lower = normalizeKeyName(rawName);
    const keysymName = KEY_SYM[lower] !== undefined ? KEY_SYM[lower]
      : /^[a-z0-9]$/.test(lower) ? lower
      : /^f([1-9]|1[0-2])$/.test(lower) ? lower.toUpperCase()
      : lower;
    const keysym = XStringToKeysym(keysymName);
    return keysym ? Number(XKeysymToKeycode(display, keysym)) : 0;
  };
  const typeKeycode = (ch) => {
    const keysym = XStringToKeysym(typeKeysymName(ch));
    return keysym ? Number(XKeysymToKeycode(display, keysym)) : 0;
  };
  const shiftKeycode = Number(keycodeFor("shift")) || 0;

  const keymap = Buffer.alloc(32);
  const escKeycode = Number(keycodeFor("esc")) || 9;
  const readKeymap = () => {
    try {
      return XQueryKeymap(display, keymap) ? keymap : null;
    } catch {
      return null;
    }
  };
  const pointerBuffers = {
    root: Buffer.alloc(8), child: Buffer.alloc(8),
    rootX: Buffer.alloc(4), rootY: Buffer.alloc(4),
    winX: Buffer.alloc(4), winY: Buffer.alloc(4), mask: Buffer.alloc(4),
  };
  const readPointer = () => {
    try {
      const ok = XQueryPointer(
        display, root,
        pointerBuffers.root, pointerBuffers.child,
        pointerBuffers.rootX, pointerBuffers.rootY,
        pointerBuffers.winX, pointerBuffers.winY, pointerBuffers.mask,
      );
      if (!ok) return null;
      return { x: pointerBuffers.rootX.readInt32LE(0), y: pointerBuffers.rootY.readInt32LE(0) };
    } catch {
      return null;
    }
  };
  const readScreenSaver = () => {
    if (!xss) return { available: false, state: null };
    const ptr = koffi.alloc(xss.info, 1);
    try {
      if (!xss.queryInfo(display, root, ptr)) return { available: false, state: null };
      return { available: true, state: Number(koffi.decode(ptr, xss.info).state) };
    } catch {
      return { available: false, state: null };
    } finally {
      koffi.free(ptr);
    }
  };

  const channel = (mask, pixel) => {
    if (!mask) return 0;
    const m = BigInt(mask);
    let shift = 0n;
    let rest = m;
    while ((rest & 1n) === 0n) { rest >>= 1n; shift += 1n; }
    const bits = rest.toString(2).length;
    const value = Number((BigInt(pixel >>> 0) >> shift) & ((1n << BigInt(bits)) - 1n));
    return Math.round((value * 255) / Math.max(1, (1 << bits) - 1));
  };

  const POINTER_KINDS = new Set(["click", "double_click", "move", "drag", "stroke", "scroll"]);

  let lastStarted = "";
  let currentRan = [];
  let stopRequested = false;

  async function runBatch(actions, maxWidth, deadlineMs) {
    const ran = [];
    currentRan = ran;
    lastStarted = "";
    stopRequested = false;
    const deadlineNumber = Number(deadlineMs);
    const deadlineAt = Number.isFinite(deadlineNumber) && deadlineNumber > 0 ? Date.now() + deadlineNumber : 0;
    // Element ids are a Windows UI Automation concept; refuse the batch before anything runs.
    const idRefusal = elementIdRefusal(actions);
    if (idRefusal) return { ok: false, error: idRefusal, ran };
    // A locked/blanked screen or an unreachable input desktop must not receive synthetic input.
    const startPointer = readPointer();
    const saver = readScreenSaver();
    const locked = lockedScreenReason({
      screenSaverAvailable: saver.available,
      screenSaverState: saver.state,
      pointerOk: startPointer !== null,
    });
    if (locked) return { ok: false, error: `the batch was not run: ${locked}`, ran };
    const wantsInput = actions.some((action) => INPUT_KINDS.has(action?.kind));
    const lockRefusal = wantsInput
      ? lockCheckRefusal({ screenSaverAvailable: saver.available, pointerOk: startPointer !== null })
      : null;
    if (lockRefusal) return { ok: false, error: `the batch was not run: ${lockRefusal}`, ran };
    const inputRefusal = precheckInputs(actions, { typeKeycode, keycodeFor, shiftKeycode });
    if (inputRefusal) return { ok: false, error: inputRefusal, ran };
    let expectedPointer = startPointer;
    const checkTakeover = () => {
      const keys = readKeymap();
      const escDown = keys ? isKeyDown(keys, escKeycode) : false;
      const pointer = readPointer();
      const jumped = pointer !== null && expectedPointer !== null && pointerMoved(pointer, expectedPointer);
      return { reason: takeoverReason({ escDown, pointerJumped: jumped, keymapOk: keys !== null }), pointer };
    };
    // Re-queried before every input action: the lock state can change while a batch is running.
    const lockRefusalNow = () => {
      const pointer = readPointer();
      const saver = readScreenSaver();
      const locked = lockedScreenReason({
        screenSaverAvailable: saver.available,
        screenSaverState: saver.state,
        pointerOk: pointer !== null,
      });
      if (locked) return locked;
      return lockCheckRefusal({ screenSaverAvailable: saver.available, pointerOk: pointer !== null });
    };
    const takeoverResult = (reason) => ({
      ok: false,
      error: `interrupted: user took over control (${reason}); stopped remaining actions`,
      ran,
      takeover: reason,
    });
    const stoppedResult = () => ({
      ok: false,
      error: "the batch was stopped by the service; remaining actions were not run",
      ran,
    });
    const deadlineResult = () => ({
      ok: false,
      error: "the batch deadline was reached; remaining actions were not run",
      ran,
    });
    const midInterrupt = () => {
      if (stopRequested) return stoppedResult();
      if (deadlineReached(deadlineAt)) return deadlineResult();
      const mid = checkTakeover();
      if (mid.reason) return takeoverResult(mid.reason);
      return null;
    };

    const scale = Math.min(1, clampMaxWidth(maxWidth) / Math.max(1, screenW));
    const buttonNumber = (button) => (button === "right" ? 3 : button === "middle" ? 2 : 1);
    const toScreen = (x, y) => toScreenPoint(x, y, scale, screenW, screenH);
    for (const action of actions) {
      const kind = action?.kind;
      const before = checkTakeover();
      if (before.reason) return takeoverResult(before.reason);
      if (stopRequested) return stoppedResult();
      if (deadlineReached(deadlineAt)) return deadlineResult();
      if (INPUT_KINDS.has(kind)) {
        const lockNow = lockRefusalNow();
        if (lockNow) return { ok: false, error: `the batch was not run: ${lockNow}`, ran };
      }
      if (INPUT_KINDS.has(kind) || kind === "wait") lastStarted = kind;
      if (kind === "click" || kind === "double_click") {
        const p = toScreen(action.x, action.y);
        XTestFakeMotionEvent(display, 0, p.x, p.y, 0);
        XTestFakeButtonEvent(display, buttonNumber(action.button), 1, 0);
        XTestFakeButtonEvent(display, buttonNumber(action.button), 0, 0);
        if (kind === "double_click") {
          XTestFakeButtonEvent(display, buttonNumber(action.button), 1, 0);
          XTestFakeButtonEvent(display, buttonNumber(action.button), 0, 0);
        }
      } else if (kind === "move") {
        if (typeof action.dx === "number" && typeof action.dy === "number") {
          XTestFakeRelativeMotionEvent(display, Math.round(action.dx / scale), Math.round(action.dy / scale), 0);
        } else {
          const p = toScreen(action.x, action.y);
          XTestFakeMotionEvent(display, 0, p.x, p.y, 0);
        }
      } else if (kind === "drag") {
        const from = toScreen(action.x, action.y);
        const to = toScreen(action.x2, action.y2);
        XTestFakeMotionEvent(display, 0, from.x, from.y, 0);
        expectedPointer = from;
        XTestFakeButtonEvent(display, buttonNumber(action.button), 1, 0);
        const mid = midInterrupt();
        if (mid) {
          XTestFakeButtonEvent(display, buttonNumber(action.button), 0, 0); // always release the held button
          XFlush(display);
          return mid;
        }
        XTestFakeMotionEvent(display, 0, to.x, to.y, 0);
        expectedPointer = to;
        XTestFakeButtonEvent(display, buttonNumber(action.button), 0, 0);
      } else if (kind === "stroke") {
        const pts = Array.isArray(action.points) ? action.points : [];
        if (pts.length >= 2) {
          const p0 = toScreen(pts[0].x, pts[0].y);
          XTestFakeMotionEvent(display, 0, p0.x, p0.y, 0);
          expectedPointer = p0;
          XTestFakeButtonEvent(display, buttonNumber(action.button), 1, 0);
          let checkedSteps = 0;
          let interrupted = null;
          for (let i = 1; i < pts.length && !interrupted; i += 1) {
            const a = pts[i - 1];
            const b = pts[i];
            const dist = Math.hypot(b.x - a.x, b.y - a.y);
            const steps = Math.max(1, Math.min(40, Math.ceil(dist / 6)));
            for (let s = 1; s <= steps; s += 1) {
              const t = s / steps;
              const p = toScreen(Math.round(a.x + (b.x - a.x) * t), Math.round(a.y + (b.y - a.y) * t));
              XTestFakeMotionEvent(display, 0, p.x, p.y, 0);
              expectedPointer = p;
              checkedSteps += 1;
              if (checkedSteps % 4 === 0) {
                await yieldToEventLoop();
                interrupted = midInterrupt();
                if (interrupted) break;
              }
            }
          }
          if (!interrupted) interrupted = midInterrupt();
          if (interrupted) {
            XTestFakeButtonEvent(display, buttonNumber(action.button), 0, 0); // always release the held button
            XFlush(display);
            return interrupted;
          }
          XTestFakeButtonEvent(display, buttonNumber(action.button), 0, 0);
        }
      } else if (kind === "scroll") {
        const p = toScreen(action.x ?? 0, action.y ?? 0);
        XTestFakeMotionEvent(display, 0, p.x, p.y, 0);
        expectedPointer = p;
        const button = (action.delta ?? 3) > 0 ? 5 : 4;
        const times = Math.min(20, Math.max(1, Math.abs(Math.trunc(action.delta ?? 3))));
        for (let i = 0; i < times; i += 1) {
          if (i % 4 === 0) {
            const mid = midInterrupt();
            if (mid) return mid;
          }
          XTestFakeButtonEvent(display, button, 1, 0);
          XTestFakeButtonEvent(display, button, 0, 0);
        }
      } else if (kind === "type") {
        const plan = planTypeText(action.text, typeKeycode, shiftKeycode);
        if (plan.error) return { ok: false, error: plan.error, ran };
        let stepIndex = 0;
        for (const step of plan.steps) {
          stepIndex += 1;
          if (stepIndex % 16 === 0) {
            await yieldToEventLoop();
            const mid = midInterrupt();
            if (mid) return mid;
          }
          if (step.needShift) XTestFakeKeyEvent(display, shiftKeycode, 1, 0);
          XTestFakeKeyEvent(display, step.code, 1, 0);
          XTestFakeKeyEvent(display, step.code, 0, 0);
          if (step.needShift) XTestFakeKeyEvent(display, shiftKeycode, 0, 0);
        }
      } else if (kind === "key") {
        const plan = keyChordPlan(action.keys, keycodeFor);
        if (plan.error) return { ok: false, error: plan.error, ran };
        for (const code of plan.codes) XTestFakeKeyEvent(display, code, 1, 0);
        for (const code of [...plan.codes].reverse()) XTestFakeKeyEvent(display, code, 0, 0);
      } else if (kind === "wait") {
        const requested = Math.min(Math.max(0, action.ms ?? 0), 10_000);
        const waitFor = deadlineAt ? Math.min(requested, Math.max(0, deadlineAt - Date.now())) : requested;
        const endAt = Date.now() + waitFor;
        for (;;) {
          const mid = midInterrupt();
          if (mid) return mid;
          const left = endAt - Date.now();
          if (left <= 0) break;
          await new Promise((resolve) => setTimeout(resolve, Math.min(80, left)));
        }
        if (waitFor < requested && deadlineAt && Date.now() >= deadlineAt) return deadlineResult();
      } else if (kind === "screenshot") {
        // Taken after the batch; nothing to send.
      } else if (kind === "launch") {
        const refusal = launchForbiddenReason(action.path);
        if (refusal) return { ok: false, error: refusal, ran };
        const launched = await launchDetached(action);
        if (!launched.ok) {
          return { ok: false, error: `launch could not start ${action.path}: ${launched.error}; the batch stopped there`, ran };
        }
        lastStarted = "launch";
      } else if (kind === "tree" || kind === "invoke" || kind === "set_value" || kind === "activate") {
        return { ok: false, error: `${kind} is currently supported on Windows only; use screenshot + coordinates on Linux`, ran };
      } else {
        return { ok: false, error: `unknown action kind: ${String(kind)}`, ran };
      }
      XFlush(display);
      // Our own synthetic motion moves the pointer; remember where it should now be so the next
      // check only notices a jump made by the person.
      if (POINTER_KINDS.has(kind)) expectedPointer = readPointer() ?? expectedPointer;
      lastStarted = "";
      ran.push(kind);
    }

    const image = XGetImage(display, root, 0, 0, screenW, screenH, 0xffffffffffffffffn, 2); // ZPixmap
    if (!image) return { ok: false, error: "the root window could not be captured", ran };
    const outW = Math.max(1, Math.round(screenW * scale));
    const outH = Math.max(1, Math.round(screenH * scale));
    try {
      const view = koffi.decode(image, IMAGE);
      const pixels = Buffer.alloc(outW * outH * 4);
      // The frame is read through a typed view over the image data.
      const dataPtr = koffi.as(view.data, koffi.pointer("uint8_t"));
      const bytes = koffi.decode(dataPtr, koffi.array("uint8_t", view.bytesPerLine * view.height));
      const pixelAt = (x, y) => {
        const at = y * view.bytesPerLine + x * (view.bitsPerPixel / 8);
        let pixel = 0;
        for (let i = 0; i < view.bitsPerPixel / 8; i += 1) pixel |= bytes[at + i] << (8 * i);
        return pixel >>> 0;
      };
      for (let y = 0; y < outH; y += 1) {
        for (let x = 0; x < outW; x += 1) {
          const srcPixel = pixelAt(Math.min(screenW - 1, Math.floor(x / scale)), Math.min(screenH - 1, Math.floor(y / scale)));
          const at = (y * outW + x) * 4;
          pixels[at] = channel(BigInt(view.blueMask), srcPixel);
          pixels[at + 1] = channel(BigInt(view.greenMask), srcPixel);
          pixels[at + 2] = channel(BigInt(view.redMask), srcPixel);
          pixels[at + 3] = 255;
        }
      }
      const { deflateSync } = await import("node:zlib");
      const png = encodePng(pixels, outW, outH, (buf) => deflateSync(buf));
      return { ok: true, width: outW, height: outH, png: png.toString("base64"), ran, windows: 1 };
    } finally {
      XDestroyImage(image);
    }
  }

  reply({ ok: true, ready: true, desktop: "X11" });
  let buffer = "";
  let busy = Promise.resolve();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const at = buffer.indexOf("\n");
      if (at < 0) {
        if (Buffer.byteLength(buffer, "utf8") > MAX_REQUEST_LINE_BYTES) {
          buffer = "";
          reply({ ok: false, error: "the request line exceeded the helper's size limit" });
        }
        return;
      }
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, "utf8") > MAX_REQUEST_LINE_BYTES) {
        reply({ ok: false, error: "the request line exceeded the helper's size limit" });
        continue;
      }
      if (line === '{"stop":true}') {
        stopRequested = true;
        continue;
      }
      busy = busy.then(async () => {
        let request;
        try { request = JSON.parse(line); } catch { reply({ ok: false, error: "the batch was not readable JSON" }); return; }
        const batchActions = Array.isArray(request.actions) ? request.actions : [];
        try {
          // Target application identity is not implemented on X11: a probe says so, and a batch
          // that requires an approved app key fails closed instead of running unchecked.
          if (request.target === true) {
            reply({ ok: true, target: null });
            return;
          }
          if (typeof request.expectedAppKey === "string" && request.expectedAppKey) {
            reply({ ok: false, error: "the target application identity is not available on this platform; the batch was not run", ran: [] });
            return;
          }
          const result = await runBatch(batchActions, request.maxWidth || 1280, Number(request.deadlineMs) || 0);
          if (result && result.ok === false) {
            if (lastStarted) result.started = lastStarted;
            if (Array.isArray(result.ran)) {
              result.remaining = Math.max(0, batchActions.length - result.ran.length - (lastStarted ? 1 : 0));
            }
          }
          reply({ ...result, desktop: "X11" });
        } catch (error) {
          // A batch that throws after some actions ran still reports what completed and what was
          // in flight, so the service can separate completed from possibly-effective actions.
          const ran = Array.isArray(currentRan) ? currentRan : [];
          const started = lastStarted;
          reply({
            ok: false,
            error: `the worker failed: ${error instanceof Error ? error.message : String(error)}`,
            ran,
            ...(started ? { started } : {}),
            remaining: Math.max(0, batchActions.length - ran.length - (started ? 1 : 0)),
          });
        }
      });
    }
  });
  process.stdin.on("end", () => { XCloseDisplay(display); process.exit(0); });
}

// Only run the X11 helper when this file is the process entry point; importing the module for its
// pure helpers (coordinate scaling, takeover checks) must not open a display or read stdin.
const isEntryPoint = typeof process.argv[1] === "string"
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  main().catch((error) => {
    reply({ ok: false, error: `the helper failed: ${error instanceof Error ? error.message : String(error)}` });
  });
}
