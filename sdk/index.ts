import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

/**
 * Thin TypeScript SDK for Nexon's non-interactive execution protocol.
 *
 * The client only invokes `nexon exec --output-format stream-json` as a child process and parses
 * the public JSONL stream; it never reads session or settings files. Arguments are passed as an
 * argv array (never through a shell).
 */

export const EXEC_SCHEMA_VERSION = 1 as const;

export const EXIT_CODES = {
  OK: 0,
  RUN_FAILED: 1,
  USAGE: 2,
  FOLDER_REFUSED: 3,
  TAMPER_RECORD_FAILED: 4,
  OUTPUT_SCHEMA_MISMATCH: 5,
  OUTPUT_WRITE_FAILED: 6,
} as const;

export interface ExecError {
  code: string;
  message: string;
  details?: unknown;
}

export interface ExecUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  modelCalls: number;
  toolCalls: number;
}

export interface ExecResult {
  schemaVersion: typeof EXEC_SCHEMA_VERSION;
  type: "result";
  runId: string;
  sessionId: string | null;
  turnId: string | null;
  status: string;
  ok: boolean;
  output: string;
  error: ExecError | null;
  model: string | null;
  provider: string | null;
  usage: ExecUsage | null;
  durationMs: number;
  turns: number | null;
  bashCalls: number | null;
  toolCalls: number | null;
  exitCode: number;
  startedAt: string | null;
}

export interface ExecEvent {
  schemaVersion: typeof EXEC_SCHEMA_VERSION;
  type: "event";
  event: string;
  runId: string;
  sessionId: string | null;
  turnId: string | null;
  seq: number;
  at: number;
  data: unknown;
}

export class NexonError extends Error {
  readonly code: string;
  readonly exitCode: number | null;
  readonly result?: ExecResult;
  readonly stderr?: string;

  constructor(message: string, options: { code: string; exitCode?: number | null; result?: ExecResult; stderr?: string; cause?: unknown }) {
    super(message);
    this.name = "NexonError";
    this.code = options.code;
    this.exitCode = options.exitCode ?? null;
    this.result = options.result;
    this.stderr = options.stderr;
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}

export interface NexonClientOptions {
  /** Executable to spawn. Defaults to NEXON_BIN or `nexon`. */
  command?: string;
  /** Arguments placed before `exec` (useful for `node --import tsx src/cli.ts` in tests). */
  commandArgs?: string[];
  /** Working directory for child processes. Defaults to process.cwd(). */
  cwd?: string;
  /** Environment for child processes. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Directory that holds SDK session folders. Defaults to <NEXON_HOME>/sdk-sessions. */
  sessionsDir?: string;
  /** Extra arguments appended to every `nexon exec` call. */
  extraArgs?: string[];
  /** Suppress stderr progress logs (default true; errors still go to stderr). */
  quiet?: boolean;
}

export interface ThreadOptions {
  /** Use a specific session directory instead of <sessionsDir>/<id>. */
  sessionDir?: string;
  model?: string;
  quiet?: boolean;
  extraArgs?: string[];
}

export interface RunOptions {
  model?: string;
  /** JSON Schema path or inline JSON string, or a schema object serialized as inline JSON. */
  outputSchema?: string | Record<string, unknown>;
  outputLastMessage?: string;
  extraArgs?: string[];
  quiet?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Abort signal; aborting terminates the child process and rejects with code `cancelled`. */
  signal?: AbortSignal;
  /** Session directory for client.run/client.runStreamed (ignored on an existing Thread). */
  sessionDir?: string;
}

export interface StreamedRun {
  thread: Thread;
  events: AsyncIterable<ExecEvent>;
  result: Promise<ExecResult>;
  cancel: () => void;
}

export function exitCodeToErrorCode(code: number | null): string {
  switch (code) {
    case 0: return "ok";
    case 1: return "run_failed";
    case 2: return "usage_error";
    case 3: return "folder_refused";
    case 4: return "tamper_record_failed";
    case 5: return "output_schema_mismatch";
    case 6: return "output_write_failed";
    default: return "process_exit";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExecEventShape(value: Record<string, unknown>): boolean {
  return typeof value.event === "string"
    && typeof value.runId === "string"
    && typeof value.seq === "number"
    && typeof value.at === "number";
}

function isExecResultShape(value: Record<string, unknown>): boolean {
  return typeof value.runId === "string"
    && typeof value.status === "string"
    && typeof value.ok === "boolean"
    && typeof value.output === "string"
    && typeof value.exitCode === "number";
}

/** Unbounded async queue used to stream parsed events while the child is still running. */
class AsyncQueue<T> {
  private items: T[] = [];
  private waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift() as T, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as unknown as T, done: true });
        return new Promise((resolve) => { this.waiters.push(resolve); });
      },
      return: (): Promise<IteratorResult<T>> => {
        this.close();
        return Promise.resolve({ value: undefined as unknown as T, done: true });
      },
    };
  }
}

