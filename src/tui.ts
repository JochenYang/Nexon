/**
 * The interactive terminal UI: one conversation, one alternate screen.
 *
 * Design constraints:
 * - No new dependencies: the screen is redrawn by hand with a few ANSI escapes.
 * - The only entry points are the existing Agent API (`send`, `setGate`,
 *   `interrupt`) plus `decide`; nothing here relies on the agent's tool table or
 *   system prompt, which the caller may extend.
 * - The screen is a fixed layout (status row, conversation, input row) repainted
 *   on every meaningful change. Old lines scroll off the top; there is no pager.
 * - Restoring the terminal is the one thing that must never be skipped, so it
 *   lives in a single `dispose()` called from `startTui`'s `finally`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Agent } from "./agent.js";
import { expandCommand, listCommands } from "./commands.js";
import { MODES, decide, decideBuiltinTool, hasBuiltinVerdict, type PermissionMode } from "./policy.js";
import { isScratch, isTrusted, nexonHome } from "./session.js";
import { overlapMessage, workdirOverlapsHome } from "./unattended.js";
import { storedRuleVerdict } from "./permission-rules.js";
import { storedToolPolicies, toolPolicyFor } from "./tool-policies.js";
import { buildApprovalPreview, formatApprovalPreview, type ApprovalPreview } from "./approval-preview.js";
import { mailSendFingerprint } from "./tools/mail.js";
import { commandShape } from "./progress.js";
import { isFileTool } from "./tools/index.js";
import { closeCodeIndexManagers } from "./code-index/manager.js";
import type { Provider } from "./provider.js";
import type { RunResult } from "./types.js";

/** The injectable terminal streams; only the methods we actually use are listed. */
type TuiInput = NodeJS.ReadableStream & {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => void;
};
type TuiOutput = NodeJS.WritableStream & {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
};

export interface TuiOptions {
  /** Working directory for bash and the permission checks. Default: process.cwd(). */
  cwd?: string;
  /** Session directory. Default: a temp folder, or `<home>/tui-session` when `home` is given. */
  sessionDir?: string;
  /** NEXON_HOME. Used only to pick a persistent default session directory. */
  home?: string;
  /** Default: the provider the Agent builds from the loaded config. */
  provider?: Provider;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  model?: string;
  mode?: PermissionMode;
}

/** True only for a real terminal on both ends; a pipe is not a TUI. */
export function tuiAvailable(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): boolean {
  return Boolean(readFlag(input, "isTTY") && readFlag(output, "isTTY"));
}

function readFlag(stream: NodeJS.ReadableStream | NodeJS.WritableStream, key: "isTTY"): boolean {
  const value = (stream as { isTTY?: unknown })[key];
  return value === true;
}

const ENTER_ALT = "\x1b[?1049h\x1b[?25h";
const EXIT_ALT = "\x1b[0m\x1b[?25h\x1b[?1049l";
/** Tool output longer than this is cut in the card; the transcript still has all of it. */
const TOOL_OUTPUT_MAX = 800;
const MAX_ENTRIES = 400;

type Style = "plain" | "dim" | "cyan" | "green" | "red" | "yellow" | "bold";

const STYLE_CODES: Record<Style, string> = {
  plain: "",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  bold: "\x1b[1m",
};

type Entry =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "info"; text: string }
  | { kind: "error"; text: string }
  | {
    kind: "card";
    name: string;
    command: string;
    description?: string;
    status: string;
    ok?: boolean;
    output?: string;
    done: boolean;
  };

interface RenderedLine {
  text: string;
  style: Style;
}

/** One answer the person gives to an approval card. */
type ApprovalAnswer = "allow" | "deny";

interface PendingApproval {
  command: string;
  preview?: ApprovalPreview;
  resolve: (answer: ApprovalAnswer) => void;
  /** The built-in tool being asked about, when it is one; file tools are never allowed by shape. */
  toolName?: string;
  /** An ask that must be answered for this call alone (a mail send): no session shape either. */
  manual?: boolean;
}

/** Width of one code point in terminal cells; rough on purpose (CJK/full-width only). */
// shortcut: emoji sequences, combining marks and ambiguous-width characters count
// as one cell, so a line of them can wrap one cell early or late. Revisit if
// layout accuracy for such text matters.
function charWidth(cp: number): number {
  if (cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff)
  ) {
    return 2;
  }
  return 1;
}

