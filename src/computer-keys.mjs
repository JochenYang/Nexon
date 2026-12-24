/**
 * Shared key-name normalization for the `computer` helpers (Windows and Linux). Models write key
 * chords in several common spellings; each helper maps the normalized token to its own key code.
 * `plus` expands to shift + `=` because a key chord cannot carry a literal plus separator.
 */
"use strict";

const SYMBOL_NAMES = {
  minus: "-",
  equal: "=",
  equals: "=",
  comma: ",",
  period: ".",
  dot: ".",
  slash: "/",
  semicolon: ";",
  apostrophe: "'",
  quote: "'",
  leftbracket: "[",
  bracketleft: "[",
  openbracket: "[",
  rightbracket: "]",
  bracketright: "]",
  closebracket: "]",
  backslash: "\\",
  grave: "`",
  backquote: "`",
};

export function normalizeKeyName(raw) {
  const original = String(raw ?? "").trim().toLowerCase();
  if (!original) return "";
  if (SYMBOL_NAMES[original] !== undefined) return SYMBOL_NAMES[original];
  // These are key symbols themselves, not names whose separators can be stripped.
  if (original === "-" || original === "_") return original;
  const compact = original.replace(/[\s_-]+/g, "");
  if (compact === "arrowup") return "up";
  if (compact === "arrowdown") return "down";
  if (compact === "arrowleft") return "left";
  if (compact === "arrowright") return "right";
  if (compact === "pageup" || compact === "pgup") return "pageup";
  if (compact === "pagedown" || compact === "pgdn" || compact === "pgdown") return "pagedown";
  if (compact === "escape") return "esc";
  if (compact === "return") return "enter";
  if (compact === "backspace") return "back";
  if (compact === "delete") return "del";
  if (compact === "spacebar") return "space";
  if (compact === "control") return "ctrl";
  if (compact === "option") return "alt";
  if (compact === "plus") return "plus";
  if (SYMBOL_NAMES[compact] !== undefined) return SYMBOL_NAMES[compact];
  const numpad = compact.match(/^(?:numpad|keypad|kp)([0-9])$/);
  if (numpad) return `num${numpad[1]}`;
  const numOp = compact.match(/^(?:numpad|keypad|kp)(add|plus|subtract|minus|multiply|star|divide|slash|decimal|dot|period|enter)$/);
  if (numOp) {
    const op = numOp[1];
    if (op === "add" || op === "plus") return "numadd";
    if (op === "subtract" || op === "minus") return "numsubtract";
    if (op === "multiply" || op === "star") return "nummultiply";
    if (op === "divide" || op === "slash") return "numdivide";
    if (op === "enter") return "enter";
    return "numdecimal";
  }
  return compact;
}

/** Splits a chord into normalized key tokens; `plus` adds shift before `=`. */
export function normalizeKeyChord(keys) {
  const parts = String(keys ?? "").toLowerCase().split("+").map((part) => part.trim()).filter(Boolean);
  const out = [];
  for (const part of parts) {
    const name = normalizeKeyName(part);
    if (!name) continue;
    if (name === "plus") {
      if (!out.includes("shift")) out.push("shift");
      out.push("=");
    } else if (name === "_") {
      if (!out.includes("shift")) out.push("shift");
      out.push("-");
    } else {
      out.push(name);
    }
  }
  return out;
}

export function unknownKeyError(keys) {
  return `key action names a key this helper does not know: ${String(keys ?? "")}; use names such as ctrl, shift, alt, enter, esc, tab, arrows, letters, digits, F1-F12, num0-num9, pageup, pagedown, minus, plus`;
}
