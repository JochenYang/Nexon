import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { Agent, type GateVerdict } from "./agent.js";
import { SessionStore, isQuarantined, isScratch, isTrusted, trustFolder, type SessionRecord } from "./session.js";
import { runBash, filterEnv } from "./bash.js";
import { decide, type PermissionMode } from "./policy.js";
import { loadConfig } from "./config.js";
import { listSkills, skillPrompt, expandSkill, type Skill } from "./skills.js";
import { instructionPrompt, listInstructions, type InstructionFile } from "./instructions.js";
import { listHooks, runHooks, type HookSpec } from "./hooks.js";
import { listCommands, expandCommand, type UserCommand } from "./commands.js";
import { SnapshotStore, type Snapshot } from "./snapshots.js";
import type { McpRegistry, McpServerStatus, McpTool } from "./mcp.js";
import { mcpToolDefinitions } from "./mcp.js";
import { AttachmentStore, type Attachment } from "./attachments.js";
import { suggestNext, type Suggestion } from "./suggestions.js";
import { TraceCollector, withTrace, sanitizeUrl, type TraceEntry } from "./trace.js";
import { oneLine } from "./text.js";
import { isReasoningEffort, type Provider } from "./provider.js";
import { modelEntry, modelInputs } from "./providers/store.js";
import { redactSecrets } from "./memory.js";
import type { Config, ChatMessage, ContentPart } from "./types.js";

/** One event of the page's protocol. `seq` is set when it is emitted. */
export interface UiEvent {
  type: string;
  seq?: number;
  at?: number;
  [key: string]: unknown;
}

export interface ControllerOptions {
  id: string;
  cwd: string;
  store: SessionStore;
  configPath?: string;
  configOverride?: Partial<Config>;
  provider?: Provider;
  /**
   * The provider profile this session was started on, so the page can tell whether a model
   * belongs to it: the same model id can mean something else on another profile. Null for the
   * legacy config path, which has no profile.
   */
  providerId?: string | null;
  /** MCP servers shared by the process, and the tools they currently offer. */
  mcp?: { registry: McpRegistry; tools: McpTool[] };
}

const HISTORY_TYPES = new Set([
  "user", "assistant", "reasoning", "model_call", "tool", "finish", "compaction", "interrupt", "turn_end", "changes", "context_edit", "shared",
  "approval_request", "approval_result", "stall_warning", "stall_stop",
]);

/**
 * Nexon's home as a path inside the working folder, when the folder contains it; "" when it does
 * not, and "." when the working folder is that home itself, so that nothing in it is shown. Both
 * are compared through their real paths, so a short name and a long one for one folder are not
 * taken for two.
 */
export function homeInside(cwd: string, home: string): string {
  try {
    // The native call gives each folder's name as the disk spells it, so that a folder opened
    // under another case is still recognised in the paths the change card compares.
    const relative = path.relative(fs.realpathSync.native(cwd), fs.realpathSync.native(home));
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return "";
    if (relative === "") return ".";
    return relative.split(path.sep).join("/");
  } catch {
    // A folder that cannot be looked at right now is hidden all the same when its path lies
    // inside the working folder: the spelling is taken as given.
    const relative = path.relative(path.resolve(cwd), path.resolve(home));
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return "";
    return relative === "" ? "." : relative.split(path.sep).join("/");
  }
}

/** Run git in a folder; "" when it is not a repository or git is missing. */
function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true });
  return r.status === 0 ? String(r.stdout ?? "") : "";
}

export function gitRoot(cwd: string): string | null {
  const out = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  return out || null;
}

/**
 * The working directory's changes, as the page's "files changed" chip shows them. `root` is the
 * repository's root when the caller has already asked for it, so the question is asked once.
 */
export function workingChanges(cwd: string, root: string | null = gitRoot(cwd)): { files: { path: string; added: number; deleted: number }[]; patch: string; label: string } {
  if (!root) return { files: [], patch: "", label: "" };
  const status = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  const fields = status.split("\0");
  const rows: { path: string; added: number; deleted: number }[] = [];
  while (fields.length) {
    const row = fields.shift()!;
    if (!row) continue;
    if (row[0] === "R" || row[1] === "R" || row[0] === "C" || row[1] === "C") fields.shift();
    const file = row.slice(3);
    if (file) rows.push({ path: file, added: 0, deleted: 0 });
  }
  const numstat = git(cwd, ["diff", "--numstat", "HEAD"]);
  for (const line of numstat.split("\n")) {
    const [added, deleted, file] = line.split("\t");
    const hit = rows.find((r) => r.path === file);
    if (!hit || !/^\d+$/.test(added ?? "") || !/^\d+$/.test(deleted ?? "")) continue;
    hit.added = Number(added);
    hit.deleted = Number(deleted);
  }
  const patch = git(cwd, ["diff", "HEAD", "--", "."]).slice(0, 200_000);
  return { files: rows.slice(0, 200), patch, label: "" };
}

/** The transcript item by item, for the context drawer. */
function itemSummary(item: ChatMessage): { kind: string; chars: number; tokens: number; text: string } {
  const raw = JSON.stringify(item);
  const texts: string[] = [];
  if (typeof item.content === "string") texts.push(item.content);
  else if (Array.isArray(item.content)) {
    for (const part of item.content) {
      if (part.type === "text") texts.push(part.text);
    }
  }
  if (item.role === "assistant" && item.tool_calls) {
    for (const tc of item.tool_calls) texts.push(tc.arguments.command ?? "");
  }
  const kind = item.role === "tool" ? "result"
    : item.role === "assistant" && item.tool_calls?.length ? "call"
      : item.role === "user" ? "user" : item.role === "assistant" ? "assistant" : "note";
  return { kind, chars: raw.length, tokens: Math.round(raw.length / 4), text: texts.join("\n").slice(0, 400) };
}

