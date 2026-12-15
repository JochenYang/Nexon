/**
 * `computer`: drive this computer's desktop on the person's behalf, one batch of actions at a
 *
 * The `koffi` dependency exists for this file and its helper alone: the shadow-desktop work
 * (CreateDesktopW, SendInput, CreateProcessW on a desktop) is Win32-only, and Node has no
 * built-in FFI. It is loaded dynamically by the helper so a missing native binding degrades to a
 * plain sentence instead of a service that will not start.
 * time, with a screenshot back after each batch.
 *
 * The shape follows the contract the reference implementations settled on: a batch runs whole or
 * not at all, the harness approves it before anything moves, a step budget bounds one call, and
 * the answer carries a picture of where things ended so the next call starts from what is there
 * rather than from what was expected.
 *
 * What runs where: on Windows the actions run on a shadow desktop the helper creates, so the
 * person's own screen is never taken over; macOS and Linux get their own executors behind this
 * same contract. A platform with no executor answers for itself instead of pretending.
 *
 * What is hard-refused here, whatever the mode: typing into a credential prompt the harness
 * cannot see, driving the terminal by sight, and touching Nexon's own windows. The gate in
 * policy.ts decides the mode; this file decides what a batch may contain.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type ComputerActionKind =
  | "click" | "double_click" | "move" | "drag" | "scroll"
  | "type" | "key" | "wait" | "screenshot" | "launch"
  | "tree" | "invoke" | "set_value";

export type ComputerInvokeAction = "invoke" | "toggle" | "select" | "expand" | "collapse" | "focus";

export interface ComputerAction {
  kind: ComputerActionKind;
  /** Click point, in screenshot pixels. */
  x?: number;
  y?: number;
  /** Drag end point, in screenshot pixels. */
  x2?: number;
  y2?: number;
  /** Mouse button for click/drag/scroll: left (default), right or middle. */
  button?: "left" | "right" | "middle";
  /** Scroll lines; positive scrolls down. */
  delta?: number;
  /** Text for a type or set_value action. */
  text?: string;
  /** Key chord for a key action, e.g. "ctrl+s". */
  keys?: string;
  /** Milliseconds for a wait action (acts as max timeout when `until_stable` is true). */
  ms?: number;
  /** For `wait`: return as soon as the screen changes and settles instead of sleeping the full `ms`. */
  until_stable?: boolean;
  /** Program path for a launch action, started on the same desktop the batch runs on. */
  path?: string;
  /** Arguments for a launch action, one array entry per argument. */
  args?: string[];
  /** UI Automation element id from a `tree` result, for `invoke` or `set_value`. */
  element_id?: string;
  /** Pattern action for `invoke` (defaults to "invoke"). */
  action?: ComputerInvokeAction;
  /** Optional window title substring to target in `tree`. */
  window?: string;
  /** Maximum UI elements returned by `tree` (1..500, default 120). */
  max_elements?: number;
  /** Maximum depth traversed by `tree` (1..30, default 14). */
  max_depth?: number;
}

export interface ComputerBatch {
  actions: ComputerAction[];
  /** Why this batch, in one line for the person who approves it. */
  rationale?: string;
  /** Run on the visible foreground desktop instead of the shadow desktop (requires approval). */
  foreground?: boolean;
}

/** The most actions one call may carry. */
export const MAX_COMPUTER_ACTIONS = 100;
/** The most computer calls one turn may make before the harness stops asking for more. */
export const MAX_COMPUTER_CALLS_PER_TURN = 25;
/** Screenshots come back at most this wide; the model reads coordinates against the image it got. */
export const SCREENSHOT_MAX_WIDTH = 1280;

const KINDS: ReadonlySet<string> = new Set([
  "click", "double_click", "move", "drag", "scroll", "type", "key", "wait", "screenshot", "launch",
  "tree", "invoke", "set_value",
]);

