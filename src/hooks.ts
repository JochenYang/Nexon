import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveTrustedBinary } from "./trusted-bin.js";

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
export type HookEvent = "SessionStart" | "PreToolUse" | "PostToolUse" | "TurnEnd";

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
}

export interface HookResult {
  command: string;
  event: HookEvent;
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** True when a failed PreToolUse hook must stop the tool call. */
  blocked: boolean;
  reason?: string;
}

const HOOK_EVENTS: readonly HookEvent[] = ["SessionStart", "PreToolUse", "PostToolUse", "TurnEnd"];
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_CHARS = 4000;
/** A hook that writes more than this is killed: it is not a guard, it is a flood. */
const HARD_OUTPUT_CHARS = 1_000_000;
/** A config file bigger than this is a mistake or an attack, never a hook list. */
const MAX_CONFIG_BYTES = 1 * 1024 * 1024;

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
  return opts?.home ?? process.env.NEXON_HOME ?? path.join(os.homedir(), ".nexon");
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

/** Hook config files, user scope first. Deduplicated when both paths are the same. */
function hookConfigFiles(opts?: { cwd?: string; home?: string }): Array<{ file: string; scope: HookScope }> {
  const cwd = path.resolve(opts?.cwd ?? process.cwd());
  const files = [
    { file: path.join(nexonHome(opts), "hooks.json"), scope: "user" as const },
    { file: path.join(cwd, ".nexon", "hooks.json"), scope: "project" as const },
  ];
  const seen = new Set<string>();
  return files.filter(({ file }) => {
    const key = path.resolve(file);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Validates a hooks.json file strictly. A malformed file is a configuration
 * bug that must surface with the offending key path; silently ignoring it
 * would hide a guard the user believes is active.
 */
function loadHookSpecs(file: string, scope: HookScope): HookSpec[] {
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
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`cannot read hook config ${file}: ${errorMessage(err)}`);
  }

  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (err) {
    throw new Error(`invalid JSON in hook config ${file}: ${errorMessage(err)}`);
  }
  if (!isRecord(root)) {
    throw new Error(`invalid hook config ${file}: expected a JSON object`);
  }
  const rawHooks = root.hooks;
  if (rawHooks === undefined) return [];
  if (!isRecord(rawHooks)) {
    throw new Error(`invalid hook config ${file}: "hooks" must be an object keyed by event`);
  }

  const specs: HookSpec[] = [];
  for (const [event, value] of Object.entries(rawHooks)) {
    // Unknown event names are ignored so a newer config stays loadable.
    if (!isHookEvent(event)) continue;
    if (!Array.isArray(value)) {
      throw new Error(`invalid hook config ${file}: hooks.${event} must be an array`);
    }
    value.forEach((entry, index) => {
      const where = `hooks.${event}[${index}]`;
      if (!isRecord(entry)) {
        throw new Error(`invalid hook config ${file}: ${where} must be an object`);
      }
      if (typeof entry.command !== "string" || entry.command.trim() === "") {
        throw new Error(`invalid hook config ${file}: ${where}.command must be a non-empty string`);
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
      specs.push({
        event,
        ...(typeof entry.matcher === "string" ? { matcher: entry.matcher } : {}),
        command: entry.command,
        ...(typeof entry.timeoutMs === "number" ? { timeoutMs: entry.timeoutMs } : {}),
        source: file,
        scope,
      });
    });
  }
  return specs;
}

/** Merged hooks grouped by event: user config first, project config after. */
export function listHooks(opts?: { cwd?: string; home?: string; trusted?: boolean }): HookSpec[] {
  const merged = new Map<HookEvent, HookSpec[]>(HOOK_EVENTS.map((event) => [event, []]));
  for (const { file, scope } of hookConfigFiles(opts)) {
    // A project file that does not parse must not take the user's own hooks
    // down with it: in an untrusted folder it is skipped, and once the folder
    // is trusted the error surfaces as before.
    const strict = scope === "user" || opts?.trusted === true;
    let specs: HookSpec[];
    try {
      specs = loadHookSpecs(file, scope);
    } catch (err) {
      if (strict) throw err;
      continue;
    }
    for (const spec of specs) {
      merged.get(spec.event)?.push(spec);
    }
  }
  return HOOK_EVENTS.flatMap((event) => merged.get(event) ?? []);
}

function shellCandidates(command: string): Shell[] {
  const candidates: Shell[] = [
    { cmd: "bash", args: ["-lc", command] },
    { cmd: "sh", args: ["-lc", command] },
  ];
  if (process.platform === "win32") candidates.push({ cmd: "cmd", args: ["/d", "/s", "/c", command] });
  return candidates;
}

function clampOutput(text: string): string {
  return text.length <= MAX_OUTPUT_CHARS ? text : `${text.slice(0, MAX_OUTPUT_CHARS - 1)}…`;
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

  const env: NodeJS.ProcessEnv = { ...process.env, NEXON_HOOK_EVENT: event, NEXON_HOOK_CWD: cwd };
  const missing: string[] = [];

  for (const shell of shellCandidates(spec.command)) {
    const attempt = await runShell(shell, { cwd, env, input: stdinText, timeoutMs, signal });
    if (attempt.kind === "missing") {
      missing.push(attempt.error);
      continue;
    }

    const ok = !attempt.timedOut && !attempt.aborted && !attempt.startError && !attempt.overflow && attempt.code === 0;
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

    return {
      command: spec.command,
      event,
      ok,
      code: attempt.code,
      stdout: clampOutput(attempt.stdout),
      stderr: clampOutput(stderr),
      durationMs: Date.now() - started,
      blocked: event === "PreToolUse" && !ok,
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

/**
 * Runs every hook for `event`, sequentially so user hooks finish before
 * project hooks. Never throws: configuration and spawn failures become failed
 * HookResults. A failed PreToolUse result is marked `blocked` (fail closed).
 *
 * `trusted` gates the project file: without it, project-level hooks are listed
 * by `listHooks` but never executed, because they came with the repository.
 */
export async function runHooks(
  event: HookEvent,
  payload: Record<string, unknown>,
  opts?: {
    cwd?: string;
    home?: string;
    matcher?: string;
    signal?: AbortSignal;
    trusted?: boolean;
    /** A list the caller already loaded; an unattended run passes one so it cannot change its own guard. */
    specs?: HookSpec[];
  },
): Promise<HookResult[]> {
  let specs: HookSpec[];
  try {
    specs = (opts?.specs ?? listHooks(opts)).filter((spec) => spec.event === event);
  } catch (err) {
    return [failureResult(event, "<hook config>", errorMessage(err), 0)];
  }

  const safePayload = isRecord(payload) ? payload : {};
  const toolName = opts?.matcher ?? payloadTool(safePayload);
  const selected = specs.filter(
    (spec) => matchesTool(spec.matcher, toolName) && (spec.scope === "user" || opts?.trusted === true),
  );
  const results: HookResult[] = [];
  for (const spec of selected) {
    results.push(await runOne(event, spec, safePayload, { cwd: opts?.cwd, signal: opts?.signal }));
  }
  return results;
}