/** A message waiting for the running turn to end. */
interface QueuedMessage {
  id: string;
  text: string;
  mode: string;
  /** Attachment parts captured when the message was queued. */
  parts?: ContentPart[];
  /** The attachment names shown next to the echoed message. */
  names?: string[];
}


/**
 * One interactive session: the page's messages go in, the model's work comes
 * back as the events the page draws. The transcript on disk is the same one the
 * terminal's `--session` uses.
 */
export class SessionController {
  readonly id: string;
  readonly cwd: string;
  readonly agent: Agent;
  private store: SessionStore;
  private listeners = new Set<(ev: UiEvent) => void>();
  private journal: string;
  private seq = 0;
  private asked = 0;
  private liveText = "";
  /** What the model has thought so far in the answer being made; kept whole for a reload when the answer is over. */
  private liveReasoning = "";
  /** When the wait for the answer began: the moment the model was asked. */
  private liveReasoningStarted = 0;
  /** When the thought was over: the moment the reply's first word arrived. What the reply then took is not the thought's time. */
  private liveReasoningEnded = 0;
  /** When the tool that is running began. */
  private liveToolStarted = 0;
  busy = false;
  stopping = false;
  since: number | null = null;
  private queue: QueuedMessage[] = [];
  private pending: Record<string, unknown> = {};
  /** Skills a mid-session trust brought in, waiting for the turn that owns the transcript to end. */
  private pendingSkillBlock = "";
  /** Commands waiting for the person's answer, by approval id. */
  private approvals = new Map<string, { command: string; resolve: (allow: boolean) => void }>();
  private provider: Provider | undefined;
  /** The profile `provider` was built from; "" when there is none. */
  private readonly providerId: string;
  private mcp: { registry: McpRegistry; tools: McpTool[] } | undefined;
  /** SessionStart fires once, before this session's first turn. */
  private started = false;
  private skills: Skill[] = [];
  private instructions: InstructionFile[] = [];
  private userCommands: UserCommand[] = [];
  private snapshots: SnapshotStore | null = null;
  /** The conversation's first snapshot once looked up; undefined until then. */
  private baselineSnapshot: Snapshot | null | undefined;
  /** Uploads kept under this session's folder, and the subset the next message carries. */
  private attachmentStore: AttachmentStore;
  private pendingAttachments = new Set<string>();
  /** Provider calls for this session, sanitized for the trace endpoint. */
  private trace = new TraceCollector();

  constructor(opts: ControllerOptions) {
    this.id = opts.id;
    this.cwd = opts.cwd;
    this.store = opts.store;
    this.provider = opts.provider;
    this.mcp = opts.mcp;
    const dir = opts.store.dir(opts.id);
    const home = opts.store.home;
    this.journal = path.join(dir, "log", "journal.jsonl");
    const record = opts.store.get(opts.id);
    this.providerId = opts.providerId ?? "";
    this.asked = record?.asked ?? 0;
    const hasTranscript = fs.existsSync(path.join(dir, "transcript.json"));
    // Uploads live beside the transcript, so a session folder stays portable.
    this.attachmentStore = new AttachmentStore(dir);
    // Read once per session: `~/.nexon/skills`, then `~/.agents/skills`, then the project's own —
    // the last only when the folder's configuration is the person's.
    this.skills = listSkills({ cwd: opts.cwd, home, trusted: this.trusted() });
    // The instruction files that apply in this folder, named in the prompt for the model to read
    // when it needs them; the project's own only once the folder is trusted.
    this.instructions = this.trusted() ? listInstructions(opts.cwd, { trustedRoot: opts.cwd, home }) : [];
    this.userCommands = listCommands({ cwd: opts.cwd, home });
    try {
      // The change card never names Nexon's own home when the working folder contains it: its
      // files can hold a key. They are still snapshotted, so a rewind puts them back like any other.
      this.snapshots = new SnapshotStore(dir, opts.cwd, { hide: [homeInside(opts.cwd, home)] });
    } catch {
      // No snapshots in this session (the workdir is the session folder, for instance).
      this.snapshots = null;
    }
    this.agent = new Agent({
      sessionDir: dir,
      configPath: opts.configPath,
      configOverride: { workdir: opts.cwd, ...(opts.configOverride ?? {}) },
      // Every model call this session makes is recorded (sanitized) for the trace view.
      provider: this.tracedProvider(opts.provider),
      resume: hasTranscript,      onEvent: (kind, data) => this.onAgentEvent(kind, data),
      promptSuffix: [skillPrompt(this.skills), instructionPrompt(this.instructions)].filter(Boolean).join("\n\n"),
      extraTools: opts.mcp ? mcpToolDefinitions(opts.mcp.tools) : [],
      callTool: opts.mcp
        ? (name, args, signal) => opts.mcp!.registry.callTool(name, args, { signal })
        : undefined,
      hooks: {
        preTool: async (command, tool) => {
          const results = await runHooks("PreToolUse", { tool, input: { command } },
            { cwd: this.cwd, home, matcher: tool, trusted: this.trusted() });
          const blocked = results.find((row) => row.blocked);
          return { blocked: Boolean(blocked), reason: blocked?.reason };
        },
        postTool: async (command, tool, output, ok) => {
          await runHooks("PostToolUse", { tool, input: { command }, output, ok },
            { cwd: this.cwd, home, matcher: tool, trusted: this.trusted() });
        },
      },
      summarizer: (older, previous) => this.writeSummary(older, previous),
    });
    this.agent.setGate((command) => this.gate(command));
    this.agent.meta.turn = record?.turns ?? 0;
  }

