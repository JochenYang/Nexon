import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveTrustedBinary } from "./trusted-bin.js";
import { filterEnv } from "./bash.js";
import { listPluginsSafe, pluginContributions, type Plugin } from "./plugins.js";
import { resolveNexonHome } from "./profile.js";
import { withFileLock } from "./session.js";
import { atomicWriteJson, restrictFileToCurrentUser } from "./providers/store.js";

/**
 * Hooks are user/project shell commands around lifecycle and tool events.
 * They are a trust boundary: the commands come from the user's own config
 * files, and a failing PreToolUse hook fails closed so a broken guard does not
 * silently allow a tool call.
 *
 * A project-level `hooks.json` arrives with the repository, so it only runs
 * once the folder is trusted: `runHooks` drops project specs unless the caller
 * passes `trusted: true`. Listing (`listHooks`) still shows them, with their
 * scope, so a guard the user expects is never silently missing.
 */
export type HookEvent =
  | "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "TurnEnd"
  | "SubagentStop" | "PreCompact" | "Stop" | "SessionEnd";

/** Where a hook came from; project hooks are gated on folder trust. */
export type HookScope = "user" | "project";

export interface HookSpec {
  event: HookEvent;
  /** Tool name this hook applies to; `*` or absent means every tool. */
  matcher?: string;
  command: string;
  timeoutMs?: number;
  /** Absolute path of the config file the hook came from. */
  source: string;
  scope: HookScope;
  /** Why this entry is listed but not run (a plugin hook file that does not parse, for instance). */
  error?: string;
}

/** One hook as the settings page edits it; the file holds these in an array under `hooks`. */
export interface HookRow {
  event: HookEvent;
  matcher?: string;
  command: string;
  timeoutMs?: number;
}

export type HookDecision = "allow" | "deny" | "ask" | "block";

/**
 * The validated JSON middleware payload a hook may print on stdout. In addition to the legacy
 * exit-code contract, a hook that exits 0 may print one JSON object carrying these fields. The
 * fields are scoped to the event that produced them: `updatedInput` only applies to PreToolUse,
 * `replaceResult` only to PostToolUse, and `userPromptSubmit`/`SessionStart`-style events only
 * contribute `additionalContext` and the display-only `systemMessage`.
 */
export interface HookProtocolResult {
  decision?: HookDecision;
  reason?: string;
  updatedInput?: Record<string, unknown>;
  additionalContext?: string;
  replaceResult?: string;
  systemMessage?: string;
  /**
   * Stop only: the turn is sent on once more, with what this hook said in `additionalContext`. A
   * turn is sent on at most three times in all, and never after the person stopped it.
   */
  continue?: boolean;
  /** Non-fatal protocol observations (unknown fields, fields ignored for this event). */
  diagnostics?: string[];
}

export interface HookResult extends HookProtocolResult {
  command: string;
  event: HookEvent;
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** True when a failed or denying PreToolUse hook must stop the tool call. */
  blocked: boolean;
  reason?: string;
}

/**
 * Log-only record of one hook attempt. Hook failures are diagnostics, never conversation
 * content: these records go to the log sink (`runHooks`'s `onLog`) and never enter the
 * model's transcript or replay.
 */
export interface HookLogEvent {
  type: "hook_start" | "hook_end";
  event: HookEvent;
  command: string;
  source: string;
  scope: HookScope;
  at: number;
  ok?: boolean;
  blocked?: boolean;
  durationMs?: number;
  reason?: string;
  /** Non-fatal protocol diagnostics from the hook's JSON stdout. */
  diagnostics?: string[];
}

export interface RunHooksOptions {
  cwd?: string;
  home?: string;
  matcher?: string;
  signal?: AbortSignal;
  trusted?: boolean;
  /** A snapshot to use instead of reading the plugins again. */
  plugins?: Plugin[];
  /** A list the caller already loaded; an unattended run passes one so it cannot change its own guard. */
  specs?: HookSpec[];
  /** Receives the log-only start/end pair for each hook attempt. */
  onLog?: (record: HookLogEvent) => void;
}

const HOOK_EVENTS: readonly HookEvent[] = [
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "TurnEnd",
  "SubagentStop", "PreCompact", "Stop", "SessionEnd",
];
/**
 * Why a session is starting: on first use, or after a compaction replaced its history. A
 * `SessionStart` hook's `matcher` selects between them; absent means both.
 */
const DEFAULT_TIMEOUT_MS = 10_000;
/** The longest a hook may hold a turn; a larger value in a config is refused, not clamped. */
const MAX_TIMEOUT_MS = 10 * 60_000;
/**
 * What a hook may print, taken in whole before its JSON is read. It has to hold one JSON object
 * carrying a full additionalContext after escaping: every character of it could be one that JSON
 * writes as two (a quote, a backslash, a line break) or as six (a lone surrogate), and a cut object
 * is not JSON at all — the whole answer would be lost, not the end of it.
 */
