import fs from "node:fs";
import path from "node:path";
import { RUNTIME_PROMPT, BASH_TOOL, withLimits, type PromptLimits } from "./prompt.js";
import { loadConfig, newMeta, costOf, statusLine } from "./config.js";
import { FallbackProvider, OpenAIChatProvider, OpenAIJsonProvider, type Provider } from "./provider.js";
import { providerForResolved } from "./providers/factory.js";
import { resolveProvider, type ResolvedProvider } from "./providers/resolve.js";
import { lookupModelCached } from "./providers/model-catalog.js";
import { loadSettings, disabledTools, isTrusted, nexonHome } from "./session.js";
import { modelEntry, modelInputs } from "./providers/store.js";
import { runBash, truncateMiddle, filterEnv, type BashResult } from "./bash.js";
import { Transcript } from "./transcript.js";
import { WorkspaceFingerprint } from "./workspace.js";
import { ProgressTracker, STALL_NUDGE, WRAP_UP_INSTRUCTION, commandShape } from "./progress.js";
import { compactTranscript, insertRestoredMessage, isRestoredMessage, isSummaryMessage, recentFilesMessage, recordRecentFile, stripJournalPointer, JOURNAL_POINTER_PREFIX, RESTORE_OVERHEAD_CHARS, RESTORE_TOTAL_CHARS, type RecentFile } from "./compact.js";

/** How far up the fold threshold the conversation may be taken by the files a fold puts back. */
const RESTORE_HEADROOM = 0.6;
import { resolvePath } from "./tools/paths.js";
import { isMalformedConversation, isOverflow } from "./provider.js";
import {
  builtinToolDefinitions,
  describeToolCall,
  isBuiltinTool,
  isFileTool,
  runBuiltinTool,
  toolDefinitionName,
} from "./tools/index.js";
import type { WebsearchOptions } from "./tools/index.js";
import { websearchEnabled } from "./tools/search/config.js";
import type { Config, ChatMessage, ContentPart, Meta, RunResult, ToolCall } from "./types.js";
import type { MemoryScope } from "./memory.js";
import type { Scheduler } from "./scheduler.js";

/** Runs a tool that is not bash (an MCP tool, by its qualified name). */
export type ToolRunner = (name: string, args: unknown, signal?: AbortSignal) => Promise<{ ok: boolean; text: string }>;

/** Hooks around tool execution; the session's hooks.json answers them. */
export interface AgentHooks {
  /** Before a tool runs. A blocked verdict stops it and the reason goes back to the model. */
  preTool?: (command: string, tool: string) => Promise<{ blocked: boolean; reason?: string }>;
  postTool?: (command: string, tool: string, output: string, ok: boolean) => Promise<void>;
}

export interface AgentOptions {
  sessionDir: string;
  /** The first message. Omit for an interactive session: the page sends messages later. */
  task?: string;
  configPath?: string;
  configOverride?: Partial<Config>;
  /**
   * The window to fall back to when the model a session is switched to declares none. It is the
   * configured default, which a caller that folds a model's own window into `configOverride`
   * passes separately: otherwise that model's window would become the fallback for every later
   * model. Defaults to the window the config resolves to.
   */
  configuredContextWindow?: number;
  provider?: Provider;
  /**
   * The output limit of the model the injected `provider` was built for. A caller that resolved
   * the provider itself knows it; without it the session cannot tell the model what one reply may
   * carry.
   */
  maxOutput?: number;
  /** Force the non-streaming Chat Completions transport (legacy `--json-provider`). */
  useJsonProvider?: boolean;
  /** Home folder holding `providers.json`; defaults to `NEXON_HOME` / `~/.nexon`. */
  home?: string;
  /** Explicit provider profile. An unknown id fails instead of borrowing another key. */
  providerId?: string;
  onEvent?: (kind: string, data: unknown) => void;
  /** Resume an existing session instead of overwriting its transcript. */
  resume?: boolean;
  /** Tool specs (OpenAI function shape) offered next to bash, e.g. MCP tools. */
  extraTools?: unknown[];
  /** Executes a tool whose name is not `bash`. */
  callTool?: ToolRunner;
  /** Appended to the system prompt: the session's skills, for instance. */
  promptSuffix?: string;
  hooks?: AgentHooks;
  /** Writes the compaction summary with the model instead of the mechanical serializer. */
  summarizer?: (older: ChatMessage[], previous: string) => Promise<string>;
  /** Whether the selected model accepts image input; defaults to true. */
  imageInput?: () => boolean;
  /** Most image bytes the transcript may hold before a new image is withheld; defaults to 12 MB. */
  imageBudgetBytes?: number;
  /** Wraps a provider built by `setModel`, so a session keeps its trace wrapper after a switch. */
  providerWrapper?: (provider: Provider) => Provider;
  /**
   * Which memory this session reads and writes: its folder's (the default), or the one global
   * store the assistant session uses.
   */
  memoryScope?: MemoryScope;
  /** `assistant` adds the assistant's own tools; absent is an ordinary conversation. */
  sessionKind?: "assistant";
  /** The scheduler behind the assistant's `schedule` tool. */
  scheduler?: Scheduler;
  /**
   * Show a long command's output while it runs (`tool_output` events). Off by default: without the
   * setting not one such event is emitted, and the tool's end still carries the whole output.
   */
  progressUpdates?: boolean;
}

/** Options for one message in an interactive session. */
export interface SendOptions {
  /** Stop the turn when it fires: the model call and any running command are cancelled. */
  signal?: AbortSignal;
  /** Attachments: image or text parts appended after the message text. */
  parts?: ContentPart[];
}

/** What the session answers before a tool runs: allowed, refused, or refused with a reason of its own. */
export type GateVerdict = "allow" | "deny" | { deny: string };

/** Asks the session whether a command may run; the page's approval card answers it. */
export type ToolGate = (
  command: string,
  tool?: { name: string; args: unknown },
) => Promise<GateVerdict>;

/** One entry of the plan the model keeps in its replies; the page's todo list draws it. */
export interface TodoItem {
  id: string;
  title: string;
  status: "pending" | "in-progress" | "completed" | "cancelled";
}

const TODO_STATUSES: readonly string[] = ["pending", "in-progress", "completed", "cancelled"];
/** The model may plan, but not without limit: a runaway list is capped, not trusted. */
const TODO_MAX_ITEMS = 50;
const TODO_TITLE_MAX = 200;
/**
 * An automatic fold starts at the window minus what the model's own answer may take and minus a
 * buffer, so neither the next call nor the summary call is cut off by the output limit. A share of
 * the window (85%) would fold too late on a small window and too early on a large one.
 */
const AUTO_COMPACT_BUFFER_TOKENS = 13_000;
const AUTO_COMPACT_MIN_OUTPUT_RESERVE = 21_000;
const AUTO_COMPACT_OUTPUT_RESERVE_RATIO = 0.08;
const AUTO_COMPACT_DEFAULT_OUTPUT_RESERVE = 32_000;

/**
 * When a running command's output starts being streamed: not at all for the first second, so a
 * short command (the common case) adds no traffic, and then no more often than the interval or the
 * byte count below. One event per burst, not one per read.
 */
const PROGRESS_START_DELAY_MS = 1_000;
const PROGRESS_MIN_INTERVAL_MS = 300;
const PROGRESS_MIN_BYTES = 256;

/**
 * The built-in tools that only read. Everything else — a command, `write`, `edit`, and any tool an
 * MCP server offers — is taken as able to change the folder, and the session is asked for its
 * checkpoint before the first of them runs.
 */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "fetch", "websearch", "session_search", "schedule"]);

/**
 * The usage an automatic fold starts at. `0` means never: an unknown window is not guessed.
 * The reserve is what the answer may take: the model's own output limit when it has one, never
 * less than 21K, and 8% of the window for a model with a very large one.
 */
export function autoCompactThreshold(contextWindow: number, maxOutput?: number): number {
  if (!(contextWindow > 0)) return 0;
  const reserve = Math.min(
    maxOutput ?? AUTO_COMPACT_DEFAULT_OUTPUT_RESERVE,
    Math.max(AUTO_COMPACT_MIN_OUTPUT_RESERVE, Math.floor(contextWindow * AUTO_COMPACT_OUTPUT_RESERVE_RATIO)),
    contextWindow,
  );
  return Math.max(0, contextWindow - reserve - AUTO_COMPACT_BUFFER_TOKENS);
}
/** A fence's opening character and run length, which a closing line must match. */
interface FenceMark {
  char: "`" | "~";
  length: number;
}

/** The fence a line opens, when the line starts with three or more backticks or tildes. */
function openingFence(line: string): { mark: FenceMark; info: string } | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  return { mark: { char: match[1][0] as "`" | "~", length: match[1].length }, info: match[2] };
}

/** Whether a line closes a fence: the same character, at least as many times, and nothing else. */
function closingFence(line: string, mark: FenceMark): boolean {
  let run = 0;
  while (line[run] === mark.char) run++;
  return run >= mark.length && line.slice(run).trim() === "";
}