const INVOKE_ACTIONS: ReadonlySet<string> = new Set([
  "invoke", "toggle", "select", "expand", "collapse", "focus",
]);

/**
 * Programs a launch may never start. Terminals first — driving one by sight is the bash tool's
 * job done properly — plus every interpreter or loader that can run a command from its
 * arguments (`wsl -e bash`, `python -c …`, `node -e …`, `mshta`, `rundll32`). GUI applications
 * are what launch is for; anything that executes text is the bash tool's, judged as shell text.
 */
const TERMINAL_LAUNCH = new Set([
  "cmd.exe", "powershell.exe", "pwsh.exe", "wt.exe", "windowsterminal.exe",
  "bash.exe", "sh.exe", "zsh.exe", "terminal.exe", "gnome-terminal", "konsole", "xterm",
  "wsl.exe", "wsl", "conhost.exe", "conhost",
  "python.exe", "python3.exe", "python", "python3", "py.exe", "pyw.exe",
  "node.exe", "node", "deno.exe", "deno", "bun.exe", "bun",
  "ruby.exe", "ruby", "perl.exe", "perl", "php.exe", "php",
  "java.exe", "javaw.exe", "java",
  "mshta.exe", "mshta", "rundll32.exe", "rundll32", "regsvr32.exe", "regsvr32",
  "curl.exe", "curl", "wget.exe", "wget", "msiexec.exe", "msiexec",
  "cscript.exe", "cscript", "wscript.exe", "wscript",
]);

/**
 * Words that mark a prompt this batch must not touch: a password field, a credential dialog, a
 * UAC-style consent window, or a terminal driven by sight. Matching is on the rationale and any
 * text being typed, never on what a screenshot happens to show.
 */
const FORBIDDEN_WORDS = [
  "password", "credential", "credentials", "passcode", "otp", "one-time code", "2fa",
  "运行命令", "终端", "命令行", "密码", "口令", "验证码", "凭据",
  "terminal", "powershell", "command prompt", "cmd.exe", "安全中心", "用户账户控制", "uac",
];

export interface ComputerValidation {
  ok: boolean;
  batch?: ComputerBatch;
  reason?: string;
}

function finiteInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