/** C0/C1 controls and DEL, minus the two the layout itself understands. */
const UNSAFE_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Model replies, tool commands and tool output are untrusted text: a raw ESC,
 * BEL or CR would let them repaint the screen, retitle the window or write the
 * clipboard. Newlines and tabs survive (the layout handles them); a carriage
 * return becomes a newline so it cannot rewrite a line already on screen. The
 * escapes the TUI emits on purpose are added later, in `paint`/`buildFrame`.
 */
function safeText(text: string): string {
  return String(text ?? "").replace(/\r\n?/g, "\n").replace(UNSAFE_CONTROLS, "");
}

/** Same, for a row that has to stay one row: line breaks and tabs become spaces. */
function safeRow(text: string): string {
  return safeText(text).replace(/[\n\t]/g, " ");
}

/** Hard-wrap plain text (no ANSI) to a terminal width, preserving explicit newlines. */
function wrapPlain(text: string, width: number): string[] {
  const safeWidth = Math.max(1, width);
  const lines: string[] = [];
  const normalized = safeText(text).replace(/\t/g, "  ");
  for (const raw of normalized.split("\n")) {
    if (raw === "") {
      lines.push("");
      continue;
    }
    let current = "";
    let used = 0;
    for (const ch of Array.from(raw)) {
      const cells = charWidth(ch.codePointAt(0) ?? 0);
      if (used + cells > safeWidth && current !== "") {
        lines.push(current);
        current = "";
        used = 0;
      }
      current += ch;
      used += cells;
    }
    lines.push(current);
  }
  return lines;
}

/** Clip one visible line to a width, marking the cut. */
function clipLine(text: string, width: number): string {
  const safeWidth = Math.max(1, width);
  let used = 0;
  let out = "";
  for (const ch of Array.from(safeRow(text))) {
    const cells = charWidth(ch.codePointAt(0) ?? 0);
    if (used + cells > safeWidth - 1) return out + "…";
    out += ch;
    used += cells;
  }
  return out;
}

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function readableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim() || "未知错误";
}

/** A session directory that does not collide with the web sessions' folder. */
function defaultSessionDir(home?: string): string {
  const base = typeof home === "string" && home.trim() ? path.resolve(home) : "";
  if (base) return path.join(base, "tui-session");
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-tui-"));
}

class Tui {
  private readonly input: TuiInput;
  private readonly output: TuiOutput;
  private readonly cwd: string;
  /** Where the person's settings and rules live: the same store every other entry uses. */
  private readonly home: string;
  private readonly agent: Agent;
  private readonly decoder = new StringDecoder("utf8");
  private readonly colors: boolean;

  private mode: PermissionMode;
  private entries: Entry[] = [];
  private liveText = "";
  private lastAssistant = "";
  private openCard: Extract<Entry, { kind: "card" }> | null = null;

  private inputBuffer = "";
  private history: string[] = [];
  private historyIndex = -1;

  private submitted: string[] = [];
  private waiters: Array<() => void> = [];
  private busy = false;
  private abortRequested = false;
  private stopNext = false;
  private pendingApproval: PendingApproval | null = null;
  /** Command shapes the person allowed for the rest of this session with `a`. */
  private allowedShapes = new Set<string>();

  private exitRequested = false;
  private exitCode = 0;
  private rawSet = false;
  private disposed = false;
  private renderTimer: NodeJS.Timeout | null = null;

  private readonly onData = (chunk: Buffer | string): void => {
    try {
      this.handleKeys(this.decoder.write(chunk));
    } catch (error) {
      this.errorLine(readableError(error));
      this.renderNow();
    }
  };

  private readonly onEnd = (): void => {
    this.requestExit(0);
  };

  private readonly onError = (error: Error): void => {
    this.errorLine(readableError(error));
    this.requestExit(1);
  };

  constructor(opts: TuiOptions) {
    this.input = (opts.input ?? process.stdin) as TuiInput;
    this.output = (opts.output ?? process.stdout) as TuiOutput;
    this.cwd = path.resolve(typeof opts.cwd === "string" && opts.cwd.trim() ? opts.cwd : process.cwd());
    this.home = typeof opts.home === "string" && opts.home.trim() ? path.resolve(opts.home) : nexonHome();
    const requestedMode = typeof opts.mode === "string" ? opts.mode : "";
    this.mode = (MODES as string[]).includes(requestedMode) ? (requestedMode as PermissionMode) : "confirm";
    this.colors = this.output.isTTY === true && !("NO_COLOR" in process.env);

    const override: Record<string, string> = { workdir: this.cwd };
    if (typeof opts.model === "string" && opts.model.trim()) override.model = opts.model.trim();
    this.agent = new Agent({
      sessionDir: opts.sessionDir ?? defaultSessionDir(opts.home),
      configOverride: override,
      provider: opts.provider,
      // An interactive session continues the transcript if the folder already has one.
      resume: true,
      // A rendering bug must never take down a turn; it becomes one visible line.
      onEvent: (kind, data) => {
        try {
          this.onAgentEvent(kind, data);
        } catch (error) {
          this.errorLine(`界面渲染错误: ${readableError(error)}`);
        }
      },
    });
    this.agent.setGate((command, tool) => this.gate(command, tool));
  }