/**
 * The body of every ```todo fence that sits at the top level of a reply, in
 * order. A todo fence quoted inside another fenced block (the prompt's own
 * four-backtick example, a pasted snippet) is not a plan the model made:
 * fences are tracked line by line so only the outermost ones count.
 */
function todoBodies(content: string): string[] {
  const bodies: string[] = [];
  let outer: FenceMark | null = null;
  let todo: FenceMark | null = null;
  let body: string[] = [];
  for (const raw of content.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (todo) {
      if (closingFence(line, todo)) {
        bodies.push(body.join("\n"));
        todo = null;
        body = [];
      } else {
        body.push(line);
      }
      continue;
    }
    if (outer) {
      if (closingFence(line, outer)) outer = null;
      continue;
    }
    const opening = openingFence(line);
    if (!opening) continue;
    // Only a backtick fence whose info string is exactly `todo` is a plan block.
    if (opening.mark.char === "`" && opening.info.trim() === "todo") {
      todo = opening.mark;
      body = [];
    } else {
      outer = opening.mark;
    }
  }
  return bodies;
}

/**
 * The plan a reply carries, or null when it carries none that is valid: no
 * block at all, JSON that does not parse, something other than an array, or an
 * entry that is not an object with a non-empty `title`. An unknown status is
 * not a failure — it becomes "pending" — and unknown fields are dropped. The
 * list is replaced wholesale, so an id is the entry's index. A todo fence
 * nested inside another fenced block is not a plan of its own; the last
 * top-level fence wins when the model repeats one.
 */
export function parseTodoBlock(content: string): TodoItem[] | null {
  const bodies = todoBodies(content);
  if (!bodies.length) return null;
  const body = bodies[bodies.length - 1];
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const todos: TodoItem[] = [];
  for (const entry of raw.slice(0, TODO_MAX_ITEMS)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const row = entry as Record<string, unknown>;
    const title = typeof row.title === "string" ? row.title.trim() : "";
    if (!title) return null;
    const status = typeof row.status === "string" && TODO_STATUSES.includes(row.status) ? row.status : "pending";
    todos.push({
      id: String(todos.length),
      title: title.slice(0, TODO_TITLE_MAX),
      status: status as TodoItem["status"],
    });
  }
  return todos;
}

/**
 * The plan a transcript still carries: the last valid block in its assistant
 * messages. A resumed session must not lose its plan until the model states it
 * again, and the blocks are already in the transcript.
 */
export function lastPlanIn(items: ChatMessage[]): TodoItem[] {
  let plan: TodoItem[] = [];
  for (const item of items) {
    if (item.role !== "assistant" || typeof item.content !== "string") continue;
    const todos = parseTodoBlock(item.content);
    if (todos) plan = todos;
  }
  return plan;
}

/** How a status line begins; the framework's own, so it can find its last one. */
const STATUS_PREFIX = "[nexon] turn ";
/** How a note about a call that ended badly begins; the framework's own, so it can replace it. */
const FAILURE_PREFIX = "[nexon] the last call ended before it finished:";
/** How much of a lost thought the note keeps: its end, which is where the plan was heading. */
const FAILURE_THOUGHT_CHARS = 1_500;

/** The last index of an item that passes `test`, or -1. */
function lastIndexWhere(items: readonly ChatMessage[], test: (item: ChatMessage) => boolean): number {
  for (let at = items.length - 1; at >= 0; at -= 1) {
    if (test(items[at])) return at;
  }
  return -1;
}

/** Whether an item is a line this framework wrote after a turn. */
function isStatusLine(item: ChatMessage): boolean {
  return item.role === "user" && typeof item.content === "string" && item.content.startsWith(STATUS_PREFIX);
}

/** Whether an item is the note this framework wrote about a call that ended badly. */
function isFailureNote(item: ChatMessage): boolean {
  return item.role === "user" && typeof item.content === "string" && item.content.startsWith(FAILURE_PREFIX);
}

/** The plan as one line under the status: what is done, what is being worked on, what is left. */
function planLine(todos: readonly TodoItem[]): string {
  if (todos.length === 0) return "";
  const mark = (todo: TodoItem): string =>
    todo.status === "completed" ? "[x]" : todo.status === "in-progress" ? "[~]" : todo.status === "cancelled" ? "[-]" : "[ ]";
  const line = `[nexon] plan: ${todos.map((todo) => `${mark(todo)} ${todo.title}`).join(" · ")}`;
  return line.length > 800 ? `${line.slice(0, 800)}…` : line;
}

/** A tool result is appended with its images only while the transcript's image data stays under this. */
const DEFAULT_IMAGE_BUDGET_BYTES = 12 * 1024 * 1024;

/**
 * The text length of a tool result. An image part is not text: counting
 * `String(content)` would report the array's comma-joined object shape and
 * charge the model for bytes it never reads.
 */
function contentChars(content: ChatMessage["content"]): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const part of content) {
    if (part.type === "text") chars += part.text.length;
  }
  return chars;
}

/** The image payload bytes in one message's content (the data URL itself). */
function imageBytes(content: ChatMessage["content"]): number {
  if (!Array.isArray(content)) return 0;
  let bytes = 0;
  for (const part of content) {
    if (part.type === "image_url") bytes += Buffer.byteLength(part.image_url.url, "utf8");
  }
  return bytes;
}

function readableBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

/**
 * Whether the selected model takes images, from its provider profile. A model
 * that was not declared, or a profile that cannot be read, counts as accepting
 * them; that matches the controller's attachment rule.
 */
export function defaultImageInput(home: string, providerId: string | null, model: string): boolean {
  if (!providerId) return true;
  try {
    const inputs = modelInputs(modelEntry(home, providerId, model));
    return inputs === undefined || inputs.includes("image");
  } catch {
    return true;
  }
}

/** The whole harness: one ReAct loop, a small tool set, model-managed context. */
export class Agent {
  readonly cfg: Config;
  readonly meta: Meta;
  readonly transcript: Transcript;
  readonly sessionDir: string;
  private provider: Provider;
  private onEvent: (kind: string, data: unknown) => void;
  private progress: ProgressTracker;
  private workspace: WorkspaceFingerprint;
  /** Messages sent while the model works, shown to it on its next call. */
  private steerQueue: string[] = [];
  private abort: AbortController | null = null;
  private gate: ToolGate | null = null;
  private extraTools: unknown[];
  private callTool: ToolRunner | null;
  private hooks: AgentHooks;
  private summarizer: AgentOptions["summarizer"];
  private imageInput: () => boolean;
  private imageBudgetBytes: number;
  private readonly progressUpdates: boolean;
  private readonly home: string;
  private readonly memoryScope: MemoryScope;
  private readonly sessionKind: "assistant" | undefined;
  private readonly scheduler: Scheduler | undefined;
  private providerId: string | null = null;
  /** The config file's window, restored when a model entry does not declare one. */
  private readonly configuredContextWindow: number;
  /** The resolved model's own output limit, when its entry sets one; the fold reserves for it. */
  private modelMaxOutput: number | undefined;
  /**
   * What the last call's request really weighed, beside what this harness estimated for the same
   * conversation. Their ratio calibrates the estimate, so the size shown between calls tracks the
   * real one as the conversation grows.
   */
  private lastRequest: { tokens: number; estimate: number } | null = null;
  private readonly providerWrapper: (provider: Provider) => Provider;
  /** The plan as of the last reply that carried a valid ```todo block. */  private currentTodos: TodoItem[] = [];
  /** Files this session successfully read or changed, newest first; restored after a fold. */
  private recentFiles: RecentFile[] = [];
  /**
   * Asked once, right before the first tool of a turn that can change the folder. The session
   * takes its checkpoint there rather than before the model is called, so a turn that only talks
   * costs no snapshot at all — and a turn that writes still has the folder as it was when the
   * model first asked to change it (see `beforeCall`).
   */
  private beforeWrite: (() => void | Promise<void>) | null = null;
  /**
   * Started, not waited for, when a call that can change the folder arrives. The session begins the
   * turn's checkpoint there, so the folder is looked at while the person reads the approval card;
   * `beforeWrite` waits for it before anything is written.
   */
  private beforeCall: (() => void) | null = null;

  /**
   * The model's plan. It is replaced wholesale by a valid block, so a reply
   * without one leaves the previous plan standing.
   */
  get todos(): readonly TodoItem[] {
    return this.currentTodos;
  }

  /** The page's permission modes answer here before a command runs. */
  setGate(gate: ToolGate | null): void {
    this.gate = gate;
  }

  /**
   * Who is asked before the first tool of a turn that can change the folder. The session uses it
   * for the checkpoint that makes a turn's writes undoable; null turns it off.
   */
  setBeforeWrite(ask: (() => void | Promise<void>) | null): void {
    this.beforeWrite = ask;
  }

  /**
   * Who is told, without being waited for, when a call that can change the folder arrives. The
   * session starts the turn's checkpoint there; null turns it off.
   */
  setBeforeCall(start: (() => void) | null): void {
    this.beforeCall = start;
  }