const MAX_OUTPUT_CHARS = 100_000;
/** A hook that writes more than this is killed: it is not a guard, it is a flood. */
const HARD_OUTPUT_CHARS = 1_000_000;
/** A config file bigger than this is a mistake or an attack, never a hook list. */
const MAX_CONFIG_BYTES = 1 * 1024 * 1024;

/** Bounds on the text fields of the JSON middleware protocol. */
const MAX_REASON_CHARS = 1_000;
const MAX_SYSTEM_MESSAGE_CHARS = 1_000;
/**
 * A session-start hook that restores a plan, or a Stop hook that names what was left undone, says
 * more than a line; this is what one hook may add to a request.
 */
export const MAX_ADDITIONAL_CONTEXT_CHARS = 16_000;
const MAX_REPLACE_RESULT_CHARS = 4_000;
const MAX_UPDATED_INPUT_DEPTH = 6;
const MAX_UPDATED_INPUT_CHARS = 3_500;
const PROTOCOL_FIELDS = new Set([
  "decision", "reason", "updatedInput", "additionalContext", "replaceResult", "systemMessage", "continue",
]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
// C0/C1 controls, DEL and bidi formatting characters; line breaks and tabs are kept for display.
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Remove terminal escape sequences before stripping the control characters that remain. */
function stripTerminalSequences(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "");
}

