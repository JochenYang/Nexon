/**
 * The Windows desktop helper for the `computer` tool.
 *
 * One long-lived process, two halves. The parent creates a shadow desktop once, starts a worker
 * of itself on that desktop, and then serves batches over its own stdin/stdout: one JSON request
 * per line in, one JSON answer per line out. The worker lives on the shadow desktop and sends the
 * input there, because a thread that merely switches to a desktop cannot (ERROR_ACCESS_DENIED).
 *
 * Why the shadow desktop exists: the person's own screen keeps its cursor and its windows. The
 * desktop is *not* switched to — switching is what would take the screen over — so the desktop
 * has no live picture; the worker asks each window on it to draw itself (`PrintWindow`) and
 * captures what it drew. A desktop with no windows yet is therefore black, which is the honest
 * answer: nothing is there to see until a launch action puts something there.
 *
 * Lifecycle: the service starts this process when the first batch is asked for and keeps it for
 * as long as the service lives. The first request pays for the desktop and the worker; every
 * later one is a few milliseconds. An idle helper exits after a long quiet period, and the next
 * request starts a new one.
 *
 * Input the OS will not deliver ends the batch as refused, naming the actions that did land.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const reply = (value) => process.stdout.write(JSON.stringify(value) + "\n");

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
let KOFFI_TYPES = null;
function koffiTypes(koffi) {
  if (KOFFI_TYPES) return KOFFI_TYPES;
  KOFFI_TYPES = {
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
  return KOFFI_TYPES;
}

/** Creates a persistent desktop batch runner bound to either the shadow desktop or the active foreground desktop. */
function createDesktopRunner(koffi, { foreground = false, onOverlay = null } = {}) {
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
  const GetForegroundWindow = user32.func("void* GetForegroundWindow()");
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
      const view = koffi.decode(ptr, koffi.array(Struct, list.length));
      list.forEach((input, at) => Object.assign(view[at], input.fields));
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
    space: 0x20, pageup: 0x21, pagedown: 0x22, end: 0x23, home: 0x24,
    left: 0x25, up: 0x26, right: 0x27, down: 0x28, delete: 0x2e, del: 0x2e,
    ";": 0xba, "=": 0xbb, ",": 0xbc, "-": 0xbd, ".": 0xbe, "/": 0xbf,
    "[": 0xdb, "\\": 0xdc, "]": 0xdd, "'": 0xde,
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

  // Persistent UIA child process compiled on demand via Windows' built-in .NET Framework csc.exe.
  let uiaProc = null;
  let uiaPending = null;
  let uiaBuffer = "";
  let uiaDead = null;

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
    if (uiaProc && !uiaDead && uiaProc.exitCode === null) return { ok: true, proc: uiaProc };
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
    uiaDead = null;
    uiaBuffer = "";
    const child = spawn(exePath, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const failUia = (why) => {
      uiaDead = why;
      const waiter = uiaPending;
      uiaPending = null;
      waiter?.({ ok: false, error: why });
      uiaProc = null;
    };
    child.stdout?.on("data", (chunk) => {
      uiaBuffer += chunk.toString("utf8");
      for (;;) {
        const at = uiaBuffer.indexOf("\n");
        if (at < 0) return;
        const line = uiaBuffer.slice(0, at).trim();
        uiaBuffer = uiaBuffer.slice(at + 1);
        if (!line) continue;
        const waiter = uiaPending;
        uiaPending = null;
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
    uiaProc = child;
    return { ok: true, proc: child };
  };

  const requestUia = (payload) => new Promise((resolve) => {
    const started = ensureUiaWorker();
    if (!started.ok) {
      resolve({ ok: false, error: started.error });
      return;
    }
    const timer = setTimeout(() => {
      try { started.proc.kill(); } catch { /* gone */ }
      uiaDead = "UI Automation helper timed out";
      uiaProc = null;
      uiaPending = null;
      resolve({ ok: false, error: "UI Automation request timed out" });
    }, 10_000);
    uiaPending = (ans) => {
      clearTimeout(timer);
      resolve(ans);
    };
    started.proc.stdin?.write(`${JSON.stringify(payload)}\n`);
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
  const isDesktopUnlocked = () => {
    const desk = OpenInputDesktop(0, 0, 0x0001);
    if (!desk) return false;
    try { CloseDesktop(desk); } catch { /* closed */ }
    return true;
  };
  const waitInputQuiet = async () => {
    if ((Number(GetAsyncKeyState(0x1b)) & 0x8000) !== 0) return { ok: false, reason: "Esc key held" };
    const deadline = Date.now() + 2400;
    for (;;) {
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
    if (!foreground) return null;
    if ((Number(GetAsyncKeyState(0x1b)) & 0x8001) !== 0) return "Esc key pressed";
    const lastTick = readLastInputTick();
    if (lastTick !== null && lastTick !== agentSeenTick && !isTickByAgent(lastTick)) {
      agentSeenTick = lastTick;
      return "physical mouse or keyboard input";
    }
    return null;
  };
  const sleepInterruptible = async (totalMs) => {
    const clamped = Math.min(Math.max(0, totalMs), 10_000);
    if (!foreground || clamped <= 80) {
      await new Promise((resolve) => setTimeout(resolve, clamped));
      return checkUserTakeover();
    }
    const endAt = Date.now() + clamped;
    while (Date.now() < endAt) {
      const takeover = checkUserTakeover();
      if (takeover) return takeover;
      const step = Math.min(80, endAt - Date.now());
      if (step > 0) await new Promise((resolve) => setTimeout(resolve, step));
    }
    return checkUserTakeover();
  };
  const cleanup = () => {
    try { if (uiaProc && uiaProc.exitCode === null) uiaProc.kill(); } catch { /* gone */ }
    uiaProc = null;
    try { koffi.free(liiPtr); } catch { /* freed */ }
  };

  const runBatch = async (actions, maxWidth, desktopName) => {
    const screenW = GetSystemMetrics(0) || 1920;
    const screenH = GetSystemMetrics(1) || 1080;
    const scale = Math.min(1, maxWidth / Math.max(1, screenW));
    const outW = Math.max(1, Math.round(screenW * scale));
    const outH = Math.max(1, Math.round(screenH * scale));
    if (foreground) {
      // Clear any stale Esc press toggle from before this batch started.
      GetAsyncKeyState(0x1b);
      agentSeenTick = readLastInputTick() ?? (Number(GetTickCount()) >>> 0);
      agentWinStart = 0;
      agentWinEnd = 0;
      onOverlay?.({ kind: "start", screenW, screenH, outW, outH, actionsCount: actions.length });
    }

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
    const buttonFlag = (button, down) => {
      if (button === "right") return down ? 0x0008 : 0x0010;
      if (button === "middle") return down ? 0x0020 : 0x0040;
      return down ? 0x0002 : 0x0004;
    };
    const key = (wVk, dwFlags = 0) => ({
      kind: "keyboard",
      fields: { type: 1, wVk, wScan: 0, dwFlags, time: 0, dwExtraInfo: 0 },
    });
    const unicode = (ch, up) => ({
      kind: "keyboard",
      fields: { type: 1, wVk: 0, wScan: ch.codePointAt(0), dwFlags: KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0), time: 0, dwExtraInfo: 0 },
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
      EnumWindows(cb, null);
      koffi.unregister(cb);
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
      EnumChildWindows(top.hwnd, childCb, null);
      koffi.unregister(childCb);
      lastTopHwnd = top.hwnd;
      lastTargetHwnd = target;
      return { top: top.hwnd, target, win: top };
    };

    const isOwnNexonWindow = (win) => {
      if (!win) return false;
      const cls = String(win.className || "");
      const title = String(win.title || "");
      return cls.startsWith("Chrome_WidgetWin")
        && (title === "Nexon" || title.startsWith("Nexon —") || title === "Nexon Quick");
    };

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
      const fgHwnd = foreground ? GetForegroundWindow() : null;
      const fgTid = fgHwnd ? Number(GetWindowThreadProcessId(fgHwnd, null)) : 0;
      const attachedTarget = targetTid && curTid && targetTid !== curTid ? AttachThreadInput(curTid, targetTid, 1) : 0;
      const attachedFg = fgTid && curTid && fgTid !== curTid && fgTid !== targetTid ? AttachThreadInput(curTid, fgTid, 1) : 0;
      try {
        if (IsIconic(topHwnd)) ShowWindow(topHwnd, 9);
        if (foreground) SetForegroundWindow(topHwnd);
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

    let lastDeliveryWhy = "";
    const postMsg = (hwnd, msg, wp, lp) => {
      const ok = Boolean(PostMessageW(hwnd, msg, wp, lp));
      if (!ok && !lastDeliveryWhy) {
        const err = Number(GetLastError());
        lastDeliveryWhy = err === 5
          ? "the target window rejected background input (UIPI elevation mismatch); try tree + invoke/set_value"
          : `PostMessageW failed (code ${err})`;
      }
      return ok;
    };

    const deliverByMessage = (action) => {
      lastDeliveryWhy = "";
      const kind = action?.kind;
      if (kind === "click" || kind === "double_click" || kind === "move" || kind === "drag" || kind === "scroll") {
        const pt = toScreen(action.x ?? 0, action.y ?? 0);
        const hit = hitWindow(pt.x, pt.y);
        if (!hit) {
          lastDeliveryWhy = "no visible window exists on the shadow desktop yet; wait or launch an app first (for Chrome/Edge already open on the main desktop, pass a separate --user-data-dir)";
          return false;
        }
        focusWindow(hit.top, hit.target);
        const c = clientPoint(hit.target, pt.x, pt.y);
        const lp = packCoord(c.x, c.y);
        if (kind === "move") return postMsg(hit.target, 0x0200, 0, lp);
        if (kind === "scroll") {
          const delta = typeof action.delta === "number" && action.delta !== 0 ? Math.trunc(action.delta) : 3;
          const wp = (((-delta * 120) & 0xffff) << 16) >>> 0;
          return postMsg(hit.target, 0x020a, wp, packCoord(pt.x, pt.y));
        }
        const btn = action.button === "right" ? [0x0204, 0x0205, 0x0002]
          : action.button === "middle" ? [0x0207, 0x0208, 0x0010]
            : [0x0201, 0x0202, 0x0001];
        if (kind === "drag") {
          const pt2 = toScreen(action.x2 ?? 0, action.y2 ?? 0);
          const c2 = clientPoint(hit.target, pt2.x, pt2.y);
          return (
            postMsg(hit.target, 0x0200, 0, lp)
            && postMsg(hit.target, btn[0], btn[2], lp)
            && postMsg(hit.target, 0x0200, btn[2], packCoord(c2.x, c2.y))
            && postMsg(hit.target, btn[1], 0, packCoord(c2.x, c2.y))
          );
        }
        let ok = postMsg(hit.target, 0x0200, 0, lp) && postMsg(hit.target, btn[0], btn[2], lp) && postMsg(hit.target, btn[1], 0, lp);
        if (ok && kind === "double_click") {
          const dbl = action.button === "right" ? 0x0206 : action.button === "middle" ? 0x0209 : 0x0203;
          ok = postMsg(hit.target, dbl, btn[2], lp) && postMsg(hit.target, btn[1], 0, lp);
        }
        return ok;
      }
      if (kind === "type" || kind === "key") {
        if (!lastTopHwnd || !IsWindowVisible(lastTopHwnd)) {
          lastTopHwnd = null;
          lastTargetHwnd = null;
          const top = listTopWindows()[0];
          if (top) hitWindow(top.left + Math.floor(top.width / 2), top.top + Math.floor(top.height / 2));
        }
        const target = focusWindow(lastTopHwnd, lastTargetHwnd);
        if (!target) {
          lastDeliveryWhy = "no visible window exists on the shadow desktop yet; wait or launch an app first (for Chrome/Edge already open on the main desktop, pass a separate --user-data-dir)";
          return false;
        }
        if (kind === "type") {
          const text = String(action.text ?? "");
          for (let i = 0; i < text.length; i += 1) {
            const code = text.charCodeAt(i);
            if (code === 10 || code === 13) {
              if (!postMsg(target, 0x0100, 0x0d, 1) || !postMsg(target, 0x0102, 0x0d, 1) || !postMsg(target, 0x0101, 0x0d, 0xc0000001)) return false;
            } else if (!postMsg(target, 0x0102, code, 1)) {
              return false;
            }
          }
          return true;
        }
        const parts = String(action.keys ?? "").toLowerCase().split("+").map((s) => s.trim()).filter(Boolean);
        const codes = parts.map(keyCode).filter((code) => code > 0);
        if (codes.length !== parts.length) {
          lastDeliveryWhy = `unrecognized key in "${action.keys}"`;
          return false;
        }
        for (const code of codes) {
          if (!postMsg(target, 0x0100, code, 1)) return false;
        }
        if (codes.length === 1 && codes[0] === 0x0d) postMsg(target, 0x0102, 0x0d, 1);
        for (const code of [...codes].reverse()) {
          if (!postMsg(target, 0x0101, code, 0xc0000001)) return false;
        }
        return true;
      }
      return false;
    };

    const captureThumb = (thumbW = 160, thumbH = 90) => {
      const screenDC = GetDC(null);
      const memDC = CreateCompatibleDC(screenDC);
      const bitmap = CreateCompatibleBitmap(screenDC, thumbW, thumbH);
      const old = SelectObject(memDC, bitmap);
      try {
        SetStretchBltMode(memDC, 3); // COLORONCOLOR (fast thumbnail)
        if (foreground) {
          StretchBlt(memDC, 0, 0, thumbW, thumbH, screenDC, 0, 0, screenW, screenH, 0x00CC0020 | 0x40000000);
        } else {
          BitBlt(memDC, 0, 0, thumbW, thumbH, screenDC, 0, 0, 0x00000042);
          const wins = listTopWindows();
          const tScale = Math.min(1, thumbW / Math.max(1, screenW));
          for (const win of [...wins].reverse()) {
            const winDC = CreateCompatibleDC(screenDC);
            const winBmp = CreateCompatibleBitmap(screenDC, win.width, win.height);
            const oldWin = SelectObject(winDC, winBmp);
            try {
              if (PrintWindow(win.hwnd, winDC, 2)) {
                const dx = Math.round(win.left * tScale);
                const dy = Math.round(win.top * (thumbH / Math.max(1, screenH)));
                const dw = Math.max(1, Math.round(win.width * tScale));
                const dh = Math.max(1, Math.round(win.height * (thumbH / Math.max(1, screenH))));
                StretchBlt(memDC, dx, dy, dw, dh, winDC, 0, 0, win.width, win.height, 0x00CC0020);
              }
            } catch { /* skip */ } finally {
              SelectObject(winDC, oldWin);
              DeleteObject(winBmp);
              DeleteDC(winDC);
            }
          }
        }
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
    const trees = [];
    let treeTruncated = false;
    let overlayClosed = false;
    const closeOverlay = (event) => {
      if (!foreground || overlayClosed) return;
      overlayClosed = true;
      onOverlay?.(event ?? { kind: "end" });
    };

    try {
      for (const action of actions) {
        const midTakeover = checkUserTakeover();
        if (midTakeover) {
          closeOverlay({ kind: "takeover", reason: midTakeover });
          return { ok: false, error: `interrupted: user took over control (${midTakeover}); stopped remaining actions`, ran };
        }
        const kind = action?.kind;
        if (foreground && kind !== "screenshot") {
          onOverlay?.({ kind: "action", action, screenW, screenH, outW, outH });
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
          inputs = [moveTo(action.x, action.y)];
        } else if (kind === "drag") {
          inputs = [
            moveTo(action.x, action.y),
            mouse(buttonFlag(action.button, true)),
            moveTo(action.x2, action.y2),
            mouse(buttonFlag(action.button, false)),
          ];
        } else if (kind === "scroll") {
          const delta = typeof action.delta === "number" && action.delta !== 0 ? Math.trunc(action.delta) : 3;
          inputs = [moveTo(action.x ?? 0, action.y ?? 0), mouse(MOUSEEVENTF_WHEEL, 0, 0, -delta * 120)];
        } else if (kind === "type") {
          for (const ch of String(action.text ?? "")) inputs.push(unicode(ch, false), unicode(ch, true));
        } else if (kind === "key") {
          const parts = String(action.keys ?? "").toLowerCase().split("+").map((s) => s.trim()).filter(Boolean);
          const codes = parts.map(keyCode).filter((code) => code > 0);
          if (codes.length !== parts.length) {
            return { ok: false, error: `key action names a key this helper does not know: ${action.keys}`, ran };
          }
          inputs = [...codes.map((code) => key(code)), ...[...codes].reverse().map((code) => key(code, KEYEVENTF_KEYUP))];
        } else if (kind === "wait") {
          if (action.until_stable === true) {
            const settled = await waitVisualSettle(action.ms ?? 1800);
            if (settled.takeover) {
              closeOverlay({ kind: "takeover", reason: settled.takeover });
              return { ok: false, error: `interrupted: user took over control (${settled.takeover}); stopped remaining actions`, ran };
            }
          } else {
            const takeover = await sleepInterruptible(action.ms ?? 0);
            if (takeover) {
              closeOverlay({ kind: "takeover", reason: takeover });
              return { ok: false, error: `interrupted: user took over control (${takeover}); stopped remaining actions`, ran };
            }
          }
        } else if (kind === "screenshot") {
          // Taken after the batch; nothing to send.
        } else if (kind === "launch") {
          // Started on this desktop, so the window opens here and the following actions can drive
          // it. Each word is quoted whole: an argument can never split into more arguments.
          const quote = (word) => `"${String(word).replace(/"/g, "")}"`;
          const commandLine = [quote(action.path), ...(Array.isArray(action.args) ? action.args : []).map(quote)].join(" ");
          const { STARTUPINFOW: LaunchInfo, PROCESS_INFORMATION: LaunchProcess } = types;
          const siPtr = koffi.alloc(LaunchInfo, 1);
          // encode writes into the allocation; a decode view is a snapshot and its writes are lost.
          koffi.encode(siPtr, LaunchInfo, { cb: koffi.sizeof(LaunchInfo), ...(desktopName ? { lpDesktop: desktopName } : {}) });
          const piPtr = koffi.alloc(LaunchProcess, 1);
          const created = CreateProcessW(null, commandLine, null, null, 0, 0x08000000, null, null, siPtr, piPtr);
          koffi.free(siPtr);
          const pi = koffi.decode(piPtr, LaunchProcess);
          koffi.free(piPtr);
          if (!created) {
            return { ok: false, error: `launch could not start ${action.path}; the batch stopped there`, ran };
          }
          lastLaunchedPid = Number(pi.dwProcessId) || 0;
          try { if (pi.hThread) CloseHandle(pi.hThread); } catch { /* closed */ }
          try { if (pi.hProcess) CloseHandle(pi.hProcess); } catch { /* closed */ }
        } else if (kind === "tree") {
          const wins = listTopWindows();
          if (wins.length === 0) {
            return {
              ok: false,
              error: foreground
                ? "no visible window exists on the foreground desktop yet"
                : "no visible window exists on the shadow desktop yet; wait or launch an app first (for Chrome/Edge already open on the main desktop, pass a separate --user-data-dir)",
              ran,
            };
          }
          let targetWin = null;
          if (typeof action.window === "string" && action.window.trim()) {
            const wanted = action.window.trim().toLowerCase();
            targetWin = wins.find((w) => w.title.toLowerCase().includes(wanted)) ?? null;
            if (!targetWin) {
              const titles = wins.map((w) => w.title || "(untitled)").slice(0, 8).join(", ");
              return { ok: false, error: `no ${foreground ? "foreground" : "shadow-desktop"} window matched "${action.window}"; visible windows: ${titles}`, ran };
            }
          } else {
            const lastAddr = lastTopHwnd ? hwndAddress(lastTopHwnd) : null;
            const eligible = foreground ? wins.filter((w) => !isOwnNexonWindow(w)) : wins;
            targetWin = (lastLaunchedPid ? eligible.find((w) => w.pid === lastLaunchedPid) : null)
              ?? (lastAddr ? eligible.find((w) => hwndAddress(w.hwnd) === lastAddr) : null)
              ?? eligible.find((w) => w.title.length > 0)
              ?? [...eligible].sort((a, b) => (b.width * b.height) - (a.width * a.height))[0]
              ?? wins[0];
          }
          if (foreground && isOwnNexonWindow(targetWin)) {
            return { ok: false, error: "refused: foreground computer use cannot target Nexon's own window", ran };
          }
          lastTopHwnd = targetWin.hwnd;
          lastTargetHwnd = targetWin.hwnd;
          // When a specific window is requested, raise and focus it (restoring if minimized) so
          // subsequent clicks, typing, and screenshots target it cleanly instead of stale windows.
          if (typeof action.window === "string" && action.window.trim()) {
            focusWindow(targetWin.hwnd, targetWin.hwnd);
          }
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
          const visibleList = wins.map((w, idx) => `[${idx}] "${w.title || w.className || "(untitled)"}" (${w.width}x${w.height})`).slice(0, 20).join(", ");
          const winHeader = `Window "${targetWin.title || targetWin.className || "(untitled)"}" (visible z-order: ${visibleList})`;
          trees.push(res.tree ? `${winHeader}\n${res.tree}` : `${winHeader}\n(no readable UI elements)`);
        } else if (kind === "invoke") {
          const res = await requestUia({ op: "invoke", elementId: action.element_id, action: action.action ?? "invoke" });
          if (!res.ok) return { ok: false, error: res.error || "UI invoke failed", ran };
        } else if (kind === "set_value") {
          const res = await requestUia({ op: "set_value", elementId: action.element_id, text: action.text });
          if (!res.ok) return { ok: false, error: res.error || "UI set_value failed", ran };
        } else {
          return { ok: false, error: `unknown action kind: ${String(kind)}`, ran };
        }
        if (inputs.length > 0) {
          if (foreground) {
            if (!isDesktopUnlocked()) {
              return { ok: false, error: "the desktop is locked or showing a secure system prompt; unlock the screen before using foreground input", ran };
            }
            if (kind === "click" || kind === "double_click" || kind === "move" || kind === "drag" || kind === "scroll") {
              // On the live foreground desktop, use native OS hit-testing (WindowFromPoint) solely
              // to protect Nexon's own window — never focusWindow() before SendInput, or clicking
              // the taskbar, tray, or popup menus would activate a background window underneath.
              const pt = toScreen(action.x ?? 0, action.y ?? 0);
              const pw = pointWindow(pt.x, pt.y);
              if (pw && isOwnNexonWindow(pw)) {
                return { ok: false, error: "refused: foreground computer use cannot click Nexon's own window", ran };
              }
              if (kind === "drag") {
                const pt2 = toScreen(action.x2 ?? 0, action.y2 ?? 0);
                const pw2 = pointWindow(pt2.x, pt2.y);
                if (pw2 && isOwnNexonWindow(pw2)) {
                  return { ok: false, error: "refused: foreground computer use cannot drag into Nexon's own window", ran };
                }
              }
            } else if (kind === "type" || kind === "key") {
              const fgHwnd = GetForegroundWindow();
              if (fgHwnd) {
                const fgWin = { title: readWide(GetWindowTextW, fgHwnd), className: readWide(GetClassNameW, fgHwnd) };
                if (isOwnNexonWindow(fgWin)) {
                  return { ok: false, error: "refused: foreground computer use cannot type into Nexon's own window", ran };
                }
              }
            }
            const quiet = await waitInputQuiet();
            if (!quiet.ok) {
              if (quiet.reason?.includes("Esc")) {
                closeOverlay({ kind: "takeover", reason: quiet.reason });
                return { ok: false, error: `interrupted: user took over control (${quiet.reason}); stopped remaining actions`, ran };
              }
              return { ok: false, error: "the user is actively using the mouse or keyboard; foreground input stepped aside so nothing was hijacked", ran };
            }
          }
          const sendStartTick = foreground ? (Number(GetTickCount()) >>> 0) : 0;
          let sent = 0;
          if (foreground && (kind === "click" || kind === "double_click")) {
            // Move cursor first, pause briefly so hover/hit-test settles in Qt/custom renderers, then click.
            sent += sendInputs([inputs[0]]);
            noteAgentInput(sendStartTick);
            const t1 = await sleepInterruptible(25);
            if (t1) {
              closeOverlay({ kind: "takeover", reason: t1 });
              return { ok: false, error: `interrupted: user took over control (${t1}); stopped remaining actions`, ran };
            }
            for (let idx = 1; idx < inputs.length; idx += 2) {
              const stepTick = Number(GetTickCount()) >>> 0;
              sent += sendInputs([inputs[idx]]);
              noteAgentInput(stepTick);
              const t2 = await sleepInterruptible(20);
              if (t2) {
                if (idx + 1 < inputs.length) sendInputs([inputs[idx + 1]]); // always release held mouse button
                closeOverlay({ kind: "takeover", reason: t2 });
                return { ok: false, error: `interrupted: user took over control (${t2}); stopped remaining actions`, ran };
              }
              if (idx + 1 < inputs.length) {
                const upTick = Number(GetTickCount()) >>> 0;
                sent += sendInputs([inputs[idx + 1]]);
                noteAgentInput(upTick);
              }
            }
          } else {
            sent = sendInputs(inputs);
            if (foreground && sent > 0) noteAgentInput(sendStartTick);
          }
          if (sent !== inputs.length && !deliverByMessage(action)) {
            const detail = lastDeliveryWhy ? ` (${lastDeliveryWhy})` : "";
            return { ok: false, error: `the OS delivered ${sent} of ${inputs.length} inputs for ${kind}${detail}; the batch stopped there`, ran };
          }
        }
        ran.push(kind);
      }
    } finally {
      closeOverlay({ kind: "end" });
    }

    // The picture: the shadow desktop is not the visible one, so it is captured by asking each of
    // its top-level windows to draw itself into a bitmap. A desktop with no windows draws nothing;
    // the frame is then the desktop's own background, which is black.
    const windows = listTopWindows();

    const screenDC = GetDC(null);
    const memDC = CreateCompatibleDC(screenDC);
    const bitmap = CreateCompatibleBitmap(screenDC, outW, outH);
    const old = SelectObject(memDC, bitmap);
    let drawn = 0;
    if (foreground) {
      // On the active visible desktop, capture the live composited screen directly so hardware
      // accelerated surfaces (Qt/Skia/DirectX/UWP) and menus appear identically to what is shown.
      SetStretchBltMode(memDC, 4); // HALFTONE
      if (StretchBlt(memDC, 0, 0, outW, outH, screenDC, 0, 0, screenW, screenH, 0x00CC0020 | 0x40000000)) {
        drawn = Math.max(1, windows.length);
      }
    } else {
      // Start from black and draw windows back-to-front (reverse EnumWindows order) at their real
      // scaled positions so visual overlap matches hitWindow Z-order and UIA coordinates pixel-for-pixel.
      BitBlt(memDC, 0, 0, outW, outH, screenDC, 0, 0, 0x00000042); // BLACKNESS
      SetStretchBltMode(memDC, 4); // HALFTONE
      for (const win of [...windows].reverse()) {
        const winDC = CreateCompatibleDC(screenDC);
        const winBmp = CreateCompatibleBitmap(screenDC, win.width, win.height);
        const oldWin = SelectObject(winDC, winBmp);
        try {
          if (PrintWindow(win.hwnd, winDC, 2)) {
            const dx = Math.round(win.left * scale);
            const dy = Math.round(win.top * scale);
            const dw = Math.max(1, Math.round(win.width * scale));
            const dh = Math.max(1, Math.round(win.height * scale));
            StretchBlt(memDC, dx, dy, dw, dh, winDC, 0, 0, win.width, win.height, 0x00CC0020); // SRCCOPY
            drawn += 1;
          }
        } catch {
          // A window that refuses to draw is left out.
        } finally {
          SelectObject(winDC, oldWin);
          DeleteObject(winBmp);
          DeleteDC(winDC);
        }
      }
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
    return {
      ok: true,
      desktop: foreground ? "the foreground desktop" : (desktopName ?? "the shadow desktop"),
      width: outW,
      height: outH,
      png: png.toString("base64"),
      ran,
      windows: drawn,
      ...(trees.length > 0 ? { tree: trees.join("\n\n"), treeTruncated } : {}),
    };
  };

  return { runBatch, cleanup };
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

/**
 * The worker half: lives on the shadow desktop and serves one batch per line on stdin. Its
 * answers go to stdout, which the parent reads and passes on.
 */
async function workerMain(port, token) {
  let koffi;
  try {
    koffi = (await import("koffi")).default;
  } catch {
    reply({ ok: false, error: "the desktop helper's native binding (koffi) is not installed on this computer" });
    return;
  }
  const runner = createDesktopRunner(koffi);
  const net = await import("node:net");
  const socket = net.connect(Number(port), "127.0.0.1");
  socket.setEncoding("utf8");
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  // The token proves the connection is this parent's, not another process that guessed the port.
  socket.write(`${JSON.stringify({ token })}\n`);
  let buffer = "";
  // Batches run one at a time: two at once would interleave their input on one desktop.
  let busy = Promise.resolve();
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const at = buffer.indexOf("\n");
      if (at < 0) return;
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      busy = busy.then(async () => {
        let request;
        try {
          request = JSON.parse(line);
        } catch {
          socket.write(`${JSON.stringify({ ok: false, error: "the batch was not readable JSON" })}\n`);
          return;
        }
        try {
          const result = await runner.runBatch(Array.isArray(request.actions) ? request.actions : [], request.maxWidth || 1280, request.desktopName ?? null);
          socket.write(`${JSON.stringify(result)}\n`);
        } catch (error) {
          socket.write(`${JSON.stringify({ ok: false, error: `the worker failed: ${error instanceof Error ? error.message : String(error)}` })}\n`);
        }
      });
    }
  });
  socket.on("close", () => {
    runner.cleanup();
    process.exit(0);
  });
}

/** The parent half: owns the shadow desktop and the worker, and serves batches on stdout. */
async function parentMain() {
  let koffi;
  try {
    koffi = (await import("koffi")).default;
  } catch {
    reply({ ok: false, error: "the desktop helper's native binding (koffi) is not installed on this computer" });
    return;
  }
  const user32 = koffi.load("user32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  const CreateDesktopW = user32.func("void* CreateDesktopW(const wchar_t* lpszDesktop, const wchar_t* lpszDevice, void* pDevmode, uint32_t dwFlags, uint32_t dwAccessRights)");
  const CloseDesktop = user32.func("int CloseDesktop(void* hDesktop)");
  const CreateProcessW = kernel32.func("int CreateProcessW(const wchar_t* lpApplicationName, wchar_t* lpCommandLine, void* lpProcessAttributes, void* lpThreadAttributes, int bInheritHandles, uint32_t dwCreationFlags, void* lpEnvironment, const wchar_t* lpCurrentDirectory, void* lpStartupInfo, void* lpProcessInformation)");
  const TerminateProcess = kernel32.func("int TerminateProcess(void* hProcess, uint32_t uExitCode)");
  const CloseHandle = kernel32.func("int CloseHandle(void* hObject)");
  const { STARTUPINFOW, PROCESS_INFORMATION } = koffiTypes(koffi);

  const name = `NexonShadow-${process.pid}`;
  const shadow = CreateDesktopW(name, null, null, 0, 0x01ff);
  if (!shadow) {
    reply({ ok: false, error: "the shadow desktop could not be created" });
    return;
  }
  // The worker cannot inherit the caller's streams: those are the parent's own protocol. So the
  // worker connects back over a loopback socket, and the parent relays one line at a time in
  // both directions. It is still started with CreateProcessW, which is the only way to put a
  // process on the shadow desktop.
  const net = await import("node:net");
  const token = crypto.randomBytes(16).toString("hex");
  const sockets = [];
  // Requests that arrive before the worker has connected wait here, in order, rather than being
  // refused: the first request is exactly the one that paid for the worker's start.
  const waiting = [];
  const sendToWorker = (line) => {
    const socket = sockets.find((s) => !s.destroyed);
    if (socket) socket.write(`${line}\n`);
    else waiting.push(line);
  };
  const server = net.createServer((socket) => {
    let buffer = "";
    let authed = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (;;) {
        const at = buffer.indexOf("\n");
        if (at < 0) return;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (!authed) {
          // The first line is the worker's token; anything else is not this parent's worker.
          authed = (() => { try { return JSON.parse(line)?.token === token; } catch { return false; } })();
          if (!authed) { try { socket.destroy(); } catch { /* gone */ } return; }
          sockets.push(socket);
          // A request that arrived before this worker connected waits in `waiting`; send it now.
          while (waiting.length > 0) {
            const queued = waiting.shift();
            socket.write(`${queued}\n`);
          }
          continue;
        }
        // The worker's answer goes straight to the caller, one line per batch.
        if (line.trim()) process.stdout.write(`${line}\n`);
      }
    });
    socket.on("error", () => { /* the worker went away; the caller's timer reports it */ });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;

  // Forward slashes throughout: CreateProcessW accepts them, and a backslash written into the
  // command line through a wchar_t* is read as an escape, which silently mangles the path.
  const self = fileURLToPath(import.meta.url).replace(/\\/g, "/");
  const node = process.execPath.replace(/\\/g, "/");
  const siPtr = koffi.alloc(STARTUPINFOW, 1);
  koffi.encode(siPtr, STARTUPINFOW, { cb: koffi.sizeof(STARTUPINFOW), lpDesktop: name });
  const piPtr = koffi.alloc(PROCESS_INFORMATION, 1);
  const created = CreateProcessW(
    null,
    `"${node}" "${self}" --shadow-worker ${port} ${token}`,
    null, null, 0, 0x08000000, null, null, siPtr, piPtr,
  );
  koffi.free(siPtr);
  if (!created) {
    koffi.free(piPtr);
    reply({ ok: false, error: "the worker process could not be started on the shadow desktop" });
    return;
  }
  const processInfo = koffi.decode(piPtr, PROCESS_INFORMATION);
  koffi.free(piPtr);
  // The desktop and the worker are up; the caller may send its first batch now.
  reply({ ok: true, ready: true, desktop: name });

  let fgRunner = null;
  let fgBusy = Promise.resolve();
  const getFgRunner = () => (fgRunner ??= createDesktopRunner(koffi, {
    foreground: true,
    onOverlay: (overlay) => process.stdout.write(`${JSON.stringify({ overlay })}\n`),
  }));

  let pending = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    pending += chunk;
    for (;;) {
      const at = pending.indexOf("\n");
      if (at < 0) return;
      const line = pending.slice(0, at).trim();
      pending = pending.slice(at + 1);
      if (!line) continue;
      let parsed = null;
      try { parsed = JSON.parse(line); } catch { /* forward to worker error path */ }
      if (parsed && parsed.foreground === true) {
        fgBusy = fgBusy.then(async () => {
          try {
            const result = await getFgRunner().runBatch(Array.isArray(parsed.actions) ? parsed.actions : [], parsed.maxWidth || 1280, null);
            process.stdout.write(`${JSON.stringify(result)}\n`);
          } catch (error) {
            process.stdout.write(`${JSON.stringify({ ok: false, error: `foreground helper failed: ${error instanceof Error ? error.message : String(error)}` })}\n`);
          }
        });
      } else {
        sendToWorker(line);
      }
    }
  });

  const shutdown = () => {
    try { fgRunner?.cleanup(); } catch { /* cleaned */ }
    try { if (processInfo.hProcess) TerminateProcess(processInfo.hProcess, 0); } catch { /* gone */ }
    try { if (processInfo.hProcess) CloseHandle(processInfo.hProcess); } catch { /* closed */ }
    try { if (processInfo.hThread) CloseHandle(processInfo.hThread); } catch { /* closed */ }
    try { CloseDesktop(shadow); } catch { /* closed */ }
    try { server.close(); } catch { /* closed */ }
    for (const socket of sockets) { try { socket.destroy(); } catch { /* gone */ } }
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.stdin.on("end", shutdown);
}

const argv = process.argv.slice(2);
// Only run when executed as the program; an import (the tests) gets the pure helpers above
// without a desktop being created as a side effect.
const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isEntry = entry === fileURLToPath(import.meta.url) || entry.endsWith("computer-helper.mjs");
if (isEntry && argv[0] === "--shadow-worker") {
  await workerMain(argv[1], argv[2]);
} else if (isEntry) {
  await parentMain().catch((error) => {
    reply({ ok: false, error: `the helper failed: ${error instanceof Error ? error.message : String(error)}` });
  });
}
