/**
 * The Windows desktop helper for the `computer` tool.
 *
 * One long-lived process serving batches over its own stdin/stdout: one JSON request per line in,
 * one JSON answer per line out. Batches run on the person's real desktop with the system mouse
 * and keyboard (SendInput): the live screen is captured directly (`StretchBlt`), so hardware
 * accelerated apps, browsers and custom-drawn apps show and receive input the way the person
 * sees them. A hidden shadow desktop cannot be used for this — the OS drops mouse input on a
 * desktop that is not the active input desktop, and browsers/custom-rendered apps do not paint
 * into it.
 *
 * Because the real pointer and keyboard are used, every batch yields to the person: input is
 * refused while they are using the mouse or keyboard, and physical input during a batch stops it
 * (takeover). Actions on Nexon's own window are refused.
 *
 * Lifecycle: the service starts this process when the first batch is asked for and keeps it for
 * as long as the service lives. Later batches cost a few milliseconds.
 *
 * Input the OS will not deliver ends the batch as refused, naming the actions that did land.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { launchForbiddenReason, normalizeKeyChord, unknownKeyError } from "./computer-keys.mjs";

const reply = (value) => process.stdout.write(JSON.stringify(value) + "\n");

/** A focused control whose name says Enter/Space may send, delete, pay or submit. */
const RISK_CONTROL_NAME = /\b(send|submit|delete|remove|pay|purchase|buy|transfer|post|publish|confirm|erase|discard|captcha|recaptcha|hcaptcha|install|login|sign\s+in|log\s+in|allow|agree|upload|change\s+password)\b|发送|提交|删除|移除|支付|付款|购买|转账|发布|确认|验证码|安装|登录|登陆|允许|同意|上传|保存密码|修改密码/i;

/** Whether a desktop name is the interactive unlocked input desktop. */
export function desktopNameUnlocked(name) {
  return String(name ?? "").replace(/\0/g, "").trim() === "Default";
}

/** Largest single JSON request line the helpers accept, in bytes. */
export const MAX_REQUEST_LINE_BYTES = 4 * 1024 * 1024;
/** Screenshot frames are capped at this width regardless of what the caller asks for. */
export const MAX_CAPTURE_WIDTH = 1280;
/** Largest text one `get_text` invoke may return, in characters. */
const MAX_HELPER_TEXT_CHARS = 20_000;
/** Largest single JSON line the UIA worker may send, in bytes; aligned with the service cap. */
export const MAX_UIA_LINE_BYTES = 8 * 1024 * 1024;

/**
 * The snapshot number an element action is bound to. The model holds the read it was last shown,
 * so the request carries that number (`expectTableSnapshot` / `expectTreeSnapshot`); 0 means the
 * caller never saw a read that could have listed this id and the action must be refused.
 */
export function expectedSnapshotForElement(elementId, expectTableSnapshot, expectTreeSnapshot) {
  const id = String(elementId ?? "").trim();
  const raw = id.startsWith("#") ? Number(expectTableSnapshot) : Number(expectTreeSnapshot);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/** Clamps a requested screenshot width into the supported range. */
export function clampMaxWidth(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return MAX_CAPTURE_WIDTH;
  return Math.max(1, Math.min(MAX_CAPTURE_WIDTH, Math.floor(n)));
}

/**
 * Splits text into UTF-16 code units: Windows KEYEVENTF_UNICODE takes one `wScan` code unit per
 * input, so a non-BMP character is two inputs (its surrogate pair), never one overflowing value.
 */
export function typeCodeUnits(text) {
  const raw = String(text ?? "");
  const units = new Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) units[i] = raw.charCodeAt(i);
  return units;
}

/** Cache key for a tree read: one conversation, one application instance, one window handle. */
export function treeSnapshotKey(scope, appKey, hwnd) {
  return `${String(scope ?? "")}\u0000${String(appKey ?? "")}\u0000${String(hwnd ?? "")}`;
}

/**
 * The diff text for a show_diff tree read, or null when the full tree must be returned (first
 * read, either side truncated, or limits changed). An empty current tree still yields deletions
 * from the previous tree rather than falling back to "no readable UI elements".
 */
export function treeShowDiff(previous, treeFull, truncated, limits) {
  if (!previous || previous.truncated || truncated) return null;
  if (previous.maxElements !== limits.maxElements || previous.maxDepth !== limits.maxDepth) return null;
  return diffTreeLines(previous.text ?? "", treeFull ?? "");
}

/** Visible windows whose title contains the requested text (case-insensitive). */
export function matchVisibleWindows(windows, wantedTitle) {
  const wanted = String(wantedTitle ?? "").trim().toLowerCase();
  if (!wanted) return [];
  const list = Array.isArray(windows) ? windows : [];
  return list.filter((win) => String(win?.title ?? "").toLowerCase().includes(wanted));
}

/** Whether a batch deadline has passed. Zero means no deadline. */
export function deadlineReached(deadlineAt, now = Date.now()) {
  return deadlineAt > 0 && now >= deadlineAt;
}

function startMenuDirs(env = process.env) {
  const dirs = [];
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs"));
  if (env.ProgramData) dirs.push(path.join(env.ProgramData, "Microsoft", "Windows", "Start Menu", "Programs"));
  return dirs;
}

function listShortcutFiles(dirs, limit = 500) {
  const files = [];
  const walk = (dir, depth) => {
    if (files.length >= limit || depth > 6) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= limit) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".lnk")) files.push(full);
    }
  };
  for (const dir of dirs) walk(dir, 0);
  return files;
}

const SHORTCUT_TARGETS_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  "$ms=New-Object IO.MemoryStream",
  "[Console]::OpenStandardInput().CopyTo($ms)",
  "$lines=[Text.Encoding]::UTF8.GetString($ms.ToArray()).Split(\"`n\")",
  "$w=New-Object -ComObject WScript.Shell",
  "$out=@()",
  "for($i=0;$i -lt $lines.Count;$i++){",
  "  $p=$lines[$i].Trim(); if(!$p){continue}",
  "  try{ $s=$w.CreateShortcut($p); $t=$s.TargetPath; if($t -and (Test-Path -LiteralPath $t)){ $out += ([string]$i + \"`t\" + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t))) } }catch{}",
  "}",
  "[Console]::Out.Write(($out -join \"`n\"))",
].join("\n");

function resolveShortcutTargets(shortcuts, runPowerShell = defaultRunPowerShell) {
  const targets = new Map();
  if (shortcuts.length === 0) return targets;
  let output;
  try { output = runPowerShell(shortcuts); } catch { return targets; }
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const index = Number(line.slice(0, tab));
    if (!Number.isInteger(index) || index < 0 || index >= shortcuts.length) continue;
    const target = Buffer.from(line.slice(tab + 1).trim(), "base64").toString("utf8");
    if (target) targets.set(index, target);
  }
  return targets;
}

function defaultRunPowerShell(shortcuts) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", SHORTCUT_TARGETS_SCRIPT], {
    encoding: "utf8",
    input: shortcuts.join("\n"),
    windowsHide: true,
    timeout: 8000,
    env: process.env,
  });
}

/**
 * Resolves a launch target that does not exist as written through the installed app's Start
 * Menu shortcut. Models often know the app name or a guessed Program Files path, while the app
 * is installed on another drive and only registered by a shortcut; matching the target's program
 * name (or the shortcut's own name) finds the real executable without opening the Start Menu.
 */
export function launchResolution(requested, options = {}) {
  const clean = String(requested ?? "").trim().replace(/^"(.*)"$/, "$1");
  if (!clean || clean.includes("\0")) return "";
  if ((options.platform ?? process.platform) !== "win32") return "";
  const exists = options.exists ?? fs.existsSync;
  if (/\.lnk$/i.test(clean) && exists(clean)) {
    const targets = resolveShortcutTargets([clean], options.runPowerShell);
    return targets.get(0) ?? "";
  }
  if (exists(clean)) return "";
  const stem = path.win32.basename(clean).replace(/\.[^.]+$/, "").toLowerCase();
  if (!stem) return "";
  const dirs = options.startMenuDirs ?? startMenuDirs(options.env ?? process.env);
  const shortcuts = listShortcutFiles(dirs, options.maxShortcuts ?? 500);
  const targets = resolveShortcutTargets(shortcuts, options.runPowerShell);
  let byShortcutName = "";
  for (const [index, shortcut] of shortcuts.entries()) {
    const target = targets.get(index);
    if (!target) continue;
    const targetStem = path.win32.basename(target).replace(/\.[^.]+$/, "").toLowerCase();
    if (targetStem === stem) return target;
    const shortcutStem = path.win32.basename(shortcut).replace(/\.[^.]+$/, "").toLowerCase();
    if (shortcutStem === stem && !byShortcutName) byShortcutName = target;
  }
  return byShortcutName;
}

const INPUT_STRUCT_FIELDS = {
  type: "uint32_t", padding: "uint32_t",
  dx: "int32_t", dy: "int32_t", mouseData: "uint32_t", dwFlags: "uint32_t", time: "uint32_t", dwExtraInfo: "uintptr_t",
};
const KEYBD_FIELDS = {
  type: "uint32_t", padding: "uint32_t",
  wVk: "uint16_t", wScan: "uint16_t", dwFlags: "uint32_t", time: "uint32_t", padding2: "uint32_t", dwExtraInfo: "uintptr_t",
  // The INPUT union is as wide as its widest member (40 bytes on x64); a 32-byte keyboard
  // array is rejected whole by SendInput, so the struct carries the same tail padding.
  tail: "uint64_t",
};

/**
 * The struct layouts, registered once per process. koffi keeps a type table by name, and
 * registering the same name twice throws, so every batch shares these instead of defining them
 * again.
 */
const KOFFI_TYPES = new WeakMap();
function koffiTypes(koffi) {
  const cached = KOFFI_TYPES.get(koffi);
  if (cached) return cached;
  const types = {
    MouseInput: koffi.struct("MouseInput40", INPUT_STRUCT_FIELDS),
    KeyboardInput: koffi.struct("KeyboardInput40", KEYBD_FIELDS),
    POINT: koffi.struct("POINT", { x: "int32_t", y: "int32_t" }),
    LASTINPUTINFO: koffi.struct("LASTINPUTINFO", { cbSize: "uint32_t", dwTime: "uint32_t" }),
    STARTUPINFOW: koffi.struct("STARTUPINFOW", {
      cb: "uint32_t", lpReserved: "const wchar_t*", lpDesktop: "wchar_t*", lpTitle: "wchar_t*",
      dwX: "uint32_t", dwY: "uint32_t", dwXSize: "uint32_t", dwYSize: "uint32_t",
      dwXCountChars: "uint32_t", dwYCountChars: "uint32_t", dwFillAttribute: "uint32_t", dwFlags: "uint32_t",
      wShowWindow: "uint16_t", cbReserved2: "uint16_t", lpReserved2: "void*", hStdInput: "void*", hStdOutput: "void*", hStdError: "void*",
    }),
    PROCESS_INFORMATION: koffi.struct("PROCESS_INFORMATION", {
      hProcess: "void*", hThread: "void*", dwProcessId: "uint32_t", dwThreadId: "uint32_t",
    }),
    WNDENUMPROC: koffi.proto("int WNDENUMPROC(void* hwnd, void* lParam)"),
  };
  KOFFI_TYPES.set(koffi, types);
  return types;
}

/** Width and height, in screen pixels, of the box a settle check watches around the last action point. */
export const SETTLE_REGION_W = 560;
export const SETTLE_REGION_H = 420;

/**
 * The part of the screen a settle check watches: a fixed box centred on the last action point,
 * clamped inside the screen. Null means watch the whole screen (no point, or the screen is no
 * larger than the box). A change elsewhere on screen — a clock, a blinking caret in another
 * window — then cannot make an action look like it changed something.
 */
export function settleRegion(point, screenW, screenH, regionW = SETTLE_REGION_W, regionH = SETTLE_REGION_H) {
  if (!point || !(screenW > 0) || !(screenH > 0)) return null;
  const w = Math.min(screenW, regionW);
  const h = Math.min(screenH, regionH);
  if (w >= screenW && h >= screenH) return null;
  const x = Math.max(0, Math.min(screenW - w, Math.round(point.x - w / 2)));
  const y = Math.max(0, Math.min(screenH - h, Math.round(point.y - h / 2)));
  return { x, y, w, h };
}

