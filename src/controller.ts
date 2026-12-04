import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Agent } from "./agent.js";
import { SessionStore, type SessionRecord } from "./session.js";
import { runBash, filterEnv } from "./bash.js";
import { loadConfig } from "./config.js";
import type { Provider } from "./provider.js";
import type { Config, ChatMessage } from "./types.js";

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
}

const HISTORY_TYPES = new Set([
  "user", "assistant", "tool", "finish", "compaction", "interrupt", "turn_end", "changes", "context_edit", "shared",
]);

/** Run git in a folder; "" when it is not a repository or git is missing. */
function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true });
  return r.status === 0 ? String(r.stdout ?? "") : "";
}

export function gitRoot(cwd: string): string | null {
  const out = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  return out || null;
}

/** The working directory's changes, as the page's "files changed" chip shows them. */
export function workingChanges(cwd: string): { files: { path: string; added: number; deleted: number }[]; patch: string; label: string } {
  if (!gitRoot(cwd)) return { files: [], patch: "", label: "" };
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
  busy = false;
  stopping = false;
  since: number | null = null;
  private queue: { id: string; text: string; mode: string }[] = [];
  private pending: Record<string, unknown> = {};

  constructor(opts: ControllerOptions) {
    this.id = opts.id;
    this.cwd = opts.cwd;
    this.store = opts.store;
    const dir = opts.store.dir(opts.id);
    this.journal = path.join(dir, "log", "journal.jsonl");
    const record = opts.store.get(opts.id);
    this.asked = record?.asked ?? 0;
    const hasTranscript = fs.existsSync(path.join(dir, "transcript.json"));
    this.agent = new Agent({
      sessionDir: dir,
      configPath: opts.configPath,
      configOverride: { workdir: opts.cwd, ...(opts.configOverride ?? {}) },
      provider: opts.provider,
      resume: hasTranscript,
      onEvent: (kind, data) => this.onAgentEvent(kind, data),
    });
    this.agent.meta.turn = record?.turns ?? 0;
  }

  private info(): SessionRecord | null {
    return this.store.get(this.id);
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
      case "text":
        this.liveText += String(d.delta ?? "");
        this.emit({ type: "text", delta: String(d.delta ?? "") });
        break;
      case "model_call": {
        if (this.liveText.trim()) {
          this.emit({ type: "assistant", text: this.liveText, at: Date.now() / 1000 });
        }
        this.liveText = "";
        this.emit({ type: "model_call", turn: this.agent.meta.turn });
        this.patch({ turns: this.agent.meta.modelCalls });
        break;
      }
      case "tool_start":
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
        });
        break;
      }
      case "context_edit":
        this.emit({ type: "context_edit", you: false,
          note: `context is now ${String(d.tokens ?? 0)} tokens`, state: this.state() });
        break;
      case "compaction":
        this.emit({ type: "compaction", note: "Context compacted.", state: this.state() });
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
      reasoning_effort: "",
      compaction: "auto",
      progress_updates: true,
      next_question: false,
      suggestion_turn: null,
      provider: "openai-chat",
      models_scope: "config",
      account: cfg.apiBase,
      context_tokens: tokens,
      context_window: window,
      context_share: window ? Math.min(1, tokens / window) : null,
      cost: m.inputTokens ? `$${m.costUsd.toFixed(2)}` : "",
      model_calls: m.modelCalls,
      since: this.since,
      steer: true,
      commands: m.bashCalls,
      items: this.agent.transcript.get().length,
      undo_off: "Nexon keeps no file checkpoints yet",
      queued: this.queue.map((q) => q.text),
      queued_messages: this.queue.map((q) => ({ id: q.id, text: q.text, mode: q.mode })),
      pending: this.pending,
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
    return workingChanges(this.cwd);
  }

  /**
   * Send one message. While the model works, "steer" is read on its next call
   * and "queue" waits for the turn to end; the page shows both where they are.
   */
  send(text: string, mode = "steer"): { result: string } {
    const clean = String(text ?? "");
    if (!clean.trim()) return { result: "empty" };
    if (this.busy) {
      if (mode === "steer") {
        this.agent.steer(clean);
        this.asked += 1;
        this.patch({ asked: this.asked });
        const ev: UiEvent = { type: "user", text: clean, n: this.asked, at: Date.now() / 1000 };
        this.emit(ev);
        return { result: "steered" };
      }
      const entry = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, text: clean, mode };
      this.queue.push(entry);
      this.emit({ type: "queue_changed", state: this.state() });
      return { result: "queued" };
    }
    void this.runTurn(clean);
    return { result: "sent" };
  }

  /** Take a queued message back, before the turn reaches it. */
  unqueue(text: string, queueId = ""): { state: Record<string, unknown> } {
    const at = this.queue.findIndex((q) => (queueId ? q.id === queueId : q.text === text));
    const removed = at >= 0 ? this.queue.splice(at, 1)[0] : null;
    this.emit({ type: "unqueued", text, queue_id: removed?.id ?? null, state: this.state() });
    return { state: this.state() };
  }

  /** Stop the turn that is running. */
  interrupt(): void {
    if (!this.busy) return;
    this.stopping = true;
    this.emit({ type: "stopping", state: this.state() });
    this.agent.interrupt();
  }

  /** A command the person ran with `!`, in this session's folder. */
  async shell(command: string, share = true): Promise<{ ok: true }> {
    this.emit({ type: "shell_start", command });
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

  private async runTurn(text: string): Promise<void> {
    this.busy = true;
    this.stopping = false;
    this.since = Date.now() / 1000;
    this.asked += 1;
    this.patch({ asked: this.asked });
    const info = this.info();
    if (info && !info.title) this.patch({ title: text.replace(/\s+/g, " ").slice(0, 60) });
    this.emit({ type: "user", text, n: this.asked, at: this.since });
    this.emit({ type: "title", title: this.info()?.title ?? "" });
    try {
      const result = await this.agent.send(text);
      const status = result.status === "done" ? "done"
        : result.status === "interrupted" ? "interrupted"
          : result.status === "max_turns" ? "stopped_max_turns"
            : result.status === "max_cost" ? "stopped_max_cost" : "error";
      const summary = status === "error" ? result.reply : "";
      this.emit({ type: "turn_end", status, summary, at: Date.now() / 1000, state: this.state() });
      const changed = this.changes().files;
      if (changed.length) this.emit({ type: "changes", files: changed, commit: null, to: null });
    } finally {
      this.busy = false;
      this.stopping = false;
      this.since = null;
      this.liveText = "";
      this.patch({ turns: this.agent.meta.turn });
      this.emit({ type: "idle", state: this.state() });
      const next = this.queue.shift();
      if (next) {
        this.emit({ type: "queue_changed", state: this.state() });
        void this.runTurn(next.text);
      }
    }
  }

  /** The model or the effort, chosen while the model works: set when the turn is over. */
  configure(key: string, value: unknown): { state: Record<string, unknown> } {
    if (key === "model" && typeof value === "string" && value) {
      this.agent.cfg.model = value;
      this.patch({ model: value });
    }
    return { state: this.state() };
  }

  close(): void {
    this.agent.interrupt();
    this.listeners.clear();
  }
}

/** Load the config the page's settings panel starts from. */
export function freshConfig(cwd: string): Config {
  return { ...loadConfig(), workdir: cwd };
}
