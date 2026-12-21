import { spawn } from "node:child_process";

/**
 * Code mode: run one JavaScript program in a child process where the built-in file and search
 * tools are plain functions (`tools.read`, `tools.write`, ...). The program composes them with
 * loops, filters and branching, and only its result and console output come back.
 *
 * The program itself runs inside a fresh V8 realm with string code generation disabled and no
 * `require`, `process`, `fetch`, `module` or dynamic `import`; every effect goes through a tool
 * call the parent performs with the same path and credential rules as any other tool call. When
 * the runtime supports it the child also runs under Node's permission model, so filesystem and
 * process APIs stay blocked even if the realm were escaped.
 */

const ALLOWED_TOOLS = new Set(["read", "grep", "find", "write", "edit"]);
/** Reads and searches may overlap; writes and edits run one at a time and block later calls. */
const PARALLEL_TOOLS = new Set(["read", "grep", "find"]);
const MAX_CONCURRENT_SUBCALLS = 4;
const MAX_CODE_CHARS = 60_000;
const MAX_OUTPUT_CHARS = 60_000;
/** How large a value the child forwards before shortening; the full value still becomes an artifact. */
const MAX_VALUE_CHARS = 200_000;
const MAX_LOG_LINES = 200;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_STORE_KEY_CHARS = 200;
const MAX_STORE_VALUE_CHARS = 512_000;
const MAX_STORE_KEYS = 200;
const STORE_LOAD = "__nexon_store_load";
const STORE_WRITE = "__nexon_store_write";

