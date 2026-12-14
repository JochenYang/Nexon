/**
 * The person's own permission rules: "this command is refused whatever the mode", "this one does
 * not need a question". They sit on top of the modes rather than beside them, and the order of
 * strength matters:
 *
 *  - a deny rule refuses in every mode, full access included;
 *  - an allow rule answers a question the policy would have asked — but never one the policy cannot
 *    place from the text (`opaque`), and never a refusal of the folder boundary, a credential read
 *    or plan mode. Those are not questions, and a rule cannot turn them into permission.
 *
 * A match is exact on the tool name (or `*`), and a text fragment on what the call is about: the
 * command for bash, the path for a file tool, the URL or query otherwise. A deny looks for the
 * fragment anywhere; an allow needs one simple command — no chain, substitution or redirection —
 * and either the whole command or that command plus its own arguments.
 */

import type { PermissionMode } from "./policy.js";
import { loadSettings, settingsFileProblem } from "./session.js";

export type RuleDecision = "allow" | "deny";

export interface PermissionRule {
  /** A tool name, or `*` for every tool. */
  tool: string;
  /** What the call must say. Absent means the whole tool. */
  match?: string;
  decision: RuleDecision;
}

/** A rule list is read on every call, so it is small on purpose. */
export const MAX_RULES = 200;
export const MAX_MATCH_LENGTH = 200;

const FILE_TOOLS = new Set(["read", "write", "edit", "grep", "find"]);

function isDecision(value: unknown): value is RuleDecision {
  return value === "allow" || value === "deny";
}

/** The rules a stored value describes, or an error naming the first entry that is not one. */
export function parsePermissionRules(value: unknown): PermissionRule[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("permission rules must be a list");
  if (value.length > MAX_RULES) throw new Error(`at most ${MAX_RULES} permission rules are allowed`);
  return value.map((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`rule ${index + 1} is not an object`);
    }
    const row = raw as Record<string, unknown>;
    const tool = typeof row.tool === "string" ? row.tool.trim() : "";
    if (!tool || !/^(\*|[A-Za-z_][A-Za-z0-9_-]*)$/.test(tool)) {
      throw new Error(`rule ${index + 1} needs a tool name, or "*"`);
    }
    const match = typeof row.match === "string" ? row.match.trim() : "";
    if (match.length > MAX_MATCH_LENGTH) {
      throw new Error(`rule ${index + 1} has a match longer than ${MAX_MATCH_LENGTH} characters`);
    }
    if (!isDecision(row.decision)) {
      throw new Error(`rule ${index + 1} must decide allow or deny`);
    }
    // An allow rule with no text would approve every call of the tool; that must be said on
    // purpose, so the entry is refused rather than read as a whole-tool permission.
    if (row.decision === "allow" && !match) {
      throw new Error(`rule ${index + 1} approves a whole tool; an allow rule needs a match`);
    }
    return { tool, ...(match ? { match } : {}), decision: row.decision };
  });
}