export class NexonClient {
  /** @internal */ readonly command: string;
  /** @internal */ readonly commandArgs: string[];
  /** @internal */ readonly cwd: string;
  /** @internal */ readonly env: NodeJS.ProcessEnv;
  /** @internal */ readonly sessionsDir: string;
  /** @internal */ readonly extraArgs: string[];
  /** @internal */ readonly defaultQuiet: boolean;
  /** Session folders this client created or resumed, so a custom sessionDir can be resumed by id. */
  private readonly knownSessions = new Map<string, string>();

  constructor(options: NexonClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.cwd = options.cwd ?? process.cwd();
    this.command = options.command ?? (typeof this.env.NEXON_BIN === "string" && this.env.NEXON_BIN !== "" ? this.env.NEXON_BIN : "nexon");
    this.commandArgs = options.commandArgs ?? [];
    const home = typeof this.env.NEXON_HOME === "string" && this.env.NEXON_HOME !== ""
      ? this.env.NEXON_HOME
      : path.join(os.homedir(), ".nexon");
    this.sessionsDir = path.resolve(this.cwd, options.sessionsDir ?? path.join(home, "sdk-sessions"));
    this.extraArgs = options.extraArgs ?? [];
    this.defaultQuiet = options.quiet ?? true;
  }

  createThread(options: ThreadOptions = {}): Thread {
    const id = `sdk-${randomUUID()}`;
    const sessionDir = options.sessionDir !== undefined
      ? path.resolve(this.cwd, options.sessionDir)
      : path.join(this.sessionsDir, id);
    const threadId = path.basename(sessionDir);
    this.knownSessions.set(threadId, sessionDir);
    return new Thread(this, threadId, sessionDir, options, false);
  }

  resumeThread(sessionId: string, options: ThreadOptions = {}): Thread {
    if (sessionId.trim() === "") throw new NexonError("sessionId must not be empty", { code: "usage_error" });
    let sessionDir: string;
    if (options.sessionDir !== undefined) {
      sessionDir = path.resolve(this.cwd, options.sessionDir);
    } else if (path.isAbsolute(sessionId)) {
      sessionDir = path.resolve(sessionId);
    } else if (this.knownSessions.has(sessionId)) {
      sessionDir = this.knownSessions.get(sessionId) as string;
    } else {
      if (sessionId === "." || sessionId === ".." || sessionId !== path.basename(sessionId)) {
        throw new NexonError(`invalid sessionId "${sessionId}"`, { code: "usage_error" });
      }
      sessionDir = path.join(this.sessionsDir, sessionId);
    }
    const threadId = path.basename(sessionDir);
    this.knownSessions.set(threadId, sessionDir);
    return new Thread(this, threadId, sessionDir, options, true);
  }

  async run(input: string, options: RunOptions = {}): Promise<ExecResult> {
    const thread = this.createThread({
      sessionDir: options.sessionDir,
      model: options.model,
      quiet: options.quiet,
      extraArgs: options.extraArgs,
    });
    return thread.run(input, options);
  }