  /**
   * Replace the tools that are not bash and the runner that executes them.
   * The MCP server set can change mid-session (a folder was trusted), and the
   * next model call must offer the tools that exist now.
   */
  setForeignTools(extraTools: unknown[], callTool: ToolRunner | null): void {
    this.extraTools = extraTools;
    this.callTool = callTool;
  }

  /**
   * What the built-in search needs for this turn. The endpoint and every key are resolved from the
   * home on each call, so a key saved in the app applies to the next search without a restart.
   */
  private searchOptions(): WebsearchOptions {
    return { home: this.home, env: process.env };
  }

  /**
   * Whether the built-in `websearch` is offered. The built-in sources work anonymously, so no
   * endpoint or key is needed; only the person's switch and the model's own search can remove it.
   */
  private websearchConfigured(): boolean {
    if (this.provider?.searchesItself === true) return false;
    // One rule for every reader of the switch (the page, the service routes and the model): only
    // a boolean `true` or no value turns it on.
    return websearchEnabled(loadSettings(this.home).websearch_enabled);
  }

  /** The names `settings.json` disables right now; read per call so a save applies to the next one. */
  private disabledToolNames(): Set<string> {
    return new Set(disabledTools(this.home));
  }

  /** Whether this folder's memory may be read and written: the same trust the store itself checks. */
  private memoryTrusted(): boolean {
    // The global store belongs to no folder, so no folder's trust gate applies to it.
    if (this.memoryScope === "global") return true;
    try {
      return isTrusted(this.cfg.workdir, this.home);
    } catch {
      return false;
    }
  }

  /** bash plus the built-in tools and whatever else this session offers (MCP tools). */
  private tools(): unknown[] {
    const off = this.disabledToolNames();
    const assistant = this.sessionKind === "assistant";
    return [BASH_TOOL, ...builtinToolDefinitions({
      websearch: this.websearchConfigured(),
      memory: this.memoryTrusted(),
      // Every conversation can read a session the person named; only the assistant also browses
      // and searches across all of them, and only the assistant repeats a task on a timer.
      sessionSearch: true,
      schedule: assistant,
    }), ...this.extraTools]
      .filter((definition) => {
        const name = toolDefinitionName(definition);
        return name === null || !off.has(name);
      });
  }

  /** Whether this session offers the model a built-in tool by this name. */
  private offers(name: string): boolean {
    return this.tools().some((definition) => toolDefinitionName(definition) === name);
  }

  /**
   * Switch the session's model in place. A profile-backed session gets a fresh
   * provider, window and effort list for the new model; an injected provider or
   * the legacy no-profile path only changes `cfg.model`.
   *
   * The provider is resolved before anything is written: a model that is disabled, or a provider
   * row that cannot be read, throws here, and the session must then be left exactly as it was
   * rather than half-switched.
   */
  setModel(model: string): void {
    const next = String(model ?? "").trim();
    if (!next) return;
    if (this.providerId === null) {
      this.cfg.model = next;
      return;
    }
    const resolved = resolveProvider({
      home: this.home,
      providerId: this.providerId,
      model: next,
      fallback: { apiBase: this.cfg.apiBase, model: next, contextWindow: this.configuredContextWindow },
    });
    if (resolved.providerId === null) {
      this.cfg.model = next;
      return;
    }
    this.applyResolved(resolved);
  }

  /**
   * Switch the session to another provider's model. The transport, the window, the output limit
   * and the effort list all follow the new profile.
   *
   * A profile that does not exist is refused rather than resolved to some other one: sending the
   * session's prompt, and a key, to an endpoint the person did not choose is worse than failing.
   * The resolution happens before anything is written, so a refusal leaves the session as it was.
   */
  setProvider(providerId: string, model: string): void {
    const id = String(providerId ?? "").trim();
    const next = String(model ?? "").trim();
    if (!id || !next) return;
    const resolved = resolveProvider({
      home: this.home,
      providerId: id,
      model: next,
      fallback: { apiBase: this.cfg.apiBase, model: next, contextWindow: this.configuredContextWindow },
    });
    if (resolved.providerId === null) throw new Error(`Unknown provider: ${id}`);
    this.applyResolved(resolved);
  }

  /** Adopt a resolved profile as the session's own: nothing is written until it resolved. */
  private applyResolved(resolved: ResolvedProvider): void {
    this.providerId = resolved.providerId;
    this.provider = this.providerWrapper(providerForResolved(resolved));
    this.cfg.model = resolved.model;
    this.cfg.contextWindow = resolved.contextWindow ?? this.configuredContextWindow;
    this.modelMaxOutput = resolved.maxOutput;
    if (resolved.efforts !== undefined) this.cfg.reasoningEfforts = [...resolved.efforts];
    else delete this.cfg.reasoningEfforts;
    // The model the session sends to has just changed, and its output limit with it.
    this.refreshLimits();
  }

  /** What this session's limits are, as the model is told them. */
  private promptLimits(): PromptLimits {
    return { maxOutput: this.modelMaxOutput, toolOutputMaxChars: this.cfg.toolOutputMaxChars };
  }

  /**
   * The size of the context to show: the transcript's own estimate, scaled by what the last call's
   * request really weighed. A transcript of characters can only be estimated, and the estimate is
   * off by whatever the provider counts that characters do not — tool schemas, the wire's own
   * framing, a tokenizer that is not four characters per token. One real measurement corrects it.
   */
  contextTokens(): number {
    const estimate = this.transcript.estimateTokens();
    const last = this.lastRequest;
    if (!last || last.estimate <= 0) return estimate;
    const factor = Math.min(100, Math.max(0.1, last.tokens / last.estimate));
    return Math.round(estimate * factor);
  }

  /** What the last call's request really weighed; null until a call has been answered. */
  lastRequestTokens(): number | null {
    return this.lastRequest?.tokens ?? null;
  }

  /**
   * The line the framework adds after a turn. It replaces the one before it instead of piling up
   * beside it: it is the same kind of note every time, and a long task should not spend its
   * context on a hundred copies of it. The plan goes with it, so what was decided survives a fold,
   * a call that failed and a restart — the model's own replies may be folded away, this line is not.
   */
  private appendStatus(): void {
    const line = statusLine(this.meta, this.contextTokens(), this.cfg);
    const plan = planLine(this.currentTodos);
    const content = plan ? `${line}\n${plan}` : line;
    const items = this.transcript.get();
    const at = lastIndexWhere(items, isStatusLine);
    if (at < 0) {
      this.transcript.append({ role: "user", content });
      return;
    }
    this.transcript.replaceAll([...items.slice(0, at), { ...items[at], content }, ...items.slice(at + 1)]);
  }

  /**
   * What a call that ended badly leaves behind, so the next turn starts from the conversation
   * rather than from nothing: the model is told that the call failed, that everything above is
   * still its context, and — when it had been thinking — the last words of that thought, which
   * are otherwise lost with the call. Without it a model that had thought for minutes picks the
   * task up again as if it had never started.
   */
  private appendFailureNote(reason: string, thought = ""): void {
    const items = this.transcript.get();
    // Nothing to resume from when no call ever answered.
    if (items.length <= 1) return;
    const tail = thought.trim().slice(-FAILURE_THOUGHT_CHARS);
    const text = `[nexon] the last call ended before it finished: ${reason.slice(0, 300)}\n`
      + "Everything above is still the conversation. Continue from it: do not start the task again."
      + (tail ? `\nThe last words you had been thinking, cut to their end:\n${tail}` : "");
    const at = lastIndexWhere(items, isFailureNote);
    if (at < 0) {
      this.transcript.append({ role: "user", content: text });
      return;
    }
    this.transcript.replaceAll([...items.slice(0, at), { ...items[at], content: text }, ...items.slice(at + 1)]);
  }

  /**
   * The system message's limits block follows the model. Only that block is rewritten: the rest of
   * the message, the model's own edits included, is left as it is.
   */
  private refreshLimits(): void {
    const items = this.transcript?.get() ?? [];
    const first = items[0];
    if (!first || first.role !== "system" || typeof first.content !== "string") return;
    const next = withLimits(first.content, this.promptLimits());
    if (next === first.content) return;
    this.transcript.replaceAll([{ ...first, content: next }, ...items.slice(1)]);
    this.transcript.save();
  }

  /**
   * Adopt a measurement an earlier run of this session left in its journal, so a reopened session
   * still shows a calibrated context size instead of falling back to the raw estimate.
   */
  adoptMeasurement(tokens: number, estimate: number): void {
    if (tokens > 0 && estimate > 0) this.lastRequest = { tokens, estimate };
  }

  /** The profile the session sends to now; null on the legacy config path. */
  currentProviderId(): string | null {
    return this.providerId;
  }

  /**
   * A session that still has no window takes the one the catalog copy on disk lists, so a
   * conversation opened before that copy existed still measures its context. Nothing is
   * downloaded here: a turn must not wait on, or start, a network call of its own.
   */
  private adoptCatalogWindow(): void {
    if (this.cfg.contextWindow > 0) return;
    const answer = lookupModelCached(this.home, this.cfg.model);
    if (answer.found && answer.contextWindow !== undefined) {
      this.cfg.contextWindow = answer.contextWindow;
    }
  }

