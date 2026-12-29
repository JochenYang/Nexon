/**
 * Shared key-name normalization for the `computer` helpers (Windows and Linux). Models write key
 * chords in several common spellings; each helper maps the normalized token to its own key code.
 * `plus` expands to shift + `=` because a key chord cannot carry a literal plus separator.
 */
"use strict";

/**
 * Programs a launch may never start, matched by the file's name without its extension so a bare
 * `powershell` or `cmd` (Windows appends `.exe`) is caught the same as `powershell.exe`. Terminals
 * first — driving one by sight is the bash tool's job done properly — plus every interpreter or
 * loader that can run a command from its arguments (`wsl -e bash`, `python -c …`, `node -e …`,
 * `mshta`, `rundll32`). GUI applications are what launch is for; anything that executes text is
 * the bash tool's, judged as shell text.
 */
const TERMINAL_LAUNCH = new Set([
  "cmd", "powershell", "pwsh", "powershell_ise", "wt", "windowsterminal",
  "bash", "sh", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "terminal", "gnome-terminal", "konsole", "xterm",
  "wsl", "conhost",
  "python", "python3", "py", "pyw", "pythonw",
  "node", "deno", "bun",
  "ruby", "perl", "php",
  "java", "javaw", "jshell",
  "mshta", "rundll32", "regsvr32", "certutil", "bitsadmin",
  "curl", "wget", "msiexec",
  "cscript", "wscript",
  "env", "xargs", "nohup", "setsid", "timeout", "stdbuf", "watch", "awk", "gawk", "mawk",
  "find", "make", "nc", "ncat", "socat", "dd",
]);

/**
 * File types a launch never starts: scripts and launcher shims run commands from their text or
 * hand off to another program, so launching one is a terminal by another name.
 */
const SCRIPT_LAUNCH_EXTENSIONS = new Set([
  ".bat", ".cmd", ".ps1", ".psm1", ".psd1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh",
  ".hta", ".lnk", ".msc", ".scr", ".pif", ".com", ".reg",
]);

/**
 * Why a program path may never be launched on the desktop (a terminal, interpreter or script), or
 * null when it may. Used both on the requested path and on a path resolved through a shortcut, so
 * a harmless-looking shortcut cannot hand off to a terminal.
 */
export function launchForbiddenReason(programPath) {
  const raw = String(programPath ?? "").trim();
  if (!raw) return null;
  // Windows ignores trailing dots and spaces in a file name (`cmd.exe.` runs cmd.exe), so the
  // name is stripped of them before it is judged; a name that is only dots is refused outright.
  const name = (raw.split(/[\\/]/).pop() ?? "").trim().replace(/[.\s]+$/g, "").toLowerCase();
  if (!name) return "launching a program with no usable name is refused: run commands through the bash tool instead";
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  if (TERMINAL_LAUNCH.has(stem) || TERMINAL_LAUNCH.has(name)) {
    return `launching ${name} by sight is refused: run commands through the bash tool instead`;
  }
  if (SCRIPT_LAUNCH_EXTENSIONS.has(ext)) {
    return `launching ${name} by sight is refused: scripts and launchers run commands, so use the bash tool instead`;
  }
  return null;
}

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
  // One name for the Windows/Super key, so risk checks and both helpers agree on what it presses.
  if (compact === "win" || compact === "windows" || compact === "super" || compact === "meta" || compact === "cmd" || compact === "command" || compact === "lwin" || compact === "rwin") {
    return "win";
  }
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