/** The program the child runs: a tiny JSON-line bridge on stdin/stdout around the user's code. */
const BOOTSTRAP = `
"use strict";
const readline = require("node:readline");
const vm = require("node:vm");
const logs = [];
const pending = new Map();
let nextId = 1;
const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");

// Host side of the bridge. It only ever passes primitive strings to the sandbox: the context
// callbacks turn them into its own promises and errors, so no host object reaches the program.
const hostCall = (name, argsJson, resolveText, rejectText) => {
  let args;
  try {
    args = JSON.parse(String(argsJson));
  } catch {
    rejectText("invalid tool arguments");
    return;
  }
  const id = nextId++;
  pending.set(id, { resolveText, rejectText });
  write({ type: "call", id, name, args });
};
const hostLog = (line) => {
  if (logs.length < ${MAX_LOG_LINES}) logs.push(String(line).slice(0, 2000));
};

const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
const setup = new vm.Script(\`
(function (hostCall, hostLog) {
  "use strict";
  const fmt = (value) => {
    if (typeof value === "string") return value;
    try { return JSON.stringify(value); } catch { return String(value); }
  };
  const console = {};
  for (const level of ["log", "info", "warn", "error"]) {
    console[level] = (...args) => { hostLog(args.map(fmt).join(" ")); };
  }
  const tools = {};
  for (const name of ["read", "grep", "find", "write", "edit"]) {
    tools[name] = (args) => new Promise((resolve, reject) => {
      let text;
      try {
        text = JSON.stringify(args === undefined ? {} : args);
      } catch (err) {
        reject(err);
        return;
      }
      hostCall(name, text, resolve, (message) => reject(new Error(String(message))));
    });
  }
  const call = (name, payload) => new Promise((resolve, reject) => {
    let text;
    try {
      text = JSON.stringify(payload);
    } catch (err) {
      reject(err);
      return;
    }
    hostCall(name, text, resolve, (message) => reject(new Error(String(message))));
  });
  // Session-scoped values: JSON only, written to the host when the program finishes.
  const store = (key, value, desc) => call("${STORE_WRITE}", {
    key: String(key),
    value,
    ...(desc === undefined ? {} : { desc: String(desc) }),
  }).then(() => undefined);
  const load = (key) => call("${STORE_LOAD}", { key: String(key) }).then((text) => {
    const parsed = JSON.parse(String(text));
    return parsed && parsed.found ? parsed.value : undefined;
  });
  globalThis.__nexonFormat = (value) => (value === undefined ? "" : fmt(value));
  globalThis.__nexonClip = (value) => {
    const text = String(value);
    return text.length > ${MAX_VALUE_CHARS} ? text.slice(0, ${MAX_VALUE_CHARS}) + " … (output truncated)" : text;
  };
  globalThis.__nexonFormatError = (err) => (err && err.stack ? String(err.stack).slice(0, 4000) : String(err));
  return { tools, console, store, load };
})\`);
const bridge = setup.runInContext(context)(hostCall, hostLog);

let running = false;
function run(code) {
  running = true;
  let program;
  try {
    program = new vm.Script(
      "(async function (tools, console, store, load) {\\n"
      + "try {\\n"
      + "const __value = await (async function () {\\nlet result;\\n"
      + code
      + "\\n;return result;\\n})();\\n"
      + "return JSON.stringify({ ok: true, value: __nexonClip(__nexonFormat(__value)) });\\n"
      + "} catch (err) {\\n"
      + "return JSON.stringify({ ok: false, error: __nexonFormatError(err) });\\n"
      + "}\\n"
      + "})",
    );
  } catch (err) {
    write({ type: "result", ok: false, error: err && err.stack ? String(err.stack).slice(0, 4000) : String(err), logs });
    setTimeout(() => process.exit(0), 10);
    return;
  }
  let pendingProgram;
  try {
    pendingProgram = program.runInContext(context)(bridge.tools, bridge.console, bridge.store, bridge.load);
  } catch (err) {
    write({ type: "result", ok: false, error: err && err.stack ? String(err.stack).slice(0, 4000) : String(err), logs });
    setTimeout(() => process.exit(0), 10);
    return;
  }
  Promise.resolve(pendingProgram).then((raw) => {
    let parsed;
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      parsed = { ok: false, error: "the program returned an unreadable result" };
    }
    if (parsed && parsed.ok === true) write({ type: "result", ok: true, value: String(parsed.value === undefined ? "" : parsed.value), logs });
    else write({ type: "result", ok: false, error: String((parsed && parsed.error) || "the program failed"), logs });
    setTimeout(() => process.exit(0), 10);
  }, (err) => {
    write({ type: "result", ok: false, error: err && err.stack ? String(err.stack).slice(0, 4000) : String(err), logs });
    setTimeout(() => process.exit(0), 10);
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "run") {
    if (running) return;
    run(String(msg.code || ""));
    return;
  }
  const waiter = pending.get(msg.id);
  if (!waiter) return;
  pending.delete(msg.id);
  if (msg.ok) waiter.resolveText(String(msg.text === undefined ? "" : msg.text));
  else waiter.rejectText(String(msg.error || "tool failed"));
});
`;