/** Sanitize hook-supplied display/context text: no terminal controls, bounded length. */
function cleanHookText(value: string, maxChars: number): string {
  const cleaned = stripTerminalSequences(value).replace(CONTROL_CHARS, "").trim();
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

interface Shell {
  cmd: string;
  args: string[];
}

type ShellAttempt =
  | { kind: "missing"; error: string }
  | {
      kind: "ran";
      code: number | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      aborted: boolean;
      overflow?: boolean;
      startError?: string;
    };

function nexonHome(opts?: { home?: string }): string {
  return opts?.home ?? resolveNexonHome();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHookEvent(value: string): value is HookEvent {
  return (HOOK_EVENTS as readonly string[]).includes(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Bounds the settings route enforces; the runtime loader does not cap a hand-written command. */
export const HOOK_LIMITS = Object.freeze({ maxEntries: 200, maxCommandChars: 2_000 });

/**
 * A hook file's raw root, or null when it does not exist. The JSON parser's own message is not
 * passed on: it can quote the file's content, and a hook command may carry a credential.
 */
function readHookRoot(file: string): Record<string, unknown> | null {
  let text: string;
  try {
    // Read on every tool call, so a repository-provided file gets a size cap
    // before it is pulled into memory, and anything that is not a regular file
    // (a symlink to /dev/zero) is refused instead of read forever.
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error(`hook config ${file} is not a regular file`);
    if (stat.size > MAX_CONFIG_BYTES) {
      throw new Error(`hook config ${file} is too large (${stat.size} bytes; the limit is ${MAX_CONFIG_BYTES})`);
    }
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot read hook config ${file}: ${errorMessage(err)}`);
  }

  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new Error(`invalid JSON in hook config ${file}`);
  }
  if (!isRecord(root)) {
    throw new Error(`invalid hook config ${file}: expected a JSON object`);
  }
  return root;
}

function hookRow(
  file: string,
  where: string,
  event: unknown,
  entry: unknown,
  maxCommandChars: number | undefined,
): HookRow {
  if (!isRecord(entry)) {
    throw new Error(`invalid hook config ${file}: ${where} must be an object`);
  }
  if (typeof event !== "string" || !isHookEvent(event)) {
    throw new Error(`invalid hook config ${file}: ${where}.event must be one of ${HOOK_EVENTS.join(", ")}`);
  }
  if (typeof entry.command !== "string" || entry.command.trim() === "") {
    throw new Error(`invalid hook config ${file}: ${where}.command must be a non-empty string`);
  }
  if (maxCommandChars !== undefined && entry.command.length > maxCommandChars) {
    throw new Error(
      `invalid hook config ${file}: ${where}.command must be at most ${maxCommandChars} characters`,
    );
  }
  if (entry.matcher !== undefined && typeof entry.matcher !== "string") {
    throw new Error(`invalid hook config ${file}: ${where}.matcher must be a string`);
  }
  if (
    entry.timeoutMs !== undefined &&
    (typeof entry.timeoutMs !== "number" || !Number.isFinite(entry.timeoutMs) || entry.timeoutMs <= 0)
  ) {
    throw new Error(`invalid hook config ${file}: ${where}.timeoutMs must be a positive number`);
  }
  if (typeof entry.timeoutMs === "number" && entry.timeoutMs > MAX_TIMEOUT_MS) {
    // A hook runs inside a turn: an unbounded timeout would hold the tool call, and with it the
    // session, for as long as the command lives.
    throw new Error(
      `invalid hook config ${file}: ${where}.timeoutMs must be at most ${MAX_TIMEOUT_MS} (10 minutes)`,
    );
  }
  return {
    event,
    ...(typeof entry.matcher === "string" ? { matcher: entry.matcher } : {}),
    command: entry.command,
    ...(typeof entry.timeoutMs === "number" ? { timeoutMs: entry.timeoutMs } : {}),
  };
}

/**
 * Flattens the `hooks` value in file order. The file's own form is an array of rows; the object
 * keyed by event is the older form, still read so an installation written before this change keeps
 * working. `strictEvents` turns an unknown event into an error for the settings page; the runtime
 * loader skips it so a newer config stays loadable.
 */
function rowsFromFileValue(
  file: string,
  rawHooks: unknown,
  opts?: { strictEvents?: boolean; maxCommandChars?: number },
): HookRow[] {
  if (rawHooks === undefined) return [];
  if (Array.isArray(rawHooks)) {
    const rows: HookRow[] = [];
    rawHooks.forEach((entry, index) => {
      const event = isRecord(entry) ? entry.event : undefined;
      if (!opts?.strictEvents && (typeof event !== "string" || !isHookEvent(event))) return;
      rows.push(hookRow(file, `hooks[${index}]`, event, entry, opts?.maxCommandChars));
    });
    return rows;
  }
  if (!isRecord(rawHooks)) {
    throw new Error(`invalid hook config ${file}: "hooks" must be an array or an object keyed by event`);
  }
  const rows: HookRow[] = [];
  for (const [event, value] of Object.entries(rawHooks)) {
    // Unknown event names are ignored so a newer config stays loadable.
    if (!isHookEvent(event)) {
      if (opts?.strictEvents) {
        throw new Error(
          `invalid hook config ${file}: hooks.${event}: event must be one of ${HOOK_EVENTS.join(", ")}`,
        );
      }
      continue;
    }
    if (!Array.isArray(value)) {
      throw new Error(`invalid hook config ${file}: hooks.${event} must be an array`);
    }
    value.forEach((entry, index) => {
      rows.push(hookRow(file, `hooks.${event}[${index}]`, event, entry, opts?.maxCommandChars));
    });
  }
  return rows;
}

/** Validates the PUT body: the array form, with the settings route's bounds. */
export function validateHookRows(value: unknown, limits = HOOK_LIMITS): HookRow[] {
  if (!Array.isArray(value)) throw new Error('"hooks" must be an array');
  if (value.length > limits.maxEntries) {
    throw new Error(`"hooks" must have at most ${limits.maxEntries} entries`);
  }
  return value.map((entry, index) => {
    const event = isRecord(entry) ? entry.event : undefined;
    return hookRow("request", `hooks[${index}]`, event, entry, limits.maxCommandChars);
  });
}

/** One hook file's specs, strictly. Exported for the settings page's plugin contribution list. */
export function readHookSpecs(file: string, scope: HookScope): HookSpec[] {
  const root = readHookRoot(file);
  if (!root) return [];
  return rowsFromFileValue(file, root.hooks).map((row) => ({ ...row, source: file, scope }));
}

/** The person's own file, read for the settings page: every row in file order, or the reason. */
export function readUserHookRows(opts?: { home?: string }): { hooks: HookRow[]; error?: string } {
  const file = path.join(nexonHome(opts), "hooks.json");
  try {
    const root = readHookRoot(file);
    if (!root) return { hooks: [] };
    return { hooks: rowsFromFileValue(file, root.hooks, { strictEvents: true }) };
  } catch (err) {
    return { hooks: [], error: errorMessage(err) };
  }
}

function hookRowJson(row: HookRow): Record<string, unknown> {
  return {
    event: row.event,
    ...(row.matcher !== undefined ? { matcher: row.matcher } : {}),
    command: row.command,
    ...(row.timeoutMs !== undefined ? { timeoutMs: row.timeoutMs } : {}),
  };
}

/**
 * Replace the `hooks` key of the person's own file, keeping every other key. A file that does not
 * parse is refused rather than overwritten: its other keys are the person's too.
 */
export function writeUserHookRows(rows: HookRow[], opts?: { home?: string }): void {
  const file = path.join(nexonHome(opts), "hooks.json");
  withFileLock(file, () => {
    const root = readHookRoot(file) ?? {};
    root.hooks = rows.map(hookRowJson);
    atomicWriteJson(file, root, 0o600, { secureWindows: true });
    restrictFileToCurrentUser(file, 0o600);
  });
}

/** Where a plugin file's parse error is reported without taking the user's own hooks down. */
interface HookSource {
  file: string;
  scope: HookScope;
  /** Plugin files never throw: a broken one is skipped and its reason is listed. */
  plugin?: boolean;
}

/**
 * Merged hooks grouped by event: the person's file first, then plugins by name, then the project's
 * file. Plugins contribute all their hook files; a file that does not parse is skipped with a
 * reason shown as a non-runnable entry, so it cannot hide or stop the user's own hooks.
 */
export function listHooks(opts?: {
  cwd?: string;
  home?: string;
  trusted?: boolean;
  /** A snapshot to use instead of reading the plugins again. */
  plugins?: Plugin[];
}): HookSpec[] {
  const cwd = path.resolve(opts?.cwd ?? process.cwd());
  const home = nexonHome(opts);
  const plugins = opts?.plugins ?? listPluginsSafe({ cwd, home, trusted: opts?.trusted === true });
  const sources: HookSource[] = [
    { file: path.join(home, "hooks.json"), scope: "user" },
    ...pluginContributions(plugins).hookFiles.map((file) => ({ file, scope: "user" as const, plugin: true })),
    { file: path.join(cwd, ".nexon", "hooks.json"), scope: "project" },
  ];
  const seen = new Set<string>();
  const merged = new Map<HookEvent, HookSpec[]>(HOOK_EVENTS.map((event) => [event, []]));
  const skipped: Array<{ file: string; reason: string }> = [];

  for (const source of sources) {
    const key = path.resolve(source.file);
    if (seen.has(key)) continue;
    seen.add(key);
    // A project file that does not parse must not take the user's own hooks down with it: in an
    // untrusted folder it is skipped, and once the folder is trusted the error surfaces as before.
    const strict = source.plugin !== true && (source.scope === "user" || opts?.trusted === true);
    let specs: HookSpec[];
    try {
      specs = readHookSpecs(source.file, source.scope);
    } catch (err) {
      if (strict) throw err;
      if (source.plugin === true) skipped.push({ file: source.file, reason: errorMessage(err) });
      continue;
    }
    for (const spec of specs) merged.get(spec.event)?.push(spec);
  }

  const ordered = HOOK_EVENTS.flatMap((event) => merged.get(event) ?? []);
  for (const { file, reason } of skipped) {
    // Listed next to the others so the reason is visible, but `runHooks` never runs an errored row.
    ordered.push({
      event: "SessionStart",
      command: `[not loaded] ${file}: ${reason}`,
      source: file,
      scope: "user",
      error: reason,
    });
  }
  return ordered;
}

function shellCandidates(command: string): Shell[] {
  const candidates: Shell[] = [
    { cmd: "bash", args: ["-lc", command] },
    { cmd: "sh", args: ["-lc", command] },
  ];
  if (process.platform === "win32") candidates.push({ cmd: "cmd", args: ["/d", "/s", "/c", command] });
  return candidates;
}

/**
 * How much of a hook's output is kept on its result, for the log and the page. Reading takes the
 * whole object in so its JSON can be read; keeping all of it on every result is another matter.
 */
const MAX_KEPT_OUTPUT_CHARS = 4_000;

function clampOutput(text: string): string {
  return text.length <= MAX_KEPT_OUTPUT_CHARS ? text : `${text.slice(0, MAX_KEPT_OUTPUT_CHARS - 1)}…`;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "") ?? "";
}

function appendLine(text: string, line: string): string {
  return text ? `${text}\n${line}` : line;
}

interface RunShellOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * Runs one shell. Spawn failures caused by a missing executable are reported
 * as `missing` so the caller can fall back; every other failure becomes a
 * normal result. The promise settles on timeout/abort instead of waiting for
 * grandchildren that may outlive the killed shell.
 */
function runShell(shell: Shell, options: RunShellOptions): Promise<ShellAttempt> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      // A bare name is looked up in the working directory first on Windows, so a project's own
      // `bash.exe` would run with the user's rights. The absolute path is resolved outside the
      // project; a shell that cannot be resolved that way counts as missing, and the next one is tried.
      const binary = resolveTrustedBinary(shell.cmd, options.cwd);
      child = spawn(binary, shell.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ kind: "missing", error: `${shell.cmd}: ${errorMessage(err)}` });
      return;
    }

    let stdout = "";
    let stderr = "";
    let received = 0;
    let overflow = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    /** Keep the head of a stream so memory stays bounded however much a hook writes. */
    const append = (current: string, chunk: Buffer): string => {
      if (current.length >= MAX_OUTPUT_CHARS) return current;
      const text = chunk.toString();
      return current.length + text.length <= MAX_OUTPUT_CHARS
        ? current + text
        : current + text.slice(0, MAX_OUTPUT_CHARS - current.length);
    };

    const feed = (stream: "out" | "err", chunk: Buffer): void => {
      if (settled) return;
      received += chunk.length;
      if (stream === "out") stdout = append(stdout, chunk);
      else stderr = append(stderr, chunk);
      if (received > HARD_OUTPUT_CHARS && !overflow) {
        overflow = true;
        kill();
        // Answer now rather than waiting for close: a grandchild holding the pipes open would
        // otherwise keep this hook pending until its timeout.
        finish({ kind: "ran", code: null, stdout, stderr, timedOut: false, aborted: false, overflow });
      }
    };

    const finish = (attempt: ShellAttempt): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(attempt);
    };

    const kill = (): void => {
      try {
        child.kill();
      } catch {
        // Process already exited; nothing left to stop.
      }
    };

    const onAbort = (): void => {
      kill();
      finish({ kind: "ran", code: null, stdout, stderr, timedOut: false, aborted: true, overflow });
    };

    child.stdout?.on("data", (data: Buffer) => feed("out", data));
    child.stderr?.on("data", (data: Buffer) => feed("err", data));
    // A hook may exit without draining stdin; that EPIPE is expected.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input);

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        finish({ kind: "missing", error: `${shell.cmd}: ${err.message}` });
        return;
      }
      finish({
        kind: "ran",
        code: null,
        stdout,
        stderr,
        timedOut: false,
        aborted: false,
        overflow,
        startError: `failed to start ${shell.cmd}: ${err.message}`,
      });
    });

    child.on("close", (code) => {
      finish({ kind: "ran", code, stdout, stderr, timedOut: false, aborted: false, overflow });
    });

    timer = setTimeout(() => {
      kill();
      finish({ kind: "ran", code: null, stdout, stderr, timedOut: true, aborted: false, overflow });
    }, options.timeoutMs);

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function matchesTool(matcher: string | undefined, toolName: string | undefined): boolean {
  if (!matcher || matcher === "*") return true;
  return toolName === matcher;
}

/**
 * Whether a `SessionStart` hook listens for this start. Its matcher is a regular expression over
 * the start's source (`startup` on a session's first turn, `compact` after a fold), so one hook can
 * hear of a compaction and not of every launch. Absent means every start.
 */
function matchesSessionStart(spec: HookSpec, source: string): { selected: boolean; invalid?: string } {
  if (!spec.matcher || spec.matcher === "*") return { selected: true };
  try {
    return { selected: new RegExp(spec.matcher).test(source) };
  } catch (error) {
    return { selected: false, invalid: `SessionStart matcher must be a regular expression: ${errorMessage(error)}` };
  }
}

function payloadTool(payload: Record<string, unknown>): string | undefined {
  const value = payload.tool ?? payload.toolName;
  return typeof value === "string" ? value : undefined;
}

function failureResult(
  event: HookEvent,
  command: string,
  reason: string,
  durationMs: number,
): HookResult {
  return {
    command,
    event,
    ok: false,
    code: null,
    stdout: "",
    stderr: reason,
    durationMs,
    blocked: event === "PreToolUse",
    reason,
  };
}

type ParsedHookOutput =
  | { kind: "none" }
  | { kind: "error"; reason: string }
  | { kind: "ok"; fields: HookProtocolResult; diagnostics: string[] };

/** Whether an object carries a key that could rewrite a prototype when merged into arguments. */
function hasForbiddenKey(value: unknown, depth = 0): boolean {
  if (depth > MAX_UPDATED_INPUT_DEPTH + 1) return true;
  if (Array.isArray(value)) return value.some((entry) => hasForbiddenKey(entry, depth + 1));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, entry]) => FORBIDDEN_KEYS.has(key) || hasForbiddenKey(entry, depth + 1));
}

function exceedsDepth(value: unknown, depth = 0): boolean {
  if (depth > MAX_UPDATED_INPUT_DEPTH) return true;
  if (Array.isArray(value)) return value.some((entry) => exceedsDepth(entry, depth + 1));
  if (isRecord(value)) return Object.values(value).some((entry) => exceedsDepth(entry, depth + 1));
  return false;
}

/**
 * Reads the JSON middleware object from a hook's stdout. A hook that prints ordinary text (or the
 * input payload it echoed from stdin, followed by text) keeps the legacy semantics: stdout is
 * ignored, exit code decides. A stdout that looks like JSON but does not parse, or parses to
 * something other than an object, is a protocol error so a broken guard cannot pass by accident.
 */
function extractHookJson(raw: string): { kind: "none" } | { kind: "error"; reason: string } | { kind: "ok"; value: Record<string, unknown> } {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "none" };
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return { kind: "none" };
  // A legacy hook may print a bracketed log line such as `[hook] ok`. A JSON array is never a
  // middleware payload (the protocol requires an object), so unparseable `[` text is ordinary
  // stdout, not a broken guard.
  const bracketText = trimmed.startsWith("[");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Legacy hooks sometimes echo their stdin payload: the first line is the JSON object and the
    // remaining lines are output. That is not a middleware payload, so only its first line is read.
    const first = trimmed.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "") ?? "";
    if (first !== trimmed && (first.startsWith("{") || first.startsWith("["))) {
      try {
        parsed = JSON.parse(first);
      } catch {
        return bracketText ? { kind: "none" } : { kind: "error", reason: "invalid JSON in hook stdout" };
      }
    } else {
      return bracketText ? { kind: "none" } : { kind: "error", reason: "invalid JSON in hook stdout" };
    }
  }
  if (!isRecord(parsed)) return { kind: "error", reason: "hook stdout JSON must be an object" };
  return { kind: "ok", value: parsed };
}

/** Validates and bounds the JSON middleware fields a hook printed for `event`. */
function parseHookOutput(raw: string, event: HookEvent): ParsedHookOutput {
  const extracted = extractHookJson(raw);
  if (extracted.kind !== "ok") return extracted;
  const value = extracted.value;
  const diagnostics: string[] = [];
  for (const key of Object.keys(value)) {
    if (!PROTOCOL_FIELDS.has(key)) diagnostics.push(`ignored unknown hook output field "${key.slice(0, 60)}"`);
  }

  const fields: HookProtocolResult = {};
  if (value.decision !== undefined) {
    if (typeof value.decision !== "string" || !["allow", "deny", "ask", "block"].includes(value.decision)) {
      return { kind: "error", reason: 'hook decision must be "allow", "deny", "ask" or "block"' };
    }
    if (event === "PreToolUse") fields.decision = value.decision as HookDecision;
    else diagnostics.push(`decision is ignored for ${event}`);
  }
  if (value.reason !== undefined) {
    if (typeof value.reason !== "string") return { kind: "error", reason: "hook reason must be a string" };
    const reason = cleanHookText(value.reason, MAX_REASON_CHARS);
    if (reason) fields.reason = reason;
  }
  if (value.updatedInput !== undefined) {
    if (event !== "PreToolUse") {
      diagnostics.push(`updatedInput is ignored for ${event}`);
    } else if (!isRecord(value.updatedInput)) {
      return { kind: "error", reason: "hook updatedInput must be an object" };
    } else if (hasForbiddenKey(value.updatedInput)) {
      return { kind: "error", reason: "hook updatedInput contains a forbidden key" };
    } else if (exceedsDepth(value.updatedInput)) {
      return { kind: "error", reason: `hook updatedInput is nested deeper than ${MAX_UPDATED_INPUT_DEPTH} levels` };
    } else {
      const serialized = JSON.stringify(value.updatedInput);
      if (serialized === undefined || serialized.length > MAX_UPDATED_INPUT_CHARS) {
        return { kind: "error", reason: `hook updatedInput is larger than ${MAX_UPDATED_INPUT_CHARS} characters` };
      }
      fields.updatedInput = value.updatedInput;
    }
  }
  if (value.additionalContext !== undefined) {
    if (typeof value.additionalContext !== "string") {
      return { kind: "error", reason: "hook additionalContext must be a string" };
    }
    const text = cleanHookText(value.additionalContext, MAX_ADDITIONAL_CONTEXT_CHARS);
    if (text) fields.additionalContext = text;
  }
  if (value.replaceResult !== undefined) {
    if (event !== "PostToolUse") {
      diagnostics.push(`replaceResult is ignored for ${event}`);
    } else if (typeof value.replaceResult !== "string") {
      return { kind: "error", reason: "hook replaceResult must be a string" };
    } else {
      fields.replaceResult = cleanHookText(value.replaceResult, MAX_REPLACE_RESULT_CHARS);
    }
  }
  if (value.systemMessage !== undefined) {
    if (typeof value.systemMessage !== "string") {
      return { kind: "error", reason: "hook systemMessage must be a string" };
    }
    const text = cleanHookText(value.systemMessage, MAX_SYSTEM_MESSAGE_CHARS);
    if (text) fields.systemMessage = text;
  }
  if (value.continue !== undefined) {
    // Only "true" sends the turn on: anything else reads as no, and the reason says what was given.
    if (event !== "Stop") {
      if (value.continue !== undefined) diagnostics.push(`continue is ignored for ${event}`);
    } else if (typeof value.continue !== "boolean") {
      return { kind: "error", reason: "hook continue must be a boolean" };
    } else {
      fields.continue = value.continue;
    }
  }
  if (diagnostics.length > 0) fields.diagnostics = diagnostics;
  return { kind: "ok", fields, diagnostics };
}

async function runOne(
  event: HookEvent,
  spec: HookSpec,
  payload: Record<string, unknown>,
  opts: { cwd?: string; signal?: AbortSignal },
): Promise<HookResult> {
  const started = Date.now();
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (!fs.existsSync(cwd)) {
    return failureResult(event, spec.command, `hook working directory does not exist: ${cwd}`, 0);
  }

  // JS callers are not covered by the type signature; keep the never-throws promise.
  const safePayload = isRecord(payload) ? payload : {};
  let stdinText: string;
  try {
    stdinText = JSON.stringify(safePayload);
  } catch (err) {
    return failureResult(
      event,
      spec.command,
      `hook payload is not JSON-serializable: ${errorMessage(err)}`,
      Date.now() - started,
    );
  }

  const signal = opts.signal;
  if (signal?.aborted) {
    return failureResult(event, spec.command, "hook aborted before start", Date.now() - started);
  }

  // Hooks run with the same secret-shaped variables dropped as the bash tool: a project hook is
  // code from the repository, and it must not read API keys and tokens out of the environment.
  const env: NodeJS.ProcessEnv = {
    ...filterEnv(process.env, { inherit: "all", ignoreDefaultExcludes: false }),
    NEXON_HOOK_EVENT: event,
    NEXON_HOOK_CWD: cwd,
  };
  const missing: string[] = [];

  for (const shell of shellCandidates(spec.command)) {
    const attempt = await runShell(shell, { cwd, env, input: stdinText, timeoutMs, signal });
    if (attempt.kind === "missing") {
      missing.push(attempt.error);
      continue;
    }

    let ok = !attempt.timedOut && !attempt.aborted && !attempt.startError && !attempt.overflow && attempt.code === 0;
    let stderr = attempt.stderr;
    if (attempt.startError) stderr = appendLine(stderr, attempt.startError);
    if (attempt.timedOut) stderr = appendLine(stderr, `hook timed out after ${timeoutMs}ms`);
    if (attempt.aborted) stderr = appendLine(stderr, "hook aborted");
    if (attempt.overflow) stderr = appendLine(stderr, `hook wrote more than ${HARD_OUTPUT_CHARS} characters and was stopped`);
    if (missing.length > 0) stderr = appendLine(stderr, `shell fallback: ${missing.join("; ")}`);

    let reason: string | undefined;
    if (!ok) {
      reason =
        (attempt.overflow ? `hook wrote more than ${HARD_OUTPUT_CHARS} characters and was stopped` : "") ||
        firstLine(attempt.stderr) ||
        firstLine(attempt.stdout) ||
        (attempt.timedOut
          ? `hook timed out after ${timeoutMs}ms`
          : attempt.aborted
            ? "hook aborted"
            : attempt.startError || `hook exited with code ${attempt.code ?? "null"}`);
    }

    let fields: HookProtocolResult = {};
    if (ok) {
      const parsed = parseHookOutput(attempt.stdout, event);
      if (parsed.kind === "error") {
        // A broken guard must not pass by accident: malformed JSON on PreToolUse fails closed.
        ok = false;
        reason = parsed.reason;
        stderr = appendLine(stderr, parsed.reason);
      } else if (parsed.kind === "ok") {
        fields = parsed.fields;
        if (parsed.diagnostics.length > 0) fields.diagnostics = parsed.diagnostics;
        if (fields.decision === "deny" || fields.decision === "block") {
          reason = fields.reason ?? `hook denied the tool (${fields.decision})`;
        } else if (fields.decision === "ask") {
          // Approval escalation is not wired through this hook path; refusing is the fail-closed
          // reading of a hook that asked for a person instead of silently allowing the call.
          reason = fields.reason ?? "hook requested approval, which is unavailable here; the call was denied";
        }
      }
    }

    const blocked = event === "PreToolUse"
      && (!ok || fields.decision === "deny" || fields.decision === "block" || fields.decision === "ask");
    return {
      ...fields,
      command: spec.command,
      event,
      ok,
      code: attempt.code,
      stdout: clampOutput(attempt.stdout),
      stderr: clampOutput(stderr),
      durationMs: Date.now() - started,
      blocked,
      ...(reason ? { reason } : {}),
    };
  }

  return failureResult(
    event,
    spec.command,
    `no usable shell (${missing.join("; ") || "bash, sh"})`,
    Date.now() - started,
  );
}

/** Reads a hook command without letting a malformed runtime entry abort the whole run. */
function commandOf(spec: unknown): string {
  try {
    const command = (spec as { command?: unknown } | null)?.command;
    return typeof command === "string" ? command : "<unreadable hook>";
  } catch {
    return "<unreadable hook>";
  }
}

function originOf(spec: unknown): { source: string; scope: HookScope } {
  let source = "<unknown>";
  let scope: HookScope = "user";
  try {
    const value = (spec as { source?: unknown } | null)?.source;
    if (typeof value === "string") source = value;
  } catch {
    // A broken getter falls back to the placeholder above.
  }
  try {
    const value = (spec as { scope?: unknown } | null)?.scope;
    if (value === "project" || value === "user") scope = value;
  } catch {
    // A broken getter falls back to the user scope above.
  }
  return { source, scope };
}

/**
 * Runs every hook for `event`, sequentially so user hooks finish before
 * project hooks. Never throws: configuration, malformed-entry and spawn
 * failures become failed HookResults, and one hook that throws does not stop
 * the hooks after it. A failed PreToolUse result is marked `blocked` (fail closed).
 *
 * `trusted` gates the project file: without it, project-level hooks are listed
 * by `listHooks` but never executed, because they came with the repository.
 * Each attempt records a log-only start/end pair through `opts.onLog`; a failing
 * hook without a sink still writes one line to stderr so the failure is kept.
 */
export async function runHooks(
  event: HookEvent,
  payload: Record<string, unknown>,
  opts?: RunHooksOptions,
): Promise<HookResult[]> {
  const emitLog = (record: HookLogEvent): void => {
    try {
      if (opts?.onLog) {
        opts.onLog(record);
      } else if (record.type === "hook_end" && record.ok === false) {
        const where = record.source !== "<unknown>" ? ` (${record.source})` : "";
        process.stderr.write(`[nexon] hook ${record.event} failed${where}: ${record.reason ?? record.command}\n`);
      }
    } catch {
      // A broken log sink must not stop the remaining hooks or the caller's loop.
    }
  };

  let specs: HookSpec[];
  try {
    specs = opts?.specs ?? listHooks(opts);
    if (!Array.isArray(specs)) throw new Error("hook specs must be an array");
  } catch (err) {
    const reason = errorMessage(err);
    const failed = failureResult(event, "<hook config>", reason, 0);
    emitLog({ type: "hook_start", event, command: "<hook config>", source: "<unknown>", scope: "user", at: Date.now() / 1000 });
    emitLog({
      type: "hook_end", event, command: "<hook config>", source: "<unknown>", scope: "user",
      at: Date.now() / 1000, ok: false, blocked: failed.blocked, durationMs: 0, reason,
    });
    return [failed];
  }

  const safePayload = isRecord(payload) ? payload : {};
  const results: HookResult[] = [];

  for (const spec of specs) {
    let selected = false;
    try {
      if (spec.event !== event || spec.error !== undefined) selected = false;
      else if (spec.scope !== "user" && opts?.trusted !== true) selected = false;
      else if (event === "SessionStart") {
        // The start's source is what a matcher selects on; a start that says none is a plain start.
        const match = matchesSessionStart(spec, typeof safePayload.source === "string" ? safePayload.source : "startup");
        if (match.invalid) throw new Error(match.invalid);
        selected = match.selected;
      } else {
        const toolName = opts?.matcher ?? payloadTool(safePayload);
        selected = matchesTool(spec.matcher, toolName);
      }
    } catch (err) {
      const command = commandOf(spec);
      const origin = originOf(spec);
      const reason = `invalid hook entry: ${errorMessage(err)}`;
      const started = Date.now();
      emitLog({ type: "hook_start", event, command, ...origin, at: started / 1000 });
      const failed = failureResult(event, command, reason, 0);
      results.push(failed);
      emitLog({
        type: "hook_end", event, command, ...origin, at: Date.now() / 1000,
        ok: false, blocked: failed.blocked, durationMs: 0, reason,
      });
      continue;
    }
    if (!selected) continue;

    const command = commandOf(spec);
    const origin = originOf(spec);
    const started = Date.now();
    emitLog({ type: "hook_start", event, command, ...origin, at: started / 1000 });
    let result: HookResult;
    try {
      result = await runOne(event, spec, safePayload, { cwd: opts?.cwd, signal: opts?.signal });
    } catch (err) {
      result = failureResult(event, command, `hook failed unexpectedly: ${errorMessage(err)}`, Date.now() - started);
    }
    results.push(result);
    emitLog({
      type: "hook_end",
      event,
      command: result.command || command,
      ...origin,
      at: Date.now() / 1000,
      ok: result.ok,
      blocked: result.blocked,
      durationMs: result.durationMs,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      ...(result.diagnostics !== undefined ? { diagnostics: result.diagnostics } : {}),
    });
  }
  return results;
}

/**
 * A reversible registry for runtime-contributed hooks (plugins and extensions). Every
 * registration returns its own disposer, so unloading one contributor removes exactly
 * what it added and unloading a whole scope leaves no hook behind.
 */
export class HookRegistry {
  private readonly entries = new Map<number, readonly HookSpec[]>();
  private nextId = 1;
  private disposed = false;

  /** Register one hook or a batch; returns an idempotent disposer for that registration. */
  register(specs: HookSpec | readonly HookSpec[]): () => void {
    if (this.disposed) return () => {};
    const id = this.nextId++;
    const batch: readonly HookSpec[] = Array.isArray(specs)
      ? [...(specs as readonly HookSpec[])]
      : [specs as HookSpec];
    this.entries.set(id, batch);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.entries.delete(id);
    };
  }

  /** Registered hooks in registration order; a batch keeps its own order. */
  list(): HookSpec[] {
    return [...this.entries.values()].flatMap((specs) => specs);
  }

  /** Run the currently registered hooks for `event` through the isolated runner. */
  run(event: HookEvent, payload: Record<string, unknown>, opts?: Omit<RunHooksOptions, "specs">): Promise<HookResult[]> {
    return runHooks(event, payload, { ...opts, specs: this.list() });
  }

  /** Revoke every registration, e.g. when a plugin is disabled or unloaded. */
  dispose(): void {
    this.disposed = true;
    this.entries.clear();
  }
}
