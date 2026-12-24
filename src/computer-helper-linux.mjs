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
import { encodePng } from "./computer-helper.mjs";
import { normalizeKeyChord, normalizeKeyName, unknownKeyError } from "./computer-keys.mjs";

const reply = (value) => process.stdout.write(JSON.stringify(value) + "\n");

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
  const XTestFakeMotionEvent = xtest.func("int XTestFakeMotionEvent(void* display, int screenNumber, int x, int y, uint32_t delay)");
  const XTestFakeRelativeMotionEvent = xtest.func("int XTestFakeRelativeMotionEvent(void* display, int screenNumber, int dx, int dy, uint32_t delay)");
  const XTestFakeButtonEvent = xtest.func("int XTestFakeButtonEvent(void* display, uint32_t button, int isPress, uint32_t delay)");
  const XTestFakeKeyEvent = xtest.func("int XTestFakeKeyEvent(void* display, uint32_t keycode, int isPress, uint32_t delay)");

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
    data: "void*", byteOrder: "int", bitmapUnit: "int", bitmapPad: "int", depth: "int",
    bytesPerLine: "int", bitsPerPixel: "int",
    redMask: "uint64_t", greenMask: "uint64_t", blueMask: "uint64_t",
  });

  const KEY_SYM = {
    pageup: "Prior", pagedown: "Next", left: "Left", up: "Up", right: "Right", down: "Down",
    esc: "Escape", back: "BackSpace", enter: "Return", tab: "Tab", space: "space",
    shift: "Shift_L", ctrl: "Control_L", alt: "Alt_L", del: "Delete", home: "Home", end: "End",
    num0: "KP_0", num1: "KP_1", num2: "KP_2", num3: "KP_3", num4: "KP_4",
    num5: "KP_5", num6: "KP_6", num7: "KP_7", num8: "KP_8", num9: "KP_9",
    numadd: "KP_Add", numsubtract: "KP_Subtract", nummultiply: "KP_Multiply", numdivide: "KP_Divide", numdecimal: "KP_Decimal",
    "-": "minus", "=": "equal", ",": "comma", ".": "period", "/": "slash", ";": "semicolon",
    "'": "apostrophe", "[": "bracketleft", "]": "bracketright", "\\": "backslash", "`": "grave",
  };
  const keycodeFor = (rawName) => {
    const lower = normalizeKeyName(rawName);
    const keysymName = KEY_SYM[lower] !== undefined ? KEY_SYM[lower]
      : /^[a-z0-9]$/.test(lower) ? lower
      : /^f([1-9]|1[0-2])$/.test(lower) ? lower.toUpperCase()
      : lower;
    const keysym = XStringToKeysym(keysymName);
    return keysym ? Number(XKeysymToKeycode(display, keysym)) : 0;
  };
  // `type` receives literal characters rather than chord names: keep spaces and symbols exact,
  // and hold shift for the upper half of a US layout.
  const SHIFTED_CHARS = {
    "~": "`", "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
    "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", '"': "'", "<": ",", ">": ".", "?": "/",
  };
  const typeKeysymName = (ch) => {
    if (ch === " ") return "space";
    if (KEY_SYM[ch] !== undefined) return KEY_SYM[ch];
    if (/^[a-z0-9]$/.test(ch)) return ch;
    return ch;
  };
  const typeKeycode = (ch) => {
    const keysym = XStringToKeysym(typeKeysymName(ch));
    return keysym ? Number(XKeysymToKeycode(display, keysym)) : 0;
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

  async function runBatch(actions, maxWidth) {
    const ran = [];
    const frameScale = Math.min(1, maxWidth / Math.max(1, screenW));
    const buttonNumber = (button) => (button === "right" ? 3 : button === "middle" ? 2 : 1);
    const toScreen = (x, y) => ({
      x: Math.round(Math.max(0, Math.min(x, screenW - 1))),
      y: Math.round(Math.max(0, Math.min(y, screenH - 1))),
    });
    for (const action of actions) {
      const kind = action?.kind;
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
          XTestFakeRelativeMotionEvent(display, 0, Math.round(action.dx / frameScale), Math.round(action.dy / frameScale), 0);
        } else {
          const p = toScreen(action.x, action.y);
          XTestFakeMotionEvent(display, 0, p.x, p.y, 0);
        }
      } else if (kind === "drag") {
        const from = toScreen(action.x, action.y);
        const to = toScreen(action.x2, action.y2);
        XTestFakeMotionEvent(display, 0, from.x, from.y, 0);
        XTestFakeButtonEvent(display, buttonNumber(action.button), 1, 0);
        XTestFakeMotionEvent(display, 0, to.x, to.y, 0);
        XTestFakeButtonEvent(display, buttonNumber(action.button), 0, 0);
      } else if (kind === "stroke") {
        const pts = Array.isArray(action.points) ? action.points : [];
        if (pts.length >= 2) {
          const p0 = toScreen(pts[0].x, pts[0].y);
          XTestFakeMotionEvent(display, 0, p0.x, p0.y, 0);
          XTestFakeButtonEvent(display, buttonNumber(action.button), 1, 0);
          for (let i = 1; i < pts.length; i += 1) {
            const a = pts[i - 1];
            const b = pts[i];
            const dist = Math.hypot(b.x - a.x, b.y - a.y);
            const steps = Math.max(1, Math.min(40, Math.ceil(dist / 6)));
            for (let s = 1; s <= steps; s += 1) {
              const t = s / steps;
              const p = toScreen(Math.round(a.x + (b.x - a.x) * t), Math.round(a.y + (b.y - a.y) * t));
              XTestFakeMotionEvent(display, 0, p.x, p.y, 0);
            }
          }
          XTestFakeButtonEvent(display, buttonNumber(action.button), 0, 0);
        }
      } else if (kind === "scroll") {
        const p = toScreen(action.x ?? 0, action.y ?? 0);
        XTestFakeMotionEvent(display, 0, p.x, p.y, 0);
        const button = (action.delta ?? 3) > 0 ? 5 : 4;
        const times = Math.min(20, Math.max(1, Math.abs(Math.trunc(action.delta ?? 3))));
        for (let i = 0; i < times; i += 1) {
          XTestFakeButtonEvent(display, button, 1, 0);
          XTestFakeButtonEvent(display, button, 0, 0);
        }
      } else if (kind === "type") {
        for (const ch of String(action.text ?? "")) {
          const shifted = SHIFTED_CHARS[ch];
          const upper = ch >= "A" && ch <= "Z";
          const base = shifted ?? (upper ? ch.toLowerCase() : ch);
          const code = typeKeycode(base);
          if (!code) return { ok: false, error: `type cannot press ${JSON.stringify(ch)} on this keyboard`, ran };
          const needShift = Boolean(shifted) || upper;
          if (needShift) XTestFakeKeyEvent(display, keycodeFor("shift"), 1, 0);
          XTestFakeKeyEvent(display, code, 1, 0);
          XTestFakeKeyEvent(display, code, 0, 0);
          if (needShift) XTestFakeKeyEvent(display, keycodeFor("shift"), 0, 0);
        }
      } else if (kind === "key") {
        const parts = normalizeKeyChord(action.keys);
        const codes = parts.map(keycodeFor);
        if (parts.length === 0 || codes.some((c) => c === 0)) {
          return { ok: false, error: unknownKeyError(action.keys), ran };
        }
        for (const code of codes) XTestFakeKeyEvent(display, code, 1, 0);
        for (const code of [...codes].reverse()) XTestFakeKeyEvent(display, code, 0, 0);
      } else if (kind === "wait") {
        await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(0, action.ms ?? 0), 10_000)));
      } else if (kind === "screenshot") {
        // Taken after the batch; nothing to send.
      } else if (kind === "launch") {
        const { spawn } = await import("node:child_process");
        const child = spawn(String(action.path), Array.isArray(action.args) ? action.args.map(String) : [], {
          detached: true, stdio: "ignore", env: { ...process.env },
        });
        child.on("error", () => { /* reported by the next screenshot being unchanged */ });
        child.unref();
      } else if (kind === "tree" || kind === "invoke" || kind === "set_value" || kind === "activate") {
        return { ok: false, error: `${kind} is currently supported on Windows only; use screenshot + coordinates on Linux`, ran };
      } else {
        return { ok: false, error: `unknown action kind: ${String(kind)}`, ran };
      }
      XFlush(display);
      ran.push(kind);
    }

    const image = XGetImage(display, root, 0, 0, screenW, screenH, 0xffffffffffffffffn, 2); // ZPixmap
    if (!image) return { ok: false, error: "the root window could not be captured", ran };
    const scale = Math.min(1, maxWidth / Math.max(1, screenW));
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
      if (at < 0) return;
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      busy = busy.then(async () => {
        let request;
        try { request = JSON.parse(line); } catch { reply({ ok: false, error: "the batch was not readable JSON" }); return; }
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
          const result = await runBatch(Array.isArray(request.actions) ? request.actions : [], request.maxWidth || 1280);
          reply({ ...result, desktop: "X11" });
        } catch (error) {
          reply({ ok: false, error: `the worker failed: ${error instanceof Error ? error.message : String(error)}` });
        }
      });
    }
  });
  process.stdin.on("end", () => { XCloseDisplay(display); process.exit(0); });
}

main().catch((error) => {
  reply({ ok: false, error: `the helper failed: ${error instanceof Error ? error.message : String(error)}` });
});