  async start(): Promise<number> {
    if (typeof this.input.setRawMode === "function") {
      this.input.setRawMode(true);
      this.rawSet = true;
    }
    this.input.on("data", this.onData);
    this.input.on("end", this.onEnd);
    this.input.on("error", this.onError);
    this.input.resume?.();
    this.write(ENTER_ALT);
    this.info("Nexon 交互模式。输入消息开始，/help 查看命令，Ctrl+D 退出。");
    this.renderNow();
    try {
      await this.pump();
    } finally {
      this.detachInput();
    }
    return this.exitCode;
  }

  /** Restore the terminal. Safe to call twice; called from startTui's finally. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Code-index workers do not hold the process open once idle, but a TUI session ending is the
    // moment to release their database handles and locks explicitly.
    void closeCodeIndexManagers().catch(() => undefined);
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    this.detachInput();
    if (this.pendingApproval) {
      const pending = this.pendingApproval;
      this.pendingApproval = null;
      pending.resolve("deny");
    }
    try {
      this.agent.interrupt();
    } catch {
      // Nothing to stop is not an error.
    }
    try {
      this.agent.dispose();
    } catch {
      // A worker that is already gone is not an error.
    }
    if (this.rawSet && typeof this.input.setRawMode === "function") {
      try {
        this.input.setRawMode(false);
      } catch {
        // A stream that went away cannot echo anyway.
      }
    }
    this.write(EXIT_ALT);
    this.input.pause?.();
  }

  // --- conversation pump -------------------------------------------------

  private async pump(): Promise<void> {
    while (!this.exitRequested) {
      const text = await this.nextSubmitted();
      if (text === null || this.exitRequested) break;
      try {
        if (text.startsWith("/")) await this.handleCommand(text);
        else await this.runTurn(text);
      } catch (error) {
        // One bad turn must not end the session: report it and keep reading.
        this.busy = false;
        this.errorLine(readableError(error));
        this.renderNow();
      }
    }
  }

  private async nextSubmitted(): Promise<string | null> {
    while (this.submitted.length === 0) {
      if (this.exitRequested) return null;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    return this.submitted.shift() ?? null;
  }

  private wake(): void {
    const waiting = this.waiters;
    this.waiters = [];
    for (const resolve of waiting) resolve();
  }

  private async runTurn(text: string): Promise<void> {
    if (this.stopNext) {
      this.stopNext = false;
      this.info("已取消发送。");
      this.renderNow();
      return;
    }
    this.busy = true;
    this.abortRequested = false;
    this.pushEntry({ kind: "user", text });
    this.renderNow();

    try {
      const result: RunResult = await this.agent.send(text);
      this.commitLive();
      const reply = String(result.reply ?? "").trim();

      if (result.status === "error") {
        this.errorLine(reply || "模型调用失败。");
      } else if (reply && reply !== this.lastAssistant) {
        this.pushEntry({ kind: "assistant", text: reply });
        this.lastAssistant = reply;
      }
      this.reportStatus(result);
    } finally {
      this.busy = false;
      this.abortRequested = false;
      this.liveText = "";
      this.openCard = null;
      this.renderNow();
    }
  }

  private reportStatus(result: RunResult): void {
    switch (result.status) {
      case "done":
        return;
      case "interrupted":
        // Ctrl+C already printed a line; a non-approval interruption gets one here.
        if (!this.abortRequested) this.info("回合已打断。");
        return;
      case "max_turns":
        this.info("回合达到最大轮数上限，已停止。");
        return;
      case "max_cost":
        this.info("回合达到成本上限，已停止。");
        return;
      case "stalled":
        this.info("模型无进展，已被停止。");
        return;
      case "empty_replies":
        this.info("模型连续返回空回复，已停止。");
        return;
      case "error":
        return;
    }
  }

  // --- permission gate ---------------------------------------------------

  /** Whether this folder may run tools: no home overlap, and trusted (or a scratch workspace). */
  private folderTrusted(): "ok" | "overlap" | "untrusted" {
    if (workdirOverlapsHome(this.home, this.cwd)) return "overlap";
    try {
      return isTrusted(this.cwd, this.home) || isScratch(this.cwd, this.home) ? "ok" : "untrusted";
    } catch {
      return "untrusted";
    }
  }