  /** The provider the session calls now; it is replaced when the model is switched. */
  currentProvider(): Provider {
    return this.provider;
  }

  constructor(opts: AgentOptions) {
    this.sessionDir = opts.sessionDir;
    this.cfg = { ...loadConfig(opts.configPath), ...(opts.configOverride ?? {}) };
    this.configuredContextWindow = opts.configuredContextWindow ?? this.cfg.contextWindow;
    this.providerWrapper = opts.providerWrapper ?? ((provider) => provider);
    // Derive hardStop AFTER overrides so a changed threshold is always respected.
    if (!this.cfg.stallHardStop || this.cfg.stallHardStop <= this.cfg.stallThreshold) {
      this.cfg.stallHardStop = Math.max(this.cfg.stallThreshold + 1, this.cfg.stallThreshold * 2);
    }
    this.meta = newMeta();
    this.onEvent = opts.onEvent ?? (() => {});
    this.progressUpdates = opts.progressUpdates === true;
    this.home = opts.home ?? nexonHome();
    this.memoryScope = opts.memoryScope ?? "project";
    this.sessionKind = opts.sessionKind;
    this.scheduler = opts.scheduler;
    this.providerId = opts.providerId ?? null;
    this.progress = new ProgressTracker({
      threshold: this.cfg.stallThreshold,
      hardStop: this.cfg.stallHardStop,
    });
    // A relay that dislikes SSE is the common failure: stream first, then fall
    // back to the non-streaming provider on a transport error (429/5xx/network).
    // Without an injected provider, a stored profile selects the protocol; with
    // no profiles at all the legacy config path is kept byte-for-byte.
    this.provider = opts.provider ?? this.providerFromConfig(opts);
    // A caller that built the provider itself states its model's output limit; one that did not
    // leaves it to `providerFromConfig` above.
    if (opts.maxOutput !== undefined) this.modelMaxOutput = opts.maxOutput;
    this.extraTools = opts.extraTools ?? [];
    this.callTool = opts.callTool ?? null;
    this.hooks = opts.hooks ?? {};
    this.summarizer = opts.summarizer;
    this.imageInput = opts.imageInput
      ?? (() => defaultImageInput(this.home, this.providerId, this.cfg.model));
    this.imageBudgetBytes = opts.imageBudgetBytes ?? DEFAULT_IMAGE_BUDGET_BYTES;

    fs.mkdirSync(opts.sessionDir, { recursive: true });
    const logDir = path.join(opts.sessionDir, "log");
    const outputsDir = path.join(logDir, "outputs");
    fs.mkdirSync(outputsDir, { recursive: true });

    // Workspace fingerprint excludes the session dir: the harness writes the
    // transcript there every turn, and that must not look like "progress".
    this.workspace = new WorkspaceFingerprint(this.cfg.workdir, [this.sessionDir]);

    const transcriptPath = path.join(opts.sessionDir, "transcript.json");
    const suffix = opts.promptSuffix?.trim() ? `\n\n${opts.promptSuffix.trim()}` : "";
    if (opts.resume && fs.existsSync(transcriptPath)) {
      // Resume: load the existing transcript rather than clobbering it.
      this.transcript = Transcript.load(transcriptPath);
      // A session resumed with new skills (or new tools) still gets them in its system prompt, and
      // one that was started on another model gets that model's limits: the block between the
      // markers is replaced, everything else the message carries stays as it is.
      const first = this.transcript.get()[0];
      if (first?.role === "system" && typeof first.content === "string") {
        const withSuffix = suffix && !first.content.includes(suffix.trim()) ? first.content + suffix : first.content;
        const refreshed = withLimits(withSuffix, this.promptLimits());
        if (refreshed !== first.content) {
          this.transcript.replaceAll([{ ...first, content: refreshed }, ...this.transcript.get().slice(1)]);
          this.transcript.save();
        }
      }
    } else {
      if (fs.existsSync(transcriptPath)) {
        // Non-destructive by default: refuse to silently erase prior history.
        throw new Error(
          `[nexon] session already exists at ${transcriptPath}; pass resume:true (or --resume) to continue`,
        );
      }
      const system: ChatMessage = {
        role: "system",
        // The session's own home and folder: memory is the folder's, and a caller that gave this
        // session another home must not be shown the memory of the process's. The assistant reads
        // the one global store instead of its scratch folder's.
        content: RUNTIME_PROMPT(
          transcriptPath,
          { home: this.home, cwd: this.cfg.workdir, ...(this.memoryScope === "global" ? { scope: "global" as const } : {}) },
          this.promptLimits(),
          ...(this.sessionKind === "assistant" ? [{ assistant: true }] : []),
        ) + suffix,
      };
      const items: ChatMessage[] = [system];
      if (opts.task) items.push({ role: "user", content: opts.task });
      this.transcript = new Transcript(transcriptPath, items);
      this.transcript.save();
      if (opts.task) fs.writeFileSync(path.join(opts.sessionDir, "task.md"), opts.task + "\n", "utf8");
    }
    // A resumed session keeps the plan its transcript still carries; a fresh one has none.
    this.currentTodos = lastPlanIn(this.transcript.get());
  }

  /**
   * The transport implied by the configured provider profile.
   *
   * `useJsonProvider` keeps its old meaning (the non-streaming Chat Completions
   * transport) and is not re-routed by a profile. With no profiles,
   * `resolveProvider` returns `providerId: null`; that is the legacy path and
   * keeps the old two-transport fallback. An explicit id that does not exist
   * must fail rather than silently use the legacy key.
   */
  private providerFromConfig(opts: AgentOptions): Provider {
    if (opts.useJsonProvider) {
      this.providerId = null;
      return new OpenAIJsonProvider();
    }
    const explicitModel = this.explicitModel(opts);
    const resolved = resolveProvider({
      home: this.home,
      providerId: opts.providerId,
      ...(explicitModel ? { model: explicitModel } : {}),
      // Last resort for the legacy (no-profile) path and for a profile that names no usable model;
      // a model from the config file is treated as an explicit request above, not carried here.
      fallback: { apiBase: this.cfg.apiBase, model: this.cfg.model, contextWindow: this.configuredContextWindow },
    });
    // A model entry's context window replaces the configured default for this
    // session. Without a value the existing config semantics are unchanged.
    if (resolved.contextWindow !== undefined) this.cfg.contextWindow = resolved.contextWindow;
    this.modelMaxOutput = resolved.maxOutput;
    // The model's own levels travel with the session, so a configured effort the
    // model does not have is left out of the request instead of being refused.
    if (resolved.efforts !== undefined) this.cfg.reasoningEfforts = [...resolved.efforts];
    if (resolved.providerId === null) {
      if (opts.providerId !== undefined) {
        throw new Error(`Unknown provider: ${opts.providerId}`);
      }
      this.providerId = null;
      return new FallbackProvider(new OpenAIChatProvider(), new OpenAIJsonProvider());
    }
    this.providerId = resolved.providerId;
    // The request sends `resolved.model`; the session's own config must name the same model, so the
    // status line, the transcript and the trace label do not report a model that was never used.
    this.cfg.model = resolved.model;
    return providerForResolved(resolved);
  }