  async runStreamed(input: string, options: RunOptions = {}): Promise<StreamedRun> {
    const thread = this.createThread({
      sessionDir: options.sessionDir,
      model: options.model,
      quiet: options.quiet,
      extraArgs: options.extraArgs,
    });
    return thread.runStreamed(input, options);
  }

  /** @internal */
  runOnThread(thread: Thread, input: string, options: RunOptions): Promise<ExecResult> {
    return this.spawnRun(thread, input, options, false).result;
  }

  /** @internal */
  streamOnThread(thread: Thread, input: string, options: RunOptions): StreamedRun {
    const run = this.spawnRun(thread, input, options, true);
    return { thread, events: run.events as AsyncIterable<ExecEvent>, result: run.result, cancel: run.cancel };
  }

  private spawnRun(
    thread: Thread,
    input: string,
    options: RunOptions,
    collectEvents: boolean,
  ): { events?: AsyncIterable<ExecEvent>; result: Promise<ExecResult>; cancel: () => void } {
    const args = thread.buildArgs(input, options);
    const cwd = options.cwd ?? this.cwd;
    const env = options.env ? { ...this.env, ...options.env } : this.env;
    const child = spawn(this.command, [...this.commandArgs, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer | string) => { stderr += chunk.toString(); });

    const spawnState: { error: Error | null } = { error: null };
    let exited = false;
    let cancelled = false;
    let killTimer: NodeJS.Timeout | null = null;
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      let settled = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return;
        settled = true;
        exited = true;
        resolve({ code, signal });
      };
      child.on("close", (code, signal) => finish(code, signal));
      child.on("error", (err) => {
        spawnState.error = err;
        finish(null, null);
      });
    });

    const cancel = (): void => {
      if (cancelled || exited) return;
      cancelled = true;
      try { child.kill(); } catch { /* the process is already gone */ }
      killTimer = setTimeout(() => {
        if (!exited) {
          try { child.kill("SIGKILL"); } catch { /* the process is already gone */ }
        }
      }, 1000);
      killTimer.unref?.();
    };

    const onAbort = (): void => { cancel(); };
    if (options.signal) {
      if (options.signal.aborted) cancel();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const cleanup = (): void => {
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const queue = collectEvents ? new AsyncQueue<ExecEvent>() : null;
    let resolveResult!: (result: ExecResult) => void;
    let rejectResult!: (error: unknown) => void;
    const result = new Promise<ExecResult>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    // A caller that only consumes events must still observe the rejection through `result`.
    result.catch(() => { /* handled by whoever awaits result */ });

    void (async () => {
      let resultEnvelope: ExecResult | null = null;
      try {
        if (child.stdout) {
          const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
          for await (const rawLine of lines) {
            const line = rawLine.trim();
            if (line === "") continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch (err) {
              throw new NexonError(`invalid JSON line from nexon exec: ${line.slice(0, 200)}`, { code: "protocol_error", cause: err });
            }
            if (!isRecord(parsed)) {
              throw new NexonError("nexon exec emitted a non-object JSON line", { code: "protocol_error" });
            }
            const type = parsed.type;
            if (type === "event") {
              if (parsed.schemaVersion !== EXEC_SCHEMA_VERSION) {
                throw new NexonError(`unsupported exec schemaVersion ${String(parsed.schemaVersion)}`, { code: "protocol_version" });
              }
              if (resultEnvelope !== null) {
                throw new NexonError("nexon exec emitted an event after the result envelope", { code: "protocol_error" });
              }
              if (!isExecEventShape(parsed)) {
                throw new NexonError("nexon exec emitted a malformed event envelope", { code: "protocol_error" });
              }
              queue?.push(parsed as unknown as ExecEvent);
            } else if (type === "result") {
              if (parsed.schemaVersion !== EXEC_SCHEMA_VERSION) {
                throw new NexonError(`unsupported exec schemaVersion ${String(parsed.schemaVersion)}`, { code: "protocol_version" });
              }
              if (resultEnvelope !== null) {
                throw new NexonError("nexon exec emitted more than one result envelope", { code: "protocol_error" });
              }
              if (!isExecResultShape(parsed)) {
                throw new NexonError("nexon exec emitted a malformed result envelope", { code: "protocol_error" });
              }
              resultEnvelope = parsed as unknown as ExecResult;
            }
            // Unknown envelope types are ignored so newer CLIs can add lines without breaking older SDKs.
          }
        }
        const { code } = await exitPromise;
        if (spawnState.error !== null) {
          throw new NexonError(`failed to start nexon exec: ${spawnState.error.message}`, { code: "spawn_error", cause: spawnState.error });
        }
        if (cancelled) {
          throw new NexonError("nexon exec was cancelled", {
            code: "cancelled",
            exitCode: code,
            result: resultEnvelope ?? undefined,
            stderr,
          });
        }
        if (resultEnvelope === null) {
          const mapped = code === 0 ? "protocol_error" : exitCodeToErrorCode(code);
          const message = stderr.trim() || (code === 0
            ? "nexon exec exited without a result envelope"
            : `nexon exec exited with code ${String(code)}`);
          throw new NexonError(message, { code: mapped, exitCode: code, stderr });
        }
        if (!resultEnvelope.ok) {
          const failureCode = resultEnvelope.error?.code
            ?? (resultEnvelope.exitCode !== 0 ? exitCodeToErrorCode(resultEnvelope.exitCode) : "run_failed");
          const message = resultEnvelope.error?.message ?? `nexon exec failed with status ${resultEnvelope.status}`;
          throw new NexonError(message, {
            code: failureCode,
            exitCode: resultEnvelope.exitCode,
            result: resultEnvelope,
            stderr,
          });
        }
        resolveResult(resultEnvelope);
      } catch (err) {
        const error = err instanceof NexonError
          ? err
          : new NexonError(err instanceof Error ? err.message : String(err), { code: "internal_error", cause: err, stderr });
        rejectResult(error);
      } finally {
        cleanup();
        queue?.close();
      }
    })();

    return { events: queue ?? undefined, result, cancel };
  }
}

