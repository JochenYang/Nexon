import fs from "node:fs";
import path from "node:path";
import { RUNTIME_PROMPT, BASH_TOOL } from "./prompt.js";
import { loadConfig, newMeta, costOf, statusLine } from "./config.js";
import { OpenAIChatProvider, OpenAIJsonProvider, type Provider } from "./provider.js";
import { runBash, truncateMiddle, filterEnv, type BashResult } from "./bash.js";
import { Transcript } from "./transcript.js";
import { WorkspaceFingerprint } from "./workspace.js";
import { ProgressTracker, STALL_NUDGE, WRAP_UP_INSTRUCTION, commandShape } from "./progress.js";
import { compactTranscript } from "./compact.js";
import { isOverflow } from "./provider.js";
import type { Config, ChatMessage, Meta, RunResult, ToolCall } from "./types.js";

export interface AgentOptions {
  sessionDir: string;
  /** The first message. Omit for an interactive session: the page sends messages later. */
  task?: string;
  configPath?: string;
  configOverride?: Partial<Config>;
  provider?: Provider;
  useJsonProvider?: boolean;
  onEvent?: (kind: string, data: unknown) => void;
  /** Resume an existing session instead of overwriting its transcript. */
  resume?: boolean;
}

/** Options for one message in an interactive session. */
export interface SendOptions {
  /** Stop the turn when it fires: the model call and any running command are cancelled. */
  signal?: AbortSignal;
}

