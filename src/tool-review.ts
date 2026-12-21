/**
 * Optional content-review port for tool parameters and results.
 *
 * The port is injectable and off by default: with no port the harness behaves exactly as before.
 * A decision is applied on the same path as the existing tool checks: an input denial stops the
 * call before hooks/gate/execution, an input redaction replaces the arguments those checks see,
 * a result denial removes the output from the tool message, and a result redaction rewrites it.
 * Every decision is counted in observable metrics.
 */

export type ToolReviewAction = "allow" | "deny" | "redact";

export interface ToolInputReviewRequest {
  tool: string;
  args: unknown;
}

export interface ToolInputReviewDecision {
  action: "allow" | "deny" | "redact";
  reason?: string;
  /** Replacement arguments when `action` is "redact". */
  args?: unknown;
}

export interface ToolResultReviewRequest {
  tool: string;
  args: unknown;
  output: string;
  ok: boolean;
}

export interface ToolResultReviewDecision {
  action: "allow" | "deny" | "redact";
  reason?: string;
  /** Replacement output when `action` is "redact". */
  output?: string;
}

export interface ToolReviewPort {
  reviewToolInput?: (request: ToolInputReviewRequest) => Promise<ToolInputReviewDecision> | ToolInputReviewDecision;
  reviewToolResult?: (request: ToolResultReviewRequest) => Promise<ToolResultReviewDecision> | ToolResultReviewDecision;
}

export interface ToolReviewMetrics {
  inputReviews: number;
  inputBlocked: number;
  inputRedacted: number;
  resultReviews: number;
  resultBlocked: number;
  resultRedacted: number;
  errors: number;
  /** Total milliseconds spent in the configured review port. */
  durationMs: number;
}

export function emptyToolReviewMetrics(): ToolReviewMetrics {
  return {
    inputReviews: 0,
    inputBlocked: 0,
    inputRedacted: 0,
    resultReviews: 0,
    resultBlocked: 0,
    resultRedacted: 0,
    errors: 0,
    durationMs: 0,
  };
}

/** Read a port's input decision; an invalid shape fails closed as a denial. */
export function normalizeToolInputDecision(value: unknown): ToolInputReviewDecision {
  if (value === null || value === undefined) return { action: "allow" };
  if (typeof value === "string") {
    if (value === "allow" || value === "deny" || value === "redact") {
      return value === "redact"
        ? { action: "deny", reason: "input redaction did not return replacement arguments" }
        : { action: value };
    }
    return { action: "deny", reason: "the tool review port returned an invalid input decision" };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return { action: "deny", reason: "the tool review port returned an invalid input decision" };
  }
  const row = value as Record<string, unknown>;
  const action = row.action;
  const reason = typeof row.reason === "string" && row.reason.trim() ? row.reason.trim() : undefined;
  if (action === "allow") return { action: "allow" };
  if (action === "deny") return { action: "deny", ...(reason ? { reason } : { reason: "tool input denied by review" }) };
  if (action === "redact") {
    if (!Object.hasOwn(row, "args")) {
      return { action: "deny", reason: "input redaction did not return replacement arguments" };
    }
    return { action: "redact", args: row.args, ...(reason ? { reason } : {}) };
  }
  return { action: "deny", reason: "the tool review port returned an invalid input decision" };
}

/** Read a port's result decision; an invalid shape fails closed as a denial. */
export function normalizeToolResultDecision(value: unknown): ToolResultReviewDecision {
  if (value === null || value === undefined) return { action: "allow" };
  if (typeof value === "string") {
    if (value === "allow" || value === "deny") return { action: value };
    if (value === "redact") return { action: "deny", reason: "result redaction did not return replacement output" };
    return { action: "deny", reason: "the tool review port returned an invalid result decision" };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return { action: "deny", reason: "the tool review port returned an invalid result decision" };
  }
  const row = value as Record<string, unknown>;
  const action = row.action;
  const reason = typeof row.reason === "string" && row.reason.trim() ? row.reason.trim() : undefined;
  if (action === "allow") return { action: "allow" };
  if (action === "deny") return { action: "deny", ...(reason ? { reason } : { reason: "tool result denied by review" }) };
  if (action === "redact") {
    if (typeof row.output !== "string") {
      return { action: "deny", reason: "result redaction did not return replacement output" };
    }
    return { action: "redact", output: row.output, ...(reason ? { reason } : {}) };
  }
  return { action: "deny", reason: "the tool review port returned an invalid result decision" };
}
