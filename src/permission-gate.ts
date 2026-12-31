import type { PermissionMode } from "./policy.js";

/**
 * The ordered permission decision shared by the session gate and its tests.
 *
 * One rule answers in a fixed order so the result does not depend on which check happened to
 * run first: a terminal refusal stays a refusal; a deny rule beats the policy; a per-tool policy
 * can force a question or answer one; plan mode keeps its read-only promise; a side branch cannot
 * ask and only runs read-only tools. After an approval, the same checks run again before the call
 * is allowed (recheck).
 */

export type GateAction = "allow" | "ask" | "deny";
export type GateSource = "policy" | "rule" | "tool_policy" | "side_branch" | "approval_recheck";

export interface GateDecisionInput {
  action: GateAction;
  reason?: string;
  message?: string;
  terminal?: boolean;
  stale?: boolean;
  /** Set on an ask that no stored allow rule or always-allow policy may answer. */
  manual?: boolean;
}

export interface GateRuleInput {
  action: GateAction;
  message?: string;
  reason?: string;
}

export interface ResolveGateInput {
  /** What the mode's own policy decided. */
  verdict: GateDecisionInput;
  /** What the person's stored rules decided on top, when they spoke. */
  rule?: GateRuleInput;
  toolPolicy: "auto" | "always_ask" | "always_allow";
  mode: PermissionMode;
  /** Whether this controller is a hidden side branch (it has no approval card to show). */
  sideBranch?: boolean;
  /** Whether the tool is read-only; a side branch may only run these. */
  readOnlyTool?: boolean;
  /** True when the person already approved this exact call. */
  approved?: boolean;
  /** Prefix added to a denial message, used for the approval recheck. */
  recheck?: boolean;
}

export interface ResolvedGate {
  action: GateAction;
  source: GateSource;
  reason?: string;
  message?: string;
  terminal?: boolean;
  stale?: boolean;
  manual?: boolean;
}

function copy(verdict: GateDecisionInput, source: GateSource): ResolvedGate {
  return {
    action: verdict.action,
    source,
    ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
    ...(verdict.message !== undefined ? { message: verdict.message } : {}),
    ...(verdict.terminal ? { terminal: true } : {}),
    ...(verdict.stale ? { stale: true } : {}),
    ...(verdict.manual ? { manual: true } : {}),
  };
}

export function resolveGateAction(input: ResolveGateInput): ResolvedGate {
  const { verdict, rule, toolPolicy, mode, sideBranch = false, readOnlyTool = false, approved = false } = input;
  // A terminal category is refused in every mode, whatever a rule or policy says.
  if (verdict.terminal === true && verdict.action === "deny") return copy(verdict, "policy");
  // Rules sit on top: a deny rule refuses anything; an allow rule only answers a question and
  // never turns a policy refusal into an allow. A manual ask is answered by the person alone.
  const ruleAnswers = rule !== undefined
    && !(rule.action === "allow" && (verdict.action !== "ask" || verdict.manual === true));
  const ruled: GateDecisionInput = ruleAnswers
    ? { action: rule!.action, ...(rule!.message ? { message: rule!.message } : {}), ...(rule!.reason ? { reason: rule!.reason } : {}) }
    : verdict;
  const ruleSpoke = ruleAnswers;
  if (ruled.action === "deny") return copy(ruled, ruleSpoke ? "rule" : "policy");
  // A side branch has no approval card and may only run read-only tools; this check runs before
  // any tool policy can answer an ask, so always_allow cannot bypass the read-only rule.
  if (sideBranch && !readOnlyTool) {
    return {
      action: "deny",
      source: "side_branch",
      message: "the side branch only runs read-only tools; open the main conversation to approve this",
    };
  }
  if (sideBranch && ruled.action === "ask" && !approved) {
    return {
      action: "deny",
      source: "side_branch",
      message: "the side branch cannot ask for approval; only read-only tools run there",
    };
  }
  if (ruled.action === "allow" && toolPolicy === "always_ask") {
    return { action: "ask", source: "tool_policy", reason: "confirm" };
  }
  // Plan mode's network question is kept: the mode is the person's read-only promise.
  if (ruled.action === "ask" && toolPolicy === "always_allow" && mode !== "plan" && verdict.manual !== true) {
    return { action: "allow", source: "tool_policy" };
  }
  // The person already approved this call: the answer stands unless a fresh check refuses it.
  if (approved && ruled.action === "ask") return { action: "allow", source: "policy", ...(ruled.reason ? { reason: ruled.reason } : {}) };
  return copy(ruled, ruleSpoke ? "rule" : "policy");
}

/**
 * Re-run the policy after an approval. The call may run only when the recheck still allows it;
 * a fresh denial is returned as an approval_recheck refusal with its own message.
 */
export function recheckAfterApproval(input: Omit<ResolveGateInput, "approved" | "recheck">): ResolvedGate {
  const fresh = resolveGateAction({ ...input, approved: true });
  if (fresh.action === "deny") {
    const reason = fresh.message ? `policy recheck after approval: ${fresh.message}` : "policy recheck after approval refused this call";
    return { action: "deny", source: "approval_recheck", message: reason, ...(fresh.reason ? { reason: fresh.reason } : {}) };
  }
  return { action: "allow", source: "approval_recheck", ...(fresh.reason ? { reason: fresh.reason } : {}) };
}
