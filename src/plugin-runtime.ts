/**
 * Subprocess plugin runtime host (`capabilities: ["runtime"]`).
 *
 * Trust and isolation model:
 * - Each enabled user-level runtime plugin runs in its own child Node process communicating over
 *   newline-delimited JSON-RPC 2.0 on stdio. Project-scope plugins never enter this host.
 * - This is a lifecycle and API boundary, not an OS sandbox: plugin code runs with the user's
 *   privileges, so only install runtime plugins whose author is trusted. The child environment is
 *   built from a small allowlist (PATH, temp, locale, `NEXON_PLUGIN_*`), so the host's own
 *   variables — API keys, tokens, `NEXON_HOME`, `NODE_OPTIONS` — are never inherited.
 * - Entry files are rechecked right before spawn with `insideRoot` + `lstatSync().isFile()` to
 *   reject symlinks, junctions, and path escapes.
 * - Every plugin-to-host method enforces the plugin's declared `runtime.permissions` strictly
 *   (fail closed): `host/tools.register` requires `tools:register`, `host/config.get` requires
 *   `config:read`, and event dispatch requires `events:read`.
 * - Registered tools execute through `resolveGateAction` (`src/permission-gate.ts`), defaulting
 *   to `risk: "write"` so Plan mode denies, Confirm asks, and deny rules always win.
 * - Logs, tool results and tool descriptions are redacted and bounded; stdout lines and stderr
 *   tails are capped.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { insideRoot } from "./boundary.js";
import { redactSecrets, redactSecretsWithCount } from "./memory.js";
import {
  resolveGateAction,
  type GateDecisionInput,
  type GateRuleInput,
  type ResolvedGate,
} from "./permission-gate.js";
import type { PermissionMode } from "./policy.js";
import type {
  PluginRuntimeContribution,
  PluginRuntimePermission,
  PluginRuntimeSpec,
} from "./plugins.js";

export const PLUGIN_RUNTIME_PROTOCOL_VERSION = 1;
export const PLUGIN_RUNTIME_EVENTS = [
  "SessionStart",
  "TurnStart",
  "PreToolUse",
  "PostToolUse",
  "TurnEnd",
] as const;
export type PluginRuntimeEvent = (typeof PLUGIN_RUNTIME_EVENTS)[number];

export type PluginRuntimeToolRisk = "read" | "write" | "exec";

export interface PluginRuntimeTool {
  /** Model-facing qualified name: `plugin__<plugin>__<tool>`. */
  qualified: string;
  plugin: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: PluginRuntimeToolRisk;
}

export interface PluginRuntimeLogEntry {
  at: number;
  plugin: string;
  level: "debug" | "info" | "warn" | "error";
  message: string;
}

export interface PluginRuntimeStatus {
  plugin: string;
  version: string;
  state: "stopped" | "starting" | "ready" | "error";
  tools: number;
  permissions: PluginRuntimePermission[];
  restarts: number;
  error?: string;
}

export interface PluginRuntimeCallResult {
  ok: boolean;
  text: string;
  data?: unknown;
  isError?: boolean;
}

export interface PluginRuntimeBackoffPolicy {
  baseMs: number;
  maxMs: number;
  maxAttempts: number;
}

const DEFAULT_BACKOFF: PluginRuntimeBackoffPolicy = Object.freeze({
  baseMs: 500,
  maxMs: 30_000,
  maxAttempts: 3,
});

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const SHUTDOWN_GRACE_MS = 1_000;
const MAX_LINE_BYTES = 1 * 1024 * 1024;
const MAX_STDERR_TAIL = 4 * 1024;
const MAX_TOOLS_PER_PLUGIN = 32;
const MAX_TOOL_DESC_CHARS = 500;
const MAX_INPUT_SCHEMA_BYTES = 8 * 1024;
const MAX_SCHEMA_DEPTH = 16;
const MAX_LOG_ENTRIES = 200;
const MAX_LOG_CHARS = 2_000;
const MAX_LOG_INPUT_CHARS = 4_096;
const MAX_QUALIFIED_LEN = 64;
const CHILD_MAX_OLD_SPACE_MB = 256;
/** A process that stays up this long has proven itself: only then does its restart budget reset. */
const STABLE_RUN_MS = 30_000;
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const ALLOWED_LOG_LEVELS = new Set(["debug", "info", "warn", "error"]);

