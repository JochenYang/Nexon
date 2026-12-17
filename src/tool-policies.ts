/**
 * Per-tool permission policy saved in settings:
 * - auto: the permission mode, the person's rules and automatic review decide as before;
 * - always_ask: an otherwise allowed or asked call still asks the person (deny stays deny);
 * - always_allow: an ask becomes an allow, while hard refusals, plan mode and denied calls stay.
 */

import { loadSettings, settingsFileProblem } from "./session.js";

export type ToolPolicy = "auto" | "always_ask" | "always_allow";

export const TOOL_POLICY_VALUES: readonly ToolPolicy[] = ["auto", "always_ask", "always_allow"];
/** Tools that do not pass the permission gate, so a per-tool permission policy cannot apply. */
export const NON_GATED_TOOL_NAMES: ReadonlySet<string> = new Set(["agent", "send_message", "goal", "review", "tool_search"]);
const MAX_POLICIES = 500;
const MAX_NAME_LENGTH = 200;

function isPolicy(value: unknown): value is ToolPolicy {
  return value === "auto" || value === "always_ask" || value === "always_allow";
}

/** Parses and validates a saved policy map; a bad entry is an error, never silently ignored. */
export function parseToolPolicies(value: unknown): Record<string, ToolPolicy> {
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("tool policies must be an object");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_POLICIES) throw new Error(`at most ${MAX_POLICIES} tool policies are allowed`);
  const out: Record<string, ToolPolicy> = {};
  for (const [name, policy] of entries) {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > MAX_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      throw new Error("tool policy names must be non-empty names without control characters");
    }
    if (trimmed === "*") throw new Error("tool policies name one tool; * is not supported");
    if (trimmed === "__proto__" || trimmed === "constructor" || trimmed === "prototype") {
      throw new Error(`tool policy name "${trimmed}" is not allowed`);
    }
    if (NON_GATED_TOOL_NAMES.has(trimmed.toLowerCase())) {
      throw new Error(`"${trimmed}" does not go through the permission gate, so it has no policy`);
    }
    if (!isPolicy(policy)) {
      throw new Error(`tool policy for "${trimmed}" must be auto, always_ask or always_allow`);
    }
    out[trimmed] = policy;
  }
  return out;
}

/** The saved policy for one tool, matching its name without case and never reading the prototype. */
export function toolPolicyFor(policies: Record<string, ToolPolicy>, toolName: string): ToolPolicy {
  if (Object.hasOwn(policies, toolName)) return policies[toolName];
  const lower = toolName.toLowerCase();
  for (const [name, policy] of Object.entries(policies)) {
    if (name.toLowerCase() === lower) return policy;
  }
  return "auto";
}

/** The saved map, and why it could not be read when it could not. */
export function storedToolPolicies(home: string): { policies: Record<string, ToolPolicy>; error: string | null } {
  const broken = settingsFileProblem(home);
  if (broken) return { policies: {}, error: broken };
  try {
    return { policies: parseToolPolicies(loadSettings(home).tool_policies), error: null };
  } catch (error) {
    return { policies: {}, error: error instanceof Error ? error.message : String(error) };
  }
}