/**
 * Line-level difference between two UI Automation tree texts. Lines are keyed by their runtime id
 * (`[id]`), so an unchanged control keeps its line even when its position in the tree moves; lines
 * are marked `+` added, `~` changed and `-` removed. Unchanged lines are omitted.
 */
export function diffTreeLines(previous, current) {
  const parse = (text) => {
    const rows = [];
    for (const line of String(text ?? "").split("\n")) {
      if (!line.trim()) continue;
      const match = line.match(/^(\s*)\[([^\]]+)\]\s?(.*)$/);
      rows.push(match
        ? { key: match[2], line }
        : { key: `line:${rows.length}:${line}`, line });
    }
    return rows;
  };
  const before = new Map(parse(previous).map((row) => [row.key, row.line]));
  const after = new Map(parse(current).map((row) => [row.key, row.line]));
  const out = [];
  let added = 0;
  let changed = 0;
  let removed = 0;
  for (const row of parse(current)) {
    const old = before.get(row.key);
    if (old === undefined) {
      out.push(`+ ${row.line}`);
      added += 1;
    } else if (old !== row.line) {
      out.push(`~ ${row.line}`);
      changed += 1;
    }
  }
  for (const row of parse(previous)) {
    if (!after.has(row.key)) {
      out.push(`- ${row.line}`);
      removed += 1;
    }
  }
  if (out.length === 0) return "no changes";
  return `${added} added, ${changed} changed, ${removed} removed\n${out.join("\n")}`;
}

/**
 * The key that identifies one running application instance: executable path (case-insensitive on
 * Windows) together with the process start time. A relaunched program or a different one gets a
 * different key, so a session grant for it is no longer matched.
 */
export function appIdentityKey(exePath, startedAt) {
  return crypto.createHash("sha256").update(`${String(exePath).toLowerCase()}|${String(startedAt)}`).digest("hex").slice(0, 32);
}