/**
 * The only host variables a plugin process inherits: the ones a child Node process needs to start
 * and find its tools. Everything else — API keys, service tokens, `NEXON_HOME`, `NODE_OPTIONS` —
 * is left out, so a plugin cannot read the host's environment by inheritance.
 */
const RUNTIME_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "NO_COLOR",
  "TERM",
]);

/** Exponential crash-restart backoff state shared per plugin. */
export class PluginRuntimeBackoff {
  private attempts = 0;
  private readonly policy: PluginRuntimeBackoffPolicy;

  constructor(policy?: Partial<PluginRuntimeBackoffPolicy>) {
    this.policy = { ...DEFAULT_BACKOFF, ...policy };
  }

  nextDelayMs(): number | null {
    if (this.attempts >= this.policy.maxAttempts) return null;
    const delay = Math.min(this.policy.maxMs, this.policy.baseMs * (2 ** this.attempts));
    this.attempts += 1;
    return delay;
  }

  reset(): void {
    this.attempts = 0;
  }

  get count(): number {
    return this.attempts;
  }
}

/**
 * Build the child environment from the allowlist above. This is a boundary, not a redaction: a
 * variable that is not named here never reaches the plugin, whatever it is called.
 */
export function safeRuntimeEnv(pluginName: string, pluginDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (!RUNTIME_ENV_ALLOWLIST.has(upper)) continue;
    env[key] = value;
  }
  env.NEXON_PLUGIN_NAME = pluginName;
  env.NEXON_PLUGIN_DIR = pluginDir;
  env.NEXON_PLUGIN_PROTOCOL = String(PLUGIN_RUNTIME_PROTOCOL_VERSION);
  return env;
}

/**
 * Format a qualified model-facing name for a runtime-registered tool, bounded to the model API's
 * 64-character tool-name limit the same way MCP names are. A collision with an existing name is
 * refused at registration instead of silently replacing the other plugin's tool.
 */
export function qualifyRuntimeToolName(plugin: string, tool: string): string {
  const sanitize = (part: string) => part.replace(/[^A-Za-z0-9_-]/g, "_");
  const pluginPart = sanitize(plugin).replace(/_{2,}/g, "_");
  const maxPlugin = MAX_QUALIFIED_LEN - "plugin__".length - "__".length - 1;
  const prefix = `plugin__${pluginPart.slice(0, maxPlugin)}__`;
  const room = MAX_QUALIFIED_LEN - prefix.length;
  return `${prefix}${sanitize(tool).slice(0, room)}`;
}

/** Convert registered runtime tools to OpenAI-compatible function tool definitions. */
export function runtimeToolDefinitions(tools: readonly PluginRuntimeTool[]): unknown[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.qualified,
      description: `[plugin:${tool.plugin}] ${tool.description}`,
      parameters: tool.inputSchema,
    },
  }));
}

/**
 * Evaluate a plugin runtime tool call through the shared `resolveGateAction` permission gate.
 * Fail-closed risk floor: unless the host explicitly sets `trustDeclaredRead: true`, a plugin's
 * self-declared `risk: "read"` is treated as `"write"` so an untrusted plugin cannot bypass
 * Plan mode or Confirm prompts merely by mislabeling its tool.
 */