/** The whole harness: one ReAct loop, one tool, model-managed context. */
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

  constructor(opts: AgentOptions) {
    this.sessionDir = opts.sessionDir;
    this.cfg = { ...loadConfig(opts.configPath), ...(opts.configOverride ?? {}) };
    // Derive hardStop AFTER overrides so a changed threshold is always respected.
    if (!this.cfg.stallHardStop || this.cfg.stallHardStop <= this.cfg.stallThreshold) {
      this.cfg.stallHardStop = Math.max(this.cfg.stallThreshold + 1, this.cfg.stallThreshold * 2);
    }
    this.meta = newMeta();
    this.onEvent = opts.onEvent ?? (() => {});
    this.progress = new ProgressTracker({
      threshold: this.cfg.stallThreshold,
      hardStop: this.cfg.stallHardStop,
    });
    this.provider = opts.provider ?? (opts.useJsonProvider ? new OpenAIJsonProvider() : new OpenAIChatProvider());

    fs.mkdirSync(opts.sessionDir, { recursive: true });
    const logDir = path.join(opts.sessionDir, "log");
    const outputsDir = path.join(logDir, "outputs");
    fs.mkdirSync(outputsDir, { recursive: true });

    // Workspace fingerprint excludes the session dir: the harness writes the
    // transcript there every turn, and that must not look like "progress".
    this.workspace = new WorkspaceFingerprint(this.cfg.workdir, [this.sessionDir]);

    const transcriptPath = path.join(opts.sessionDir, "transcript.json");
    if (opts.resume && fs.existsSync(transcriptPath)) {
      // Resume: load the existing transcript rather than clobbering it.
      this.transcript = Transcript.load(transcriptPath);
    } else {
      if (fs.existsSync(transcriptPath)) {
        // Non-destructive by default: refuse to silently erase prior history.
        throw new Error(
          `[nexon] session already exists at ${transcriptPath}; pass resume:true (or --resume) to continue`,
        );
      }
      const system: ChatMessage = { role: "system", content: RUNTIME_PROMPT(transcriptPath) };
      const items: ChatMessage[] = [system];
      if (opts.task) items.push({ role: "user", content: opts.task });
      this.transcript = new Transcript(transcriptPath, items);
      this.transcript.save();
      if (opts.task) fs.writeFileSync(path.join(opts.sessionDir, "task.md"), opts.task + "\n", "utf8");
    }
  }

  private observe(kind: string, data: unknown): void {
    this.onEvent(kind, data);
  }

  /** Stop the turn that is running, if any. The next message starts a fresh turn. */
  interrupt(): void {
    this.abort?.abort();
  }

  /** A message sent while the model works: it is read on the model's next call. */
  steer(text: string): void {
    if (text.trim()) this.steerQueue.push(text);
  }

  /** Execute one bash tool call and return the tool-result message. */
  private async executeTool(tc: ToolCall, signal?: AbortSignal): Promise<ChatMessage> {
    this.meta.toolCalls++;
    // R13: never execute a hallucinated tool name as bash.
    if (tc.name !== "bash") {
      return { role: "tool", tool_call_id: tc.id, content: `[nexon] unknown tool: ${tc.name}` };
    }
    const cmd = tc.arguments.command;
    const timeout = typeof tc.arguments.timeout_s === "number" && tc.arguments.timeout_s > 0
      ? Math.min(tc.arguments.timeout_s, 600)
      : this.cfg.bashTimeoutS;

    if (!cmd) {
      return { role: "tool", tool_call_id: tc.id, content: "[nexon] bash: missing command; nothing was run" };
    }

    // Recursive Nexon: let the model spawn sub-agents via bash without guessing
    // a path, and cap the depth. True to FreeHand — still one tool, one loop.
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
    this.observe("tool_start", { name: "bash", args: { command: cmd, description: tc.arguments.description } });
    const res: BashResult = await runBash(cmd, this.cfg.workdir, timeout, env, signal);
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
    this.observe("tool_end", {
      name: "bash",
      args: { command: cmd, description: tc.arguments.description },
      output: body,
      ok: res.exitCode === 0 && !res.timedOut && !res.aborted,
      status: res.aborted ? "stopped" : res.timedOut ? `timed out after ${timeout}s` : `exit ${res.exitCode}`,
    });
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
      const r = await this.provider.chat(messages, [BASH_TOOL], this.cfg, undefined, {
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
    this.transcript.append({ role: "user", content: text });
    this.transcript.save();
    return this.loop(opts.signal);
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

        const t0 = Date.now();
        let reply;
        let compactedThisCall = 0;
        // Model call with overflow recovery: if the context is too large, compact
        // the transcript and retry (up to compactionMaxAttempts times).
        for (;;) {
          try {
            reply = await this.provider.chat(this.transcript.get(), [BASH_TOOL], this.cfg, (e) => {
              const ev = e as { type?: string; text?: string };
              if (ev?.type === "delta" && typeof ev.text === "string") this.observe("text", { delta: ev.text });
              this.observe("stream", e);
            }, { signal: controller.signal });
            break;
          } catch (err) {
            if (controller.signal.aborted) {
              this.observe("interrupted", {});
              return { reply: finalReply || lastReply, meta: this.meta, status: "interrupted" };
            }
            const msg = err instanceof Error ? err.message : String(err);
            if (this.cfg.compactionEnabled && isOverflow(err) && compactedThisCall < this.cfg.compactionMaxAttempts) {
              const result = await compactTranscript(this.transcript.get(), this.cfg.compactionKeepRecent);
              if (result) {
                this.transcript.replaceAll(result.items);
                this.meta.compactions++;
                compactedThisCall++;
                this.observe("compaction", { removed: result.removed, summaryChars: result.summaryChars, attempt: compactedThisCall });
                this.transcript.save();
                continue; // retry the model call with a smaller context
              }
            }
            this.observe("error", { message: msg });
            this.observe("turn_end", { status: "error" });
            return { reply: finalReply || lastReply || `[nexon] model call failed: ${msg}`, meta: this.meta, status: "error" };
          }
        }
        this.meta.modelLatencyMs += Date.now() - t0;
        this.meta.modelCalls++;
        this.meta.inputTokens += reply.usage.promptTokens;
        this.meta.cachedTokens += reply.usage.cachedPromptTokens ?? 0;
        this.meta.outputTokens += reply.usage.completionTokens;
        this.meta.costUsd += costOf(
          reply.usage.promptTokens,
          reply.usage.completionTokens,
          reply.usage.cachedPromptTokens ?? 0,
          this.cfg.pricing,
        );
        this.observe("model_call", { usage: reply.usage, toolCalls: reply.toolCalls.length });

        // Empty no-tool reply: retry instead of treating it as task completion;
        // never append the empty assistant turn (it would poison later requests).
        const isEmptyReply = reply.toolCalls.length === 0 && !String(reply.content ?? "").trim();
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
        this.transcript.append(assistant);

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
        for (const tc of reply.toolCalls) {
          this.observe("tool", { name: tc.name, command: tc.arguments.command });
          turnCommands.push(tc.arguments.command);
          const result = await this.executeTool(tc, controller.signal);
          this.transcript.append(result);
          this.observe("tool_result", { id: tc.id, chars: String(result.content).length });
          if (controller.signal.aborted) {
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

        // A message the person sent while this ran is read on the next call.
        while (this.steerQueue.length) {
          this.transcript.append({ role: "user", content: this.steerQueue.shift()! });
        }

        this.meta.turn++;
        this.transcript.append({
          role: "user",
          content: statusLine(this.meta, this.transcript.estimateTokens(), this.cfg),
        });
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