/** Reads one batch out of tool arguments, strictly: an unknown action or field is refused. */
export function parseComputerBatch(args: unknown): ComputerValidation {
  const row = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : null;
  if (!row || !Array.isArray(row.actions)) return { ok: false, reason: "actions must be a list of actions" };
  if (row.actions.length === 0) return { ok: false, reason: "the batch is empty; nothing to do" };
  if (row.actions.length > MAX_COMPUTER_ACTIONS) {
    return { ok: false, reason: `one call carries at most ${MAX_COMPUTER_ACTIONS} actions; split the work` };
  }
  if (row.foreground !== undefined && typeof row.foreground !== "boolean") {
    return { ok: false, reason: "foreground must be true or false" };
  }
  const rationale = typeof row.rationale === "string" ? row.rationale.trim().slice(0, 300) : "";
  const actions: ComputerAction[] = [];
  for (const raw of row.actions) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, reason: "each action must be an object" };
    }
    const entry = raw as Record<string, unknown>;
    const kind = entry.kind;
    if (typeof kind !== "string" || !KINDS.has(kind)) {
      return { ok: false, reason: `unknown action kind: ${String(kind)}` };
    }
    const action: ComputerAction = { kind: kind as ComputerActionKind };
    const point = (name: "x" | "y" | "x2" | "y2"): number => {
      const value = finiteInt(entry[name]);
      return value !== null && value >= 0 && value <= 20_000 ? value : -1;
    };
    if (kind === "click" || kind === "double_click" || kind === "move" || kind === "scroll") {
      const x = point("x"); const y = point("y");
      if (x < 0 || y < 0) return { ok: false, reason: `${kind} needs x and y in screenshot pixels` };
      action.x = x; action.y = y;
    }
    if (kind === "drag") {
      const x = point("x"); const y = point("y"); const x2 = point("x2"); const y2 = point("y2");
      if (x < 0 || y < 0 || x2 < 0 || y2 < 0) return { ok: false, reason: "drag needs x, y, x2 and y2" };
      action.x = x; action.y = y; action.x2 = x2; action.y2 = y2;
    }
    if (kind === "scroll") {
      const delta = finiteInt(entry.delta);
      action.delta = delta !== null && delta !== 0 ? Math.max(-500, Math.min(500, delta)) : 3;
    }
    if (entry.button === "right" || entry.button === "middle") action.button = entry.button;
    else if (entry.button !== undefined && entry.button !== "left") return { ok: false, reason: "button must be left, right or middle" };
    if (kind === "type" || kind === "set_value") {
      if (typeof entry.text !== "string" || entry.text.length === 0) return { ok: false, reason: `${kind} needs the text` };
      if (entry.text.length > 2_000) return { ok: false, reason: `one ${kind} action carries at most 2000 characters` };
      action.text = entry.text;
    }
    if (kind === "invoke" || kind === "set_value") {
      if (typeof entry.element_id !== "string" || !entry.element_id.trim()) {
        return { ok: false, reason: `${kind} needs element_id from a prior tree result` };
      }
      if (entry.element_id.length > 200) return { ok: false, reason: "element_id is too long" };
      action.element_id = entry.element_id.trim();
    }
    if (kind === "invoke" && entry.action !== undefined) {
      if (typeof entry.action !== "string" || !INVOKE_ACTIONS.has(entry.action)) {
        return { ok: false, reason: "invoke action must be invoke, toggle, select, expand, collapse or focus" };
      }
      action.action = entry.action as ComputerInvokeAction;
    }
    if (kind === "tree") {
      if (typeof entry.window === "string" && entry.window.trim()) {
        action.window = entry.window.trim().slice(0, 200);
      }
      const maxElements = finiteInt(entry.max_elements);
      if (maxElements !== null) action.max_elements = Math.max(1, Math.min(500, maxElements));
      const maxDepth = finiteInt(entry.max_depth);
      if (maxDepth !== null) action.max_depth = Math.max(1, Math.min(30, maxDepth));
    }
    if (kind === "key") {
      if (typeof entry.keys !== "string" || !entry.keys.trim()) return { ok: false, reason: "key needs a chord such as ctrl+s" };
      action.keys = entry.keys.trim().toLowerCase();
    }
    if (kind === "wait") {
      const ms = finiteInt(entry.ms);
      action.ms = ms !== null && ms > 0 ? Math.min(ms, 10_000) : 500;
      if (entry.until_stable === true) action.until_stable = true;
    }
    if (kind === "launch") {
      if (typeof entry.path !== "string" || !entry.path.trim()) return { ok: false, reason: "launch needs the program path" };
      if (entry.path.includes("\0") || entry.path.length > 500) return { ok: false, reason: "launch path is not usable" };
      action.path = entry.path.trim();
      if (entry.args !== undefined) {
        if (!Array.isArray(entry.args) || entry.args.length > 32 || entry.args.some((a) => typeof a !== "string" || a.includes("\0"))) {
          return { ok: false, reason: "launch args must be a short list of strings" };
        }
        action.args = entry.args as string[];
      }
    }
    actions.push(action);
  }
  return {
    ok: true,
    batch: {
      actions,
      ...(rationale ? { rationale } : {}),
      ...(row.foreground === true ? { foreground: true } : {}),
    },
  };
}