/** Whitespace-insensitive text, so one spelling of a command matches another. */
function normalized(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** What a call is about, as the rule's match is compared against. */
export function ruleSubject(toolName: string, command: string, args: Record<string, unknown>): string {
  if (toolName === "bash") {
    // Runs of spaces read as one, but a newline stays: it is another command, not another space.
    return String(command ?? "").replace(/[^\S\r\n]+/g, " ").trim();
  }
  if (FILE_TOOLS.has(toolName) && typeof args.path === "string") return args.path.replace(/\\/g, "/");
  const url = args.url;
  if (typeof url === "string" && url) return url;
  return JSON.stringify(args);
}

/**
 * Shell text that puts another command beside this one, or sends its output somewhere: an allow
 * rule covers one simple command, never a chain, a substitution or a redirection.
 */
// A backtick or `$(` runs another command inside an allowed one: an allow rule for `git status`
// must not approve ``git status `rm -rf build` ``.
const COMPOUND = /[;&|<>()`\n\r]|\$\(/;

function matches(rule: PermissionRule, toolName: string, subject: string): boolean {
  if (rule.tool !== "*" && rule.tool.toLowerCase() !== toolName.toLowerCase()) return false;
  if (!rule.match) return true;
  const needle = normalized(rule.match).toLowerCase();
  const text = normalized(subject).toLowerCase();
  if (rule.decision === "allow") {
    // The whole call, or the call plus what follows it in the same one — never a longer command
    // that merely starts the same way, and never one that chains another command onto it.
    if (COMPOUND.test(subject)) return false;
    if (text === needle) return true;
    // A path or an address is a prefix of what sits under it, up to a folder or path boundary.
    const pathLike = FILE_TOOLS.has(toolName) || /^[a-z]+:\/\//i.test(subject);
    if (pathLike) {
      if (!text.startsWith(needle)) return false;
      const next = text.slice(needle.length, needle.length + 1);
      return needle.endsWith("/") || next === "" || next === "/";
    }
    // A command may carry its own arguments, but only when the rule itself names a subcommand:
    // "git status" covers "git status -s", while "git" covers nothing but `git`, so it cannot
    // pre-approve `git push --force`.
    if (needle.includes(" ")) return text.startsWith(`${needle} `);
    return false;
  }
  return text.includes(needle);
}

/** A policy question an allow rule may answer. Everything else is a refusal or unplaceable. */
const ANSWERABLE = new Set<unknown>(["confirm", "outside", "broad", "network"]);

export interface RuleVerdict {
  action: "allow" | "ask" | "deny";
  message?: string;
}

/** The saved rules, and why they could not be read when they could not. */
export function storedPermissionRules(home: string): { rules: PermissionRule[]; error: string | null } {
  const broken = settingsFileProblem(home);
  if (broken) return { rules: [], error: broken };
  try {
    return { rules: parsePermissionRules(loadSettings(home).permission_rules), error: null };
  } catch (error) {
    return { rules: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * What the saved rules say about one call, on top of what the policy said. A list that cannot be
 * read refuses instead of vanishing: a rule the person wrote for safety must not silently stop
 * applying because of a typo.
 */
export function storedRuleVerdict(
  home: string,
  mode: PermissionMode,
  toolName: string,
  command: string,
  args: Record<string, unknown>,
  policy: RuleVerdict & { reason?: string },
): RuleVerdict | undefined {
  const saved = storedPermissionRules(home);
  if (saved.error) return { action: "deny", message: `the saved permission rules could not be read (${saved.error})` };
  return applyPermissionRules(saved.rules, mode, toolName, command, args, policy);
}

/** The denial a deny rule gives an otherwise allowed call, for hosts that never ask. */
export function storedDenyRule(home: string, toolName: string, command: string, args: Record<string, unknown>): string | null {
  const saved = storedPermissionRules(home);
  if (saved.error) return `the saved permission rules could not be read (${saved.error})`;
  const subject = ruleSubject(toolName, command, args);
  return saved.rules.some((rule) => rule.decision === "deny" && matches(rule, toolName, subject))
    ? "a permission rule refuses this call"
    : null;
}

/**
 * What the rules say about one call, given what the policy already said. `undefined` means the
 * rules do not speak and the policy's answer stands.
 */
export function applyPermissionRules(
  rules: readonly PermissionRule[],
  mode: PermissionMode,
  toolName: string,
  command: string,
  args: Record<string, unknown>,
  policy: RuleVerdict & { reason?: string },
): RuleVerdict | undefined {
  if (rules.length === 0) return undefined;
  const subject = ruleSubject(toolName, command, args);
  const hits = rules.filter((rule) => matches(rule, toolName, subject));
  if (hits.length === 0) return undefined;
  if (hits.some((rule) => rule.decision === "deny")) {
    return { action: "deny", message: "a permission rule refuses this call" };
  }
  // Only allow rules are left. They answer a question, never a refusal.
  if (mode === "plan") return undefined;
  if (policy.action !== "ask" || !ANSWERABLE.has(policy.reason)) return undefined;
  return { action: "allow" };
}