/** Creates a persistent batch runner bound to the active (foreground) desktop. */
function createDesktopRunner(koffi, { foreground = true, onOverlay = null } = {}) {
  const user32 = koffi.load("user32.dll");
  const gdi32 = koffi.load("gdi32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  let DwmGetWindowAttribute = null;
  try {
    const dwmapi = koffi.load("dwmapi.dll");
    DwmGetWindowAttribute = dwmapi.func("int32_t DwmGetWindowAttribute(void* hwnd, uint32_t dwAttribute, void* pvAttribute, uint32_t cbAttribute)");
  } catch {
    DwmGetWindowAttribute = null;
  }
  const types = koffiTypes(koffi);
  const GetSystemMetrics = user32.func("int GetSystemMetrics(int nIndex)");
  const SendInput = user32.func("uint32_t SendInput(uint32_t cInputs, void* pInputs, int cbSize)");
  const GetLastInputInfo = user32.func("int GetLastInputInfo(void* plii)");
  const GetAsyncKeyState = user32.func("int16_t GetAsyncKeyState(int vKey)");
  const WindowFromPoint = user32.func("void* WindowFromPoint(POINT pt)");
  const GetAncestor = user32.func("void* GetAncestor(void* hwnd, uint32_t gaFlags)");
  const IsIconic = user32.func("int IsIconic(void* hWnd)");
  const ShowWindow = user32.func("int ShowWindow(void* hWnd, int nCmdShow)");
  const OpenInputDesktop = user32.func("void* OpenInputDesktop(uint32_t dwFlags, int fInherit, uint32_t dwDesiredAccess)");
  const CloseDesktop = user32.func("int CloseDesktop(void* hDesktop)");
  const GetUserObjectInformationW = user32.func("int GetUserObjectInformationW(void* hObj, int nIndex, void* pvInfo, uint32_t nLength, void* lpnLengthNeeded)");
  const GetForegroundWindow = user32.func("void* GetForegroundWindow()");
  const GetCursorPos = user32.func("int GetCursorPos(void* lpPoint)");
  const SetForegroundWindow = user32.func("int SetForegroundWindow(void* hWnd)");
  const GetDC = user32.func("void* GetDC(void* hWnd)");
  const ReleaseDC = user32.func("int ReleaseDC(void* hWnd, void* hDC)");
  const CreateCompatibleDC = gdi32.func("void* CreateCompatibleDC(void* hdc)");
  const CreateCompatibleBitmap = gdi32.func("void* CreateCompatibleBitmap(void* hdc, int cx, int cy)");
  const SelectObject = gdi32.func("void* SelectObject(void* hdc, void* h)");
  const BitBlt = gdi32.func("int BitBlt(void* hdcDest, int xDest, int yDest, int cx, int cy, void* hdcSrc, int xSrc, int ySrc, uint32_t rop)");
  const StretchBlt = gdi32.func("int StretchBlt(void* hdcDest, int xDest, int yDest, int wDest, int hDest, void* hdcSrc, int xSrc, int ySrc, int wSrc, int hSrc, uint32_t rop)");
  const SetStretchBltMode = gdi32.func("int SetStretchBltMode(void* hdc, int mode)");
  const DeleteObject = gdi32.func("int DeleteObject(void* ho)");
  const DeleteDC = gdi32.func("int DeleteDC(void* hdc)");
  const GetDIBits = gdi32.func("int GetDIBits(void* hdc, void* hbm, uint32_t start, uint32_t lines, void* bits, void* info, uint32_t usage)");
  const EnumWindows = user32.func("int EnumWindows(void* lpEnumFunc, void* lParam)");
  const EnumChildWindows = user32.func("int EnumChildWindows(void* hWndParent, void* lpEnumFunc, void* lParam)");
  const IsWindowVisible = user32.func("int IsWindowVisible(void* hWnd)");
  const GetWindowRect = user32.func("int GetWindowRect(void* hWnd, void* lpRect)");
  const GetWindowTextW = user32.func("int GetWindowTextW(void* hWnd, void* lpString, int nMaxCount)");
  const GetClassNameW = user32.func("int GetClassNameW(void* hWnd, void* lpClassName, int nMaxCount)");
  const ScreenToClient = user32.func("int ScreenToClient(void* hWnd, void* lpPoint)");
  const PostMessageW = user32.func("int PostMessageW(void* hWnd, uint32_t Msg, uintptr_t wParam, intptr_t lParam)");
  const GetFocus = user32.func("void* GetFocus()");
  const SetFocus = user32.func("void* SetFocus(void* hWnd)");
  const SetActiveWindow = user32.func("void* SetActiveWindow(void* hWnd)");
  const BringWindowToTop = user32.func("int BringWindowToTop(void* hWnd)");
  const SetWindowPos = user32.func("int SetWindowPos(void* hWnd, intptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint32_t uFlags)");
  const AttachThreadInput = user32.func("int AttachThreadInput(uint32_t idAttach, uint32_t idAttachTo, int fAttach)");
  const GetCurrentThreadId = kernel32.func("uint32_t GetCurrentThreadId()");
  const GetTickCount = kernel32.func("uint32_t GetTickCount()");
  const GetLastError = kernel32.func("uint32_t GetLastError()");
  const PrintWindow = user32.func("int PrintWindow(void* hWnd, void* hdcBlt, uint32_t nFlags)");
  const GetWindowLongPtrW = user32.func("intptr_t GetWindowLongPtrW(void* hWnd, int nIndex)");
  const GetWindowThreadProcessId = user32.func("uint32_t GetWindowThreadProcessId(void* hWnd, void* lpdwProcessId)");
  const CreateProcessW = kernel32.func("int CreateProcessW(const wchar_t* lpApplicationName, wchar_t* lpCommandLine, void* lpProcessAttributes, void* lpThreadAttributes, int bInheritHandles, uint32_t dwCreationFlags, void* lpEnvironment, const wchar_t* lpCurrentDirectory, void* lpStartupInfo, void* lpProcessInformation)");
  const CloseHandle = kernel32.func("int CloseHandle(void* hObject)");
  const OpenProcess = kernel32.func("void* OpenProcess(uint32_t dwDesiredAccess, int bInheritHandle, uint32_t dwProcessId)");
  const QueryFullProcessImageNameW = kernel32.func("int QueryFullProcessImageNameW(void* hProcess, uint32_t dwFlags, void* lpExeName, void* lpdwSize)");
  const GetProcessTimes = kernel32.func("int GetProcessTimes(void* hProcess, void* lpCreationTime, void* lpExitTime, void* lpKernelTime, void* lpUserTime)");

  const MouseInput = types.MouseInput;
  const KeyboardInput = types.KeyboardInput;
  const sendInputs = (inputs) => {
    // One INPUT array per call; mouse and keyboard share the first 8 bytes (the type tag), so
    // one struct layout per kind is enough and each array is sent whole.
    const byKind = new Map();
    for (const input of inputs) {
      const list = byKind.get(input.kind) ?? [];
      list.push(input);
      byKind.set(input.kind, list);
    }
    let sentTotal = 0;
    for (const [kind, list] of byKind) {
      const Struct = kind === "mouse" ? MouseInput : KeyboardInput;
      const ptr = koffi.alloc(Struct, list.length);
      koffi.encode(ptr, koffi.array(Struct, list.length), list.map((input) => input.fields));
      sentTotal += Number(SendInput(list.length, ptr, koffi.sizeof(Struct)));
      koffi.free(ptr);
    }
    return sentTotal;
  };

  const MOUSEEVENTF_MOVE = 0x0001;
  const MOUSEEVENTF_ABSOLUTE = 0x8000;
  const MOUSEEVENTF_WHEEL = 0x0800;
  const KEYEVENTF_KEYUP = 0x0002;
  const KEYEVENTF_UNICODE = 0x0004;
  const VK = {
    back: 0x08, backspace: 0x08, tab: 0x09, enter: 0x0d, return: 0x0d,
    shift: 0x10, ctrl: 0x11, control: 0x11, alt: 0x12, esc: 0x1b, escape: 0x1b,
    win: 0x5b, lwin: 0x5b, rwin: 0x5c,
    space: 0x20, pageup: 0x21, pagedown: 0x22, end: 0x23, home: 0x24,
    left: 0x25, up: 0x26, right: 0x27, down: 0x28, delete: 0x2e, del: 0x2e,
    num0: 0x60, num1: 0x61, num2: 0x62, num3: 0x63, num4: 0x64,
    num5: 0x65, num6: 0x66, num7: 0x67, num8: 0x68, num9: 0x69,
    nummultiply: 0x6a, numadd: 0x6b, numsubtract: 0x6d, numdecimal: 0x6e, numdivide: 0x6f,
    ";": 0xba, "=": 0xbb, ",": 0xbc, "-": 0xbd, ".": 0xbe, "/": 0xbf,
    "`": 0xc0, "[": 0xdb, "\\": 0xdc, "]": 0xdd, "'": 0xde,
  };
  for (let i = 0; i < 12; i += 1) VK[`f${i + 1}`] = 0x70 + i;
  const keyCode = (namePart) => {
    if (VK[namePart] !== undefined) return VK[namePart];
    if (/^[a-z]$/.test(namePart)) return namePart.toUpperCase().charCodeAt(0);
    if (/^[0-9]$/.test(namePart)) return namePart.charCodeAt(0);
    return 0;
  };

  const hwndAddress = (hwnd) => (hwnd ? String(koffi.address(hwnd)) : "0");

  // Retained across batches so subsequent tree/type/key actions keep targeting the last window.
  let lastTopHwnd = null;
  let lastTargetHwnd = null;
  let lastLaunchedPid = 0;
  // The last element table this runner returned: element ids in a new batch resolve against it.
  let lastTable = null;
  // The snapshot numbers of the last table and tree reads: an element action names the read
  // that listed its id, so an id read before another read (in this or another conversation)
  // cannot act on whatever that later read happened to put at the same id.
  let lastTableSnapshot = 0;
  let lastTreeSnapshot = 0;
  // The conversation scope the retained table/tree state belongs to: a batch from another
  // conversation resets the UIA worker and drops the cached reads, so one conversation's ids
  // never resolve in another's.
  let lastScope = null;
  // The app instances that own the element ids most recently read: the numbered `#N` table
  // and the tree's runtime ids are separate registries in the UIA worker, so one cannot wash
  // the other's ownership while an approved app key is in force.
  let lastTableOwnerKey = "";
  let lastTreeOwnerKey = "";
  // The last full tree read for each scope/application/window, for `show_diff` incremental reads.
  const treeSnapshots = new Map();
  // Batch bookkeeping for partial-execution reports: completed kinds and the action in flight.
  let currentRan = [];
  let currentStarted = "";
  let stopRequested = false;
  let batchDeadlineAt = 0;

  // Persistent UIA child process compiled on demand via Windows' built-in .NET Framework csc.exe.
  // Each worker object owns its pending request, line buffer and decoder: callbacks from a child
  // that has already been replaced check that they still belong to the current worker before they
  // touch any state, so a late chunk or exit from an old process cannot answer a new request.
  let uiaWorker = null;

  const findCompiler = () => {
    const winDir = process.env.WINDIR || "C:\\Windows";
    for (const fw of ["Framework64", "Framework"]) {
      const candidate = path.join(winDir, "Microsoft.NET", fw, "v4.0.30319", "csc.exe");
      if (fs.existsSync(candidate)) {
        return { csc: candidate, frameworkDir: path.dirname(candidate) };
      }
    }
    return null;
  };

  const ensureUiaWorker = () => {
    if (uiaWorker && !uiaWorker.dead && uiaWorker.proc.exitCode === null) return { ok: true, worker: uiaWorker };
    const csSourcePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "computer-uia.cs");
    if (!fs.existsSync(csSourcePath)) {
      return { ok: false, error: "UI Automation helper source (computer-uia.cs) is missing" };
    }
    const compiler = findCompiler();
    if (!compiler) {
      return { ok: false, error: "Windows .NET Framework C# compiler (csc.exe) was not found" };
    }
    let source;
    try {
      source = fs.readFileSync(csSourcePath, "utf8");
    } catch (err) {
      return { ok: false, error: `could not read computer-uia.cs: ${err instanceof Error ? err.message : String(err)}` };
    }
    const hash = crypto.createHash("sha256").update(source).digest("hex").slice(0, 12);
    const cacheDir = path.join(os.tmpdir(), "nexon-uia");
    const exePath = path.join(cacheDir, `nexon-uia-${hash}.exe`);
    if (!fs.existsSync(exePath)) {
      fs.mkdirSync(cacheDir, { recursive: true });
      const diskCsPath = path.join(cacheDir, `computer-uia-${hash}.cs`);
      fs.writeFileSync(diskCsPath, source, "utf8");
      const wpfDir = path.join(compiler.frameworkDir, "WPF");
      try {
        execFileSync(
          compiler.csc,
          [
            "/nologo",
            "/optimize",
            "/target:exe",
            `/out:${exePath}`,
            "/r:System.Web.Extensions.dll",
            `/r:${path.join(wpfDir, "UIAutomationClient.dll")}`,
            `/r:${path.join(wpfDir, "UIAutomationTypes.dll")}`,
            `/r:${path.join(wpfDir, "WindowsBase.dll")}`,
            diskCsPath,
          ],
          { windowsHide: true, timeout: 20_000, stdio: "pipe" },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `could not compile UI Automation helper: ${msg}` };
      }
    }
    const worker = {
      proc: null,
      pending: null,
      buffer: "",
      dead: null,
      decoder: new StringDecoder("utf8"),
    };
    const child = spawn(exePath, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    worker.proc = child;
    uiaWorker = worker;
    const isCurrent = () => uiaWorker === worker;
    const failUia = (why) => {
      if (!isCurrent()) return;
      worker.dead = why;
      uiaWorker = null;
      const waiter = worker.pending;
      worker.pending = null;
      try { if (child.exitCode === null) child.kill(); } catch { /* gone */ }
      waiter?.({ ok: false, error: why });
    };
    child.stdout?.on("data", (chunk) => {
      if (!isCurrent()) return;
      worker.buffer += worker.decoder.write(chunk);
      if (Buffer.byteLength(worker.buffer, "utf8") > MAX_UIA_LINE_BYTES) {
        failUia("UI Automation helper output exceeded the helper's size limit");
        return;
      }
      for (;;) {
        const at = worker.buffer.indexOf("\n");
        if (at < 0) return;
        const line = worker.buffer.slice(0, at).trim();
        worker.buffer = worker.buffer.slice(at + 1);
        if (!line) continue;
        if (Buffer.byteLength(line, "utf8") > MAX_UIA_LINE_BYTES) {
          failUia("UI Automation helper output exceeded the helper's size limit");
          return;
        }
        const waiter = worker.pending;
        worker.pending = null;
        if (waiter) {
          try {
            waiter(JSON.parse(line));
          } catch {
            waiter({ ok: false, error: "UI Automation helper returned invalid JSON" });
          }
        }
      }
    });
    child.on("error", (err) => failUia(`UI Automation helper failed to start: ${err.message}`));
    child.on("close", (code) => failUia(`UI Automation helper exited (code ${code ?? "none"})`));
    return { ok: true, worker };
  };

  const requestUia = (payload) => new Promise((resolve) => {
    if (stopRequested) {
      resolve({ ok: false, error: "the batch was stopped by the service; remaining actions were not run" });
      return;
    }
    const started = ensureUiaWorker();
    if (!started.ok) {
      resolve({ ok: false, error: started.error });
      return;
    }
    const worker = started.worker;
    let settled = false;
    let timer = null;
    let stopPoll = null;
    let waiter = null;
    const finish = (answer) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (stopPoll) clearInterval(stopPoll);
      if (worker.pending === waiter) worker.pending = null;
      resolve(answer);
    };
    waiter = (ans) => finish(ans);
    timer = setTimeout(() => {
      if (uiaWorker === worker) {
        uiaWorker = null;
        worker.dead = "UI Automation helper timed out";
        try { worker.proc.kill(); } catch { /* gone */ }
      }
      finish({ ok: false, error: "UI Automation request timed out" });
    }, 10_000);
    stopPoll = setInterval(() => {
      if (!stopRequested) return;
      finish({ ok: false, error: "the batch was stopped by the service; remaining actions were not run" });
    }, 100);
    worker.pending = waiter;
    worker.proc.stdin?.write(`${JSON.stringify(payload)}\n`);
  });

  let agentWinStart = 0;
  let agentWinEnd = 0;
  let agentSeenTick = 0;
  const liiPtr = koffi.alloc(types.LASTINPUTINFO, 1);
  const cloakedBuf = Buffer.alloc(4);
  koffi.encode(liiPtr, types.LASTINPUTINFO, { cbSize: koffi.sizeof(types.LASTINPUTINFO), dwTime: 0 });
  const readLastInputTick = () => {
    if (!GetLastInputInfo(liiPtr)) return null;
    return Number(koffi.decode(liiPtr, types.LASTINPUTINFO).dwTime) >>> 0;
  };
  const noteAgentInput = (startTick) => {
    const endTick = Number(GetTickCount()) >>> 0;
    agentWinStart = (startTick - 16) >>> 0;
    agentWinEnd = (endTick + 120) >>> 0;
    agentSeenTick = readLastInputTick() ?? endTick;
  };
  const isTickByAgent = (tick) => {
    if (agentWinEnd === 0 && agentWinStart === 0) return false;
    const afterStart = ((tick - agentWinStart) >>> 0) <= ((agentWinEnd - agentWinStart) >>> 0);
    return afterStart;
  };
  /**
   * Whether the input desktop is the interactive "Default" desktop. A non-null handle alone is
   * not enough: on some sessions OpenInputDesktop still succeeds while Winlogon owns the input.
   */
  const isDesktopUnlocked = () => {
    const desk = OpenInputDesktop(0, 0, 0x0001);
    if (!desk) return false;
    let unlocked = false;
    try {
      const buf = Buffer.alloc(256);
      const needed = Buffer.alloc(4);
      // UOI_NAME = 2: the desktop's own name ("Default" is the interactive input desktop).
      if (GetUserObjectInformationW(desk, 2, buf, buf.length, needed)) {
        const name = buf.toString("utf16le", 0, buf.length).replace(/\0.*$/, "");
        unlocked = desktopNameUnlocked(name);
      }
    } catch {
      unlocked = false;
    } finally {
      try { CloseDesktop(desk); } catch { /* closed */ }
    }
    return unlocked;
  };
  const STOPPED_REASON = "the batch was stopped by the service";
  const waitInputQuiet = async () => {
    if (stopRequested) return { ok: false, reason: STOPPED_REASON, stopped: true };
    if ((Number(GetAsyncKeyState(0x1b)) & 0x8000) !== 0) return { ok: false, reason: "Esc key held" };
    const deadline = Date.now() + 2400;
    for (;;) {
      if (stopRequested) return { ok: false, reason: STOPPED_REASON, stopped: true };
      if ((Number(GetAsyncKeyState(0x1b)) & 0x8000) !== 0) return { ok: false, reason: "Esc key pressed" };
      const lastTick = readLastInputTick();
      if (lastTick === null) return { ok: true };
      const nowTick = Number(GetTickCount()) >>> 0;
      const byAgent = isTickByAgent(lastTick);
      const idleMs = (nowTick - lastTick) >>> 0;
      if (byAgent || idleMs >= 350) return { ok: true };
      if (Date.now() >= deadline) return { ok: false, reason: "user active" };
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  };
  const checkUserTakeover = () => {
    if ((Number(GetAsyncKeyState(0x1b)) & 0x8001) !== 0) return "Esc key pressed";
    const lastTick = readLastInputTick();
    if (lastTick !== null && lastTick !== agentSeenTick && !isTickByAgent(lastTick)) {
      agentSeenTick = lastTick;
      return "physical mouse or keyboard input";
    }
    return null;
  };
  const sleepInterruptible = async (totalMs) => {
    if (stopRequested) return STOPPED_REASON;
    const clamped = Math.min(Math.max(0, totalMs), 10_000);
    if (clamped <= 80) {
      await new Promise((resolve) => setTimeout(resolve, clamped));
      if (stopRequested) return STOPPED_REASON;
      return checkUserTakeover();
    }
    const endAt = Date.now() + clamped;
    while (Date.now() < endAt) {
      if (stopRequested) return STOPPED_REASON;
      const takeover = checkUserTakeover();
      if (takeover) return takeover;
      const step = Math.min(80, endAt - Date.now());
      if (step > 0) await new Promise((resolve) => setTimeout(resolve, step));
    }
    if (stopRequested) return STOPPED_REASON;
    return checkUserTakeover();
  };
  const cleanup = () => {
    try { if (uiaWorker?.proc && uiaWorker.proc.exitCode === null) uiaWorker.proc.kill(); } catch { /* gone */ }
    uiaWorker = null;
    try { koffi.free(liiPtr); } catch { /* freed */ }
  };

  const runBatch = async (actions, maxWidth, options = {}) => {
    currentRan = [];
    currentStarted = "";
    stopRequested = false;
    const deadlineMs = Number(options.deadlineMs);
    batchDeadlineAt = Number.isFinite(deadlineMs) && deadlineMs > 0 ? Date.now() + deadlineMs : 0;
    const screenW = GetSystemMetrics(0) || 1920;
    const screenH = GetSystemMetrics(1) || 1080;
    const scale = Math.min(1, clampMaxWidth(maxWidth) / Math.max(1, screenW));
    const outW = Math.max(1, Math.round(screenW * scale));
    const outH = Math.max(1, Math.round(screenH * scale));

    const toScreen = (x, y) => ({
      x: Math.max(0, Math.min(Math.round((Number(x) || 0) / scale), screenW - 1)),
      y: Math.max(0, Math.min(Math.round((Number(y) || 0) / scale), screenH - 1)),
    });
    const absolute = (x, y) => {
      const pt = toScreen(x, y);
      return {
        dx: Math.round((pt.x * 65535) / Math.max(1, screenW - 1)),
        dy: Math.round((pt.y * 65535) / Math.max(1, screenH - 1)),
      };
    };
    const mouse = (dwFlags, dx = 0, dy = 0, mouseData = 0) => ({
      kind: "mouse",
      fields: { type: 0, dx, dy, mouseData, dwFlags, time: 0, dwExtraInfo: 0 },
    });
    const moveTo = (x, y) => {
      const p = absolute(x, y);
      return mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, p.dx, p.dy);
    };
    const isRelativeMove = (action) =>
      action?.kind === "move" && typeof action.dx === "number" && typeof action.dy === "number";
    const relativeDelta = (dx, dy) => ({
      dx: Math.round((Number(dx) || 0) / scale),
      dy: Math.round((Number(dy) || 0) / scale),
    });
    const moveBy = (dx, dy) => {
      const d = relativeDelta(dx, dy);
      return mouse(MOUSEEVENTF_MOVE, d.dx, d.dy);
    };
    const relativeTarget = (action) => {
      const current = cursorPoint();
      if (!current) return null;
      const d = relativeDelta(action.dx, action.dy);
      // cursorPoint() and d are already physical screen pixels; clamp without scaling again.
      return {
        x: Math.max(0, Math.min(Math.round(current.x + d.dx), screenW - 1)),
        y: Math.max(0, Math.min(Math.round(current.y + d.dy), screenH - 1)),
      };
    };
    const actionScreenPoint = (action) => {
      if (isRelativeMove(action)) return relativeTarget(action);
      return toScreen(action?.x ?? 0, action?.y ?? 0);
    };
    const buttonFlag = (button, down) => {
      if (button === "right") return down ? 0x0008 : 0x0010;
      if (button === "middle") return down ? 0x0020 : 0x0040;
      return down ? 0x0002 : 0x0004;
    };
    const key = (wVk, dwFlags = 0) => ({
      kind: "keyboard",
      fields: { type: 1, wVk, wScan: 0, dwFlags, time: 0, dwExtraInfo: 0 },
    });
    const unicode = (codeUnit, up) => ({
      kind: "keyboard",
      fields: { type: 1, wVk: 0, wScan: codeUnit, dwFlags: KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0), time: 0, dwExtraInfo: 0 },
    });

    const readWide = (fn, hwnd) => {
      const buf = Buffer.alloc(512);
      const len = Number(fn(hwnd, buf, 256));
      if (len <= 0) return "";
      return buf.subarray(0, len * 2).toString("utf16le");
    };

    const SYSTEM_OVERLAY_CLASSES = new Set([
      "IME",
      "MSCTFIME UI",
      "WorkerW",
      "Progman",
      "Shell_TrayWnd",
      "DummyDWMListenerWindow",
      "EdgeUiInputTopWndClass",
      "ApplicationFrameInputSinkWindow",
    ]);

    const listTopWindows = () => {
      const wins = [];
      const rect = Buffer.alloc(16);
      const pidBuf = Buffer.alloc(4);
      const cb = koffi.register((hwnd) => {
        if (!IsWindowVisible(hwnd)) return 1;
        if (IsIconic(hwnd)) return 1;
        const exStyle = Number(GetWindowLongPtrW(hwnd, -20));
        if (exStyle & 0x00000080) return 1; // WS_EX_TOOLWINDOW
        if (exStyle & 0x08000000) return 1; // WS_EX_NOACTIVATE (IME / overlay pills)
        GetWindowRect(hwnd, rect);
        const left = rect.readInt32LE(0);
        const top = rect.readInt32LE(4);
        const right = rect.readInt32LE(8);
        const bottom = rect.readInt32LE(12);
        const width = right - left;
        const height = bottom - top;
        if (width < 48 || height < 48) return 1;
        const className = readWide(GetClassNameW, hwnd);
        if (SYSTEM_OVERLAY_CLASSES.has(className)) return 1;
        if (className === "Windows.UI.Core.CoreWindow") return 1;
        if (DwmGetWindowAttribute) {
          cloakedBuf.writeUInt32LE(0, 0);
          if (Number(DwmGetWindowAttribute(hwnd, 14, cloakedBuf, 4)) === 0 && cloakedBuf.readUInt32LE(0) !== 0) return 1;
        }
        const title = readWide(GetWindowTextW, hwnd);
        GetWindowThreadProcessId(hwnd, pidBuf);
        const pid = pidBuf.readUInt32LE(0);
        wins.push({ hwnd, title, className, pid, left, top, right, bottom, width, height });
        return 1;
      }, koffi.pointer(types.WNDENUMPROC));
      try {
        EnumWindows(cb, null);
      } finally {
        koffi.unregister(cb);
      }
      return wins;
    };

    const hitWindow = (sx, sy) => {
      const wins = listTopWindows();
      if (wins.length === 0) return null;
      const top = wins.find((w) => sx >= w.left && sx < w.right && sy >= w.top && sy < w.bottom) ?? wins[0];
      let target = top.hwnd;
      const rect = Buffer.alloc(16);
      const childCb = koffi.register((hwnd) => {
        if (!IsWindowVisible(hwnd)) return 1;
        GetWindowRect(hwnd, rect);
        const left = rect.readInt32LE(0);
        const topY = rect.readInt32LE(4);
        const right = rect.readInt32LE(8);
        const bottom = rect.readInt32LE(12);
        if (sx >= left && sx < right && sy >= topY && sy < bottom) target = hwnd;
        return 1;
      }, koffi.pointer(types.WNDENUMPROC));
      try {
        EnumChildWindows(top.hwnd, childCb, null);
      } finally {
        koffi.unregister(childCb);
      }
      lastTopHwnd = top.hwnd;
      lastTargetHwnd = target;
      return { top: top.hwnd, target, win: top };
    };

    const isOwnNexonWindow = (win) => {
      if (!win) return false;
      const cls = String(win.className || "");
      const title = String(win.title || "");
      return cls.startsWith("Chrome_WidgetWin")
        && (title === "Nexon" || title.startsWith("Nexon —") || title === "Nexon Quick"
          || title === "Nexon notice" || title === "Nexon overlay");
    };

    /**
     * The window whose application a batch will act on. The foreground window comes first:
     * coordinate actions hit whatever is in front, so an app grant must match what the person
     * sees, not the window an earlier batch left behind.
     */
    const targetWindow = () => {
      const wins = listTopWindows().filter((w) => !isOwnNexonWindow(w));
      if (wins.length === 0) return null;
      let target = null;
      const fg = GetForegroundWindow();
      if (fg) target = wins.find((w) => hwndAddress(w.hwnd) === hwndAddress(fg)) ?? null;
      if (!target && lastTopHwnd) target = wins.find((w) => hwndAddress(w.hwnd) === hwndAddress(lastTopHwnd)) ?? null;
      if (!target && lastLaunchedPid) target = wins.find((w) => w.pid === lastLaunchedPid) ?? null;
      if (!target) target = wins.find((w) => w.title) ?? null;
      return target;
    };

    /** Executable path and process start time of a window, or null when the process cannot be read. */
    const windowIdentity = (win) => {
      if (!win || !win.pid) return null;
      let handle = null;
      try {
        handle = OpenProcess(0x1000, 0, win.pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (!handle) return null;
        const size = Buffer.alloc(4);
        size.writeUInt32LE(1024, 0);
        const pathBuf = Buffer.alloc(1024 * 2);
        if (!QueryFullProcessImageNameW(handle, 0, pathBuf, size)) return null;
        const length = size.readUInt32LE(0);
        if (length <= 0 || length > 1024) return null;
        const exePath = pathBuf.subarray(0, length * 2).toString("utf16le");
        const creation = Buffer.alloc(8);
        const exit = Buffer.alloc(8);
        const kernel = Buffer.alloc(8);
        const user = Buffer.alloc(8);
        if (!GetProcessTimes(handle, creation, exit, kernel, user)) return null;
        const startedAt = Number(creation.readBigUInt64LE(0) / 10000n) - 11644473600000;
        if (!exePath || !Number.isFinite(startedAt) || startedAt < 0) return null;
        return {
          title: win.title || "",
          pid: win.pid,
          exePath,
          startedAt,
          key: appIdentityKey(exePath, startedAt),
        };
      } catch {
        return null;
      } finally {
        if (handle) {
          try { CloseHandle(handle); } catch { /* already closed */ }
        }
      }
    };

    /** The app instance key of the window under a screen point, or "" when unknown. */
    const keyAtPoint = (sx, sy) => {
      const hit = WindowFromPoint({ x: sx, y: sy });
      if (!hit) return "";
      const root = GetAncestor(hit, 2) || hit;
      const pidBuf = Buffer.alloc(4);
      GetWindowThreadProcessId(root, pidBuf);
      const pid = pidBuf.readUInt32LE(0);
      return pid ? windowIdentity({ pid, title: "" })?.key ?? "" : "";
    };

    // Identity probe and the pre-batch grant check run before anything touches the desktop.
    if (options.targetOnly) {
      const win = targetWindow();
      const target = win ? windowIdentity(win) : null;
      if (!target) return { ok: false, error: "no visible application window is available to target", ran: [] };
      return { ok: true, target };
    }
    const expectedAppKey = typeof options.expectedAppKey === "string" && options.expectedAppKey ? options.expectedAppKey : "";
    const expectTableSnapshot = expectedSnapshotForElement("#1", options.expectTableSnapshot, 0);
    const expectTreeSnapshot = expectedSnapshotForElement("1/1", 0, options.expectTreeSnapshot);
    const scope = typeof options.scope === "string" && options.scope ? options.scope : "";
    if (lastScope !== null && lastScope !== scope) {
      // Another conversation's batch: every id and cached read from the previous scope is gone,
      // and the UIA worker drops its table/tree so a reused `#N` cannot resolve there.
      lastTable = null;
      lastTableSnapshot = 0;
      lastTreeSnapshot = 0;
      lastTableOwnerKey = "";
      lastTreeOwnerKey = "";
      treeSnapshots.clear();
      lastTopHwnd = null;
      lastTargetHwnd = null;
      lastLaunchedPid = 0;
      await requestUia({ op: "reset" });
    }
    lastScope = scope;
    // The app instance the batch is bound to: starts as the approved one and follows an explicit
    // launch/activate/tree-window to the new target's identity (or the batch stops there).
    let activeAppKey = expectedAppKey;
    const targetMismatch = () => {
      if (!activeAppKey) return null;
      const win = targetWindow();
      const target = win ? windowIdentity(win) : null;
      return !target || target.key !== activeAppKey
        ? "the target application changed since it was approved; the batch was not run"
        : null;
    };
    // A batch made only of background UIA actions does not use the foreground window; its
    // elements are checked against the approved app below, so the foreground check is skipped.
    const allBackground = actions.length > 0 && actions.every((entry) =>
      entry && typeof entry === "object" && entry.background === true
      && (entry.kind === "invoke" || entry.kind === "set_value"));
    // A background-only batch drives UIA patterns without touching the visible desktop, so it
    // sends no overlay events at all (no start/action/end/takeover frames). The agent decides the
    // same way whether the turn used foreground control, so the two ends agree.
    const hasForegroundAction = actions.some((entry) =>
      entry && typeof entry === "object" && entry.background !== true && entry.kind !== "screenshot");
    const overlayEnabled = foreground && hasForegroundAction;
    const startMismatch = allBackground ? null : targetMismatch();
    if (startMismatch) return { ok: false, error: startMismatch, ran: [] };
    // Clear any stale Esc press toggle from before this batch started.
    GetAsyncKeyState(0x1b);
    agentSeenTick = readLastInputTick() ?? (Number(GetTickCount()) >>> 0);
    agentWinStart = 0;
    agentWinEnd = 0;
    // The overlay draws the border around the window the batch works on; a batch with no
    // resolvable window simply has none, and the overlay shows nothing for it.
    if (overlayEnabled) {
      const startTarget = targetWindow();
      onOverlay?.({
        kind: "start",
        screenW,
        screenH,
        outW,
        outH,
        actionsCount: actions.length,
        ...(startTarget && startTarget.width > 0 && startTarget.height > 0
          ? {
            target: {
              x: startTarget.left,
              y: startTarget.top,
              w: startTarget.width,
              h: startTarget.height,
            },
          }
          : {}),
      });
    }

    const pointWindow = (sx, sy) => {
      const hitHwnd = WindowFromPoint({ x: sx, y: sy });
      if (!hitHwnd) return null;
      const rootHwnd = GetAncestor(hitHwnd, 2) || hitHwnd;
      return {
        hwnd: rootHwnd,
        className: readWide(GetClassNameW, rootHwnd),
        title: readWide(GetWindowTextW, rootHwnd),
      };
    };

    const clientPoint = (hwnd, sx, sy) => {
      const pt = Buffer.alloc(8);
      pt.writeInt32LE(sx, 0);
      pt.writeInt32LE(sy, 4);
      ScreenToClient(hwnd, pt);
      return { x: pt.readInt32LE(0), y: pt.readInt32LE(4) };
    };
    const packCoord = (x, y) => ((((y & 0xffff) << 16) | (x & 0xffff)) | 0);
    const focusWindow = (topHwnd, targetHwnd) => {
      if (!topHwnd) return null;
      const targetTid = Number(GetWindowThreadProcessId(topHwnd, null));
      const curTid = Number(GetCurrentThreadId());
      const fgHwnd = GetForegroundWindow();
      const fgTid = fgHwnd ? Number(GetWindowThreadProcessId(fgHwnd, null)) : 0;
      const attachedTarget = targetTid && curTid && targetTid !== curTid ? AttachThreadInput(curTid, targetTid, 1) : 0;
      const attachedFg = fgTid && curTid && fgTid !== curTid && fgTid !== targetTid ? AttachThreadInput(curTid, fgTid, 1) : 0;
      try {
        if (IsIconic(topHwnd)) ShowWindow(topHwnd, 9);
        SetForegroundWindow(topHwnd);
        BringWindowToTop(topHwnd);
        SetWindowPos(topHwnd, 0, 0, 0, 0, 0, 0x0003); // HWND_TOP, SWP_NOSIZE | SWP_NOMOVE
        SetActiveWindow(topHwnd);
        if (targetHwnd) SetFocus(targetHwnd);
        return GetFocus() || targetHwnd || topHwnd;
      } finally {
        if (attachedFg) AttachThreadInput(curTid, fgTid, 0);
        if (attachedTarget) AttachThreadInput(curTid, targetTid, 0);
      }
    };

    const cursorPoint = () => {
      const buf = Buffer.alloc(8);
      if (!Number(GetCursorPos(buf))) return null;
      return { x: buf.readInt32LE(0), y: buf.readInt32LE(4) };
    };

    /** A small screen thumbnail for change detection: the whole screen, or the settle box. */
    const captureThumb = (region = null) => {
      const thumbW = region ? 140 : 160;
      const thumbH = region ? 105 : 90;
      const srcX = region ? region.x : 0;
      const srcY = region ? region.y : 0;
      const srcW = region ? region.w : screenW;
      const srcH = region ? region.h : screenH;
      const screenDC = GetDC(null);
      const memDC = CreateCompatibleDC(screenDC);
      const bitmap = CreateCompatibleBitmap(screenDC, thumbW, thumbH);
      const old = SelectObject(memDC, bitmap);
      try {
        SetStretchBltMode(memDC, 3); // COLORONCOLOR (fast thumbnail)
        StretchBlt(memDC, 0, 0, thumbW, thumbH, screenDC, srcX, srcY, srcW, srcH, 0x00CC0020 | 0x40000000);
        SelectObject(memDC, old);
        const info = Buffer.alloc(40);
        info.writeUInt32LE(40, 0);
        info.writeInt32LE(thumbW, 4);
        info.writeInt32LE(-thumbH, 8);
        info.writeUInt16LE(1, 12);
        info.writeUInt16LE(32, 14);
        const buf = Buffer.alloc(thumbW * thumbH * 4);
        GetDIBits(memDC, bitmap, 0, thumbH, buf, info, 0);
        return buf;
      } finally {
        DeleteObject(bitmap);
        DeleteDC(memDC);
        ReleaseDC(null, screenDC);
      }
    };

    const diffRatio = (a, b) => {
      if (!a || !b || a.length !== b.length) return 1;
      let changed = 0;
      const total = a.length >> 2;
      for (let i = 0; i < a.length; i += 4) {
        const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
        if (d > 24) changed += 1;
      }
      return total > 0 ? changed / total : 0;
    };

    /** Mean absolute channel difference, 0..255: catches a small text change a pixel ratio misses. */
    const diffMean = (a, b) => {
      if (!a || !b || a.length !== b.length) return 255;
      let sum = 0;
      const totals = (a.length >> 2) * 3;
      for (let i = 0; i < a.length; i += 4) {
        sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      }
      return totals > 0 ? sum / totals : 0;
    };

    const waitVisualSettle = async (maxMs) => {
      const clamped = Math.min(Math.max(120, maxMs || 1800), 10_000);
      const startAt = Date.now();
      let prev = captureThumb();
      let sawMotion = false;
      let stableCount = 0;
      while (Date.now() - startAt < clamped) {
        const takeover = await sleepInterruptible(80);
        if (takeover) return { takeover };
        const curr = captureThumb();
        const delta = diffRatio(prev, curr);
        prev = curr;
        if (delta > 0.004) {
          sawMotion = true;
          stableCount = 0;
        } else {
          stableCount += 1;
        }
        if (sawMotion && stableCount >= 2) return { settled: true };
        if (!sawMotion && (Date.now() - startAt) >= Math.min(480, clamped)) return { settled: true };
      }
      return { settled: false };
    };

    const ran = [];
    currentRan = ran;
    const trees = [];
    const treeFulls = [];
    let treeDiffedAny = false;
    let batchTreeSnapshot = 0;
    let batchTableSnapshot = 0;
    const uiTexts = [];
    let treeTruncated = false;
    let overlayClosed = false;
    let activated = null;
    const closeOverlay = (event) => {
      if (!overlayEnabled || overlayClosed) return;
      overlayClosed = true;
      onOverlay?.(event ?? { kind: "end" });
    };
    const stoppedResponse = () => ({ ok: false, error: "the batch was stopped by the service; remaining actions were not run", ran });
    const interrupted = (reason) => {
      if (reason === STOPPED_REASON) return stoppedResponse();
      closeOverlay({ kind: "takeover", reason });
      return { ok: false, error: `interrupted: user took over control (${reason}); stopped remaining actions`, ran };
    };
    // One live focus check before any keyboard input is sent. The listed table is only what the
    // screen showed when it was read; the focus may have moved since. Anything that cannot be
    // confirmed (query failure, no focused control for plain typing, a focus that is not the
    // element just focused) refuses rather than guesses.
    const liveFocusRefusal = async ({ kind, action, snapshot }) => {
      const elementId = kind === "type" && typeof action.element_id === "string" && action.element_id.trim()
        ? action.element_id.trim()
        : "";
      const focus = await requestUia({
        op: "focused_sensitive",
        ...(elementId ? { elementId, snapshot } : {}),
      });
      if (!focus.ok) {
        return `refused: could not verify the focused control before typing or pressing a key (${focus.error || "unknown error"}); nothing was sent`;
      }
      if (focus.password === true) {
        return "refused: the focused control is a password field; computer use does not type into password fields";
      }
      if (focus.focused !== true) {
        if (kind === "key") return null; // a global chord (e.g. ctrl+tab) does not need a focused control
        if (kind === "type" && !elementId) {
          return "refused: no control has keyboard focus, so typed text would go nowhere; read the screen and click the field first";
        }
        return "refused: the focused control could not be confirmed after focusing the element; read the screen again";
      }
      if (kind === "key") {
        const chord = normalizeKeyChord(action.keys);
        if (chord.includes("enter") || chord.includes("space")) {
          if (typeof focus.name === "string" && RISK_CONTROL_NAME.test(focus.name)) {
            return `refused: the focused control "${focus.name.slice(0, 80)}" may send, delete, pay or submit; read the screen and approve a batch naming it`;
          }
        }
      }
      if (elementId && focus.matches !== true) {
        // The live focus is compared with the element's own runtime id by the UIA worker: a
        // same-named control, a tree id or an unnamed control cannot be confirmed by name.
        return `refused: the keyboard focus is not on ${elementId}; read the screen again`;
      }
      return null;
    };

    const MUTATING_KINDS = new Set(["click", "double_click", "drag", "stroke", "scroll", "type", "key", "invoke", "set_value", "launch", "activate"]);
    let lastMutatingIndex = -1;
    actions.forEach((entry, index) => { if (MUTATING_KINDS.has(entry?.kind)) lastMutatingIndex = index; });
    let settleBaseline = null;
    let settleRegionBox = null;
    let settleChanged = null;
    let settleSettled = null;
    /** The screen point of the last mutating action, so the settle check watches around it. */
    const actionPoint = (action) => {
      const kind = action?.kind;
      if (isRelativeMove(action)) return relativeTarget(action) ?? cursorPoint();
      if (kind === "click" || kind === "double_click" || kind === "drag" || kind === "stroke" || kind === "scroll") {
        if (typeof action.x === "number" && typeof action.y === "number") return toScreen(action.x, action.y);
      }
      if (kind === "type" && typeof action.element_id === "string" && action.element_id.trim()) {
        const focused = lastTable?.items?.find((item) => item.focused && item.x !== undefined && item.y !== undefined && item.w !== undefined && item.h !== undefined);
        if (focused) return toScreen(focused.x + Math.round(focused.w / 2), focused.y + Math.round(focused.h / 2));
      }
      if (kind === "key") {
        const chord = String(action.keys ?? "").toLowerCase().split("+").map((part) => part.trim()).sort().join("+");
        if (chord === "enter" || chord === "return" || chord === "space") {
          const focused = lastTable?.items?.find((item) => item.focused && item.x !== undefined && item.y !== undefined && item.w !== undefined && item.h !== undefined);
          if (focused) return toScreen(focused.x + Math.round(focused.w / 2), focused.y + Math.round(focused.h / 2));
        }
      }
      if (kind === "invoke" || kind === "set_value") {
        const target = lastTable?.items?.find((item) => item.id.toLowerCase() === String(action.element_id ?? "").trim().toLowerCase());
        if (target && target.x !== undefined && target.y !== undefined && target.w !== undefined && target.h !== undefined) {
          return toScreen(target.x + Math.round(target.w / 2), target.y + Math.round(target.h / 2));
        }
      }
      return cursorPoint();
    };

    const waitLaunchedIdentity = async (pid) => {
      // A launched process's window takes a moment to appear; poll briefly for a visible top
      // window of that pid and identify it.
      const deadline = Date.now() + 2500;
      for (;;) {
        const wins = listTopWindows().filter((w) => w.pid === pid && !isOwnNexonWindow(w));
        if (wins.length > 0) {
          const identity = windowIdentity(wins[0]);
          if (identity) return { ok: true, key: identity.key };
        }
        if (Date.now() >= deadline) {
          return { ok: false, reason: "its window could not be identified as the new target" };
        }
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
    };

    try {
      for (let actionIndex = 0; actionIndex < actions.length; actionIndex += 1) {
        const rawAction = actions[actionIndex];
        const action = rawAction && typeof rawAction === "object" ? { ...rawAction } : {};
        const midTakeover = checkUserTakeover();
        if (midTakeover) {
          closeOverlay({ kind: "takeover", reason: midTakeover });
          return { ok: false, error: `interrupted: user took over control (${midTakeover}); stopped remaining actions`, ran };
        }
        if (stopRequested) {
          return { ok: false, error: "the batch was stopped by the service; remaining actions were not run", ran };
        }
        if (deadlineReached(batchDeadlineAt)) {
          return { ok: false, error: "the batch deadline was reached; remaining actions were not run", ran };
        }
        const kind = action?.kind;
        const explicitTreeWindow = kind === "tree" && typeof action.window === "string" && action.window.trim() !== "";
        const explicitRetarget = kind === "launch" || kind === "activate" || explicitTreeWindow;
        // Lock-screen / secure-desktop check runs before any UIA call (verify/focus/invoke/set_value),
        // synthetic input, or launch/activate, so a locked desktop never receives a SetFocus,
        // pattern action or a newly started program.
        const desktopTouching = kind === "move" || explicitTreeWindow
          || (kind !== "screenshot" && kind !== "wait" && MUTATING_KINDS.has(kind));
        if (desktopTouching && !isDesktopUnlocked()) {
          return { ok: false, error: "the desktop is locked or showing a secure system prompt; unlock the screen before using computer input", ran };
        }
        // An approved app key is checked again before every action that sends input or can
        // move focus: a batch that switches to another window mid-way stops there instead of
        // driving an application the person never approved. A launch/activate/tree-window the
        // batch itself carries is the approved switch and the actions after it may drive the
        // window it selected.
        const backgroundAction = action.background === true;
        if (backgroundAction) {
          if (kind !== "invoke" && kind !== "set_value") {
            return { ok: false, error: "background is only supported for invoke and set_value UIA controls", ran };
          }
          if (kind === "invoke" && action.action === "focus") {
            return { ok: false, error: "focus cannot run in the background; it changes which window receives input", ran };
          }
        }
        if (!backgroundAction && (MUTATING_KINDS.has(kind) || explicitRetarget)) {
          const mismatch = targetMismatch();
          if (mismatch) return { ok: false, error: mismatch, ran };
        }
        const snapshotFor = (elementId) => expectedSnapshotForElement(elementId, expectTableSnapshot, expectTreeSnapshot);
        if (typeof action.element_id === "string" && action.element_id.trim() && snapshotFor(action.element_id) <= 0) {
          // The model never saw a read that could have listed this id (or the request did not
          // carry one), so there is nothing the id can be checked against.
          return { ok: false, error: "stale_target: read the screen again", ran };
        }
        if (activeAppKey
          && MUTATING_KINDS.has(kind)
          && typeof action.element_id === "string" && action.element_id.trim()) {
          const elementId = action.element_id.trim();
          const owner = elementId.startsWith("#") ? lastTableOwnerKey : lastTreeOwnerKey;
          if (owner !== activeAppKey) {
            return {
              ok: false,
              error: owner
                ? "the target application changed since it was approved; the element belongs to another application"
                : "the element's application could not be verified against the approved app; read the screen again",
              ran,
            };
          }
        }
        if ((kind === "click" || kind === "double_click") && typeof action.element_id === "string" && action.element_id.trim()) {
          // An element click resolves the control's live centre: the check refuses an element that
          // moved, changed or disappeared since the table was read (stale_target), or that was
          // listed by a different read than the one this batch names.
          const res = await requestUia({
            op: "verify",
            elementId: action.element_id.trim(),
            need: "click",
            snapshot: snapshotFor(action.element_id),
            scale,
          });
          if (!res.ok) return { ok: false, error: res.error || `element ${action.element_id} could not be verified`, ran };
          if (typeof res.cx !== "number" || typeof res.cy !== "number") {
            return { ok: false, error: `element ${action.element_id} has no visible position`, ran };
          }
          action.x = res.cx;
          action.y = res.cy;
        }
        if (kind === "type" && typeof action.element_id === "string" && action.element_id.trim()) {
          currentStarted = kind;
          const res = await requestUia({ op: "focus", elementId: action.element_id.trim(), snapshot: snapshotFor(action.element_id) });
          if (!res.ok) return { ok: false, error: res.error || `element ${action.element_id} could not be focused`, ran };
        }
        if ((kind === "type" || kind === "key") && !(typeof action.element_id === "string" && action.element_id.trim())) {
          // Typing without an element goes wherever the keyboard focus is right now: a password
          // field there must not receive it.
          const refusal = await liveFocusRefusal({ kind, action });
          if (refusal) return { ok: false, error: refusal, ran };
        }
        // Pointer actions land on the window under their screen point, not necessarily the
        // foreground one: with an approved app key in force every point they touch must belong
        // to that same app instance.
        const offTargetPoint = () => {
          if (!activeAppKey || backgroundAction) return false;
          const belongs = (x, y) => {
            const p = toScreen(x, y);
            return keyAtPoint(p.x, p.y) === activeAppKey;
          };
          let offTarget = false;
          if (kind === "click" || kind === "double_click" || kind === "scroll") {
            offTarget = typeof action.x === "number" && typeof action.y === "number" && !belongs(action.x, action.y);
          } else if (kind === "drag") {
            offTarget = (typeof action.x === "number" && typeof action.y === "number" && !belongs(action.x, action.y))
              || (typeof action.x2 === "number" && typeof action.y2 === "number" && !belongs(action.x2, action.y2));
          } else if (kind === "stroke") {
            const pts = Array.isArray(action.points) ? action.points : [];
            offTarget = pts.some((pt) => pt && typeof pt === "object"
              && typeof pt.x === "number" && typeof pt.y === "number" && !belongs(pt.x, pt.y));
          }
          return offTarget;
        };
        if (activeAppKey && !backgroundAction) {
          if (offTargetPoint()) {
            return {
              ok: false,
              error: "the target application changed since it was approved; the action would land on another application",
              ran,
            };
          }
        }
        if (kind === "click" || kind === "double_click" || kind === "drag" || kind === "stroke" || kind === "scroll") {
          // Remember which window the pointer was sent to, so the element table returned with
          // this batch describes that window.
          const pt = toScreen(action.x ?? 0, action.y ?? 0);
          hitWindow(pt.x, pt.y);
        }
        if (actionIndex === lastMutatingIndex) {
          settleRegionBox = settleRegion(actionPoint(action), screenW, screenH);
          settleBaseline = captureThumb(settleRegionBox);
        }
        if (overlayEnabled && kind !== "screenshot") {
          let overlayAction = action;
          if (isRelativeMove(action)) {
            const target = relativeTarget(action);
            if (target) {
              overlayAction = { ...action, x: Math.round(target.x * scale), y: Math.round(target.y * scale) };
            }
          }
          onOverlay?.({ kind: "action", action: overlayAction, screenW, screenH, outW, outH });
        }
        let inputs = [];
        if (kind === "click" || kind === "double_click") {
          inputs = [
            moveTo(action.x, action.y),
            mouse(buttonFlag(action.button, true)),
            mouse(buttonFlag(action.button, false)),
          ];
          if (kind === "double_click") inputs.push(mouse(buttonFlag(action.button, true)), mouse(buttonFlag(action.button, false)));
        } else if (kind === "move") {
          inputs = [isRelativeMove(action) ? moveBy(action.dx, action.dy) : moveTo(action.x, action.y)];
        } else if (kind === "drag") {
          inputs = [
            moveTo(action.x, action.y),
            mouse(buttonFlag(action.button, true)),
            moveTo(action.x2, action.y2),
            mouse(buttonFlag(action.button, false)),
          ];
        } else if (kind === "stroke") {
          const pts = Array.isArray(action.points) ? action.points : [];
          if (pts.length < 2) return { ok: false, error: "stroke needs at least 2 points", ran };
          // Interpolate between consecutive waypoints so paint/canvas apps receive smooth WM_MOUSEMOVE events.
          const MAX_INTERP_MOVES = 600;
          const totalDist = pts.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - pts[i].x, p.y - pts[i].y), 0);
          const stepPx = Math.max(6, totalDist / MAX_INTERP_MOVES);
          const moves = [];
          for (let i = 1; i < pts.length; i += 1) {
            const a = pts[i - 1];
            const b = pts[i];
            const dist = Math.hypot(b.x - a.x, b.y - a.y);
            const steps = Math.max(1, Math.ceil(dist / stepPx));
            for (let s = 1; s <= steps; s += 1) {
              const t = s / steps;
              moves.push(moveTo(Math.round(a.x + (b.x - a.x) * t), Math.round(a.y + (b.y - a.y) * t)));
            }
          }
          inputs = [
            moveTo(pts[0].x, pts[0].y),
            mouse(buttonFlag(action.button, true)),
            ...moves,
            mouse(buttonFlag(action.button, false)),
          ];
        } else if (kind === "scroll") {
          const delta = typeof action.delta === "number" && action.delta !== 0 ? Math.trunc(action.delta) : 3;
          inputs = [moveTo(action.x ?? 0, action.y ?? 0), mouse(MOUSEEVENTF_WHEEL, 0, 0, -delta * 120)];
        } else if (kind === "type") {
          for (const unit of typeCodeUnits(action.text)) inputs.push(unicode(unit, false), unicode(unit, true));
        } else if (kind === "key") {
          const parts = normalizeKeyChord(action.keys);
          const codes = parts.map(keyCode).filter((code) => code > 0);
          if (parts.length === 0 || codes.length !== parts.length) {
            return { ok: false, error: unknownKeyError(action.keys), ran };
          }
          inputs = [...codes.map((code) => key(code)), ...[...codes].reverse().map((code) => key(code, KEYEVENTF_KEYUP))];
        } else if (kind === "wait") {
          currentStarted = kind;
          const requestedWait = action.until_stable === true ? (action.ms ?? 1800) : (action.ms ?? 0);
          const deadlineLeft = batchDeadlineAt ? Math.max(0, batchDeadlineAt - Date.now()) : Number.POSITIVE_INFINITY;
          const waitMs = Math.min(requestedWait, deadlineLeft);
          if (action.until_stable === true) {
            const settled = await waitVisualSettle(waitMs);
            if (settled.takeover) {
              return interrupted(settled.takeover);
            }
          } else {
            const takeover = await sleepInterruptible(waitMs);
            if (takeover) {
              return interrupted(takeover);
            }
          }
          if (waitMs < requestedWait && batchDeadlineAt && Date.now() >= batchDeadlineAt) {
            return { ok: false, error: "the batch deadline was reached; remaining actions were not run", ran };
          }
        } else if (kind === "screenshot") {
          // Taken after the batch; nothing to send.
        } else if (kind === "launch") {
          // Started on this desktop, so the window opens here and the following actions can drive
          // it. Each word is quoted whole with the Windows argv rules: backslashes before a quote
          // are doubled and the quote escaped, and trailing backslashes are doubled so they do not
          // escape the closing quote.
          const directRefusal = launchForbiddenReason(action.path);
          if (directRefusal) return { ok: false, error: directRefusal, ran };
          const quote = (word) => {
            const s = String(word);
            const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
            return `"${escaped}"`;
          };
          const launchOnce = (program) => {
            const commandLine = [quote(program), ...(Array.isArray(action.args) ? action.args : []).map(quote)].join(" ");
            const { STARTUPINFOW: LaunchInfo, PROCESS_INFORMATION: LaunchProcess } = types;
            const siPtr = koffi.alloc(LaunchInfo, 1);
            // encode writes into the allocation; a decode view is a snapshot and its writes are lost.
            koffi.encode(siPtr, LaunchInfo, { cb: koffi.sizeof(LaunchInfo) });
            const piPtr = koffi.alloc(LaunchProcess, 1);
            const created = CreateProcessW(null, commandLine, null, null, 0, 0x08000000, null, null, siPtr, piPtr);
            koffi.free(siPtr);
            const pi = koffi.decode(piPtr, LaunchProcess);
            koffi.free(piPtr);
            if (!created) return null;
            try { if (pi.hThread) CloseHandle(pi.hThread); } catch { /* closed */ }
            try { if (pi.hProcess) CloseHandle(pi.hProcess); } catch { /* closed */ }
            return Number(pi.dwProcessId) || 0;
          };
          let launchedPid = launchOnce(action.path);
          if (launchedPid === null) {
            // A guessed Program Files path or a bare program name is not a command line path;
            // resolve it through an installed app's Start Menu shortcut and try once more.
            const resolved = launchResolution(action.path);
            if (resolved && resolved !== action.path) {
              const resolvedRefusal = launchForbiddenReason(resolved);
              if (resolvedRefusal) {
                return { ok: false, error: `refused after resolving ${action.path} to ${resolved}: ${resolvedRefusal}`, ran };
              }
              action.path = resolved;
              launchedPid = launchOnce(action.path);
            }
          }
          if (launchedPid === null) {
            return { ok: false, error: `launch could not start ${action.path}; the batch stopped there`, ran };
          }
          currentStarted = kind;
          lastLaunchedPid = launchedPid;
          // The window a launch opens is the one this batch now works on, not the one clicked before.
          lastTopHwnd = null;
          lastTargetHwnd = null;
          // The launched program becomes the batch's new target only once its window can be
          // identified; without that binding the following actions could drive an app the person
          // never approved, so an unidentifiable launch stops the batch.
          const rebind = await waitLaunchedIdentity(launchedPid);
          if (!rebind.ok) {
            return { ok: false, error: `launch started pid ${launchedPid}, but ${rebind.reason}; the batch stopped there`, ran };
          }
          activeAppKey = rebind.key;
        } else if (kind === "activate") {
          const wins = listTopWindows();
          if (wins.length === 0) {
            return { ok: false, error: "no visible window exists on the desktop yet", ran };
          }
          let targetWin = null;
          if (typeof action.window === "string" && action.window.trim()) {
            const matches = matchVisibleWindows(wins, action.window);
            if (matches.length === 0) {
              const titles = wins.map((w) => w.title || "(untitled)").slice(0, 8).join(", ");
              return { ok: false, error: `no visible window matched "${action.window}"; visible windows: ${titles}`, ran };
            }
            if (matches.length > 1) {
              const candidates = matches.slice(0, 8).map((w) => w.title || `(${w.className || "untitled"})`).join(", ");
              return {
                ok: false,
                error: `activate is ambiguous: ${matches.length} visible windows match "${action.window}": ${candidates}; name a more specific window title`,
                ran,
              };
            }
            targetWin = matches[0];
          } else {
            const lastAddr = lastTopHwnd ? hwndAddress(lastTopHwnd) : null;
            const eligible = wins.filter((w) => !isOwnNexonWindow(w));
            targetWin = (lastAddr ? eligible.find((w) => hwndAddress(w.hwnd) === lastAddr) : null)
              ?? eligible.find((w) => w.title.length > 0)
              ?? eligible[0]
              ?? null;
          }
          if (!targetWin) {
            return { ok: false, error: "no window is available to activate", ran };
          }
          if (isOwnNexonWindow(targetWin)) {
            return { ok: false, error: "refused: computer use cannot activate Nexon's own window", ran };
          }
          const quiet = await waitInputQuiet();
          if (!quiet.ok) {
            if (quiet.stopped) return stoppedResponse();
            if (quiet.reason?.includes("Esc")) {
              closeOverlay({ kind: "takeover", reason: quiet.reason });
              return { ok: false, error: `interrupted: user took over control (${quiet.reason}); stopped remaining actions`, ran };
            }
            return { ok: false, error: "the user is actively using the mouse or keyboard; computer input stepped aside so nothing was hijacked", ran };
          }
          const beforeFg = hwndAddress(GetForegroundWindow());
          currentStarted = kind;
          focusWindow(targetWin.hwnd, targetWin.hwnd);
          const afterFg = hwndAddress(GetForegroundWindow());
          lastTopHwnd = targetWin.hwnd;
          lastTargetHwnd = targetWin.hwnd;
          if (afterFg !== hwndAddress(targetWin.hwnd)) {
            return { ok: false, error: `activate could not bring "${targetWin.title || targetWin.className || "(untitled)"}" to the foreground; the batch stopped there`, ran };
          }
          const activatedIdentity = windowIdentity(targetWin);
          if (!activatedIdentity) {
            return { ok: false, error: "activate could not verify the identity of the activated window; the batch stopped there", ran };
          }
          activeAppKey = activatedIdentity.key;
          activated = {
            window: targetWin.title || targetWin.className || "(untitled)",
            foregroundChanged: beforeFg !== afterFg,
          };
        } else if (kind === "tree") {
          const wins = listTopWindows();
          if (wins.length === 0) {
            return { ok: false, error: "no visible window exists on the desktop yet", ran };
          }
          let targetWin = null;
          if (typeof action.window === "string" && action.window.trim()) {
            const wanted = action.window.trim().toLowerCase();
            targetWin = wins.find((w) => w.title.toLowerCase().includes(wanted)) ?? null;
            if (!targetWin) {
              const titles = wins.map((w) => w.title || "(untitled)").slice(0, 8).join(", ");
              return { ok: false, error: `no visible window matched "${action.window}"; visible windows: ${titles}`, ran };
            }
          } else {
            const lastAddr = lastTopHwnd ? hwndAddress(lastTopHwnd) : null;
            const eligible = wins.filter((w) => !isOwnNexonWindow(w));
            targetWin = (lastLaunchedPid ? eligible.find((w) => w.pid === lastLaunchedPid) : null)
              ?? (lastAddr ? eligible.find((w) => hwndAddress(w.hwnd) === lastAddr) : null)
              ?? eligible.find((w) => w.title.length > 0)
              ?? [...eligible].sort((a, b) => (b.width * b.height) - (a.width * a.height))[0]
              ?? wins[0];
          }
          if (isOwnNexonWindow(targetWin)) {
            return { ok: false, error: "refused: computer use cannot target Nexon's own window", ran };
          }
          if (activeAppKey && !explicitTreeWindow
            && (windowIdentity(targetWin)?.key ?? "") !== activeAppKey) {
            return {
              ok: false,
              error: "the target application changed since it was approved; the tree window belongs to another application",
              ran,
            };
          }
          if (explicitTreeWindow) {
            // An explicit window read is an approved retarget: the batch is bound to that window's
            // application from here on, and an unidentifiable window stops the batch.
            const treeIdentity = windowIdentity(targetWin);
            if (!treeIdentity) {
              return { ok: false, error: "tree could not verify the identity of the requested window; the batch stopped there", ran };
            }
            activeAppKey = treeIdentity.key;
            // When a specific window is requested, raise and focus it (restoring if minimized) so
            // subsequent clicks, typing, and screenshots target it cleanly instead of stale windows.
            currentStarted = kind;
            focusWindow(targetWin.hwnd, targetWin.hwnd);
            if (hwndAddress(GetForegroundWindow()) !== hwndAddress(targetWin.hwnd)) {
              return { ok: false, error: `tree could not bring "${targetWin.title || targetWin.className || "(untitled)"}" to the foreground; the batch stopped there`, ran };
            }
          }
          lastTopHwnd = targetWin.hwnd;
          lastTargetHwnd = targetWin.hwnd;
          const res = await requestUia({
            op: "tree",
            hwnd: hwndAddress(targetWin.hwnd),
            maxElements: action.max_elements ?? 120,
            maxDepth: action.max_depth ?? 14,
            scale,
          });
          if (!res.ok) {
            return { ok: false, error: res.error || "failed to read UI Automation tree", ran };
          }
          if (res.truncated) treeTruncated = true;
          if (typeof res.snapshot === "number" && res.snapshot > 0) {
            lastTreeSnapshot = res.snapshot;
            batchTreeSnapshot = res.snapshot;
          }
          lastTreeOwnerKey = windowIdentity(targetWin)?.key ?? "";
          const treeHwnd = hwndAddress(targetWin.hwnd);
          const treeFull = res.tree || "";
          const treeLimits = { maxElements: action.max_elements ?? 120, maxDepth: action.max_depth ?? 14 };
          const treeKey = treeSnapshotKey(scope, lastTreeOwnerKey, treeHwnd);
          let treeText = treeFull;
          let treeDiffed = false;
          if (action.show_diff === true) {
            const diff = treeShowDiff(treeSnapshots.get(treeKey), treeFull, res.truncated === true, treeLimits);
            if (diff !== null) {
              treeText = diff;
              treeDiffed = true;
            }
          }
          treeSnapshots.delete(treeKey);
          treeSnapshots.set(treeKey, { text: treeFull, truncated: res.truncated === true, ...treeLimits });
          while (treeSnapshots.size > 8) treeSnapshots.delete(treeSnapshots.keys().next().value);
          const visibleList = wins.map((w, idx) => `[${idx}] "${w.title || w.className || "(untitled)"}" (${w.width}x${w.height})`).slice(0, 20).join(", ");
          const winHeader = `Window "${targetWin.title || targetWin.className || "(untitled)"}" (visible z-order: ${visibleList})`;
          trees.push(treeFull || treeDiffed ? `${winHeader}\n${treeText}` : `${winHeader}\n(no readable UI elements)`);
          // The risk index needs the whole tree even when the answer shows a diff.
          treeFulls.push(`${winHeader}\n${treeFull || "(no readable UI elements)"}`);
          if (treeDiffed) treeDiffedAny = true;
        } else if (kind === "invoke") {
          if (!isDesktopUnlocked()) {
            return { ok: false, error: "the desktop is locked or showing a secure system prompt; unlock the screen before using computer input", ran };
          }
          currentStarted = kind;
          const res = await requestUia({
            op: "invoke",
            elementId: action.element_id,
            action: action.action ?? "invoke",
            snapshot: snapshotFor(action.element_id),
            ...(typeof action.value === "number" ? { value: action.value } : {}),
          });
          if (!res.ok) return { ok: false, error: res.error || "UI invoke failed", ran };
          if (action.action === "get_text" && typeof res.text === "string") {
            const got = res.text.slice(0, MAX_HELPER_TEXT_CHARS);
            uiTexts.push(`${action.element_id}: ${got}${res.textTruncated === true || res.text.length > got.length ? "\n[text truncated]" : ""}`);
          }
        } else if (kind === "set_value") {
          if (!isDesktopUnlocked()) {
            return { ok: false, error: "the desktop is locked or showing a secure system prompt; unlock the screen before using computer input", ran };
          }
          currentStarted = kind;
          const res = await requestUia({
            op: "set_value",
            elementId: action.element_id,
            text: action.text,
            snapshot: snapshotFor(action.element_id),
          });
          if (!res.ok) return { ok: false, error: res.error || "UI set_value failed", ran };
        } else {
          return { ok: false, error: `unknown action kind: ${String(kind)}`, ran };
        }
        if (inputs.length > 0) {
          if (!isDesktopUnlocked()) {
            return { ok: false, error: "the desktop is locked or showing a secure system prompt; unlock the screen before using computer input", ran };
          }
          if (kind === "click" || kind === "double_click" || kind === "move" || kind === "drag" || kind === "stroke" || kind === "scroll") {
            // On the live desktop, use native OS hit-testing (WindowFromPoint) solely
            // to protect Nexon's own window — never focusWindow() before SendInput, or clicking
            // the taskbar, tray, or popup menus would activate a background window underneath.
            const pt = actionScreenPoint(action);
            const pw = pointWindow(pt.x, pt.y);
            if (pw && isOwnNexonWindow(pw)) {
              return { ok: false, error: "refused: computer use cannot click Nexon's own window", ran };
            }
            if (kind === "drag") {
              const pt2 = toScreen(action.x2 ?? 0, action.y2 ?? 0);
              const pw2 = pointWindow(pt2.x, pt2.y);
              if (pw2 && isOwnNexonWindow(pw2)) {
                return { ok: false, error: "refused: computer use cannot drag into Nexon's own window", ran };
              }
            }
            if (kind === "stroke") {
              for (const rawPt of action.points ?? []) {
                const spt = toScreen(rawPt.x, rawPt.y);
                const spw = pointWindow(spt.x, spt.y);
                if (spw && isOwnNexonWindow(spw)) {
                  return { ok: false, error: "refused: computer use cannot stroke into Nexon's own window", ran };
                }
              }
            }
          } else if (kind === "type" || kind === "key") {
            const fgHwnd = GetForegroundWindow();
            if (fgHwnd) {
              const fgWin = { title: readWide(GetWindowTextW, fgHwnd), className: readWide(GetClassNameW, fgHwnd) };
              if (isOwnNexonWindow(fgWin)) {
                return { ok: false, error: "refused: computer use cannot type into Nexon's own window", ran };
              }
            }
          }
          const quiet = await waitInputQuiet();
          if (!quiet.ok) {
            if (quiet.stopped) return stoppedResponse();
            if (quiet.reason?.includes("Esc")) {
              closeOverlay({ kind: "takeover", reason: quiet.reason });
              return { ok: false, error: `interrupted: user took over control (${quiet.reason}); stopped remaining actions`, ran };
            }
            return { ok: false, error: "the user is actively using the mouse or keyboard; computer input stepped aside so nothing was hijacked", ran };
          }
          if (kind === "type" || kind === "key") {
            // One live focus check right before the input is sent: the quiet wait can take up to
            // 2.4 seconds, so the focus may have moved into a password field, onto a risky control
            // (for Enter/Space, with or without modifiers) or off the element that was just focused.
            const snapshot = typeof action.element_id === "string" && action.element_id.trim()
              ? snapshotFor(action.element_id)
              : 0;
            const refusal = await liveFocusRefusal({ kind, action, snapshot });
            if (refusal) return { ok: false, error: refusal, ran };
          }
          // The wait also gives the person or another window time to change the foreground app or
          // lock the desktop: both are re-checked right before the input is sent.
          if (!backgroundAction && MUTATING_KINDS.has(kind)) {
            const mismatch = targetMismatch();
            if (mismatch) return { ok: false, error: mismatch, ran };
            // The wait can also let another window cover the target: the screen points are checked
            // again right before the input is sent.
            if (offTargetPoint()) {
              return {
                ok: false,
                error: "the target application changed since it was approved; the action would land on another application",
                ran,
              };
            }
          }
          if (!isDesktopUnlocked()) {
            return { ok: false, error: "the desktop is locked or showing a secure system prompt; unlock the screen before using computer input", ran };
          }
          if (stopRequested) return stoppedResponse();
          currentStarted = kind;
          const sendStartTick = Number(GetTickCount()) >>> 0;
          let sent = 0;
          if (kind === "click" || kind === "double_click") {
            // Move cursor first, pause briefly so hover/hit-test settles in Qt/custom renderers, then click.
            sent += sendInputs([inputs[0]]);
            noteAgentInput(sendStartTick);
            const t1 = await sleepInterruptible(25);
            if (t1) return interrupted(t1);
            for (let idx = 1; idx < inputs.length; idx += 2) {
              const stepTick = Number(GetTickCount()) >>> 0;
              sent += sendInputs([inputs[idx]]);
              noteAgentInput(stepTick);
              const t2 = await sleepInterruptible(20);
              if (t2) {
                if (idx + 1 < inputs.length) sendInputs([inputs[idx + 1]]); // always release held mouse button
                return interrupted(t2);
              }
              if (idx + 1 < inputs.length) {
                const upTick = Number(GetTickCount()) >>> 0;
                sent += sendInputs([inputs[idx + 1]]);
                noteAgentInput(upTick);
              }
            }
          } else if (kind === "stroke") {
            const upInput = inputs[inputs.length - 1];
            sent += sendInputs([inputs[0], inputs[1]]);
            noteAgentInput(sendStartTick);
            const CHUNK = 6;
            for (let idx = 2; idx < inputs.length - 1; idx += CHUNK) {
              const slice = inputs.slice(idx, Math.min(idx + CHUNK, inputs.length - 1));
              const stepTick = Number(GetTickCount()) >>> 0;
              sent += sendInputs(slice);
              noteAgentInput(stepTick);
              const taken = await sleepInterruptible(4);
              if (taken) {
                sendInputs([upInput]); // always release held mouse button on takeover
                return interrupted(taken);
              }
            }
            const upTick = Number(GetTickCount()) >>> 0;
            sent += sendInputs([upInput]);
            noteAgentInput(upTick);
          } else {
            sent = sendInputs(inputs);
            if (sent > 0) noteAgentInput(sendStartTick);
          }
          if (sent !== inputs.length) {
            return { ok: false, error: `the OS delivered ${sent} of ${inputs.length} inputs for ${kind}; the batch stopped there`, ran };
          }
        }
        currentStarted = "";
        ran.push(kind);
      }
    } finally {
      closeOverlay({ kind: "end" });
    }

    // Wait for the screen to react to the last action that could change it, then for that change to
    // settle. A click or key that changed nothing is reported so the model can check its target.
    if (settleBaseline) {
      const SETTLE_TIMEOUT_MS = 1500;
      const deadline = Date.now() + SETTLE_TIMEOUT_MS;
      let prev = settleBaseline;
      let sawChange = false;
      let stable = 0;
      for (;;) {
        const takeover = await sleepInterruptible(70);
        if (takeover) {
          return interrupted(takeover);
        }
        const curr = captureThumb(settleRegionBox);
        const total = diffRatio(settleBaseline, curr);
        const mean = diffMean(settleBaseline, curr);
        const delta = diffRatio(prev, curr);
        const deltaMean = diffMean(prev, curr);
        if (total > 0.0008 || mean > 0.04) sawChange = true;
        if (sawChange) {
          const quiet = delta <= 0.0008 && deltaMean <= 0.04;
          stable = quiet ? stable + 1 : 0;
          if (stable >= 2) { settleSettled = true; break; }
        }
        prev = curr;
        if (Date.now() >= deadline) { settleSettled = !sawChange; break; }
      }
      settleChanged = sawChange;
    }

    // The interactive element table of the window this batch worked on, for element_id actions and
    // confirmation checks. Best effort: no UIA or no window simply omits it.
    let elements = null;
    try {
      const wins = listTopWindows();
      let targetWin = lastTopHwnd ? wins.find((w) => hwndAddress(w.hwnd) === hwndAddress(lastTopHwnd)) ?? null : null;
      if (!targetWin && lastLaunchedPid) targetWin = wins.find((w) => w.pid === lastLaunchedPid) ?? null;
      // (launch clears lastTopHwnd, so the window it opened is picked here, not an earlier one)
      if (!targetWin) targetWin = wins.find((w) => w.title && !isOwnNexonWindow(w)) ?? null;
      if (targetWin && !isOwnNexonWindow(targetWin)) {
        const tableRes = await requestUia({ op: "table", hwnd: hwndAddress(targetWin.hwnd), maxElements: 60, maxDepth: 10, scale });
        if (tableRes.ok && Array.isArray(tableRes.items)) {
          elements = {
            window: targetWin.title || targetWin.className || "(untitled)",
            truncated: tableRes.truncated === true,
            items: tableRes.items,
          };
          lastTable = elements;
          if (typeof tableRes.snapshot === "number" && tableRes.snapshot > 0) {
            lastTableSnapshot = tableRes.snapshot;
            batchTableSnapshot = tableRes.snapshot;
          }
          lastTableOwnerKey = windowIdentity(targetWin)?.key ?? "";
          lastTopHwnd = targetWin.hwnd;
        }
      }
    } catch {
      elements = null;
    }

    // The picture: the live composited desktop is captured directly, so hardware accelerated
    // surfaces (Qt/Skia/DirectX/UWP), browsers and menus appear exactly as the person sees them.
    const windows = listTopWindows();

    const screenDC = GetDC(null);
    const memDC = CreateCompatibleDC(screenDC);
    const bitmap = CreateCompatibleBitmap(screenDC, outW, outH);
    const old = SelectObject(memDC, bitmap);
    let drawn = 0;
    SetStretchBltMode(memDC, 4); // HALFTONE
    if (StretchBlt(memDC, 0, 0, outW, outH, screenDC, 0, 0, screenW, screenH, 0x00CC0020 | 0x40000000)) {
      drawn = Math.max(1, windows.length);
    }
    SelectObject(memDC, old);
    const info = Buffer.alloc(40);
    info.writeUInt32LE(40, 0);
    info.writeInt32LE(outW, 4);
    info.writeInt32LE(-outH, 8);
    info.writeUInt16LE(1, 12);
    info.writeUInt16LE(32, 14);
    const pixels = Buffer.alloc(outW * outH * 4);
    GetDIBits(memDC, bitmap, 0, outH, pixels, info, 0);
    DeleteObject(bitmap);
    DeleteDC(memDC);
    ReleaseDC(null, screenDC);

    // PNG by hand (zlib deflate + manual chunks): a screenshot is a fixed format, and the helper
    // carries no image dependency for one encoding.
    const { deflateSync } = await import("node:zlib");
    const png = encodePng(pixels, outW, outH, (buf) => deflateSync(buf));
    const fgHwnd = GetForegroundWindow();
    const fgTitle = fgHwnd ? readWide(GetWindowTextW, fgHwnd) : "";
    // The pointer in the same (screenshot) pixels as the element table and click coordinates.
    const liveCursor = cursorPoint();
    const pointerOut = liveCursor
      ? { x: Math.round(liveCursor.x * scale), y: Math.round(liveCursor.y * scale) }
      : null;
    const rawUiText = uiTexts.join("\n");
    const uiText = rawUiText.length > MAX_HELPER_TEXT_CHARS
      ? `${rawUiText.slice(0, MAX_HELPER_TEXT_CHARS)}\n[ui text truncated]`
      : rawUiText;
    return {
      ok: true,
      desktop: "this desktop",
      width: outW,
      height: outH,
      png: png.toString("base64"),
      ran,
      context: { window: fgTitle, pointer: pointerOut },
      windows: drawn,
      ...(uiText ? { uiText } : {}),
      ...(trees.length > 0 ? { tree: trees.join("\n\n"), treeTruncated } : {}),
      ...(treeDiffedAny && treeFulls.length > 0 ? { treeFull: treeFulls.join("\n\n") } : {}),
      ...(batchTreeSnapshot > 0 ? { treeSnapshot: batchTreeSnapshot } : {}),
      ...(batchTableSnapshot > 0 ? { tableSnapshot: batchTableSnapshot } : {}),
      ...(elements ? { elements } : {}),
      ...(activated ? { activated } : {}),
      ...(settleChanged !== null ? { changed: settleChanged, settled: settleSettled === true } : {}),
    };
  };

  // The actions the batch in flight has already run: a batch that throws still reports them.
  return {
    runBatch,
    cleanup,
    currentRan: () => currentRan,
    currentStarted: () => currentStarted,
    requestStop: () => { stopRequested = true; },
  };
}