  /** The permission mode decides; `ask` becomes a y/n prompt in the input row. */
  private async gate(command: string, tool?: { name: string; args: unknown }): Promise<"allow" | "deny"> {
    if (typeof command !== "string" || !command.trim()) return "allow";
    const folder = this.folderTrusted();
    if (folder === "overlap") {
      this.info(`未运行（${overlapMessage(this.home, this.cwd)}）: ${command}`);
      this.renderNow();
      return "deny";
    }
    if (folder === "untrusted") {
      this.info(`未运行（文件夹 "${this.cwd}" 尚未信任；请先在桌面端或网页端信任这个文件夹）: ${command}`);
      this.renderNow();
      return "deny";
    }
    const gated = tool !== undefined && hasBuiltinVerdict(tool.name);
    const verdict = gated
      ? decideBuiltinTool(tool!.name, tool!.args, this.mode, this.cwd, undefined, this.home, this.agent.sessionDir)
      : decide(command, this.mode, this.cwd, undefined, this.home);
    const toolArgs = tool && typeof tool.args === "object" && tool.args !== null && !Array.isArray(tool.args)
      ? tool.args as Record<string, unknown>
      : {};
    // The person's own rules apply here exactly as they do in the window: a deny refuses, an
    // allow answers a question — unless the policy marked the ask manual (mail send) — and a list
    // that cannot be read refuses rather than vanishing.
    const storedRule = storedRuleVerdict(
      this.home,
      this.mode,
      tool?.name ?? "bash",
      command,
      toolArgs,
      verdict,
    );
    const ruleAnswers = storedRule !== undefined && !(storedRule.action === "allow" && verdict.manual === true);
    let ruled: { action: "allow" | "ask" | "deny"; message?: string; reason?: string } =
      ruleAnswers ? storedRule! : verdict;
    const savedPolicy = storedToolPolicies(this.home);
    if (savedPolicy.error) {
      this.info(`未运行（工具策略无法读取：${savedPolicy.error}）: ${command}`);
      this.renderNow();
      return "deny";
    }
    const toolPolicy = toolPolicyFor(savedPolicy.policies, tool?.name ?? "bash");
    if (ruled.action === "allow") {
      if (toolPolicy === "always_ask") ruled = { action: "ask", reason: "confirm" };
      else return "allow";
    }
    if (ruled.action === "ask" && toolPolicy === "always_allow" && this.mode !== "plan" && verdict.manual !== true) return "allow";
    if (ruled.action === "deny") {
      // A credential read is refused by policy in every mode; the mode's own name would mislead.
      this.info(ruled.message
        ? `未运行（${ruled.message}）: ${command}`
        : verdict.reason === "credential"
          ? `凭据文件不读取（任何模式都不允许）: ${command}`
          : verdict.message
            ? `未运行（${verdict.message}）: ${command}`
            : `${this.mode} 模式未运行: ${command}`);
      this.renderNow();
      return "deny";
    }
    // "Always allow this shape" must not carry over to a network call, a broad read, a file
    // tool or a deletion: one fetch stands for every host and every payload, one glob for every
    // file it can match, a shape for `write`/`edit` has no path left in it, and a deletion
    // approved once is not a standing permission to delete anything like it.
    if (verdict.reason !== "network" && verdict.reason !== "broad" && verdict.reason !== "dangerous"
      && verdict.manual !== true
      && !isFileTool(tool?.name ?? "") && this.allowedShapes.has(commandShape(command))) return "allow";
    const mailOptions = { home: this.home, workdir: this.cwd, extraDirs: this.agent.getExtraDirs() };
    const mailFingerprint = tool?.name === "mail" && toolArgs.action === "send"
      ? mailSendFingerprint(tool.args, mailOptions)
      : undefined;
    if (mailFingerprint && !mailFingerprint.ok) {
      this.info(`邮件发送被拒绝（无法核对发件账号、收件人或附件：${mailFingerprint.error}）`);
      this.renderNow();
      return "deny";
    }
    const mailApprovalHash = mailFingerprint?.hash;
    const decision = await this.askApproval(
      command,
      tool ? buildApprovalPreview(tool, { home: this.home }) : undefined,
      tool?.name,
      verdict.manual === true,
    );
    if (decision !== "allow") return "deny";
    if (mailApprovalHash !== undefined) {
      const now = tool?.name === "mail"
        ? mailSendFingerprint(tool.args, mailOptions)
        : undefined;
      if (!now?.ok || now.hash !== mailApprovalHash) {
        this.info("审批后复核拒绝（发件账号、收件人、正文或附件在审批期间发生变化）");
        this.renderNow();
        return "deny";
      }
    }
    // Re-check policy after approval: a rule added or a policy file broken while the prompt was
    // open refuses the call instead of running on a stale answer.
    const afterRule = storedRuleVerdict(this.home, this.mode, tool?.name ?? "bash", command, toolArgs, verdict) ?? verdict;
    const afterPolicy = storedToolPolicies(this.home);
    if (afterPolicy.error || afterRule.action === "deny") {
      this.info(`审批后复核拒绝（${afterPolicy.error ?? afterRule.message ?? "策略已变化"}）: ${command}`);
      this.renderNow();
      return "deny";
    }
    return "allow";
  }