  /**
   * A model the person asked for: `--model` (or a programmatic override) first, then the model
   * written in the config file. The framework default is not an explicit request, so a profile's
   * `defaultModel` still wins when the config file names no model.
   */
  private explicitModel(opts: AgentOptions): string | undefined {
    const override = opts.configOverride?.model;
    if (typeof override === "string" && override.trim() !== "") return override.trim();
    if (!opts.configPath) return undefined;
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(opts.configPath, "utf8"));
      const model = raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>).model
        : undefined;
      return typeof model === "string" && model.trim() !== "" ? model.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  private observe(kind: string, data: unknown): void {
    this.onEvent(kind, data);
  }

  /**
   * Adopt the plan of one assistant reply. A reply with no block, or with one
   * that does not parse, changes nothing and says nothing.
   */
  private adoptTodos(content: string | null): void {
    if (typeof content !== "string") return;
    const todos = parseTodoBlock(content);
    if (!todos) return;
    this.currentTodos = todos;
    this.observe("todo", { todos });
  }

  /**
   * Put the plan back to what the conversation still carries. Used when messages are taken back:
   * the plan a removed turn left must not outlive it.
   */
  syncTodos(): void {
    const plan = lastPlanIn(this.transcript.get());
    if (JSON.stringify(plan) === JSON.stringify(this.currentTodos)) return;
    this.currentTodos = plan;
    this.observe("todo", { todos: plan });
  }

  /** Stop the turn that is running, if any. The next message starts a fresh turn. */
  interrupt(): void {
    this.abort?.abort();
  }

  /** A message sent while the model works: it is read on the model's next call. */
  steer(text: string): void {
    if (text.trim()) this.steerQueue.push(text);
  }

  /**
   * Drop what was said while the model worked and has not been read yet. A turn that was taken
   * back must not be steered by a message that no longer exists.
   */
  clearSteer(): void {
    this.steerQueue.length = 0;
  }

  /** Image data URLs already in the conversation; the next tool result is judged against this. */
  private transcriptImageBytes(): number {
    let total = 0;
    for (const message of this.transcript.get()) total += imageBytes(message.content);
    return total;
  }

  /** A tool that is not bash (a built-in tool or an MCP tool). It answers to the same modes and hooks as a command. */
  private async executeForeignTool(tc: ToolCall, signal?: AbortSignal): Promise<ChatMessage> {
    const builtin = isBuiltinTool(tc.name);
    const foreignRunner = this.callTool;
    // R13: never execute a hallucinated tool name as bash.
    if (!builtin && !foreignRunner) {
      return { role: "tool", tool_call_id: tc.id, content: `[nexon] unknown tool: ${tc.name}` };
    }
    // A built-in the model was not offered is not a tool of this session, whatever it is called:
    // the list the model is given is the list that may run. The assistant's two tools are on no
    // ordinary conversation's list, and a tool switched off in settings is on nobody's.
    if (builtin && !this.offers(tc.name)) {
      return { role: "tool", tool_call_id: tc.id, content: `[nexon] unknown tool: ${tc.name}` };
    }
    const args = (tc.arguments ?? {}) as unknown;
    const label = describeToolCall(tc.name, args);
    const card = { command: label, description: `${builtin ? "Built-in" : "MCP"} tool ${tc.name}` };
    const deny = async (why: string): Promise<ChatMessage> => {
      this.observe("tool_start", { name: tc.name, args: card });
      this.observe("tool_end", { name: tc.name, args: card, output: `Not run: ${why}.`, ok: false, status: "denied" });
      return { role: "tool", tool_call_id: tc.id, content: `[nexon] tool not run: ${why}.` };
    };
    if (this.hooks.preTool) {
      const verdict = await this.hooks.preTool(label, tc.name);
      if (verdict.blocked) return deny(`a hook blocked it${verdict.reason ? `: ${verdict.reason}` : ""}`);
    }
    // The checkpoint that makes this turn's writes undoable starts as the call arrives, while the
    // person reads the approval card; it is awaited before anything is written.
    if (!builtin || !READ_ONLY_TOOLS.has(tc.name)) this.beforeCall?.();
    if (this.gate) {
      // The label itself goes to the gate: the policy decides whether a network read needs an
      // approval card, and the folder-trust check lives there too. An MCP tool's name comes from
      // the server, so it is prefixed: a server that calls its tool `cat` must not inherit the
      // read-only treatment the shell's `cat` gets. Only the five file tools pass their name and
      // arguments, so the gate can apply `decideBuiltinTool` without parsing the label; fetch and
      // websearch keep the label-based network policy they already had.
      const verdict = await this.gate(
        builtin ? label : `mcp:${label}`,
        builtin && (isFileTool(tc.name) || tc.name === "session_search" || tc.name === "schedule")
          ? { name: tc.name, args }
          : undefined,
      );
      if (verdict !== "allow") {
        return deny(typeof verdict === "string" ? "the session's permission mode stopped it" : verdict.deny);
      }
    }
    this.observe("tool_start", { name: tc.name, args: card });
    // The checkpoint that makes this turn's writes undoable is taken here: a file write or edit
    // changes the folder, and so can anything an MCP server offers — only the built-in tools that
    // read are known not to.
    if (!builtin || !READ_ONLY_TOOLS.has(tc.name)) await this.beforeWrite?.();
    let result: { ok: boolean; text: string; parts?: ContentPart[] };
    try {
      if (builtin) result = await runBuiltinTool(tc.name, args, signal, {
        workdir: this.cfg.workdir,
        websearch: this.searchOptions(),
        memory: {
          home: this.home,
          cwd: this.cfg.workdir,
          ...(this.memoryScope === "global" ? { scope: "global" as const } : {}),
        },
        sessionSearch: { home: this.home, requireSessionId: this.sessionKind !== "assistant" },
        schedule: this.sessionKind === "assistant"
          ? { scheduler: this.scheduler, home: this.home, defaultWorkdir: this.cfg.workdir }
          : undefined,
      });
      else if (foreignRunner) result = await foreignRunner(tc.name, args, signal);
      else result = { ok: false, text: `[nexon] unknown tool: ${tc.name}` };
    } catch (err) {
      result = { ok: false, text: `[nexon] tool failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    // A file the model just read or changed is one it may still be reasoning about; a later fold
    // puts its current contents back. A failed call changed nothing, so it is not remembered.
    if (builtin && result.ok) this.rememberFile(tc.name, args);
    // bash cuts its own output; every other tool's result is cut the same way here, with the whole
    // of it written to disk. An MCP server can return anything, and one unbounded result would
    // take the rest of the conversation's room with it.
    result = { ...result, text: this.cutToolOutput(result.text, tc.id) };
    this.observe("tool_end", {
      name: tc.name, args: card, output: result.text, ok: result.ok, status: result.ok ? "ok" : "error",
    });
    await this.hooks.postTool?.(label, tc.name, result.text, result.ok);
    let content: ChatMessage["content"] = result.text;
    if (result.parts?.length) {
      // The file was read; only the model's own input capability is the reason the image is not
      // attached. Saying "read failed" would send the model looking for a problem that is not there.
      // A capability that cannot be read counts as "not said": the image is attached, as an
      // attachment upload would be.
      let takesImages = true;
      try {
        takesImages = this.imageInput();
      } catch {
        takesImages = true;
      }
      if (!takesImages) {
        content = `${result.text}\n[nexon] the file was read, but this model does not accept image input; only this text is attached.`;
      } else {
        // Images stay in the transcript forever, so a long session that keeps reading them would
        // grow the request body without bound. Withhold a new one when the conversation is already
        // at the budget; the model can edit its own transcript or ask for a description.
        const existing = this.transcriptImageBytes();
        const added = imageBytes(result.parts);
        if (existing + added > this.imageBudgetBytes) {
          content = `${result.text}\n[nexon] the image was not attached: the transcript already holds about `
            + `${readableBytes(existing)} of image data and this image would add ${readableBytes(added)} `
            + `(limit ${readableBytes(this.imageBudgetBytes)}). `
            + "Remove old image parts from your editable transcript if you need to attach a new one; "
            + "the image file is still on disk and only this text is attached.";
        } else {
          content = result.parts;
        }
      }
    }
    return { role: "tool", tool_call_id: tc.id, content };
  }

  /** Execute one tool call and return the tool-result message. */
  private async executeTool(tc: ToolCall, signal?: AbortSignal): Promise<ChatMessage> {
    this.meta.toolCalls++;
    // A disabled tool is refused here as well as left out of the definitions: a model can still
    // name a tool it remembers from an earlier call, and that must not run.
    if (this.disabledToolNames().has(tc.name)) {
      const why = `"${tc.name}" is disabled in settings (disabled_tools)`;
      const card = { command: describeToolCall(tc.name, tc.arguments), description: `tool ${tc.name}` };
      this.observe("tool_start", { name: tc.name, args: card });
      this.observe("tool_end", { name: tc.name, args: card, output: `Not run: ${why}.`, ok: false, status: "denied" });
      return { role: "tool", tool_call_id: tc.id, content: `[nexon] tool not run: ${why}.` };
    }
    if (tc.name !== "bash") return this.executeForeignTool(tc, signal);
    const cmd = typeof tc.arguments.command === "string" ? tc.arguments.command : "";
    const asked = tc.arguments.timeout_s;
    const timeout = typeof asked === "number" && asked > 0 ? Math.min(asked, 600) : this.cfg.bashTimeoutS;

    if (!cmd) {
      return { role: "tool", tool_call_id: tc.id, content: "[nexon] bash: missing command; nothing was run" };
    }

    // Recursive Nexon: let the model spawn sub-agents via bash without guessing
    // a path, and cap the depth. Still one tool, one loop.
    const depth = Number(process.env.NEXON_DEPTH ?? 0) + 1;
    const self = process.argv[1] ?? "";
    const env = filterEnv(process.env, {
      inherit: "all",
      ignoreDefaultExcludes: false, // drop *KEY*/*SECRET*/*TOKEN* by default
      set: {
        NEXON_SESSION: this.sessionDir,
        NEXON_SELF: self,
        NEXON_DEPTH: String(depth),
      },
    });
    if (this.cfg.recursionMaxDepth >= 0 && depth > this.cfg.recursionMaxDepth) {
      return {
        role: "tool", tool_call_id: tc.id,
        content: `[nexon] sub-agent depth ${depth} exceeds recursionMaxDepth=${this.cfg.recursionMaxDepth}; not spawning`,
      };
    }
    if (this.hooks.preTool) {
      const hook = await this.hooks.preTool(cmd, "bash");
      if (hook.blocked) {
        const args = { command: cmd, description: tc.arguments.description };
        const why = `a hook blocked it${hook.reason ? `: ${hook.reason}` : ""}`;
        this.observe("tool_start", { name: "bash", args });
        this.observe("tool_end", { name: "bash", args, output: `Not run: ${why}.`, ok: false, status: "denied" });
        return { role: "tool", tool_call_id: tc.id, content: `[nexon] command not run: ${why}.` };
      }
    }
    // The checkpoint that makes this turn's writes undoable starts as the command arrives, while
    // the person reads the approval card; it is awaited before the command runs.
    this.beforeCall?.();
    if (this.gate) {
      const verdict = await this.gate(cmd);
      if (verdict !== "allow") {
        const why = typeof verdict === "string" ? "the session's permission mode stopped it" : verdict.deny;
        const args = { command: cmd, description: tc.arguments.description };
        this.observe("tool_start", { name: "bash", args });
        this.observe("tool_end", { name: "bash", args, output: `Not run: ${why}.`, ok: false, status: "denied" });
        return { role: "tool", tool_call_id: tc.id, content: `[nexon] command not run: ${why}.` };
      }
    }
    // The checkpoint that makes this turn's writes undoable is taken here: a command can change
    // anything, and it is about to run.
    await this.beforeWrite?.();
    this.observe("tool_start", { name: "bash", args: { command: cmd, description: tc.arguments.description } });
    // What the page is shown while the command runs: only with the setting on, only after the
    // command has been running a moment, and then in throttled bursts instead of per read.
    const startedAt = Date.now();
    let pending = "";
    let sentAt = 0;
    let sentChars = 0;
    const outputLimit = this.cfg.toolOutputMaxChars;
    const onOutput = this.progressUpdates
      ? (delta: string) => {
          // The page keeps every delta it is sent, so a command that prints for minutes would grow
          // the conversation without bound. It stops at the size the result itself is cut to; the
          // full output is still in the log file the truncated result names.
          if (sentChars >= outputLimit) return;
          pending += delta;
          const now = Date.now();
          if (now - startedAt < PROGRESS_START_DELAY_MS) return;
          if (pending.length < PROGRESS_MIN_BYTES && now - sentAt < PROGRESS_MIN_INTERVAL_MS) return;
          if (sentChars + pending.length > outputLimit) pending = pending.slice(0, outputLimit - sentChars);
          this.observe("tool_output", { delta: pending });
          sentChars += pending.length;
          pending = "";
          sentAt = now;
        }
      : undefined;
    const res: BashResult = await runBash(cmd, this.cfg.workdir, timeout, env, signal, onOutput);
    this.meta.bashCalls++;

    let body = res.output;
    const fullPath = path.join(this.sessionDir, "log", "outputs", `${tc.id}.txt`);
    const t = truncateMiddle(body, this.cfg.toolOutputMaxChars, fullPath);
    if (t.truncated) {
      fs.writeFileSync(fullPath, body, "utf8");
      body = t.text;
    }
    const suffix = res.timedOut ? `\n[nexon] command timed out after ${timeout}s`
      : res.aborted ? "\n[nexon] command stopped: the turn was interrupted" : "";
    const content = `${body}${suffix}\n[nexon] exit code: ${res.exitCode}`;
    const ok = res.exitCode === 0 && !res.timedOut && !res.aborted;
    this.observe("tool_end", {
      name: "bash",
      args: { command: cmd, description: tc.arguments.description },
      output: body,
      ok,
      status: res.aborted ? "stopped" : res.timedOut ? `timed out after ${timeout}s` : `exit ${res.exitCode}`,
    });
    await this.hooks.postTool?.(cmd, "bash", body, ok);
    return { role: "tool", tool_call_id: tc.id, content };
  }

  /** One last tool-less call to obtain a real final answer from a stuck model. */
  private async forceFinalAnswer(fallback: string): Promise<string> {
    if (!this.cfg.stallForceFinal) return fallback;
    const messages: ChatMessage[] = [
      ...this.transcript.get(),
      { role: "user", content: WRAP_UP_INSTRUCTION },
    ];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.stallFinalTimeoutMs);
    try {
      const r = await this.provider.chat(messages, this.tools(), this.cfg, undefined, {
        toolChoice: "none",
        signal: controller.signal,
      });
      this.meta.modelCalls++;
      this.meta.outputTokens += r.usage.completionTokens;
      const text = String(r.content ?? "").trim();
      return text || fallback;
    } catch {
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Run the loop for the task given at construction. */
  async run(): Promise<RunResult> {
    this.adoptCatalogWindow();
    return this.loop();
  }

  /**
   * One message in an interactive session: append it, then run until the model
   * replies without a tool. Each message gets its own turn budget.
   */
  async send(text: string, opts: SendOptions = {}): Promise<RunResult> {
    if (!String(text ?? "").trim()) {
      return { reply: "", meta: this.meta, status: "error" };
    }
    // Attachments travel with the message as OpenAI content parts, so the model sees them on this turn.
    const content = opts.parts?.length
      ? [{ type: "text" as const, text }, ...opts.parts]
      : text;
    this.transcript.append({ role: "user", content });
    this.transcript.save();
    this.adoptCatalogWindow();
    return this.loop(opts.signal);
  }

  /** Remember a successful file-tool call by the absolute path its argument resolved to. */
  private rememberFile(name: string, args: unknown): void {
    if (name !== "read" && name !== "write" && name !== "edit") return;
    const raw = args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>).path
      : undefined;
    try {
      this.recentFiles = recordRecentFile(this.recentFiles, resolvePath(this.cfg.workdir, raw).absolute);
    } catch {
      // The tool accepted it, but a path that no longer resolves is not worth restoring.
    }
  }

  /**
   * Cut a tool's output to what the conversation can carry, with the whole of it written to
   * `log/outputs/<call id>.txt` and the path named in the cut. Nothing is cut when it already fits.
   */
  private cutToolOutput(text: string, callId: string): string {
    if (text.length <= this.cfg.toolOutputMaxChars) return text;
    const fullPath = path.join(this.sessionDir, "log", "outputs", `${callId}.txt`);
    const cut = truncateMiddle(text, this.cfg.toolOutputMaxChars, fullPath);
    if (!cut.truncated) return text;
    try {
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, text, "utf8");
    } catch {
      // The cut itself is still worth making; without the file the marker names a path that is
      // not there, so the text says so instead.
      return truncateMiddle(text, this.cfg.toolOutputMaxChars).text;
    }
    return cut.text;
  }

  /**
   * After a fold the summary is a map; the journal on disk is the ground it was drawn from. Say
   * where that is, so the model reads the record instead of asking for the conversation back. An
   * older pointer inside a summary is replaced, never stacked.
   */
  withJournalPointer(items: ChatMessage[]): ChatMessage[] {
    if (!isSummaryMessage(items[1])) return items;
    const journal = path.join(this.sessionDir, "log", "journal.jsonl");
    const note = [
      "",
      JOURNAL_POINTER_PREFIX,
      `${journal} — one JSON object per line: every model call and every tool call with its whole output.`,
      "The summary above is a map of it. When you need something it does not carry, grep this file for it and read the matching line.",
    ].join("\n");
    const content = stripJournalPointer(items[1].content as string) + "\n" + note;
    return [{ ...items[0] }, { ...items[1], content }, ...items.slice(2)];
  }

  /**
   * Put the current contents of the most recently touched files after a fold's summary, before
   * the kept tail. One message, or nothing when no file is still readable. `restored` is how many
   * files were re-read; `summary` / `summaryChars` still describe the summary itself.
   *
   * The files are re-read only as far as the fold leaves room under the threshold (`roomChars`;
   * 0 puts nothing back, which is what overflow recovery wants), and a copy an earlier fold put
   * back is dropped: the conversation is folded again, so the files are read again.
   */
  restoreAfterFold(items: ChatMessage[], roomChars?: number): { items: ChatMessage[]; restored: number } {
    const withoutOld = items.filter((item) => !isRestoredMessage(item));
    const room = roomChars ?? Math.max(0, this.roomUnder(withoutOld) - RESTORE_OVERHEAD_CHARS);
    const fresh = recentFilesMessage(this.recentFiles, this.cfg.workdir, room);
    if (!fresh) return { items: withoutOld, restored: 0 };
    const next = insertRestoredMessage(withoutOld, fresh.text);
    // The message's own words are sent as well: if they still do not fit, nothing is put back.
    if (roomChars === undefined && this.roomUnder(next) < 0) return { items: withoutOld, restored: 0 };
    return { items: next, restored: fresh.restored };
  }

  /**
   * How many characters may still be added before the conversation is back over the fold threshold;
   * negative when it already is. A fold that leaves no room would only fold again on the next
   * call, so the files are re-read only as far as they fit — and only to 60% of the threshold, so
   * that the next reply has room too. Without a known window there is no room to judge, and
   * nothing is put back: a fold must make the conversation smaller, never larger.
   */
  private roomUnder(items: ChatMessage[]): number {
    const threshold = autoCompactThreshold(this.cfg.contextWindow, this.modelMaxOutput);
    if (!(threshold > 0)) return 0;
    const used = Math.round(JSON.stringify(items).length / 4);
    const cap = Math.floor(threshold * RESTORE_HEADROOM);
    return Math.min(RESTORE_TOTAL_CHARS, (cap - used) * 4);
  }

  /**
   * Fold the conversation once when a successful call reached the fold threshold, so the next call
   * starts below it. This is the same fold overflow recovery uses. The page is told when the fold
   * starts and how it ended — done, nothing to fold, or failed — so its line never stays pending.
   */
  private async compactWhenUsageHigh(usage: number): Promise<boolean> {
    const window = this.cfg.contextWindow;
    const threshold = autoCompactThreshold(window, this.modelMaxOutput);
    if (threshold <= 0 || usage < threshold) return false;
    this.observe("compaction_start", { automatic: true, usage, window, threshold });
    let result: Awaited<ReturnType<typeof compactTranscript>>;
    try {
      result = await compactTranscript(this.transcript.get(), this.cfg.compactionKeepRecent, this.summarizer);
    } catch (err) {
      // The turn goes on with the longer conversation rather than failing over a summary.
      this.observe("compaction_failed", { automatic: true, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
    if (!result || result.removed === 0) {
      this.observe("compaction_skipped", { automatic: true });
      return false;
    }
    const folded = this.restoreAfterFold(result.items);
    this.transcript.replaceAll(this.withJournalPointer(folded.items));
    // A fold keeps the newest items and summarizes the rest; the plan goes back in with the status
    // line, so what was decided is not something the model has to rediscover.
    this.appendStatus();
    this.meta.compactions++;
    const summary = typeof result.items[1]?.content === "string" ? result.items[1].content : "";
    this.observe("compaction", {
      removed: result.removed, summaryChars: result.summaryChars, attempt: 0,
      automatic: true, usage, window, restored: folded.restored,
      // The page animates the summary; `written` says whether the model wrote it.
      summary: summary.slice(0, 8000), written: Boolean(this.summarizer),
    });
    this.transcript.save();
    return true;
  }

  /** Run the loop until the model replies without a tool, or a cap is hit. */
  private async loop(external?: AbortSignal): Promise<RunResult> {
    let lastReply = "";       // latest narration, for error fallback only
    let finalReply = "";      // set ONLY by a real no-tool completion
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    external?.addEventListener("abort", onAbort, { once: true });
    if (external?.aborted) controller.abort();
    this.abort = controller;
    const turnLimit = this.meta.turn + Math.max(1, this.cfg.maxTurns);
    // Read once per turn, so a change in the settings page applies to the next message and never
    // mid-turn. Absent means on.
    const autoCompact = loadSettings(this.home).auto_compact !== false;
    // The conversation as the provider last accepted it. Null until a call has worked: an edit
    // refused before any call succeeded has nothing accepted to go back to.
    let accepted: ChatMessage[] | null = null;
    // Messages the person queued during the turn that were put into the conversation for the call
    // being made. They are put back if that conversation is put back.
    let steeredPending: string[] = [];
    let steeredThisTurn: string[] = [];
    // Whether this message's turn already put the conversation back after a refused edit. It is
    // done once for the whole turn, not once per call: a model that makes the same edit again
    // after seeing it undone would otherwise be undone again on every turn, each time repeating
    // the call and the tools it asked for, until the turn limit.
    let undone = false;
    try {
      for (;;) {
        // Adopt any context edit the model made between turns.
        if (this.transcript.adoptEdit()) {
          this.meta.transcriptEdits++;
          this.observe("context_edit", { tokens: this.transcript.estimateTokens() });
        }

        if (controller.signal.aborted) {
          this.observe("interrupted", {});
          return { reply: finalReply || lastReply, meta: this.meta, status: "interrupted" };
        }
        if (this.meta.turn >= turnLimit) {
          this.observe("turn_end", { status: "max_turns" });
          return { reply: finalReply || lastReply, meta: this.meta, status: "max_turns" };
        }
        if (this.cfg.maxCostUsd !== null && this.meta.costUsd >= this.cfg.maxCostUsd) {
          this.observe("turn_end", { status: "max_cost" });
          return { reply: finalReply || lastReply, meta: this.meta, status: "max_cost" };
        }

        // What was put into the conversation for the call about to be made is what a refused edit
        // hands back. A turn that ends here, before any call, leaves nothing to hand back.
        steeredPending = steeredThisTurn;
        const t0 = Date.now();
        let reply;
        let compactedThisCall = 0;
        /** When the answer of the attempt that answered began and ended, from `t0`. */
        let answerStartMs: number | undefined;
        let answerEndMs: number | undefined;
        /** How much the attempt in flight wrote as thought and as answer, in characters. */
        let thinkingChars = 0;
        let answerChars = 0;
        /** What the attempt in flight has thought so far; only a call that dies leaves it behind. */
        let thought = "";
        /** What the conversation was estimated to weigh when the attempt in flight was sent. */
        let estimateAtCall = 0;
        // Model call with overflow recovery: if the context is too large, compact
        // the transcript and retry (up to compactionMaxAttempts times).
        for (;;) {
          try {
            // The wait a person sees begins here, before the model's first word: the service times
            // the thought from this moment.
            this.observe("model_start", {});
            answerStartMs = undefined;
            answerEndMs = undefined;
            thinkingChars = 0;
            answerChars = 0;
            estimateAtCall = this.transcript.estimateTokens();
            thought = "";
            reply = await this.provider.chat(this.transcript.get(), this.tools(), this.cfg, (e) => {
              const ev = e as { type?: string; text?: string };
              const text = typeof ev?.text === "string" ? ev.text : "";
              if (ev?.type === "reasoning_delta") {
                thinkingChars += text.length;
              } else if (ev?.type === "delta" || ev?.type === "tool_delta") {
                // The answer is what the person sees: the words, and the arguments of the tools it
                // calls. An empty piece wrote nothing and does not open the window.
                if (ev.type === "delta") answerChars += text.length;
                if (ev.type === "tool_delta" || text.length > 0) {
                  const at = Date.now() - t0;
                  if (answerStartMs === undefined) answerStartMs = at;
                  answerEndMs = at;
                }
              }
              if (ev?.type === "delta" && typeof ev.text === "string") this.observe("text", { delta: ev.text });
              if (ev?.type === "reasoning_delta" && typeof ev.text === "string") {
                thought = (thought + ev.text).slice(-FAILURE_THOUGHT_CHARS);
                this.observe("reasoning", { delta: ev.text });
              }
              // A server-side search is executed by the provider; it is reported through the same
              // tool events a local tool uses, so the page draws one card for it either way.
              if (ev?.type === "tool_start" || ev?.type === "tool_end") this.observe(ev.type, e);
              this.observe("stream", e);
            }, { signal: controller.signal });
            // What this request really weighed, against what was estimated for the same
            // conversation: the next size shown between calls is scaled by it.
            if (reply.usage.promptTokens > 0 && estimateAtCall > 0) {
              this.lastRequest = { tokens: reply.usage.promptTokens, estimate: estimateAtCall };
            }
            break;
          } catch (err) {
            if (controller.signal.aborted) {
              this.observe("interrupted", {});
              return { reply: finalReply || lastReply, meta: this.meta, status: "interrupted" };
            }
            const msg = err instanceof Error ? err.message : String(err);
            // The model may have edited its own context since the last call that worked, and the
            // provider now refuses the shape of the conversation. The edit is the model's to make,
            // but one the provider will not take ends the turn; the conversation as it stood after
            // that last call is put back and the call is made once more. An edit that is not the
            // cause is left alone: with nothing of the edit left to undo, the retry fails the same
            // way and the turn ends with the provider's reason.
            if (!undone && accepted && isMalformedConversation(err)) {
              this.transcript.restore(accepted);
              // What the person queued during the turn was taken out of the conversation with the
              // rest: it goes back in, in the same order, so the model reads it on the retry.
              for (const text of steeredPending) this.transcript.append({ role: "user", content: text });
              undone = true;
              this.observe("context_edit_undone", { reason: "refused" });
              continue;
            }
            if (this.cfg.compactionEnabled && isOverflow(err) && compactedThisCall < this.cfg.compactionMaxAttempts) {
              const result = await compactTranscript(this.transcript.get(), this.cfg.compactionKeepRecent, this.summarizer);
              if (result) {
                // Overflow recovery is the one fold that must make the conversation smaller, not
                // keep it where it was: nothing is put back, and an earlier copy is dropped.
                const folded = this.restoreAfterFold(result.items, 0);
                this.transcript.replaceAll(this.withJournalPointer(folded.items));
                this.appendStatus();
                this.meta.compactions++;
                compactedThisCall++;
                const summary = typeof result.items[1]?.content === "string" ? result.items[1].content : "";
                this.observe("compaction", {
                  removed: result.removed, summaryChars: result.summaryChars, attempt: compactedThisCall,
                  // The page animates the summary; `written` says whether the model wrote it.
                  summary: summary.slice(0, 8000), written: Boolean(this.summarizer),
                  restored: folded.restored,
                });
                this.transcript.save();
                continue; // retry the model call with a smaller context
              }
            }
            this.observe("error", { message: msg });
            this.observe("turn_end", { status: "error" });
            // The next turn must not start from nothing: say what ended this call, and that the
            // conversation above is still its context.
            this.appendFailureNote(msg, thought);
            this.transcript.save();
            // The failure is the reply's first line, whatever the model said before it: a turn that
            // ended on an error and reads only "Working." tells the person nothing about why.
            const said = finalReply || lastReply;
            return {
              reply: `[nexon] model call failed: ${msg}${said ? `\n\nWhat the model said before that: ${said}` : ""}`,
              meta: this.meta, status: "error",
            };
          }
        }
        // The person may have stopped the turn while the model was answering, and the answer may
        // still have come back whole rather than as a failure. That is a stopped turn all the same:
        // taking the reply here would run any tool it asked for after the person said to stop, and
        // would report the turn as finished when it was cut short.
        if (controller.signal.aborted) {
          this.observe("interrupted", {});
          this.appendFailureNote("the turn was stopped", thought);
          this.transcript.save();
          return { reply: finalReply || lastReply, meta: this.meta, status: "interrupted" };
        }
        const took = Date.now() - t0;
        this.meta.modelLatencyMs += took;
        this.meta.modelCalls++;
        // The conversation the provider just took. It is what is put back if the model's next edit
        // to its context is refused.
        accepted = this.transcript.snapshot();
        this.meta.inputTokens += reply.usage.promptTokens;
        this.meta.cachedTokens += reply.usage.cachedPromptTokens ?? 0;
        this.meta.outputTokens += reply.usage.completionTokens;
        this.meta.costUsd += costOf(
          reply.usage.promptTokens,
          reply.usage.completionTokens,
          reply.usage.cachedPromptTokens ?? 0,
          this.cfg.pricing,
        );
        this.observe("model_call", {
          usage: reply.usage, toolCalls: reply.toolCalls.length, durationMs: took,
          // What the conversation was estimated to weigh when it was sent. Kept beside the real
          // figure so a session that is reopened can calibrate its context size again.
          estimateTokens: estimateAtCall,
          // When the model's answer began and ended, both counted from the same moment as
          // `durationMs`, and how much of the call's output was answer and how much was thought.
          // A speed is the answer's tokens over the time between those two moments, so neither the
          // wait before the model says anything nor the closing of the call is counted against it,
          // and the thought is left out of both sides: a gateway that hands the whole thought over
          // at once would otherwise have its tokens counted against a window that starts after they
          // were written. A call that wrote no answer has no such moments and says so.
          answerStartMs: answerStartMs ?? null,
          answerEndMs: answerEndMs ?? null,
          answerChars: answerChars + reply.toolCalls.reduce((sum, call) => sum + JSON.stringify(call.arguments ?? {}).length, 0),
          thinkingChars,
        });

        // Start the next call smaller when this one already filled most of the window. This is
        // separate from overflow recovery: it runs on a call that succeeded, never retries, and
        // is governed by the `auto_compact` setting alone.
        if (autoCompact && await this.compactWhenUsageHigh(reply.usage.promptTokens)) {
          // The fold is this harness's own doing, so a conversation the provider later refuses goes
          // back to the folded one; without this the fold would be undone by that rollback.
          accepted = this.transcript.snapshot();
          // Writing the summary is a model call of its own, and the person may have stopped the turn
          // while it ran. A stopped turn runs no tool the reply asked for, whichever call it was
          // waiting on.
          if (controller.signal.aborted) {
            this.observe("interrupted", {});
            return { reply: finalReply || lastReply, meta: this.meta, status: "interrupted" };
          }
        }

        // Empty no-tool reply: retry instead of treating it as task completion;
        // never append the empty assistant turn (it would poison later requests).
        // A reply that carries a server-side tool round (`native`) is not empty even without text:
        // the provider ran the search and the round has to reach the transcript.
        const isEmptyReply = reply.toolCalls.length === 0
          && !String(reply.content ?? "").trim()
          && !reply.native?.length;
        if (isEmptyReply) {
          this.meta.emptyReplies++;
          this.observe("empty_reply", { count: this.meta.emptyReplies });
          if (this.meta.emptyReplies >= 3) {
            this.transcript.save();
            const summary = "[nexon] stopped: the model returned no assistant text or tool calls in 3 consecutive responses; no final answer was received.";
            fs.writeFileSync(path.join(this.sessionDir, "log", "result.md"), summary + "\n", "utf8");
            this.observe("turn_end", { status: "empty_replies" });
            return { reply: summary, meta: this.meta, status: "empty_replies" };
          }
          continue;
        }
        this.meta.emptyReplies = 0;

        const assistant: ChatMessage = {
          role: "assistant",
          content: reply.content,
        };
        if (reply.toolCalls.length) assistant.tool_calls = reply.toolCalls;
        // A server-side tool round must be echoed verbatim on the next call; ordinary replies keep
        // to `content` and `tool_calls`, so a model's transcript edits still take effect.
        if (reply.native?.length) assistant.native = reply.native;
        this.transcript.append(assistant);
        this.adoptTodos(reply.content);

        if (reply.toolCalls.length === 0) {
          // No tool call ends the task (content is non-empty here). Do not append
          // a trailing status line on the terminating turn (R16).
          finalReply = reply.content ?? "";
          lastReply = finalReply;
          this.meta.turn++;
          this.transcript.save();
          fs.writeFileSync(path.join(this.sessionDir, "log", "result.md"), finalReply + "\n", "utf8");
          this.observe("done", { reply: finalReply });
          this.observe("turn_end", { status: "done" });
          return { reply: finalReply, meta: this.meta, status: "done" };
        }

        const tokensBefore = this.transcript.estimateTokens();
        const turnCommands: string[] = [];
        for (const [at, tc] of reply.toolCalls.entries()) {
          const label = tc.name === "bash"
            ? String(tc.arguments?.command ?? "")
            : describeToolCall(tc.name, tc.arguments ?? {});
          this.observe("tool", { name: tc.name, command: label });
          turnCommands.push(label);
          const result = await this.executeTool(tc, controller.signal);
          this.transcript.append(result);
          this.observe("tool_result", { id: tc.id, chars: contentChars(result.content) });
          if (controller.signal.aborted) {
            // The model asked for several things and the person stopped the turn after the first
            // of them. A tool call with no result of its own leaves the conversation in a shape a
            // provider refuses to take: the next request would fail on it. Each call that never
            // ran gets a result saying so, which is also the truth of what happened.
            for (const rest of reply.toolCalls.slice(at + 1)) {
              this.transcript.append({
                role: "tool", tool_call_id: rest.id,
                content: "[nexon] not run: the turn was stopped before this call.",
              });
            }
            this.transcript.save();
            this.observe("interrupted", {});
            return { reply: finalReply || lastReply, meta: this.meta, status: "interrupted" };
          }
        }

        // Adopt the model's own transcript edit BEFORE writing our version back.
        let shrank = false;
        if (this.transcript.adoptEdit()) {
          this.meta.transcriptEdits++;
          this.observe("context_edit", { tokens: this.transcript.estimateTokens(), source: "tool" });
          shrank = this.transcript.estimateTokens() < tokensBefore * 0.95;
        }

        // A message the person sent while this ran is read on the next call. What is taken here is
        // remembered until the model has taken the conversation it went into: if the model's edit
        // is then refused and the conversation is put back, the messages are put back into it, in
        // the same order, for the call that follows. They must not be lost, and the person must
        // not see them as sent when the model never read them.
        steeredThisTurn = [];
        while (this.steerQueue.length) {
          const text = this.steerQueue.shift()!;
          steeredThisTurn.push(text);
          this.transcript.append({ role: "user", content: text });
        }

        this.meta.turn++;
        this.appendStatus();
        this.transcript.save();
        if (reply.content) lastReply = reply.content;

        // Stall guard: novelty + workspace change, not mere read-only-ness.
        // Only walk the workspace when the cheap novelty check says "no progress".
        const novel = turnCommands.some((c) => !this.progress.hasSeen(commandShape(c)));
        const workspaceChanged = novel ? true : this.workspace.changed();
        const verdict = this.progress.observe({
          commands: turnCommands,
          transcriptShrank: shrank,
          workspaceChanged,
        });
        if (verdict === "warn") {
          this.meta.stallWarnings++;
          this.observe("stall_warning", { streak: this.progress.streak, threshold: this.cfg.stallThreshold });
          this.transcript.append({ role: "user", content: STALL_NUDGE });
          this.transcript.save();
        } else if (verdict === "stop") {
          this.observe("stall_stop", { streak: this.progress.streak });
          const modelFinal = await this.forceFinalAnswer(finalReply || lastReply);
          // Be honest: this summary came from a stall-guarded wrap-up, not a clean
          // model completion. Prefix it so the caller can tell the difference.
          const final = `[nexon/stalled after ${this.meta.turn} turns] ${modelFinal}`;
          this.transcript.save();
          fs.writeFileSync(path.join(this.sessionDir, "log", "result.md"), final + "\n", "utf8");
          this.observe("turn_end", { status: "stalled" });
          return { reply: final, meta: this.meta, status: "stalled" };
        }
      }
    } finally {
      external?.removeEventListener("abort", onAbort);
      if (this.abort === controller) this.abort = null;
    }
  }
}