/** Whether a batch touches something it must never touch, whatever the mode decided. */
export function computerBatchForbidden(batch: ComputerBatch): string | null {
  const haystacks = [
    batch.rationale ?? "",
    ...batch.actions.flatMap((a) => [a.text ?? "", a.keys ?? ""]),
  ].join("\n").toLowerCase();
  for (const word of FORBIDDEN_WORDS) {
    if (haystacks.includes(word)) {
      return `this batch mentions "${word}": computer use never types into credential prompts, drives a terminal by sight, or answers a system security dialog`;
    }
  }
  for (const action of batch.actions) {
    if (action.kind === "key" && action.keys && /(^|\+)(win|cmd|meta|super)(\+|$)/.test(action.keys)) {
      return "this batch uses the system key: computer use never opens system menus";
    }
    if (action.kind === "launch" && action.path) {
      const base = action.path.split(/[\\/]/).pop()?.toLowerCase() ?? "";
      if (TERMINAL_LAUNCH.has(base)) {
        return `launching ${base} by sight is refused: run commands through the bash tool instead`;
      }
    }
  }
  return null;
}

/** One line for the approval card: what the batch does first, and how much of it there is. */
export function describeComputerBatch(batch: ComputerBatch): string {
  const first = batch.actions[0];
  const what = first ? `${first.kind}${first.text ? ` ${JSON.stringify(first.text.slice(0, 40))}` : ""}${first.keys ? ` ${first.keys}` : ""}` : "";
  const where = batch.foreground ? " [foreground]" : "";
  return `computer${where}: ${batch.actions.length} action(s)${what ? `, first ${what}` : ""}${batch.rationale ? ` — ${batch.rationale}` : ""}`;
}

export interface ComputerOutcome {
  ok: boolean;
  text: string;
  /** A screenshot of where the batch ended, as an image part for the model. */
  image?: { mime: string; base64: string; width: number; height: number };
  /** The desktop the actions ran on, for the record. */
  desktop?: string;
}

export type ComputerOverlayEvent =
  | { kind: "start"; screenW: number; screenH: number; outW: number; outH: number; actionsCount: number }
  | { kind: "action"; action: ComputerAction; screenW: number; screenH: number; outW: number; outH: number }
  | { kind: "takeover"; reason?: string }
  | { kind: "end" }
  | { kind: "session_end" };

export interface ComputerExecutorOptions {
  /** The helper program to run; the seam tests use, and the desktop's packaged helper. */
  helperPath?: string;
  /** How long one batch may run, milliseconds. Clamped to the bounds below. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional real-time overlay callback for foreground batches (highlights & HUD). */
  onOverlay?: (event: ComputerOverlayEvent) => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_HELPER_OUTPUT = 1024 * 1024;

/** The helper beside this module's built output; a source tree run finds it through the same name. */
export function defaultHelperPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, process.platform === "linux" ? "computer-helper-linux.mjs" : "computer-helper.mjs");
}

function clampTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.floor(value), MAX_TIMEOUT_MS);
}

/**
 * Runs one batch through the platform helper and reads its answer. The helper speaks one JSON
 * object on the last line of stdout: `{ok, error?, desktop?, width, height, png?}`. A missing
 * helper, a helper that will not start, and a batch the helper refused are three different
 * answers, and all three say so in their own words.
 */