  private askApproval(command: string, preview?: ApprovalPreview, toolName?: string, manual?: boolean): Promise<ApprovalAnswer> {
    return new Promise((resolve) => {
      this.pendingApproval = { command, preview, resolve, toolName, ...(manual ? { manual: true } : {}) };
      if (preview) this.info(formatApprovalPreview(preview));
      this.renderNow();
    });
  }

  private answerApproval(answer: "y" | "n" | "a"): void {
    const pending = this.pendingApproval;
    if (!pending) return;
    this.pendingApproval = null;
    if (answer === "n") {
      this.info(`已拒绝（未运行）: ${pending.command}`);
      this.renderNow();
      pending.resolve("deny");
      return;
    }
    if (answer === "a" && pending.manual) {
      this.info(`已允许本次（该操作每次都要确认，不放行同类）: ${pending.command}`);
    } else if (answer === "a" && !isFileTool(pending.toolName ?? "")) {
      this.allowedShapes.add(commandShape(pending.command));
      this.info(`本会话放行同类命令: ${pending.command}`);
    } else if (answer === "a") {
      // A file tool's shape has no path in it: allowing it "for this session" would allow every
      // path, so the answer is taken as this one call.
      this.info(`已允许（文件工具不放行同类）: ${pending.command}`);
    } else {
      this.info(`已允许: ${pending.command}`);
    }
    this.renderNow();
    pending.resolve("allow");
  }

  // --- input -------------------------------------------------------------

  private handleKeys(text: string): void {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];

      if (ch === "\x1b") {
        if (text[i + 1] === "[" && (text[i + 2] === "A" || text[i + 2] === "B")) {
          if (text[i + 2] === "A") this.historyPrev();
          else this.historyNext();
          i += 2;
          continue;
        }
        // Swallow any other escape sequence (function keys, bracketed paste markers).
        // shortcut: an escape sequence split across two data chunks is dropped /
        // arrow keys arrive whole on every real terminal; revisit only if pasted
        // control sequences need to be preserved.
        let j = i + 1;
        while (j < text.length && !/[A-Za-z~]/.test(text[j])) j++;
        i = j;
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        this.submit();
        continue;
      }
      if (ch === "\x7f" || ch === "\b") {
        if (this.pendingApproval) continue;
        // Delete one whole code point: dropping a single UTF-16 unit would
        // leave half of a surrogate pair (an emoji) as an unpaired surrogate.
        const chars = Array.from(this.inputBuffer);
        chars.pop();
        this.inputBuffer = chars.join("");
        this.historyIndex = -1;
        this.renderNow();
        continue;
      }
      if (ch === "\x03") {
        this.ctrlC();
        continue;
      }
      if (ch === "\x04") {
        this.requestExit(0);
        continue;
      }
      if (ch < " ") continue;

      if (this.pendingApproval) {
        const answer = ch.toLowerCase();
        if (answer === "y" || answer === "n" || answer === "a") this.answerApproval(answer);
        continue;
      }

