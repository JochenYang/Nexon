/**
 * Small, dependency-free contracts shared by the kernel's tool, approval, event and budget paths.
 * They keep a decision's shape explicit so callers route on codes and closed values rather than
 * parsing message text or re-deriving state.
 */

import crypto from "node:crypto";

/** Closed outcomes of one approval request: only an explicit allow lets the call run. */
export type ApprovalOutcome = "allow-once" | "allow-session" | "allow-always" | "allow-scope" | "deny" | "no-answer";

export function normalizeApprovalOutcome(value: unknown): ApprovalOutcome {
  if (value === true || value === "allow-once") return "allow-once";
  if (value === "allow-session" || value === "allow-scope" || value === "session" || value === "scope") return "allow-session";
  if (value === "allow-always" || value === "always") return "allow-always";
  if (value === "no-answer") return "no-answer";
  return "deny";
}

export function approvalOutcomeAllows(outcome: ApprovalOutcome): boolean {
  return outcome === "allow-once" || outcome === "allow-session" || outcome === "allow-always" || outcome === "allow-scope";
}

/** Stable codes for tool failures; UI, retry and replay route on these, never on text. */
export type ToolErrorCode =
  | "tool-denied"
  | "tool-refused"
  | "tool-timeout"
  | "tool-cancelled"
  | "tool-not-found"
  | "tool-failed";

export function classifyToolFailure(input: {
  ok: boolean;
  timedOut?: boolean;
  aborted?: boolean;
  outcome?: string;
  code?: string;
}): ToolErrorCode | null {
  if (input.ok) return null;
  if (input.code === "tool-denied" || input.code === "tool-refused" || input.code === "tool-not-found") return input.code;
  if (input.timedOut || input.outcome === "timeout") return "tool-timeout";
  if (input.aborted || input.outcome === "aborted") return "tool-cancelled";
  if (input.outcome === "invalid" || input.outcome === "unavailable" || input.outcome === "connection-failed") {
    return "tool-refused";
  }
  return "tool-failed";
}

/**
 * Events that may shape model history. Everything else in the journal is log-only (audit,
 * diagnostics, transient attempts) and must never be projected into a request.
 */
const SURFACE_EVENT_TYPES = new Set([
  "user", "assistant", "tool", "reasoning", "system", "tool_call", "tool_result",
  "note", "checkpoint", "retract", "changes",
]);

export function isSurfaceEvent(type: string): boolean {
  return SURFACE_EVENT_TYPES.has(type);
}

/** Tracks a skill directory's listing: unchanged emits nothing, an emptied listing emits an empty one. */
export class SkillDirectoryTracker {
  private digest: string | null = null;

  update(rows: Array<{ name: string; description?: string; file?: string }>): { changed: boolean; digest: string; empty: boolean; names: string[] } {
    const normalized = [...rows]
      .map((row) => ({ name: row.name, description: row.description ?? "", file: row.file ?? "" }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const digest = crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
    const changed = digest !== this.digest;
    this.digest = digest;
    return { changed, digest, empty: normalized.length === 0, names: normalized.map((row) => row.name) };
  }
}

/** One token estimate used for budget decisions: 4 characters per token, never negative. */
export function estimateTokens(text: string): number {
  return Math.ceil(Math.max(0, text.length) / 4);
}

/**
 * Fits text into a character budget by keeping head and tail and naming where the full value
 * lives. A value that already fits is returned unchanged.
 */
export function fitTextBudget(
  text: string,
  maxChars: number,
  fullPath?: string,
): { text: string; truncated: boolean; keptHead: number; keptTail: number; fullPath?: string } {
  if (text.length <= maxChars) {
    return { text, truncated: false, keptHead: text.length, keptTail: 0, ...(fullPath ? { fullPath } : {}) };
  }
  if (maxChars <= 0) return { text: "", truncated: true, keptHead: 0, keptTail: 0, ...(fullPath ? { fullPath } : {}) };
  const notice = fullPath ? `\n[… shortened; full text: ${fullPath}]\n` : "\n[… shortened]\n";
  if (maxChars <= notice.length) {
    return { text: text.slice(0, maxChars), truncated: true, keptHead: maxChars, keptTail: 0, ...(fullPath ? { fullPath } : {}) };
  }
  const room = Math.max(0, maxChars - notice.length);
  const head = Math.ceil(room * 0.6);
  const tail = Math.max(0, room - head);
  const out = `${text.slice(0, head)}${notice}${tail > 0 ? text.slice(text.length - tail) : ""}`;
  return { text: out, truncated: true, keptHead: head, keptTail: tail, ...(fullPath ? { fullPath } : {}) };
}

/** Ordered, monotonic tool pipeline: pre-transform → guards → execute → post → finalize. */
export interface ToolPipelineStage<TArgs, TResult> {
  pre?: (args: TArgs) => TArgs | Promise<TArgs>;
  guards?: Array<(args: TArgs) => string | null | Promise<string | null>>;
  execute: (args: TArgs) => Promise<TResult>;
  post?: (result: TResult) => TResult;
  finalize?: (result: TResult) => TResult;
}

export async function runToolPipeline<TArgs, TResult>(
  initial: TArgs,
  stage: ToolPipelineStage<TArgs, TResult>,
): Promise<{ ok: true; result: TResult } | { ok: false; denied: true; reason: string } | { ok: false; denied: false; error: string }> {
  try {
    const args = stage.pre ? await stage.pre(initial) : initial;
    for (const guard of stage.guards ?? []) {
      let reason: string | null;
      try {
        reason = await guard(args);
      } catch (error) {
        return { ok: false, denied: true, reason: error instanceof Error ? error.message : String(error) };
      }
      if (reason !== null) return { ok: false, denied: true, reason };
    }
    let result = (await stage.execute(args)) as TResult;
    if (stage.post) result = stage.post(result);
    if (stage.finalize) result = stage.finalize(result);
    return { ok: true, result };
  } catch (error) {
    return { ok: false, denied: false, error: error instanceof Error ? error.message : String(error) };
  }
}