  /**
   * Record each provider call in this session's trace ring buffer. The wrapper
   * never changes the result or the error; `withTrace` sanitizes the URL and the
   * error text before storing them.
   */
  private tracedProvider(raw: Provider | undefined): Provider | undefined {
    if (!raw) return undefined;
    const name = raw.constructor?.name;
    const label = name && name !== "Object" ? name : "provider";
    return {
      chat: (messages, tools, cfg, onEvent, opts) => withTrace(
        this.trace,
        {
          provider: label,
          model: cfg.model,
          url: `${cfg.apiBase.replace(/\/$/, "")}/chat/completions`,
          stream: Boolean(onEvent),
        },
        () => raw.chat(messages, tools, cfg, onEvent, opts),
        (reply) => ({
          promptTokens: reply.usage?.promptTokens ?? 0,
          completionTokens: reply.usage?.completionTokens ?? 0,
          cachedPromptTokens: reply.usage?.cachedPromptTokens ?? 0,
        }),
      ),
    };
  }

  /** The model writes the compaction summary; the agent keeps its mechanical one as the fallback. */
  private async writeSummary(older: ChatMessage[], previous: string): Promise<string> {
    const provider = this.provider;
    if (!provider) return "";
    const lines = older.map((m) => {
      const text = typeof m.content === "string" ? m.content
        : Array.isArray(m.content) ? m.content.map((p) => (p.type === "text" ? p.text : "[image]")).join("") : "";
      const calls = m.role === "assistant" && m.tool_calls?.length
        ? ` (called ${m.tool_calls.map((c) => c.name).join(", ")})` : "";
      return `[${m.role}${calls}] ${text.replace(/\s+/g, " ").slice(0, 1500)}`;
    });
    const prompt = [
      "Summarize the conversation below so it can replace those messages in the context.",
      "Keep the task, the decisions, the files and commands that matter, the state of the work, and anything that must not be forgotten.",
      "Answer with the summary only, in plain prose, under 600 words.",
      previous ? `Fold in this earlier summary:\n${previous}` : "",
      "Messages:",
      ...lines,
    ].filter(Boolean).join("\n");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
      const reply = await provider.chat([{ role: "user", content: prompt }], [], this.agent.cfg, undefined,
        { signal: controller.signal });
      return String(reply.content ?? "");
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A leading `/name` becomes that command's template; otherwise a leading
   * `$name` becomes that skill's prompt block; anything else is sent as written.
   */
  private expand(text: string): string {
    const match = /^\/([A-Za-z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (match) {
      const command = this.userCommands.find((row) => row.name === match[1]);
      if (command) {
        try {
          return expandCommand(command, match[2] ?? "");
        } catch {
          return text;
        }
      }
    }
    const skill = /^\$([A-Za-z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!skill) return text;
    try {
      return expandSkill(skill[1], skill[2] ?? "", {
        cwd: this.cwd, home: this.store.home, trusted: this.trusted(),
      }) ?? text;
    } catch {
      // A skill lookup that fails must not swallow the message.
      return text;
    }
  }

  private info(): SessionRecord | null {
    return this.store.get(this.id);
  }

  /**
   * A title from the message. A leading `$skill` is the picker's syntax, not part of what the person
   * is working on; a skill chosen with no text falls back to its name.
   */
  private titleFrom(text: string): string {
    let body = text;
    const skill = /^\$([A-Za-z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (skill && this.skills.some((row) => row.name === skill[1])) {
      body = (skill[2] ?? "").trim() || skill[1];
    }
    return oneLine(body).slice(0, 60);
  }

  private patch(changes: Partial<SessionRecord>): void {
    this.store.patch(this.id, changes);
  }

  private write(entry: UiEvent): void {
    try {
      fs.appendFileSync(this.journal, JSON.stringify(entry) + "\n", "utf8");
    } catch {
      // The journal is a convenience for reloads; the transcript is the record.
    }
  }

  /**
   * Keep the answer just finished for a reload: what the model thought, then what it said. While
   * the turn runs the page streams both; the journal holds each whole, once per model call.
   */
  private keepAnswer(): void {
    const at = Date.now() / 1000;
    if (this.liveReasoning.trim()) {
      // A key the model repeats in its thought is not kept in the record of this conversation.
      this.write({
        type: "reasoning", text: redactSecrets(this.liveReasoning),
        at: this.liveReasoningEnded || at, startedAt: this.liveReasoningStarted || at,
      });
    }
    if (this.liveText.trim()) this.write({ type: "assistant", text: this.liveText, at });
    this.liveReasoning = "";
    this.liveReasoningStarted = 0;
    this.liveReasoningEnded = 0;
    this.liveText = "";
  }

  private emit(event: UiEvent): void {
    this.seq += 1;
    event.seq = this.seq;
    if (HISTORY_TYPES.has(event.type)) this.write(event);
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // An interface that went away must not stop the turn.
      }
    }
  }

  subscribe(listener: (ev: UiEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private onAgentEvent(kind: string, data: unknown): void {
    const d = (data ?? {}) as Record<string, unknown>;
    switch (kind) {
      case "model_start":
        // Timed from the moment the model is asked: a model that says nothing while it thinks is
        // still thinking for as long as the person is waiting.
        this.liveReasoningStarted = Date.now() / 1000;
        this.liveReasoningEnded = 0;
        break;
      case "text":
        // The reply's first word is where the thought ends.
        if (this.liveReasoning && !this.liveReasoningEnded) this.liveReasoningEnded = Date.now() / 1000;
        this.liveText += String(d.delta ?? "");
        this.emit({ type: "text", delta: String(d.delta ?? "") });
        break;
      case "reasoning":
        // What the model thought before this answer, shown as it arrives; the journal keeps the
        // whole of it once the answer is over (see `keepAnswer`). The page is told when the wait
        // began, so the thought it shows counts from the same moment as the one kept for a reload.
        if (!this.liveReasoningStarted) this.liveReasoningStarted = Date.now() / 1000;
        this.liveReasoning += String(d.delta ?? "");
        this.emit({ type: "reasoning_delta", delta: String(d.delta ?? ""), at: this.liveReasoningStarted });
        break;
      case "model_call": {
        this.keepAnswer();
        // Kept in the journal as well: what each call of a turn used and how long it took is what
        // the call trace shows for that step, after a reload as while it runs.
        this.emit({
          type: "model_call", turn: this.agent.meta.turn, at: Date.now() / 1000,
          usage: d.usage ?? null, durationMs: Number(d.durationMs ?? 0), toolCalls: Number(d.toolCalls ?? 0),
        });
        this.patch({ turns: this.agent.meta.modelCalls });
        break;
      }
      case "tool_start":
        this.liveToolStarted = Date.now() / 1000;
        this.emit({ type: "tool_start", name: String(d.name ?? "bash"), args: d.args ?? {} });
        break;
      case "tool_end": {
        const args = (d.args ?? {}) as Record<string, unknown>;
        this.emit({ type: "tool_end", name: String(d.name ?? "bash"), args, output: d.output ?? "",
          ok: d.ok !== false, status: String(d.status ?? "") });
        // The card a reload shows: the live card is drawn from tool_start/tool_end, the journal keeps the whole.
        this.write({
          type: "tool", name: String(d.name ?? "bash"), args, done: true,
          ok: d.ok !== false, status: String(d.status ?? ""), output: String(d.output ?? ""), at: Date.now() / 1000,
          // When the tool began, for how long it took on a reload. Approvals come before the start,
          // so the time a person took to answer is not counted as the tool's.
          startedAt: this.liveToolStarted || undefined,
        });
        break;
      }
      case "context_edit":
        this.emit({ type: "context_edit", you: false, tokens: Number(d.tokens ?? 0) });
        break;
      case "compaction":
        // The page says this in its own words and shows the summary; the service only says that it
        // happened and what was removed. `emit` keeps it in the journal, so a reload shows it too.
        this.emit({ type: "compaction", removed: Number(d.removed ?? 0), summary: String(d.summary ?? ""), at: Date.now() / 1000 });
        break;
      case "stall_warning":
      case "stall_stop":
        // The model has been going round in circles and the harness has said so to it. The person
        // watching could not see that: the turn looked like it repeated itself and then ended. The
        // event is passed on, and `emit` keeps it in the journal for a reload.
        this.emit({ type: kind, streak: Number(d.streak ?? 0), at: Date.now() / 1000 });
        break;
      case "todo":
        // The plan the model keeps in its replies; the page draws it from here
        // and from `state().todos`, so it needs no journal entry of its own.
        this.emit({ type: "todo", todos: Array.isArray(d.todos) ? d.todos : [] });
        break;
      default:
        break;
    }
  }

  /** What the page shows around the conversation. */
  state(): Record<string, unknown> {
    const info = this.info();
    const cfg = this.agent.cfg;
    const m = this.agent.meta;
    const tokens = this.agent.transcript.estimateTokens();
    const window = cfg.contextWindow > 0 ? cfg.contextWindow : 0;
    return {
      id: this.id,
      title: info?.title ?? "",
      cwd: this.cwd,
      busy: this.busy,
      project: info?.project ?? null,
      stopping: this.stopping,
      retry: null,
      transport_notice: null,
      elsewhere: false,
      pinned: Boolean(info?.pinned),
      archived: Boolean(info?.archived),
      model: cfg.model,
      /** The profile this session sends to; "" on the legacy config path. */
      provider_id: this.providerId,
      mode: info?.mode ?? "confirm",
      reasoning_effort: cfg.reasoningEffort ?? "",
      compaction: "auto",
      progress_updates: true,
      next_question: false,
      suggestion_turn: null,
      provider: "openai-chat",
      models_scope: "config",
      account: sanitizeUrl(cfg.apiBase),
      context_tokens: tokens,
      context_window: window,
      context_share: window ? Math.min(1, tokens / window) : null,
      cost: m.inputTokens ? `$${m.costUsd.toFixed(2)}` : "",
      model_calls: m.modelCalls,
      since: this.since,
      steer: true,
      commands: m.bashCalls,
      items: this.agent.transcript.get().length,
      trusted: this.mayRun(),
      config_trusted: this.trusted(),
      quarantined: isQuarantined(this.cwd, this.store.home),
      snapshots: this.snapshotList().length,
      mcp_tools: this.mcp?.tools.length ?? 0,
      skills: this.skills.length,
      undo_off: this.snapshots ? "" : "Nexon keeps no file checkpoints in this session",
      queued: this.queue.map((q) => q.text),
      queued_messages: this.queue.map((q) => ({ id: q.id, text: q.text, mode: q.mode })),
      todos: this.agent.todos,
      pending: this.pending,
      trace: this.trace.list().length,
    };
  }

  /** The conversation so far, from the journal. */
  history(): UiEvent[] {
    let raw = "";
    try {
      raw = fs.readFileSync(this.journal, "utf8");
    } catch {
      return [];
    }
    const out: UiEvent[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line) as UiEvent;
        if (HISTORY_TYPES.has(ev.type)) out.push(ev);
      } catch {
        // A half-written last line, from a turn still running.
      }
    }
    return out;
  }

  /** The transcript item by item, for looking at. */
  context(): { items: ReturnType<typeof itemSummary>[]; tokens: number; window: number; path: string } {
    const items = this.agent.transcript.get().map(itemSummary);
    const tokens = this.agent.transcript.estimateTokens();
    return {
      items, tokens, window: this.agent.cfg.contextWindow,
      path: path.join(this.store.dir(this.id), "transcript.json"),
    };
  }

  changes(): { files: { path: string; added: number; deleted: number }[]; patch: string; label: string } {
    // A Git repository shows what differs from its last commit. A folder without Git has one
    // "before" — the snapshot taken before this conversation's first message — so the change card
    // compares the folder with that, and the page asks this session for each file's diff.
    const root = gitRoot(this.cwd);
    if (root) return workingChanges(this.cwd, root);
    const baseline = this.baseline();
    if (!this.snapshots || !baseline) return { files: [], patch: "", label: "" };
    try {
      return { ...this.snapshots.changesSince(baseline.id), label: "snapshot" };
    } catch {
      // The turn is over by the time this is read; a folder git cannot describe shows no card
      // rather than an error for a turn that succeeded.
      return { files: [], patch: "", label: "" };
    }
  }

  /** One file's diff against the snapshot `changes()` compares with; "" when Git answers instead. */
  diffSinceBaseline(file: string): string {
    if (gitRoot(this.cwd)) return "";
    const baseline = this.baseline();
    if (!this.snapshots || !baseline) return "";
    try {
      return this.snapshots.diffSince(baseline.id, file);
    } catch {
      return "";
    }
  }

  /**
   * The first snapshot of this conversation: the folder as it was before the first message. It is
   * looked up once and kept for the session, and `prune` is told to keep it too, because a folder
   * without Git reads every change against it. Null until that snapshot exists, or when the
   * session keeps none.
   */
  private baseline(): Snapshot | null {
    if (!this.snapshots) return null;
    // Only a snapshot that exists is kept: "none yet" is asked again, because the first attempt
    // at one can fail and the next message can succeed.
    if (this.baselineSnapshot === undefined) {
      const first = this.snapshots.list()[0];
      if (first) this.baselineSnapshot = first;
      return first ?? null;
    }
    return this.baselineSnapshot;
  }

  /**
   * Send one message. While the model works, "steer" is read on its next call
   * and "queue" waits for the turn to end; the page shows both where they are.
   */
  send(text: string, mode = "steer", parts?: ContentPart[]): { result: string } {
    const clean = String(text ?? "");
    if (!clean.trim()) return { result: "empty" };
    if (this.busy) {
      if (mode === "steer") {
        // Steering carries text only: attachments stay pending for the next message.
        this.agent.steer(this.expand(clean));
        this.asked += 1;
        this.patch({ asked: this.asked });
        // Said in the record as a steer: it belongs to the turn that is running, and does not start another.
        const ev: UiEvent = { type: "user", text: clean, n: this.asked, at: Date.now() / 1000, steer: true };
        this.emit(ev);
        return { result: "steered" };
      }
      const attached = this.takePendingAttachments();
      const entry: QueuedMessage = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        text: clean, mode,
        ...(attached.parts.length ? { parts: attached.parts, names: attached.names } : {}),
      };
      this.queue.push(entry);
      this.emit({ type: "queue_changed", state: this.state() });
      return { result: "queued" };
    }
    const attached = this.takePendingAttachments();
    void this.runTurn(clean, [...(parts ?? []), ...attached.parts], attached.names);
    return { result: "sent" };
  }

  /** The attachments saved for this session, and which ones the next message carries. */
  attachments(): { items: Attachment[]; pending: string[] } {
    return { items: this.attachmentStore.list(), pending: [...this.pendingAttachments] };
  }

  /** Save one upload and mark it for the next message. */
  addAttachment(name: string, data: string | Buffer, mime?: string): Attachment {
    const item = this.attachmentStore.add(name, data, mime);
    // A model said not to take images is not sent one. The upload is undone at once, so nothing
    // of it is kept, and the reason is the service's to give. Whether the model takes images is
    // read after the upload only so that the file is classified once; when that cannot be read
    // the model counts as not said either way, and the upload is kept.
    let takes = true;
    try {
      takes = this.modelTakesImages();
    } catch {
      takes = true;
    }
    if (item.kind === "image" && !takes) {
      this.attachmentStore.remove(item.id);
      throw new Error("This model does not take images. Pick a model that does, or say so in the provider's settings.");
    }
    this.pendingAttachments.add(item.id);
    this.emitAttachmentsChanged();
    return item;
  }

  /** Whether the session's model takes images. A model that was not said either way is not refused. */
  private modelTakesImages(): boolean {
    if (this.providerId === null) return true;
    const inputs = modelInputs(modelEntry(this.store.home, this.providerId, this.agent.cfg.model));
    return inputs === undefined || inputs.includes("image");
  }

  /** Remove one upload (its file too). False when the id is unknown. */
  removeAttachment(id: string): boolean {
    const removed = this.attachmentStore.remove(id);
    this.pendingAttachments.delete(id);
    if (removed) this.emitAttachmentsChanged();
    return removed;
  }

  /**
   * The parts the next message carries: the store builds them for every stored
   * attachment (its API has no per-id filter), so the pending ones are picked by
   * insertion order, which `list()` and `contentParts()` share.
   */
  private takePendingAttachments(): { parts: ContentPart[]; names: string[] } {
    const items = this.attachmentStore.list();
    if (!items.length || !this.pendingAttachments.size) return { parts: [], names: [] };
    // shortcut: this reads every stored attachment, history included. Revisit if
    // sessions accumulate large images; the store's part builder needs a filter.
    const all = this.attachmentStore.contentParts("");
    // An image attached before the model was changed to one that does not take them is left out
    // here: the message goes with what the model can read.
    let takes = true;
    try {
      takes = this.modelTakesImages();
    } catch {
      takes = true;
    }
    const parts: ContentPart[] = [];
    const names: string[] = [];
    items.forEach((item, index) => {
      if (!this.pendingAttachments.has(item.id)) return;
      const part = all[index];
      if (part && (takes || part.type !== "image_url")) {
        parts.push(part);
        names.push(item.name);
      }
    });
    this.pendingAttachments.clear();
    // The page draws its badge from `pending`; clearing it here must tell the page, or the badge
    // stays after the message that carried the attachments.
    this.emitAttachmentsChanged();
    return { parts, names };
  }

  private emitAttachmentsChanged(): void {
    this.emit({
      type: "attachments_changed",
      state: this.state(),
      items: this.attachmentStore.list(),
      pending: [...this.pendingAttachments],
    });
  }

  /** A few follow-up questions from the model; an empty list on any failure. */
  async suggest(count = 3): Promise<Suggestion[]> {
    if (!this.provider) return [];
    try {
      return await suggestNext(this.provider, this.agent.cfg, this.agent.transcript.get(), {
        count, timeoutMs: 8000,
      });
    } catch {
      return [];
    }
  }

  /** The sanitized provider calls this session made, newest first. */
  traceEntries(): TraceEntry[] {
    return this.trace.list();
  }

  /** The skills this session offers the model. */
  skillList(): Skill[] {
    return this.skills;
  }

  /** The `/name` commands the composer can complete. */
  commandList(): UserCommand[] {
    return this.userCommands;
  }

  /** The hooks configured for this folder; a broken config file is reported, not thrown. */
  hookList(): { specs: HookSpec[]; error?: string } {
    try {
      return { specs: listHooks({ cwd: this.cwd, home: this.store.home, trusted: this.trusted() }) };
    } catch (failure) {
      return { specs: [], error: failure instanceof Error ? failure.message : String(failure) };
    }
  }

  /**
   * Whether project-level configuration in this folder — hooks, MCP servers, memory, skills —
   * counts as the person's. `trusted.json` is the authority: a record that merely says so is not
   * enough, because a record can be old, hand-edited or missing the field altogether, and a hook the
   * model installed in a scratch workspace must never run.
   */
  private trusted(): boolean {
    return isTrusted(this.cwd, this.store.home);
  }

  /**
   * Whether commands may run here at all. A scratch workspace is Nexon's own folder, so it needs no
   * trust and a conversation that belongs to no project never asks for one; every other folder
   * waits for the person.
   */
  private mayRun(): boolean {
    return this.trusted() || isScratch(this.cwd, this.store.home);
  }

  /**
   * The hub restarted its MCP servers (a folder was trusted, so its project
   * servers may now start): adopt the new set from the next model call on.
   */
  setMcp(mcp: { registry: McpRegistry; tools: McpTool[] } | undefined): void {
    this.mcp = mcp;
    this.agent.setForeignTools(
      mcp ? mcpToolDefinitions(mcp.tools) : [],
      mcp ? (name, args, signal) => mcp.registry.callTool(name, args, { signal }) : null,
    );
    this.emit({ type: "mcp", tools: mcp?.tools.length ?? 0, state: this.state() });
  }

  /** The file checkpoints a rewind can go back to, oldest first. */
  snapshotList(): Snapshot[] {
    try {
      return this.snapshots?.list() ?? [];
    } catch {
      return [];
    }
  }

  /** Put the working folder back to a checkpoint. Nothing runs while a turn is working. */
  rewind(id: string): { ok: boolean; restored: string[]; removed: string[]; error?: string } {
    if (!this.snapshots) {
      return { ok: false, restored: [], removed: [], error: "This session keeps no file checkpoints." };
    }
    if (this.busy) {
      return { ok: false, restored: [], removed: [], error: "Stop the turn first." };
    }
    let result: { ok: boolean; restored: string[]; removed: string[]; error?: string };
    try {
      result = this.snapshots.restore(id);
    } catch (failure) {
      result = { ok: false, restored: [], removed: [], error: failure instanceof Error ? failure.message : String(failure) };
    }
    this.emit({ type: "rewind", id, ok: result.ok, restored: result.restored, removed: result.removed,
      error: result.error, state: this.state() });
    return result;
  }

  /** The person trusts this folder: commands may run in it from now on, here and in later sessions. */
  trust(): { state: Record<string, unknown> } {
    trustFolder(this.cwd, this.store.home);
    this.patch({ trusted: true });
    // A folder's own skills are its configuration, so trusting it can bring new ones in. They were
    // left out while it was untrusted; read them again and add what is new or changed to the system
    // prompt. A running turn owns the transcript, so the block waits for the turn to end.
    const known = new Set(this.skills.map((skill) => `${skill.name}\u0000${skill.description}\u0000${skill.path}`));
    this.skills = listSkills({ cwd: this.cwd, home: this.store.home, trusted: true });
    const block = skillPrompt(this.skills.filter(
      (skill) => !known.has(`${skill.name}\u0000${skill.description}\u0000${skill.path}`),
    ));
    if (block) this.pendingSkillBlock = block;
    // The same for the folder's instruction files: none were named while it was untrusted, so the
    // whole list is new. It goes in with the skills' block, or on its own when there are no new ones.
    this.instructions = listInstructions(this.cwd, { trustedRoot: this.cwd, home: this.store.home });
    const instructions = instructionPrompt(this.instructions);
    if (instructions) {
      this.pendingSkillBlock = this.pendingSkillBlock ? `${this.pendingSkillBlock}\n\n${instructions}` : instructions;
    }
    this.flushSkillBlock();
    this.emit({ type: "trust", cwd: this.cwd, state: this.state() });
    return { state: this.state() };
  }

  /**
   * Push the current state to the page. The service uses this when another process quarantined
   * the folder (a scheduled run found its `.nexon/` changed), so the trust banner switches to the
   * quarantine wording without the person reloading.
   */
  notifyState(reason?: string): void {
    this.emit({ type: "state", ...(reason ? { reason: oneLine(reason) } : {}), state: this.state() });
  }

  /**
   * Add what a mid-session trust brought in, once no turn is writing the transcript: the skills
   * and the instruction files that were left out while the folder was untrusted.
   */
  private flushSkillBlock(): void {
    const block = this.pendingSkillBlock;
    if (!block || this.busy) return;
    const first = this.agent.transcript.get()[0];
    if (first?.role !== "system" || typeof first.content !== "string" || first.content.includes(block)) {
      this.pendingSkillBlock = "";
      return;
    }
    this.agent.transcript.replaceAll([
      { ...first, content: `${first.content}\n\n${block}` },
      ...this.agent.transcript.get().slice(1),
    ]);
    this.agent.transcript.save();
    this.pendingSkillBlock = "";
  }

  /** The MCP servers behind this session's extra tools. */
  mcpStatus(): McpServerStatus[] {
    try {
      return this.mcp?.registry.status() ?? [];
    } catch {
      return [];
    }
  }

  /** Take a queued message back, before the turn reaches it. */
  unqueue(text: string, queueId = ""): { state: Record<string, unknown> } {
    const at = this.queue.findIndex((q) => (queueId ? q.id === queueId : q.text === text));
    const removed = at >= 0 ? this.queue.splice(at, 1)[0] : null;
    this.emit({ type: "unqueued", text, queue_id: removed?.id ?? null, state: this.state() });
    return { state: this.state() };
  }

  /** The permission mode decides; an unanswered change waits here for the page. */
  private async gate(command: string): Promise<GateVerdict> {
    const info = this.info();
    if (!this.mayRun()) {
      this.emit({ type: "trust_required", cwd: this.cwd, state: this.state() });
      return { deny: "this folder is not trusted yet" };
    }
    const mode = (info?.mode ?? "confirm") as PermissionMode;
    const verdict = decide(command, mode, this.cwd);
    if (verdict.action === "allow") return "allow";
    if (verdict.action === "deny") {
      // Plan mode's refusal is the mode's own business; a credential read is refused by policy.
      return verdict.reason === "credential"
        ? { deny: "it reads a credential file, which no permission mode allows" }
        : "deny";
    }
    const id = crypto.randomUUID();
    const answer = new Promise<boolean>((resolve) => {
      this.approvals.set(id, { command, resolve });
    });
    this.emit({ type: "approval_request", id, command, reason: verdict.reason, mode });
    const allowed = await answer;
    this.emit({ type: "approval_result", id, allow: allowed });
    return allowed ? "allow" : "deny";
  }

  /** Answer a pending approval. False when there is none. */
  approve(id: string, allow: boolean): boolean {
    const pending = this.approvals.get(id);
    if (!pending) return false;
    this.approvals.delete(id);
    pending.resolve(allow);
    return true;
  }

  /** Stop the turn that is running. */
  interrupt(): void {
    if (!this.busy) return;
    this.stopping = true;
    this.emit({ type: "stopping", state: this.state() });
    // The gate emits the result once its promise settles; interrupt only ends the wait.
    for (const pending of this.approvals.values()) pending.resolve(false);
    this.approvals.clear();
    this.agent.interrupt();
  }

  /** A command the person ran with `!`, in this session's folder. It answers to the same mode. */
  async shell(command: string, share = true): Promise<{ ok: true }> {
    this.emit({ type: "shell_start", command });
    const verdict = await this.gate(command);
    if (verdict === "deny") {
      this.emit({
        type: "shell", command, rc: 1, shared: share,
        output: "Not run: the session's permission mode stopped this command.",
      });
      return { ok: true };
    }
    const env = filterEnv(process.env, {
      inherit: "all",
      ignoreDefaultExcludes: false,
      set: { NEXON_SESSION: this.id },
    });
    const r = await runBash(command, this.cwd, 120, env);
    this.emit({
      type: "shell", command, rc: r.exitCode,
      output: r.output.slice(0, 40_000), shared: share,
    });
    return { ok: true };
  }

  private async runTurn(text: string, parts?: ContentPart[], attachmentNames: string[] = []): Promise<void> {
    this.busy = true;
    this.stopping = false;
    this.since = Date.now() / 1000;
    this.asked += 1;
    this.patch({ asked: this.asked });
    if (!this.started) {
      // SessionStart runs once, before this session's first turn. Hooks never
      // throw, and project hooks only run in a trusted folder.
      this.started = true;
      await runHooks("SessionStart", { session: this.id, cwd: this.cwd },
        { cwd: this.cwd, home: this.store.home, trusted: this.trusted() });
    }
    const info = this.info();
    // The title follows the task: every message re-titles an automatically named session, so the
    // header and the list show what the person is working on now. A name they typed themselves is
    // kept (`titleLocked`), and clearing it hands the title back to the task.
    if (info && !info.titleLocked) this.patch({ title: this.titleFrom(text) });
    this.emit({
      type: "user", text, n: this.asked, at: this.since,
      ...(attachmentNames.length ? { attachments: attachmentNames } : {}),
      // The state as the turn begins, busy already: an interface showing this session learns that
      // the turn is running from its first moment, whoever or whatever started it, and can offer
      // to stop it before the model has said anything.
      state: this.state(),
    });
    this.emit({ type: "title", title: this.info()?.title ?? "" });
    // A checkpoint before the model may write anything, so this message can be undone.
    try {
      const snapshot = this.snapshots?.create(`before message ${this.asked}`, { messageId: String(this.asked) });
      if (snapshot) {
        this.emit({ type: "snapshot", id: snapshot.id, label: snapshot.label, at: snapshot.at, files: snapshot.files });
        // The first snapshot stays when the older ones are pruned: it is what a folder without Git
        // is compared with.
        this.snapshots?.prune(40, this.baseline()?.id);
      }
    } catch {
      // Checkpoints are best effort: a folder too large to snapshot must not stop the turn.
    }
    let status = "error";
    try {
      const result = await this.agent.send(this.expand(text), { parts });
      status = result.status === "done" ? "done"
        : result.status === "interrupted" ? "interrupted"
          : result.status === "max_turns" ? "stopped_max_turns"
            : result.status === "max_cost" ? "stopped_max_cost" : "error";
      const summary = status === "error" ? result.reply : "";
      this.emit({ type: "turn_end", status, summary, at: Date.now() / 1000, state: this.state() });
      // The label says where the list was read from, so the page knows where to ask for each
      // file's diff: the repository, or this conversation's first snapshot.
      const changes = this.changes();
      if (changes.files.length) this.emit({ type: "changes", files: changes.files, label: changes.label, commit: null, to: null });
    } finally {
      this.busy = false;
      this.stopping = false;
      this.since = null;
      this.liveText = "";
      this.liveReasoning = "";
      this.liveReasoningStarted = 0;
      this.liveReasoningEnded = 0;
      this.liveToolStarted = 0;
      this.patch({ turns: this.agent.meta.turn });
      // A trust granted during the turn could not touch the transcript; it can now.
      this.flushSkillBlock();
      this.emit({ type: "idle", state: this.state() });
      // TurnEnd runs once the page knows the turn is over, before the next queued turn.
      await runHooks("TurnEnd", { session: this.id, status },
        { cwd: this.cwd, home: this.store.home, trusted: this.trusted() });
      const next = this.queue.shift();
      if (next) {
        this.emit({ type: "queue_changed", state: this.state() });
        void this.runTurn(next.text, next.parts, next.names ?? []);
      }
    }
  }

  /** The model, the effort or the permission mode, chosen while the model works: set when the turn is over. */
  configure(key: string, value: unknown): { state: Record<string, unknown> } {
    if (key === "model" && typeof value === "string" && value) {
      this.agent.cfg.model = value;
      this.patch({ model: value });
      // The levels the model was said to have follow the model, so an effort the new one lacks is
      // left out of its requests from now on, and one it has is sent again.
      const efforts = this.providerId === null ? undefined : modelEntry(this.store.home, this.providerId, value)?.efforts;
      const cfg = this.agent.cfg;
      if (Array.isArray(efforts)) cfg.reasoningEfforts = [...efforts];
      else delete cfg.reasoningEfforts;
    }
    if (key === "mode" && typeof value === "string" && ["plan", "confirm", "autonomous", "full"].includes(value)) {
      this.patch({ mode: value });
    }
    if (key === "reasoning_effort" && isReasoningEffort(value)) {
      // Session-scoped: `session.ts` owns the persisted settings keys, so this
      // stays on the live config rather than in settings.json.
      this.agent.cfg.reasoningEffort = value;
    }
    return { state: this.state() };
  }

  close(): void {
    for (const [id, pending] of this.approvals) {
      this.approvals.delete(id);
      pending.resolve(false);
    }
    this.agent.interrupt();
    this.listeners.clear();
  }
}

/** Load the config the page's settings panel starts from. */
export function freshConfig(cwd: string): Config {
  return { ...loadConfig(), workdir: cwd };
}