export async function runComputerBatch(
  batch: ComputerBatch,
  options: ComputerExecutorOptions = {},
): Promise<ComputerOutcome> {
  if (process.platform !== "win32" && process.platform !== "linux") {
    return {
      ok: false,
      text: `[computer] computer use is not available on this platform (${process.platform}); nothing was run.`,
    };
  }
  if (options.signal?.aborted) {
    return { ok: false, text: "[computer] stopped before the batch started; nothing was run." };
  }
  const forbidden = computerBatchForbidden(batch);
  if (forbidden) return { ok: false, text: `[computer] refused: ${forbidden}.` };
  const helper = options.helperPath ?? defaultHelperPath();
  if (!fs.existsSync(helper)) {
    return { ok: false, text: `[computer] the desktop helper is not installed (${helper}); nothing was run.` };
  }
  const timeoutMs = clampTimeout(options.timeoutMs);
  const helperDeadlineMs = Math.max(5_000, timeoutMs - 3_000);
  const request = JSON.stringify({
    actions: batch.actions,
    maxWidth: SCREENSHOT_MAX_WIDTH,
    deadlineMs: helperDeadlineMs,
    ...(batch.foreground ? { foreground: true } : {}),
  });
  const line = await helperSession(helper).request(request, timeoutMs, options.signal, options.onOverlay);
  if (!line.ok) {
    if (batch.foreground) options.onOverlay?.({ kind: "end" });
    return { ok: false, text: line.text };
  }
  const parsed = line.answer;
  if (parsed.ok !== true) {
    const why = typeof parsed.error === "string" && parsed.error ? parsed.error : "the helper refused the batch";
    return { ok: false, text: `[computer] not run: ${why}` };
  }
  const width = finiteInt(parsed.width) ?? 0;
  const height = finiteInt(parsed.height) ?? 0;
  const png = typeof parsed.png === "string" && parsed.png ? parsed.png : null;
  const desktop = typeof parsed.desktop === "string" ? parsed.desktop : undefined;
  const drawn = finiteInt(parsed.windows);
  const tree = typeof parsed.tree === "string" && parsed.tree ? parsed.tree : null;
  const treeTruncated = parsed.treeTruncated === true;
  return {
    ok: true,
    text: `[computer] ${batch.actions.length} action(s) ran on ${desktop ?? "the shadow desktop"}; the screenshot shows where they ended (${width}x${height})`
      + `${drawn === 0 ? ", with no window drawn: launch an app first if the frame is black" : ""}.`
      + `${tree ? `\n\n[ui-tree]\n${tree}${treeTruncated ? "\n[tree truncated: increase max_elements/max_depth or filter by window]" : ""}` : ""}`,
    ...(png ? { image: { mime: "image/png", base64: png, width, height } } : {}),
    ...(desktop ? { desktop } : {}),
  };
}

/**
 * The one helper process this service keeps, and the queue that gives it one batch at a time.
 * Starting it is the expensive part (a shadow desktop and a worker process); a batch after that
 * is a line in and a line out. Two batches at once would interleave input on one desktop, so
 * requests queue here rather than inside the helper.
 */
interface HelperSession {
  helperPath: string;
  child: ReturnType<typeof spawn>;
  busy: Promise<void>;
  /** The answer to the request in flight, and the leftovers of the line before it. */
  pending: ((line: string) => void) | null;
  onOverlay: ((event: ComputerOverlayEvent) => void) | null;
  buffer: string;
  dead: string | null;
}

let session: HelperSession | null = null;

/** Stops the resident desktop helper if one is running (used on shutdown and between seam tests). */
export function closeComputerHelper(): void {
  const current = session;
  session = null;
  if (!current) return;
  try { current.child.stdin?.end(); } catch { /* closed */ }
  try { current.child.stdin?.destroy(); } catch { /* closed */ }
  try { current.child.stdout?.destroy(); } catch { /* closed */ }
  try { current.child.stderr?.destroy(); } catch { /* closed */ }
  try { current.child.kill(); } catch { /* gone */ }
  try { current.child.unref(); } catch { /* gone */ }
}