/** Cut the middle out of a string, keeping its beginning and end, and say how much went. */
function keepEnds(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const room = Math.max(40, maxChars - 60);
  const head = Math.ceil(room * 0.6);
  const tail = room - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}…[${omitted} chars omitted]… (output truncated)${tail > 0 ? text.slice(-tail) : ""}`;
}

/**
 * Shorten a value that is too large to inline while keeping its shape: a long string keeps its
 * beginning and end and says how many characters went, an array keeps its first and last items,
 * an object keeps its first and last keys, and nesting deeper than four levels is folded. The
 * result is bounded by `maxChars`; what does not fit as text is cut the same way.
 */
export function shortenStructured(value: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (value.length <= maxChars) return value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return keepEnds(value, maxChars);
  }
  if (parsed === null || typeof parsed !== "object") return keepEnds(value, maxChars);
  const stringCap = Math.max(80, Math.min(2000, Math.floor(maxChars / 8)));
  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === "string") return keepEnds(node, stringCap);
    if (node === null || typeof node !== "object") return node;
    if (depth >= 4) return Array.isArray(node) ? `[… ${node.length} nested items folded …]` : "[… nested object folded …]";
    if (Array.isArray(node)) {
      if (node.length <= 6) return node.map((item) => walk(item, depth + 1));
      const first = node.slice(0, 2).map((item) => walk(item, depth + 1));
      const last = node.slice(-2).map((item) => walk(item, depth + 1));
      return [...first, `…[${node.length - 4} items omitted]…`, ...last];
    }
    const keys = Object.keys(node);
    if (keys.length <= 6) {
      const out: Record<string, unknown> = {};
      for (const key of keys) out[key] = walk((node as Record<string, unknown>)[key], depth + 1);
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const key of keys.slice(0, 3)) out[key] = walk((node as Record<string, unknown>)[key], depth + 1);
    out[`…[${keys.length - 6} keys omitted]…`] = true;
    for (const key of keys.slice(-3)) out[key] = walk((node as Record<string, unknown>)[key], depth + 1);
    return out;
  };
  let text: string;
  try {
    text = JSON.stringify(walk(parsed, 0));
  } catch {
    return keepEnds(value, maxChars);
  }
  return text.length > maxChars ? keepEnds(text, maxChars) : text;
}

export interface CodeRunControl {
  /** Pauses the program's wall clock while an approval or hook waits; call the returned function to resume. */
  pause: () => () => void;
}

export interface CodeRunOptions {
  workdir: string;
  /** Runs one inner tool call under the session's normal path/policy rules. */
  runTool: (name: string, args: unknown, signal?: AbortSignal, control?: CodeRunControl) => Promise<{ ok: boolean; text: string }>;
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Session-scoped JSON values for `store`/`load`; updated when a program finishes, not when it is stopped. */
  store?: Map<string, string>;
}

export interface CodeRunResult {
  ok: boolean;
  text: string;
  /** Sub-calls the program finished successfully, in order; a failed run names them so they are not redone. */
  completed?: string[];
  /** The result value before shortening, when it was too large to inline; the full text to keep as an artifact. */
  full?: string;
}

/** Reads the `code` tool arguments; the code is required and bounded. */
export function parseCodeArguments(args: unknown): { ok: true; code: string; rationale?: string } | { ok: false; reason: string } {
  const row = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  if (typeof row.code !== "string" || !row.code.trim()) return { ok: false, reason: "code needs the JavaScript program in `code`" };
  if (row.code.length > MAX_CODE_CHARS) return { ok: false, reason: `code may be at most ${MAX_CODE_CHARS} characters` };
  const rationale = typeof row.rationale === "string" ? row.rationale.trim().slice(0, 300) : undefined;
  return { ok: true, code: row.code, ...(rationale ? { rationale } : {}) };
}

let permissionFlag: Promise<string[] | null> | null = null;

/** The permission-model flag this runtime accepts (checked once per process), or null when none does. */
function probeFlag(execPath: string, env: NodeJS.ProcessEnv, flag: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const probe = spawn(execPath, [flag, "-e", "0"], { env, stdio: "ignore", windowsHide: true });
      const timer = setTimeout(() => { try { probe.kill(); } catch { /* gone */ } resolve(false); }, 4000);
      probe.on("error", () => { clearTimeout(timer); resolve(false); });
      probe.on("close", (code) => { clearTimeout(timer); resolve(code === 0); });
    } catch {
      resolve(false);
    }
  });
}

function childFlags(execPath: string, env: NodeJS.ProcessEnv): Promise<string[] | null> {
  if (permissionFlag) return permissionFlag;
  permissionFlag = (async () => {
    for (const flag of ["--permission", "--experimental-permission"]) {
      if (await probeFlag(execPath, env, flag)) return [flag];
    }
    return null;
  })();
  return permissionFlag;
}

interface ScheduledCall<T> {
  readonly mode: "parallel" | "sequential";
  readonly task: (signal: AbortSignal, control: CodeRunControl) => Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
  readonly controller: AbortController;
  readonly removeAbort?: () => void;
}

/**
 * One program's queue of inner calls: at most four reads/searches run together, while a write or
 * edit waits for active calls, runs alone, and blocks later calls until it ends. A sequential
 * call therefore cannot be starved by a stream of parallel reads, and two writes never overlap.
 */
class SubcallScheduler {
  private readonly queue: ScheduledCall<unknown>[] = [];
  private readonly active = new Set<ScheduledCall<unknown>>();
  private closed = false;

  constructor(
    private readonly control: CodeRunControl,
    private readonly maxConcurrent = MAX_CONCURRENT_SUBCALLS,
  ) {}

  run<T>(mode: "parallel" | "sequential", task: (signal: AbortSignal, control: CodeRunControl) => Promise<T>, signal: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error("the program has ended"));
    if (signal.aborted) return Promise.reject(new Error("the program was stopped"));
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      const item: ScheduledCall<T> = { mode, task, resolve, reject, controller };
      if (signal.aborted) {
        reject(new Error("the program was stopped"));
        return;
      }
      const onAbort = (): void => {
        const at = this.queue.indexOf(item as ScheduledCall<unknown>);
        if (at >= 0) this.queue.splice(at, 1);
        controller.abort();
        reject(new Error("the program was stopped"));
        this.pump();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      (item as { removeAbort?: () => void }).removeAbort = () => signal.removeEventListener("abort", onAbort);
      this.queue.push(item as ScheduledCall<unknown>);
      this.pump();
    });
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.queue.splice(0)) {
      item.removeAbort?.();
      item.controller.abort();
      item.reject(new Error("the program has ended"));
    }
    for (const item of this.active) item.controller.abort();
  }

  private pump(): void {
    if (this.closed) return;
    for (;;) {
      const next = this.queue[0];
      if (!next) return;
      if (next.mode === "sequential") {
        if (this.active.size > 0) return;
        this.start(this.queue.shift()!);
        return;
      }
      if (this.active.size >= this.maxConcurrent) return;
      this.start(this.queue.shift()!);
    }
  }

  private start(item: ScheduledCall<unknown>): void {
    this.active.add(item);
    void item.task(item.controller.signal, this.control).then(item.resolve, item.reject).finally(() => {
      item.removeAbort?.();
      this.active.delete(item);
      this.pump();
    });
  }
}

/** Run one JavaScript program; inner tool calls go through `runTool`. */
export async function runCodeProgram(code: string, options: CodeRunOptions): Promise<CodeRunResult> {
  if (options.signal?.aborted) return { ok: false, text: "[code] the turn was interrupted before the program started." };
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? {}),
    ELECTRON_RUN_AS_NODE: "1",
    NODE_OPTIONS: "",
  };
  const flags = await childFlags(process.execPath, env);
  if (flags === null) {
    return { ok: false, text: "[code] this runtime does not offer Node's permission model; refusing to run the program." };
  }
  return new Promise<CodeRunResult>((resolve) => {
    // Each program has its own abort scope: a timeout or interruption stops inner tool calls too.
    const runAbort = new AbortController();
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, [...flags, "--max-old-space-size=256", "-e", BOOTSTRAP], {
        cwd: options.workdir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, text: `[code] could not start the program: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    let settled = false;
    let buffer = "";
    let stderr = "";
    let logs: string[] = [];
    let result: { ok: boolean; value?: string; error?: string } | null = null;
    /** Values written by this program; committed only when the program reports its own result. */
    const staged = new Map<string, string>();
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let remainingMs = timeoutMs;
    let timerStartedAt = Date.now();
    let pauseDepth = 0;
    /** Inner calls that already finished successfully: a later failure must not make them run again. */
    const completed: string[] = [];
    const completedText = (): string => {
      if (completed.length === 0) return "";
      const shown = completed.slice(0, 50);
      const more = completed.length - shown.length;
      return `\n[completed] ${completed.length} sub-call(s) already done; do not redo them:\n${shown.map((row) => `- ${row}`).join("\n")}${more > 0 ? `\n- … ${more} more` : ""}`;
    };
    const withCompleted = (text: string): string => text.includes("[completed]") ? text : `${text}${completedText()}`;
    const clearTimer = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };
    const control: CodeRunControl = {
      pause: () => {
        if (settled) return () => {};
        if (pauseDepth === 0) {
          clearTimer();
          remainingMs = Math.max(0, remainingMs - (Date.now() - timerStartedAt));
        }
        pauseDepth += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          pauseDepth = Math.max(0, pauseDepth - 1);
          if (pauseDepth === 0 && !settled) {
            if (remainingMs <= 0) onTimeout();
            else armTimer();
          }
        };
      },
    };
    const scheduler = new SubcallScheduler(control);
    const finish = (value: CodeRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      scheduler.stop();
      options.signal?.removeEventListener("abort", onAbort);
      if (!runAbort.signal.aborted) runAbort.abort();
      try { child.kill(); } catch { /* gone */ }
      resolve(completed.length > 0 && !value.ok ? { ...value, text: withCompleted(value.text), completed: [...completed] } : value);
    };
    const onTimeout = (): void => finish({ ok: false, text: `[code] the program did not finish within ${Math.round(timeoutMs / 1000)}s and was stopped.` });
    const armTimer = (): void => {
      if (settled) return;
      timerStartedAt = Date.now();
      timeoutTimer = setTimeout(onTimeout, Math.max(0, remainingMs));
    };
    const onAbort = (): void => finish({ ok: false, text: "[code] the turn was interrupted; the program was stopped." });
    options.signal?.addEventListener("abort", onAbort, { once: true });
    armTimer();

    const format = (): CodeRunResult => {
      const head: string[] = [];
      if (result?.ok) head.push("[code] done");
      else head.push(`[code] failed: ${result?.error ?? "the program ended without a result"}`);
      if (logs.length > 0) head.push(`[console]\n${logs.join("\n")}`);
      const tail = result?.ok ? [] : [completedText().trim()].filter(Boolean);
      const value = result?.value ?? "";
      const build = (shown: string): string => [...head, ...(shown ? [`[result]\n${shown}`] : []), ...tail].join("\n");
      let text = build(value);
      let full: string | undefined;
      if (text.length > MAX_OUTPUT_CHARS) {
        full = text;
        const room = Math.max(1000, MAX_OUTPUT_CHARS - (text.length - value.length) - 80);
        text = build(value ? shortenStructured(value, room) : "");
        if (text.length > MAX_OUTPUT_CHARS) text = keepEnds(text, MAX_OUTPUT_CHARS);
      }
      return { ok: Boolean(result?.ok), text, ...(full ? { full } : {}) };
    };

    const handleLine = (line: string): void => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(line) as Record<string, unknown>; } catch {
        // A raw write from the program is output, not protocol.
        if (logs.length < MAX_LOG_LINES) logs.push(line.slice(0, 2000));
        return;
      }
      if (msg.type === "call") {
        const id = msg.id;
        const name = typeof msg.name === "string" ? msg.name : "";
        const reply = (payload: Record<string, unknown>): void => {
          try { child.stdin?.write(`${JSON.stringify(payload)}\n`); } catch { /* closed */ }
        };
        if (name === STORE_LOAD || name === STORE_WRITE) {
          const args = msg.args && typeof msg.args === "object" && !Array.isArray(msg.args)
            ? msg.args as Record<string, unknown>
            : {};
          const key = typeof args.key === "string" ? args.key : "";
          if (!options.store) {
            reply({ id, ok: false, error: "store and load are not available in this session" });
            return;
          }
          if (!key.trim() || key.length > MAX_STORE_KEY_CHARS || /[\u0000-\u001f\u007f]/.test(key)) {
            reply({ id, ok: false, error: `store key must be 1-${MAX_STORE_KEY_CHARS} printable characters` });
            return;
          }
          if (name === STORE_LOAD) {
            const valueJson = staged.get(key) ?? options.store.get(key);
            if (valueJson === undefined) {
              reply({ id, ok: true, text: JSON.stringify({ found: false }) });
            } else {
              try {
                reply({ id, ok: true, text: JSON.stringify({ found: true, value: JSON.parse(valueJson) }) });
              } catch {
                reply({ id, ok: false, error: "the stored value is unreadable" });
              }
            }
            return;
          }
          if (!("value" in args) || args.value === undefined) {
            reply({ id, ok: false, error: "store needs a JSON-serializable value" });
            return;
          }
          let valueJson: string;
          try {
            valueJson = JSON.stringify(args.value);
          } catch (err) {
            reply({ id, ok: false, error: `store value is not JSON-serializable: ${err instanceof Error ? err.message : String(err)}` });
            return;
          }
          if (valueJson === undefined || valueJson.length > MAX_STORE_VALUE_CHARS) {
            reply({ id, ok: false, error: `store value must be JSON and at most ${MAX_STORE_VALUE_CHARS} characters` });
            return;
          }
          if (!staged.has(key) && !options.store.has(key) && options.store.size + staged.size >= MAX_STORE_KEYS) {
            reply({ id, ok: false, error: `a session may keep at most ${MAX_STORE_KEYS} stored values` });
            return;
          }
          staged.set(key, valueJson);
          reply({ id, ok: true, text: "" });
          return;
        }
        if (!ALLOWED_TOOLS.has(name)) {
          reply({ id, ok: false, error: `tool ${name} is not available inside code` });
          return;
        }
        const mode = PARALLEL_TOOLS.has(name) ? "parallel" : "sequential";
        void scheduler.run(mode, (signal, runControl) => options.runTool(name, msg.args ?? {}, signal, runControl), runAbort.signal)
          .then((outcome) => {
            if (outcome.ok) {
              let args = "";
              try { args = JSON.stringify(msg.args ?? {}).slice(0, 120); } catch { args = "?"; }
              completed.push(`${name}(${args})`);
            }
            reply({ id, ok: outcome.ok, text: outcome.text, ...(outcome.ok ? {} : { error: outcome.text }) });
          }).catch((err: unknown) => {
            reply({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
          });
        return;
      }
      if (msg.type === "result") {
        result = {
          ok: msg.ok === true,
          ...(typeof msg.value === "string" ? { value: msg.value } : {}),
          ...(typeof msg.error === "string" ? { error: msg.error } : {}),
        };
        if (Array.isArray(msg.logs)) logs = msg.logs.filter((row): row is string => typeof row === "string").slice(0, MAX_LOG_LINES);
        // The program reached its own result (returned or threw): keep what it stored. A stop,
        // timeout or crash never gets here, so partial state is discarded.
        if (options.store && staged.size > 0) {
          for (const [key, value] of staged) options.store.set(key, value);
          staged.clear();
        }
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > MAX_OUTPUT_CHARS * 24) {
        finish({ ok: false, text: "[code] the program produced far more output than allowed and was stopped." });
        return;
      }
      for (;;) {
        const at = buffer.indexOf("\n");
        if (at < 0) break;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        handleLine(line);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
    child.stdin?.on("error", () => { /* a program that exits early closes its pipe */ });
    child.on("error", (err) => finish({ ok: false, text: `[code] could not start the program: ${err.message}` }));
    child.on("close", (code) => {
      if (settled) return;
      if (result !== null || buffer.trim()) {
        if (buffer.trim()) handleLine(buffer);
        if (result !== null) { finish(format()); return; }
      }
      const detail = stderr.trim() || `exit ${code ?? "none"}`;
      finish({ ok: false, text: `[code] the program ended before reporting a result: ${detail.slice(0, 600)}` });
    });
    try {
      child.stdin?.write(`${JSON.stringify({ type: "run", code })}\n`);
    } catch (err) {
      finish({ ok: false, text: `[code] could not send the program: ${err instanceof Error ? err.message : String(err)}` });
    }
  });
}