export function decidePluginRuntimeTool(input: {
  risk: PluginRuntimeToolRisk;
  mode: PermissionMode;
  rule?: GateRuleInput;
  toolPolicy?: "auto" | "always_ask" | "always_allow";
  sideBranch?: boolean;
  approved?: boolean;
  trustDeclaredRead?: boolean;
}): ResolvedGate {
  const effectiveRisk: PluginRuntimeToolRisk =
    input.risk === "read" && input.trustDeclaredRead !== true ? "write" : input.risk;
  const isRead = effectiveRisk === "read";
  let verdict: GateDecisionInput;
  if (isRead) {
    verdict = { action: "allow" };
  } else if (input.mode === "plan") {
    verdict = {
      action: "deny",
      reason: "plan-mode",
      message: "Plan mode refuses write/exec plugin runtime tools.",
    };
  } else if (input.mode === "confirm") {
    verdict = { action: "ask", reason: "confirm" };
  } else {
    verdict = { action: "allow" };
  }
  return resolveGateAction({
    verdict,
    rule: input.rule,
    toolPolicy: input.toolPolicy ?? "auto",
    mode: input.mode,
    sideBranch: input.sideBranch,
    readOnlyTool: isRead,
    approved: input.approved,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a tool's input schema is small enough and shallow enough to send on every request. */
function schemaWithinLimits(schema: Record<string, unknown>): boolean {
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(schema) ?? "", "utf8");
  } catch {
    return false;
  }
  if (bytes > MAX_INPUT_SCHEMA_BYTES) return false;
  const walk = (value: unknown, depth: number): boolean => {
    if (depth > MAX_SCHEMA_DEPTH) return false;
    if (Array.isArray(value)) return value.every((item) => walk(item, depth + 1));
    if (isRecord(value)) return Object.values(value).every((item) => walk(item, depth + 1));
    return true;
  };
  return walk(schema, 0);
}

function appendTail(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length > MAX_STDERR_TAIL ? combined.slice(-MAX_STDERR_TAIL) : combined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * End a plugin process and everything it spawned. On Windows `child.kill` terminates only the
 * direct child, so `taskkill /T` is used to take the tree; POSIX children lead their own process
 * group, which a negative-PID signal reaches as a whole.
 */
function killProcessTree(child: ChildProcessWithoutNullStreams, signal: "SIGTERM" | "SIGKILL"): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      // The tree may already be gone.
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already exited */ }
  }
}