function helperSession(helperPath: string): { request: (line: string, timeoutMs: number, signal?: AbortSignal, onOverlay?: (event: ComputerOverlayEvent) => void) => Promise<{ ok: true; answer: Record<string, unknown> } | { ok: false; text: string }> } {
  if (session && session.helperPath !== helperPath) closeComputerHelper();
  if (!session || session.dead || session.child.exitCode !== null) {
    const child = spawn(process.execPath, [helperPath], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const created: HelperSession = { helperPath, child, busy: Promise.resolve(), pending: null, onOverlay: null, buffer: "", dead: null };
    const fail = (why: string): void => {
      created.dead = why;
      const waiter = created.pending;
      created.pending = null;
      created.onOverlay = null;
      waiter?.(JSON.stringify({ ok: false, error: why }));
      session = null;
    };
    // The helper writes one readiness line when its shadow desktop and worker are up, then optional
    // overlay progress lines followed by one result line per request.
    let sawReady = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      created.buffer += chunk.toString("utf8");
      for (;;) {
        const at = created.buffer.indexOf("\n");
        if (at < 0) return;
        const line = created.buffer.slice(0, at);
        created.buffer = created.buffer.slice(at + 1);
        if (!line.trim()) continue;
        if (!sawReady) {
          sawReady = true;
          let ready = false;
          try { ready = (JSON.parse(line) as { ready?: unknown }).ready === true; } catch { ready = false; }
          if (!ready) {
            fail("the desktop helper did not start its shadow desktop");
            return;
          }
          continue;
        }
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (msg && typeof msg === "object" && "overlay" in msg && msg.overlay && typeof msg.overlay === "object") {
            created.onOverlay?.(msg.overlay as ComputerOverlayEvent);
            continue;
          }
        } catch {
          // Non-JSON line falls through to pending handler to report cleanly.
        }
        const waiter = created.pending;
        created.pending = null;
        created.onOverlay = null;
        waiter?.(line);
      }
    });
    child.stderr?.on("data", () => { /* the reason is in the answer line */ });
    child.on("error", (error) => fail(`the desktop helper could not be started: ${error.message}`));
    child.on("close", (code) => fail(`the desktop helper exited (code ${code ?? "none"})`));
    session = created;
  }
  const active = session;
  return {
    request: (line, timeoutMs, signal, onOverlay) => new Promise((resolve) => {
      let settled = false;
      const finish = (value: { ok: true; answer: Record<string, unknown> } | { ok: false; text: string }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = (): void => {
        // The batch may already be moving; the helper's own deadline ends it. The caller is told
        // the truth: it was stopped, and early actions may have happened.
        active.onOverlay = null;
        finish({ ok: false, text: "[computer] stopped before the batch finished; its early actions may already have happened." });
      };
      const timer = setTimeout(() => {
        // A helper that has not answered is restarted on the next request: its worker may be
        // stuck mid-batch, and a second batch must not queue behind it forever.
        active.onOverlay = null;
        try { active.child.kill(); } catch { /* already gone */ }
        active.dead = "the helper did not answer in time";
        finish({ ok: false, text: `[computer] the batch did not finish within ${Math.round(timeoutMs / 1000)}s, so it was stopped. Its early actions may already have happened.` });
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      active.busy = active.busy.then(() => new Promise<void>((done) => {
        if (active.dead) {
          finish({ ok: false, text: `[computer] not run: ${active.dead}.` });
          done();
          return;
        }
        active.onOverlay = onOverlay ?? null;
        active.pending = (answer) => {
          active.onOverlay = null;
          try {
            finish({ ok: true, answer: JSON.parse(answer) as Record<string, unknown> });
          } catch {
            finish({ ok: false, text: "[computer] the desktop helper answered nothing readable." });
          }
          done();
        };
        active.child.stdin?.write(`${line}\n`);
      }));
    }),
  };
}

export const COMPUTER_TOOL = {
  type: "function",
  function: {
    name: "computer",
    description:
      "Drive this computer's desktop: inspect UI Automation controls (`tree`), trigger controls (`invoke`, `set_value`), or run one batch of mouse, keyboard and wait actions, then read the returned tree and screenshot. "
      + "For ordinary web pages or localhost URLs, prefer the `browser` tool when available; when the person asks to drive a desktop browser via `/computer` or `computer`, launch or target it on the shadow desktop (for Chrome/Edge, pass a dedicated `--user-data-dir` if that browser is already open on the main desktop so the window opens on the shadow desktop). "
      + "Prefer `tree` followed by `invoke` / `set_value` on Windows UI controls before falling back to raw pixel clicks; `tree` also reports `@(x,y)` coordinates in screenshot pixels from the last frame. "
      + "A batch runs whole or not at all, is approved by the person before anything moves, "
      + "and one call carries at most 100 actions; one turn makes at most 25 computer calls. "
      + "On Windows, batches default to an invisible shadow desktop so the person's own screen is not taken over. "
      + "Set `foreground: true` ONLY when a modern custom-rendered app (such as WeChat 4.0, QQ Music, or UWP/WinUI) exposes no clickable `tree` controls and ignores shadow-desktop clicks/typing: `foreground: true` asks the person for approval in autonomous/confirm mode, steps aside or yields immediately on Esc/physical mouse/keyboard takeover, never touches Nexon's own window, and runs compact batches (1-4 actions) via OS input on the live screen. "
      + "CRITICAL when switching to `foreground: true`: ALWAYS capture a fresh `foreground: true` `screenshot` (or `tree` with `window` to restore/focus a minimized foreground window) FIRST before clicking coordinates — NEVER reuse shadow-desktop coordinates on the live screen. "
      + "For `wait` after clicks/launches, set `until_stable: true` (with `ms` as max timeout, e.g. 2000) to return early once the UI finishes repainting. "
      + "Never use it to type into a password or credential prompt, to run commands in a terminal by sight (use bash), or to answer a system security dialog: those are refused. "
      + "End every batch that needs to see its result with a screenshot action; a final screenshot is returned either way when one was taken.",
    parameters: {
      type: "object",
      properties: {
        actions: {
          type: "array",
          description: "The actions to run in order.",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["tree", "invoke", "set_value", "click", "double_click", "move", "drag", "scroll", "type", "key", "wait", "screenshot", "launch"] },
              element_id: { type: "string", description: "UI element id returned by `tree`, for `invoke` or `set_value`." },
              action: { type: "string", enum: ["invoke", "toggle", "select", "expand", "collapse", "focus"], description: "Pattern action for `invoke` (defaults to invoke)." },
              window: { type: "string", description: "Optional window title substring for `tree`." },
              max_elements: { type: "number", description: "Max elements returned by `tree` (1..500, default 120)." },
              max_depth: { type: "number", description: "Max traversal depth for `tree` (1..30, default 14)." },
              x: { type: "number", description: "Screenshot pixel, for click/move/scroll/drag start." },
              y: { type: "number", description: "Screenshot pixel, for click/move/scroll/drag start." },
              x2: { type: "number", description: "Screenshot pixel, for drag end." },
              y2: { type: "number", description: "Screenshot pixel, for drag end." },
              button: { type: "string", enum: ["left", "right", "middle"] },
              delta: { type: "number", description: "Scroll lines; positive scrolls down." },
              text: { type: "string", description: "Text for `type` or `set_value`." },
              keys: { type: "string", description: "Key chord for a key action, e.g. ctrl+s, enter, alt+tab." },
              ms: { type: "number", description: "Milliseconds for a wait action (max timeout when `until_stable` is true)." },
              until_stable: { type: "boolean", description: "For `wait`: return as soon as the screen changes and finishes settling instead of sleeping the full `ms`." },
              path: { type: "string", description: "Program path for a launch action, started on the shadow desktop." },
              args: { type: "array", items: { type: "string" }, description: "Arguments for a launch action." },
            },
            required: ["kind"],
            additionalProperties: false,
          },
        },
        rationale: { type: "string", description: "One line on why this batch, for the person approving it." },
        foreground: {
          type: "boolean",
          description: "Optional (Windows). Default false uses the shadow desktop. Set true only when an app ignores shadow-desktop input and exposes no UIA controls (e.g. WeChat 4.0 / QQ Music); requires user approval and steps aside if the user is using the mouse/keyboard.",
        },
      },
      required: ["actions"],
      additionalProperties: false,
    },
  },
};