const CRC_TABLE = (() => {
  const table = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** The PNG CRC-32 of one buffer (over type+data, as the format requires). */
export function pngCrc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Encodes top-down BGRA pixels as an RGBA PNG. Pure: the caller supplies the deflate, so tests
 * can check the framing with a fixed deflate instead of depending on zlib's output bytes.
 */
export function encodePng(pixels, width, height, deflate) {
  const rawRows = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowAt = y * (1 + width * 4);
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      rawRows[rowAt + 1 + x * 4] = pixels[at + 2];
      rawRows[rowAt + 2 + x * 4] = pixels[at + 1];
      rawRows[rowAt + 3 + x * 4] = pixels[at];
      rawRows[rowAt + 4 + x * 4] = 255;
    }
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(pngCrc32(Buffer.concat([Buffer.from(type, "ascii"), data])), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflate(rawRows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The helper process: one runner on the real desktop, one batch per stdin line. */
async function parentMain() {
  let koffi;
  try {
    koffi = (await import("koffi")).default;
  } catch {
    reply({ ok: false, error: "the desktop helper's native binding (koffi) is not installed on this computer" });
    return;
  }
  const runner = createDesktopRunner(koffi, {
    foreground: true,
    onOverlay: (overlay) => process.stdout.write(`${JSON.stringify({ overlay })}\n`),
  });
  reply({ ok: true, ready: true, desktop: "this desktop" });

  let pending = "";
  let busy = Promise.resolve();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    pending += chunk;
    for (;;) {
      const at = pending.indexOf("\n");
      if (at < 0) {
        if (Buffer.byteLength(pending, "utf8") > MAX_REQUEST_LINE_BYTES) {
          pending = "";
          reply({ ok: false, error: "the request line exceeded the helper's size limit" });
        }
        return;
      }
      const line = pending.slice(0, at).trim();
      pending = pending.slice(at + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, "utf8") > MAX_REQUEST_LINE_BYTES) {
        reply({ ok: false, error: "the request line exceeded the helper's size limit" });
        continue;
      }
      if (line === '{"stop":true}') {
        runner.requestStop();
        continue;
      }
      busy = busy.then(async () => {
        let parsed = null;
        try { parsed = JSON.parse(line); } catch { /* reported below */ }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          process.stdout.write(`${JSON.stringify({ ok: false, error: "the batch was not readable JSON" })}\n`);
          return;
        }
        const batchActions = Array.isArray(parsed.actions) ? parsed.actions : [];
        try {
          const result = await runner.runBatch(
            batchActions,
            Number(parsed.maxWidth) || 1280,
            {
              targetOnly: parsed.target === true,
              deadlineMs: Number(parsed.deadlineMs) || 0,
              ...(typeof parsed.expectedAppKey === "string" ? { expectedAppKey: parsed.expectedAppKey } : {}),
              ...(typeof parsed.scope === "string" ? { scope: parsed.scope } : {}),
              ...(parsed.expectTableSnapshot !== undefined ? { expectTableSnapshot: parsed.expectTableSnapshot } : {}),
              ...(parsed.expectTreeSnapshot !== undefined ? { expectTreeSnapshot: parsed.expectTreeSnapshot } : {}),
            },
          );
          if (result && result.ok === false) {
            const started = runner.currentStarted();
            if (started) result.started = started;
            if (Array.isArray(result.ran)) {
              result.remaining = Math.max(0, batchActions.length - result.ran.length - (started ? 1 : 0));
            }
          }
          process.stdout.write(`${JSON.stringify(result)}\n`);
        } catch (error) {
          const started = runner.currentStarted();
          const ran = runner.currentRan();
          process.stdout.write(`${JSON.stringify({
            ok: false,
            error: `the helper failed: ${error instanceof Error ? error.message : String(error)}`,
            ran,
            ...(started ? { started } : {}),
            remaining: Math.max(0, batchActions.length - ran.length - (started ? 1 : 0)),
          })}\n`);
        }
      });
    }
  });
  const shutdown = () => {
    try { runner.cleanup(); } catch { /* cleaned */ }
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.stdin.on("end", shutdown);
}

// Only run when executed as the program; an import (the tests) gets the pure helpers above
// without a desktop being touched as a side effect.
const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isEntry = entry === fileURLToPath(import.meta.url) || entry.endsWith("computer-helper.mjs");
if (isEntry) {
  await parentMain().catch((error) => {
    reply({ ok: false, error: `the helper failed: ${error instanceof Error ? error.message : String(error)}` });
  });
}