export class Thread {
  readonly id: string;
  readonly sessionDir: string;
  private readonly client: NexonClient;
  private readonly defaults: ThreadOptions;
  private readonly resume: boolean;
  private hasRun = false;

  constructor(client: NexonClient, id: string, sessionDir: string, defaults: ThreadOptions, resume: boolean) {
    this.client = client;
    this.id = id;
    this.sessionDir = sessionDir;
    this.defaults = defaults;
    this.resume = resume;
  }

  run(input: string, options: RunOptions = {}): Promise<ExecResult> {
    return this.client.runOnThread(this, input, options);
  }

  async runStreamed(input: string, options: RunOptions = {}): Promise<StreamedRun> {
    return this.client.streamOnThread(this, input, options);
  }

  /** @internal */
  buildArgs(input: string, options: RunOptions): string[] {
    const resume = this.resume || this.hasRun;
    this.hasRun = true;
    const args = ["exec", "--task", input, "--output-format", "stream-json", "--session", this.sessionDir];
    if (resume) args.push("--resume");
    if (options.quiet ?? this.defaults.quiet ?? this.client.defaultQuiet) args.push("--quiet");
    const model = options.model ?? this.defaults.model;
    if (model !== undefined) args.push("--model", model);
    if (options.outputSchema !== undefined) {
      const raw = typeof options.outputSchema === "string" ? options.outputSchema : JSON.stringify(options.outputSchema);
      args.push("--output-schema", raw);
    }
    if (options.outputLastMessage !== undefined) args.push("--output-last-message", options.outputLastMessage);
    args.push(
      ...this.client.extraArgs,
      ...(this.defaults.extraArgs ?? []),
      ...(options.extraArgs ?? []),
    );
    return args;
  }
}