      this.inputBuffer += ch;
      this.historyIndex = -1;
      this.renderNow();
    }
  }

  private submit(): void {
    if (this.pendingApproval) return;
    const text = this.inputBuffer.trim();
    this.inputBuffer = "";
    this.historyIndex = -1;
    if (!text) {
      this.renderNow();
      return;
    }
    if (this.history[this.history.length - 1] !== text) this.history.push(text);
    this.submitted.push(text);
    this.renderNow();
    this.wake();
  }

  private historyPrev(): void {
    if (!this.history.length) return;
    this.historyIndex = this.historyIndex < 0 ? this.history.length - 1 : Math.max(0, this.historyIndex - 1);
    this.inputBuffer = this.history[this.historyIndex] ?? "";
    this.renderNow();
  }

  private historyNext(): void {
    if (this.historyIndex < 0) return;
    this.historyIndex += 1;
    if (this.historyIndex >= this.history.length) {
      this.historyIndex = -1;
      this.inputBuffer = "";
    } else {
      this.inputBuffer = this.history[this.historyIndex] ?? "";
    }
    this.renderNow();
  }

  private ctrlC(): void {
    if (this.pendingApproval) {
      this.answerApproval("n");
      this.abortRequested = true;
      this.agent.interrupt();
      return;
    }
    if (this.busy) {
      this.abortRequested = true;
      this.agent.interrupt();
      this.info("已打断当前回合。");
      this.renderNow();
      return;
    }
    if (this.submitted.length > 0) {
      // A message is queued but the turn has not started: cancel it instead of exiting.
      this.stopNext = true;
      this.submitted = [];
      this.info("已取消待发送的消息。");
      this.renderNow();
      return;
    }
    if (this.inputBuffer) {
      this.inputBuffer = "";
      this.renderNow();
      return;
    }
    this.requestExit(0);
  }

  private requestExit(code: number): void {
    if (this.exitRequested) return;
    this.exitRequested = true;
    this.exitCode = code;
    if (this.pendingApproval) {
      const pending = this.pendingApproval;
      this.pendingApproval = null;
      pending.resolve("deny");
    }
    try {
      this.agent.interrupt();
    } catch {
      // Already idle.
    }
    this.wake();
  }

  // --- slash commands ----------------------------------------------------

  private async handleCommand(text: string): Promise<void> {
    const splitAt = text.search(/\s/);
    const rawName = splitAt < 0 ? text : text.slice(0, splitAt);
    const name = rawName.toLowerCase();
    const arg = splitAt < 0 ? "" : text.slice(splitAt + 1).trim();

    switch (name) {
      case "/help": {
        // Template commands come from the shared catalog, the same list the desktop slash panel
        // offers, with the argument shape each one expects.
        const templates = listCommands({ cwd: this.cwd, home: this.home, trusted: this.folderTrusted() === "ok" })
          .filter((command) => command.body.trim() !== "" && command.error === undefined && command.name !== "compact");
        const templateLines = templates.map((command) =>
          `/${command.name}${command.argumentHint ? ` ${command.argumentHint}` : ""}  ${command.description}`);
        this.info([
          "/help  显示本帮助",
          "/exit  退出交互模式",
          "/clear  清屏（不删除会话）",
          `/mode <${MODES.join("|")}>  切换权限模式`,
          "/model <name>  切换模型",
          "/interrupt  打断当前回合（同 Ctrl+C）",
          "/cwd  显示当前目录",
          ...templateLines,
        ].join("\n"));
        break;
      }
      case "/exit":
        this.requestExit(0);
        return;
      case "/clear":
        this.entries = [];
        this.liveText = "";
        this.openCard = null;
        this.write("\x1b[2J\x1b[H");
        this.info("已清屏（会话与历史记录保留）。");
        break;
      case "/mode": {
        const wanted = arg.toLowerCase();
        if ((MODES as string[]).includes(wanted)) {
          this.mode = wanted as PermissionMode;
          this.info(`权限模式已切换为 ${this.mode}。`);
        } else {
          this.info(`用法: /mode <${MODES.join("|")}>（当前 ${this.mode}）`);
        }
        break;
      }
      case "/model":
        if (!arg) {
          this.info(`用法: /model <name>（当前 ${this.agent.cfg.model}）`);
        } else {
          this.agent.cfg.model = arg;
          this.info(`模型已切换为 ${arg}。`);
        }
        break;
      case "/interrupt":
        if (this.busy) {
          this.abortRequested = true;
          this.agent.interrupt();
          this.info("已打断当前回合。");
        } else {
          this.info("当前没有进行中的回合。");
        }
        break;
      case "/cwd":
        this.info(`当前目录: ${this.cwd}`);
        break;
      default: {
        // A resource command is expanded exactly as the desktop slash panel expands it and sent
        // as the person's turn; an unknown name keeps the help hint.
        const command = listCommands({ cwd: this.cwd, home: this.home, trusted: this.folderTrusted() === "ok" })
          .find((row) => row.name === name.slice(1) && row.body.trim() !== "" && row.error === undefined);
        if (!command) {
          this.info(`未知命令: ${name}。输入 /help 查看可用命令。`);
          break;
        }
        this.renderNow();
        await this.runTurn(expandCommand(command, arg));
        return;
      }
    }
    this.renderNow();
  }

  // --- agent events ------------------------------------------------------

  private onAgentEvent(kind: string, data: unknown): void {
    const payload = objectOf(data);

    switch (kind) {
      case "text": {
        const delta = typeof payload.delta === "string" ? payload.delta : "";
        if (!delta) return;
        this.liveText += delta;
        this.scheduleRender();
        return;
      }
      case "model_call":
      case "done":
        // The streamed text is complete once the call returns; keep it as one entry.
        this.commitLive();
        this.renderNow();
        return;
      case "tool_start": {
        const args = objectOf(payload.args);
        const card: Extract<Entry, { kind: "card" }> = {
          kind: "card",
          name: typeof payload.name === "string" && payload.name ? payload.name : "bash",
          command: typeof args.command === "string" ? args.command : "",
          description: typeof args.description === "string" ? args.description : undefined,
          status: "running",
          done: false,
        };
        this.pushEntry(card);
        this.openCard = card;
        this.renderNow();
        return;
      }
      case "tool_end": {
        const args = objectOf(payload.args);
        const output = typeof payload.output === "string" ? payload.output : "";
        const status = typeof payload.status === "string" && payload.status ? payload.status : "exit 0";
        const ok = payload.ok !== false;
        const card = this.openCard;
        if (card) {
          card.status = status;
          card.ok = ok;
          card.output = output;
          card.done = true;
          if (!card.command && typeof args.command === "string") card.command = args.command;
          this.openCard = null;
        } else {
          this.pushEntry({
            kind: "card",
            name: typeof payload.name === "string" && payload.name ? payload.name : "bash",
            command: typeof args.command === "string" ? args.command : "",
            status,
            ok,
            output,
            done: true,
          });
        }
        this.renderNow();
        return;
      }
      case "interrupted":
        this.commitLive();
        this.renderNow();
        return;
      case "context_edit":
      case "compaction":
      case "stall_warning":
        // Context management is worth a dim line but not a modal.
        this.renderNow();
        return;
      default:
        return;
    }
  }

  private commitLive(): void {
    const text = this.liveText.trim();
    this.liveText = "";
    if (!text) return;
    this.lastAssistant = text;
    this.pushEntry({ kind: "assistant", text });
  }

  // --- rendering ---------------------------------------------------------

  private width(): number {
    const columns = typeof this.output.columns === "number" ? this.output.columns : 0;
    return Math.max(20, (columns > 0 ? Math.floor(columns) : 80) - 1);
  }

  private height(): number {
    const rows = typeof this.output.rows === "number" ? this.output.rows : 0;
    return Math.max(6, rows > 0 ? Math.floor(rows) : 24);
  }

  private scheduleRender(): void {
    if (this.disposed || this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this.renderFrame();
    }, 16);
  }

  private renderNow(): void {
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    this.renderFrame();
  }

  private renderFrame(): void {
    if (this.disposed) return;
    this.write(this.buildFrame());
  }

  private buildFrame(): string {
    // Deliberate full repaint instead of scroll regions: it is the smallest thing
    // that keeps a fixed header/conversation/input layout on every terminal, and
    // the spec asks for no pager. The cost is a flicker on very long replies.
    const width = this.width();
    const rows = this.height();
    const bodyBudget = Math.max(1, rows - 3);

    const body: RenderedLine[] = [];
    for (const entry of this.entries) body.push(...renderEntry(entry, width));
    if (this.liveText) {
      for (const line of wrapPlain(this.liveText, width)) body.push({ text: line, style: "plain" });
    }
    const visible = body.slice(-bodyBudget);
    const padding = Math.max(0, bodyBudget - visible.length);

    const lines: string[] = [];
    lines.push(this.paint("bold", clipLine(this.headerText(), width)));
    lines.push(this.paint("dim", "─".repeat(width)));
    for (let i = 0; i < padding; i++) lines.push("");
    for (const line of visible) lines.push(this.paint(line.style, line.text));
    lines.push(this.inputRow(width));

    return "\x1b[H\x1b[2J" + lines.join("\r\n");
  }

  private headerText(): string {
    const meta = this.agent.meta;
    const tokens = this.agent.transcript.estimateTokens();
    return `nexon · ${this.agent.cfg.model} · ${this.mode} · ${this.cwd} · ctx ${tokens} · tok ${meta.inputTokens}/${meta.outputTokens}`;
  }

  private inputRow(width: number): string {
    if (this.pendingApproval) {
      const command = this.pendingApproval.command.replace(/\s+/g, " ").trim();
      const head = isFileTool(this.pendingApproval.toolName ?? "") ? "允许执行? y/n  $ " : "允许执行? y/n/a  $ ";
      return this.paint("yellow", clipLine(head + command, width));
    }
    const prompt = this.busy ? "… " : "› ";
    const text = prompt + this.inputBuffer;
    const shown = text.length > width ? "…" + text.slice(text.length - (width - 1)) : text;
    return this.paint(this.busy ? "dim" : "cyan", clipLine(shown, width));
  }

  private paint(style: Style, text: string): string {
    if (!this.colors || style === "plain" || !STYLE_CODES[style]) return text;
    return `${STYLE_CODES[style]}${text}\x1b[0m`;
  }

  private write(text: string): void {
    try {
      this.output.write(text);
    } catch {
      // A closed terminal cannot be written to; exiting is the caller's call.
    }
  }

  // --- small helpers -----------------------------------------------------

  private pushEntry(entry: Entry): void {
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
  }

  private info(text: string): void {
    this.pushEntry({ kind: "info", text });
  }

  private errorLine(text: string): void {
    this.pushEntry({ kind: "error", text });
  }

  private detachInput(): void {
    this.input.removeListener("data", this.onData);
    this.input.removeListener("end", this.onEnd);
    this.input.removeListener("error", this.onError);
  }
}