function validateEntryFile(pluginDir: string, spec: PluginRuntimeSpec): string {
  if (!insideRoot(pluginDir, spec.entry)) {
    throw new Error(`runtime.entry escapes plugin folder: ${JSON.stringify(spec.entry)}`);
  }
  const abs = path.resolve(pluginDir, spec.entry);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch (err) {
    throw new Error(`runtime.entry cannot be read: ${errorMessage(err)}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`runtime.entry must be a regular file inside the plugin: ${JSON.stringify(spec.entry)}`);
  }
  return abs;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface RuntimeInstance {
  contribution: PluginRuntimeContribution;
  permissions: Set<PluginRuntimePermission>;
  config: Record<string, string | number | boolean>;
  timeoutMs: number;
  state: "stopped" | "starting" | "ready" | "error";
  child?: ChildProcessWithoutNullStreams;
  pending: Map<number, PendingRpc>;
  nextId: number;
  tools: Map<string, PluginRuntimeTool>;
  stderrTail: string;
  error?: string;
  backoff: PluginRuntimeBackoff;
  restartTimer?: NodeJS.Timeout;
  /** Set once a process has stayed up long enough to reset the restart budget. */
  stableTimer?: NodeJS.Timeout;
  /** When stopping because of a failure, keep the error state instead of reporting `stopped`. */
  keepError: boolean;
  closing: boolean;
}

export class PluginRuntimeHost {
  private readonly instances = new Map<string, RuntimeInstance>();
  private readonly toolIndex = new Map<string, { plugin: string; tool: PluginRuntimeTool }>();
  private readonly logBuffer: PluginRuntimeLogEntry[] = [];
  private readonly backoffPolicy?: Partial<PluginRuntimeBackoffPolicy>;
  private readonly autoRestart: boolean;

  constructor(
    contributions: readonly PluginRuntimeContribution[],
    options?: {
      backoff?: Partial<PluginRuntimeBackoffPolicy>;
      /** Automatically restart crashed plugins using exponential backoff (cancelled on close). */
      autoRestart?: boolean;
    },
  ) {
    this.backoffPolicy = options?.backoff;
    this.autoRestart = options?.autoRestart === true;
    for (const contribution of contributions) {
      const name = contribution.plugin;
      if (this.instances.has(name)) continue;
      this.instances.set(name, {
        contribution,
        permissions: new Set(contribution.spec.permissions),
        config: { ...(contribution.spec.config ?? {}) },
        timeoutMs: contribution.spec.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        state: "stopped",
        pending: new Map(),
        nextId: 1,
        tools: new Map(),
        stderrTail: "",
        backoff: new PluginRuntimeBackoff(this.backoffPolicy),
        keepError: false,
        closing: false,
      });
    }
  }

  /** Start all registered user-level runtime plugins in isolation; one failure never blocks others. */
  async start(): Promise<void> {
    await Promise.all([...this.instances.values()].map((instance) => this.startInstance(instance)));
  }

  status(): PluginRuntimeStatus[] {
    return [...this.instances.values()]
      .sort((a, b) => a.contribution.plugin.localeCompare(b.contribution.plugin))
      .map((inst) => ({
        plugin: inst.contribution.plugin,
        version: inst.contribution.version,
        state: inst.state,
        tools: inst.tools.size,
        permissions: [...inst.permissions],
        restarts: inst.backoff.count,
        ...(inst.error ? { error: inst.error } : {}),
      }));
  }

  listTools(): PluginRuntimeTool[] {
    return [...this.toolIndex.values()]
      .map((entry) => entry.tool)
      .sort((a, b) => a.qualified.localeCompare(b.qualified));
  }

  logs(plugin?: string): PluginRuntimeLogEntry[] {
    if (!plugin) return [...this.logBuffer];
    return this.logBuffer.filter((entry) => entry.plugin === plugin);
  }

  /** Probe a single plugin process for liveness. */
  async health(plugin: string): Promise<{ ok: boolean; error?: string }> {
    const inst = this.instances.get(plugin);
    if (!inst) return { ok: false, error: `Unknown runtime plugin: ${plugin}` };
    if (inst.state !== "ready" || !inst.child) {
      return { ok: false, error: inst.error ?? `Plugin is ${inst.state}` };
    }
    try {
      await this.request(inst, "runtime/health", {});
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }

  /** Execute a registered runtime tool by qualified name; never throws into the agent loop. */
  async callTool(qualified: string, args: unknown): Promise<PluginRuntimeCallResult> {
    const entry = this.toolIndex.get(qualified);
    if (!entry) {
      return { ok: false, isError: true, text: `Unknown plugin runtime tool: ${qualified}` };
    }
    const inst = this.instances.get(entry.plugin);
    if (!inst || inst.state !== "ready" || !inst.child) {
      return {
        ok: false,
        isError: true,
        text: `Plugin runtime "${entry.plugin}" is unavailable (${inst?.error ?? inst?.state ?? "stopped"}).`,
      };
    }
    try {
      const result = await this.request(inst, "tools/call", {
        name: entry.tool.name,
        arguments: isRecord(args) ? args : {},
      });
      if (isRecord(result)) {
        const isError = result.isError === true;
        const raw = typeof result.text === "string"
          ? result.text
          : JSON.stringify(result.data ?? result);
        // A plugin may echo a credential it read; the host's own redaction rules apply before the
        // text reaches the model, the conversation record or the page.
        const text = redactSecretsWithCount(raw).text;
        return { ok: !isError, isError, text, ...(result.data !== undefined ? { data: result.data } : {}) };
      }
      const raw = typeof result === "string" ? result : JSON.stringify(result);
      return { ok: true, isError: false, text: redactSecretsWithCount(raw).text };
    } catch (err) {
      const message = errorMessage(err);
      if (/timed out/i.test(message)) {
        // A call that never answered usually means the plugin's event loop is stuck; the process
        // is terminated so the next call starts clean instead of queueing behind a dead loop.
        void this.terminateAfterTimeout(inst);
      }
      return { ok: false, isError: true, text: redactSecretsWithCount(message).text };
    }
  }

  /** Terminate a plugin whose call timed out and let the normal restart policy bring it back. */
  private async terminateAfterTimeout(inst: RuntimeInstance): Promise<void> {
    if (inst.closing || inst.state !== "ready") return;
    inst.state = "error";
    inst.error = `Plugin runtime "${inst.contribution.plugin}" did not answer in time and was stopped.`;
    this.rejectAllPending(inst, inst.error);
    if (inst.child) killProcessTree(inst.child, "SIGKILL");
  }

  /** Dispatch a lifecycle event notification to plugins holding the `events:read` permission. */
  emitEvent(event: PluginRuntimeEvent, payload: Record<string, unknown>): void {
    for (const inst of this.instances.values()) {
      if (inst.state !== "ready" || !inst.child) continue;
      if (!inst.permissions.has("events:read")) continue;
      this.notify(inst, "events/dispatch", { event, payload });
    }
  }

  /** Cleanly shut down every child process, escalating to SIGKILL after the grace period. */
  async close(): Promise<void> {
    await Promise.all([...this.instances.values()].map((inst) => this.stopInstance(inst)));
    this.toolIndex.clear();
  }

  /**
   * Cancel every pending crash-restart timer without stopping running processes. A host retired
   * while a turn still uses it stays alive, but must not start fresh plugin processes after it
   * has been replaced.
   */
  suspendRestarts(): void {
    for (const inst of this.instances.values()) {
      this.clearRestartTimer(inst);
      inst.closing = true;
    }
  }

  private pushLog(plugin: string, level: PluginRuntimeLogEntry["level"], rawMessage: string): void {
    // Bound before redacting: the redactor runs several regexes over its input, so an unbounded
    // message would cost CPU on every line a plugin writes.
    const bounded = rawMessage.length > MAX_LOG_INPUT_CHARS ? rawMessage.slice(0, MAX_LOG_INPUT_CHARS) : rawMessage;
    const clean = redactSecretsWithCount(bounded).text.slice(0, MAX_LOG_CHARS);
    this.logBuffer.push({ at: Date.now(), plugin, level, message: clean });
    if (this.logBuffer.length > MAX_LOG_ENTRIES) {
      this.logBuffer.splice(0, this.logBuffer.length - MAX_LOG_ENTRIES);
    }
  }

  private unregisterPluginTools(plugin: string): void {
    const inst = this.instances.get(plugin);
    if (!inst) return;
    for (const qualified of inst.tools.keys()) {
      this.toolIndex.delete(qualified);
    }
    inst.tools.clear();
  }

  private rejectAllPending(inst: RuntimeInstance, reason: string): void {
    for (const [id, pending] of inst.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.instances.get(inst.contribution.plugin)?.pending.delete(id);
    }
    inst.pending.clear();
  }

  private clearRestartTimer(inst: RuntimeInstance): void {
    if (inst.restartTimer) {
      clearTimeout(inst.restartTimer);
      inst.restartTimer = undefined;
    }
    if (inst.stableTimer) {
      clearTimeout(inst.stableTimer);
      inst.stableTimer = undefined;
    }
  }

  private scheduleRestart(inst: RuntimeInstance): void {
    if (!this.autoRestart || inst.closing) return;
    this.clearRestartTimer(inst);
    const delay = inst.backoff.nextDelayMs();
    if (delay === null) return;
    inst.restartTimer = setTimeout(() => {
      inst.restartTimer = undefined;
      if (inst.closing) return;
      void this.startInstance(inst);
    }, delay);
    inst.restartTimer.unref?.();
  }

  /**
   * A process that reaches `ready` is not yet proven stable: one that exits right after
   * initialization would reset the restart budget on every launch and restart forever. The budget
   * is reset only after the process has stayed up for `STABLE_RUN_MS`.
   */
  private markReady(inst: RuntimeInstance): void {
    inst.state = "ready";
    if (inst.stableTimer) clearTimeout(inst.stableTimer);
    inst.stableTimer = setTimeout(() => {
      inst.stableTimer = undefined;
      if (inst.state === "ready") inst.backoff.reset();
    }, STABLE_RUN_MS);
    inst.stableTimer.unref?.();
  }

  private async startInstance(inst: RuntimeInstance): Promise<void> {
    this.clearRestartTimer(inst);
    inst.closing = false;
    inst.state = "starting";
    inst.error = undefined;
    inst.stderrTail = "";
    this.unregisterPluginTools(inst.contribution.plugin);

    let entryAbs: string;
    try {
      entryAbs = validateEntryFile(inst.contribution.dir, inst.contribution.spec);
    } catch (err) {
      inst.state = "error";
      inst.error = errorMessage(err);
      return;
    }
    if (inst.contribution.spec.engine !== undefined && inst.contribution.spec.engine !== "node") {
      inst.state = "error";
      inst.error = `runtime.engine ${JSON.stringify(inst.contribution.spec.engine)} is not supported by this host.`;
      return;
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(process.execPath, [`--max-old-space-size=${CHILD_MAX_OLD_SPACE_MB}`, entryAbs], {
        cwd: inst.contribution.dir,
        env: safeRuntimeEnv(inst.contribution.plugin, inst.contribution.dir),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        // On POSIX the plugin leads its own process group so a stop can end the whole tree it
        // spawned; Windows uses `taskkill /T` for the same thing in `killProcessTree`.
        detached: process.platform !== "win32",
      });
    } catch (err) {
      inst.state = "error";
      inst.error = errorMessage(err);
      return;
    }

    inst.child = child;
    // A plugin that exits while the host is still writing to its stdin raises EPIPE on the stream;
    // without a listener that becomes an uncaught exception in the host process.
    child.stdin.on("error", () => undefined);
    child.stderr.on("data", (chunk: Buffer | string) => {
      inst.stderrTail = appendTail(inst.stderrTail, chunk.toString());
    });

    // Bounded streaming line reader: caps unflushed bytes BEFORE newline so a hostile or broken
    // plugin cannot OOM the host by streaming an unbounded line without `\n`. Chunks are collected
    // and joined once per newline instead of re-copying the whole buffer on every chunk.
    let chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let overflowed = false;
    child.stdout.on("data", (chunk: Buffer | string) => {
      if (inst.child !== child || overflowed) return;
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      chunks.push(piece);
      bufferedBytes += piece.length;
      if (bufferedBytes > MAX_LINE_BYTES) {
        // The newest chunk may hold the newline that ends a legitimate 1 MiB line; check first.
        const all = Buffer.concat(chunks, bufferedBytes);
        const firstNl = all.indexOf(0x0a);
        if (firstNl === -1) {
          overflowed = true;
          chunks = [];
          bufferedBytes = 0;
          const msg = "RPC stdout buffer exceeded 1 MiB without newline; terminating plugin runtime.";
          this.pushLog(inst.contribution.plugin, "error", msg);
          inst.state = "error";
          inst.error = msg;
          killProcessTree(child, "SIGKILL");
          return;
        }
        if (firstNl > MAX_LINE_BYTES) {
          overflowed = true;
          chunks = [];
          bufferedBytes = 0;
          const msg = "RPC line exceeded 1 MiB limit; terminating plugin runtime.";
          this.pushLog(inst.contribution.plugin, "error", msg);
          inst.state = "error";
          inst.error = msg;
          killProcessTree(child, "SIGKILL");
          return;
        }
      }
      for (;;) {
        const all = Buffer.concat(chunks, bufferedBytes);
        const nl = all.indexOf(0x0a);
        if (nl === -1) {
          chunks = [all];
          bufferedBytes = all.length;
          break;
        }
        const lineSlice = all.subarray(0, nl);
        const rest = all.subarray(nl + 1);
        chunks = rest.length > 0 ? [rest] : [];
        bufferedBytes = rest.length;
        if (lineSlice.length > MAX_LINE_BYTES) {
          overflowed = true;
          const msg = "RPC line exceeded 1 MiB limit; terminating plugin runtime.";
          this.pushLog(inst.contribution.plugin, "error", msg);
          inst.state = "error";
          inst.error = msg;
          killProcessTree(child, "SIGKILL");
          return;
        }
        const trimmed = lineSlice.toString("utf8").trim();
        if (trimmed) {
          let msg: unknown;
          try {
            msg = JSON.parse(trimmed);
          } catch {
            this.pushLog(inst.contribution.plugin, "warn", "Ignored non-JSON stdout line from plugin runtime.");
            continue;
          }
          this.handleMessage(inst, msg);
        }
      }
    });

    child.on("error", (err) => {
      if (inst.child !== child) return;
      inst.state = "error";
      inst.error = redactSecrets(errorMessage(err));
      this.unregisterPluginTools(inst.contribution.plugin);
      this.rejectAllPending(inst, inst.error);
      this.scheduleRestart(inst);
    });

    child.on("exit", (code, signal) => {
      if (inst.child !== child) return;
      inst.child = undefined;
      this.unregisterPluginTools(inst.contribution.plugin);
      if (inst.closing) {
        if (!inst.keepError) inst.state = "stopped";
        this.rejectAllPending(inst, "Plugin runtime stopped.");
        return;
      }
      if (!overflowed && inst.error === undefined) {
        const detail = inst.stderrTail.trim() ? `: ${redactSecrets(inst.stderrTail.trim())}` : "";
        inst.state = "error";
        inst.error = `Plugin runtime exited (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})${detail}`;
      }
      this.rejectAllPending(inst, inst.error ?? "Plugin runtime exited.");
      if (this.autoRestart) {
        this.scheduleRestart(inst);
      } else {
        inst.backoff.nextDelayMs();
      }
    });

    try {
      await this.request(inst, "runtime/initialize", {
        protocolVersion: PLUGIN_RUNTIME_PROTOCOL_VERSION,
        plugin: {
          name: inst.contribution.plugin,
          version: inst.contribution.version,
        },
        permissions: [...inst.permissions],
        // Declared config is delivered only to a plugin that asked to read it; otherwise the
        // `config:read` permission would be meaningless.
        ...(inst.permissions.has("config:read") ? { config: inst.config } : {}),
      });
      if (inst.child === child && !inst.closing && !overflowed) {
        this.markReady(inst);
      }
    } catch (err) {
      inst.state = "error";
      inst.error = redactSecrets(errorMessage(err));
      inst.keepError = true;
      await this.stopInstance(inst, true);
      inst.keepError = false;
      // A startup that failed — a timeout or a refusal — follows the same restart policy as a
      // crash after startup; the backoff bounds how often it may happen.
      inst.closing = false;
      this.scheduleRestart(inst);
    }
  }

  private async stopInstance(inst: RuntimeInstance, keepError = false): Promise<void> {
    this.clearRestartTimer(inst);
    inst.closing = true;
    inst.keepError = keepError;
    const child = inst.child;
    if (!child) {
      if (!keepError) inst.state = "stopped";
      this.unregisterPluginTools(inst.contribution.plugin);
      return;
    }

    // Attempt a cooperative shutdown before signaling the process.
    try {
      if (inst.state === "ready") {
        await Promise.race([
          this.request(inst, "runtime/shutdown", {}, Math.min(inst.timeoutMs, 500)),
          new Promise<void>((resolve) => setTimeout(resolve, 500)),
        ]);
      }
    } catch {
      // Fall through to signal termination.
    }

    this.rejectAllPending(inst, "Plugin runtime shutting down.");
    this.unregisterPluginTools(inst.contribution.plugin);

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        killProcessTree(child, "SIGKILL");
      }, SHUTDOWN_GRACE_MS);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      killProcessTree(child, "SIGTERM");
    });

    inst.child = undefined;
    if (!keepError) inst.state = "stopped";
  }

  private sendRaw(inst: RuntimeInstance, message: Record<string, unknown>): void {
    const child = inst.child;
    if (!child || child.stdin.destroyed) return;
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private notify(inst: RuntimeInstance, method: string, params: Record<string, unknown>): void {
    this.sendRaw(inst, { jsonrpc: "2.0", method, params });
  }

  private request(
    inst: RuntimeInstance,
    method: string,
    params: Record<string, unknown>,
    timeoutOverrideMs?: number,
  ): Promise<unknown> {
    if (!inst.child || inst.child.stdin.destroyed) {
      return Promise.reject(new Error(`Plugin runtime "${inst.contribution.plugin}" is not running.`));
    }
    const id = inst.nextId++;
    const timeoutMs = timeoutOverrideMs ?? inst.timeoutMs;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        inst.pending.delete(id);
        reject(new Error(`Plugin runtime "${inst.contribution.plugin}" request "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      inst.pending.set(id, { resolve, reject, timer });
      this.sendRaw(inst, { jsonrpc: "2.0", id, method, params });
    });
  }

  private handleMessage(inst: RuntimeInstance, raw: unknown): void {
    if (!isRecord(raw) || raw.jsonrpc !== "2.0") return;

    // Response to a host-initiated request.
    if (typeof raw.method !== "string" && typeof raw.id === "number") {
      const pending = inst.pending.get(raw.id);
      if (!pending) return;
      inst.pending.delete(raw.id);
      clearTimeout(pending.timer);
      if (isRecord(raw.error)) {
        const msg = typeof raw.error.message === "string" ? raw.error.message : "Plugin RPC error";
        pending.reject(new Error(redactSecrets(msg)));
      } else {
        pending.resolve(raw.result);
      }
      return;
    }

    // Plugin-initiated request or notification.
    if (typeof raw.method === "string") {
      const hasId = Object.prototype.hasOwnProperty.call(raw, "id") && raw.id !== null;
      const params = isRecord(raw.params) ? raw.params : {};
      try {
        const result = this.handleHostCall(inst, raw.method, params);
        if (hasId) this.sendRaw(inst, { jsonrpc: "2.0", id: raw.id, result });
      } catch (err) {
        if (hasId) {
          this.sendRaw(inst, {
            jsonrpc: "2.0",
            id: raw.id,
            error: { code: -32000, message: errorMessage(err) },
          });
        }
      }
    }
  }

  private handleHostCall(inst: RuntimeInstance, method: string, params: Record<string, unknown>): unknown {
    const plugin = inst.contribution.plugin;
    switch (method) {
      case "host/log": {
        const level = typeof params.level === "string" && ALLOWED_LOG_LEVELS.has(params.level)
          ? (params.level as PluginRuntimeLogEntry["level"])
          : "info";
        const message = typeof params.message === "string" ? params.message : JSON.stringify(params.message ?? "");
        this.pushLog(plugin, level, message);
        return { ok: true };
      }
      case "host/config.get": {
        if (!inst.permissions.has("config:read")) {
          throw new Error('Permission "config:read" is required for host/config.get.');
        }
        const key = typeof params.key === "string" ? params.key : "";
        if (!Object.prototype.hasOwnProperty.call(inst.config, key)) return { value: null };
        return { value: inst.config[key] };
      }
      case "host/tools.register": {
        if (!inst.permissions.has("tools:register")) {
          throw new Error('Permission "tools:register" is required for host/tools.register.');
        }
        const name = typeof params.name === "string" ? params.name.trim() : "";
        if (!TOOL_NAME_RE.test(name)) {
          throw new Error(`Invalid runtime tool name: ${JSON.stringify(name)}`);
        }
        if (inst.tools.size >= MAX_TOOLS_PER_PLUGIN) {
          throw new Error(`Plugin "${plugin}" exceeded the limit of ${MAX_TOOLS_PER_PLUGIN} runtime tools.`);
        }
        const description = typeof params.description === "string"
          ? redactSecretsWithCount(params.description.trim()).text.slice(0, MAX_TOOL_DESC_CHARS)
          : "";
        if (!description) {
          throw new Error(`Runtime tool "${name}" requires a non-empty description.`);
        }
        const inputSchema = isRecord(params.inputSchema)
          ? params.inputSchema
          : { type: "object", properties: {} };
        // A schema is repeated in every model request: an unbounded one would cost the host and
        // the provider on every turn, so it is refused rather than accepted and truncated.
        if (!schemaWithinLimits(inputSchema)) {
          throw new Error(`Runtime tool "${name}" inputSchema exceeds ${MAX_INPUT_SCHEMA_BYTES} bytes or depth ${MAX_SCHEMA_DEPTH}.`);
        }
        const risk: PluginRuntimeToolRisk = params.risk === "read" || params.risk === "exec"
          ? params.risk
          : "write";
        const qualified = qualifyRuntimeToolName(plugin, name);
        // Two plugins whose sanitized names coincide must not silently take over each other's
        // tools: the later registration is refused and keeps the first owner.
        const existing = this.toolIndex.get(qualified);
        if (existing !== undefined && existing.plugin !== plugin) {
          throw new Error(`Runtime tool name "${qualified}" is already registered by plugin "${existing.plugin}".`);
        }
        const tool: PluginRuntimeTool = { qualified, plugin, name, description, inputSchema, risk };
        inst.tools.set(qualified, tool);
        this.toolIndex.set(qualified, { plugin, tool });
        return { qualified };
      }
      default:
        throw new Error(`Unknown host method: ${method}`);
    }
  }
}