/** Turn one entry into styled lines at a given width. */
function renderEntry(entry: Entry, width: number): RenderedLine[] {
  switch (entry.kind) {
    case "user":
      return wrapPlain(`› ${entry.text}`, width).map((text) => ({ text, style: "cyan" as const }));
    case "assistant":
      return wrapPlain(entry.text, width).map((text) => ({ text, style: "plain" as const }));
    case "info":
      return wrapPlain(entry.text, width).map((text) => ({ text, style: "dim" as const }));
    case "error":
      return wrapPlain(`! ${entry.text}`, width).map((text) => ({ text, style: "red" as const }));
    case "card": {
      const style: Style = !entry.done ? "yellow" : entry.ok ? "green" : "red";
      const head = entry.done ? `${entry.name} · ${entry.status}` : `${entry.name} · running`;
      const lines: RenderedLine[] = [{ text: clipLine(`┌─ ${head}`, width), style }];
      const command = entry.command || "(no command)";
      wrapPlain(command, Math.max(1, width - 4)).forEach((line, index) => {
        lines.push({ text: `${index === 0 ? "│ $ " : "│   "}${line}`, style: "plain" });
      });
      if (entry.done) {
        const output = entry.output ?? "";
        const shown = output.length > TOOL_OUTPUT_MAX ? output.slice(0, TOOL_OUTPUT_MAX) : output;
        for (const line of wrapPlain(shown, Math.max(1, width - 2))) {
          lines.push({ text: `│ ${line}`, style: "plain" });
        }
        if (output.length > TOOL_OUTPUT_MAX) {
          lines.push({ text: `│ … 其余 ${output.length - TOOL_OUTPUT_MAX} 字符已省略`, style: "dim" });
        }
      }
      lines.push({ text: "└─", style });
      return lines;
    }
  }
}

/**
 * Enter the interactive terminal UI. Never throws: a fatal setup error is
 * printed as one readable line and reported as exit code 1.
 */
export async function startTui(opts: TuiOptions = {}): Promise<{ code: number }> {
  const output = opts.output ?? process.stdout;
  let tui: Tui | null = null;
  try {
    tui = new Tui(opts);
    const code = await tui.start();
    return { code };
  } catch (error) {
    const message = readableError(error);
    try {
      output.write(`nexon: ${safeRow(message)}\n`);
    } catch {
      // The stream may already be gone; there is nowhere left to report to.
    }
    return { code: 1 };
  } finally {
    if (tui) tui.dispose();
  }
}
