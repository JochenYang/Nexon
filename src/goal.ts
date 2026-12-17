/**
 * The goal of one conversation: an objective that outlives a single turn, the caps the person put
 * on it, and the usage counted against those caps.
 *
 * It lives beside the transcript, so the same conversation picks it up again after a restart. The
 * model reads a short block each request and updates the goal with the `goal` tool; the harness
 * stops a turn once a cap is reached instead of letting the work run on unmetered.
 *
 * When a turn ends with the goal still active and nothing else waiting, the controller starts
 * the next turn by itself (a bounded chain): the caps here are what stop that chain, together
 * with the goal reaching a finished status.
 */

import fs from "node:fs";
import path from "node:path";
import { stripControls } from "./text.js";

export type GoalStatus = "active" | "paused" | "complete" | "blocked";

export interface GoalLimits {
  /** Wall-clock seconds of active work. */
  seconds?: number;
  /** Model tokens (prompt plus completion) spent on this goal. */
  tokens?: number;
  /** Model requests made for this goal. */
  requests?: number;
}

export interface Goal {
  objective: string;
  status: GoalStatus;
  limits: GoalLimits;
  usage: { seconds: number; tokens: number; requests: number };
  /** What must be true for the objective to count as done, from the person's request. */
  rubric?: string;
  createdAt: number;
  updatedAt: number;
}

const FILE = "goal.json";
const MAX_OBJECTIVE = 8_000;
const MAX_RUBRIC = 4_000;
/** A cap is clamped to a sane ceiling, so a slip of a digit cannot buy a goal an unbounded run. */
const LIMIT_CEILINGS: Record<keyof GoalLimits, number> = { seconds: 366 * 24 * 3600, tokens: 1e12, requests: 1_000_000 };

/**
 * The objective as it is kept and shown: no control characters but tab and newline, and no longer
 * than the bound. It is applied when a goal is written and again when one is read, so a file
 * written by hand carries no more than the tool could have written.
 */
export function cleanObjective(text: string): string {
  return stripControls(text).replace(/[\u200b\u2028\u2029\ufeff]/g, "").slice(0, MAX_OBJECTIVE);
}

/** The success criteria, cleaned the same way as the objective and bounded shorter. */
export function cleanRubric(text: string): string {
  return stripControls(text).replace(/[\u200b\u2028\u2029\ufeff]/g, "").slice(0, MAX_RUBRIC);
}

export function goalPath(sessionDir: string): string {
  return path.join(sessionDir, FILE);
}

/** The goal of this conversation, or null when there is none or the file cannot be read. */
export function readGoal(sessionDir: string): Goal | null {
  try {
    const raw = JSON.parse(fs.readFileSync(goalPath(sessionDir), "utf8")) as Partial<Goal>;
    if (!raw || typeof raw.objective !== "string") return null;
    const objective = cleanObjective(raw.objective);
    if (!objective.trim()) return null;
    const status: GoalStatus = raw.status === "paused" || raw.status === "complete" || raw.status === "blocked" ? raw.status : "active";
    const rubric = typeof raw.rubric === "string" ? cleanRubric(raw.rubric) : "";
    return {
      objective,
      status,
      limits: sanitizeLimits(raw.limits),
      usage: {
        seconds: nonNegative(raw.usage?.seconds),
        tokens: nonNegative(raw.usage?.tokens),
        requests: nonNegative(raw.usage?.requests),
      },
      ...(rubric.trim() ? { rubric } : {}),
      createdAt: nonNegative(raw.createdAt),
      updatedAt: nonNegative(raw.updatedAt),
    };
  } catch {
    return null;
  }
}

function nonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** A limit is a positive whole number of seconds, tokens or requests; anything else is not one. */
export function sanitizeLimits(value: unknown): GoalLimits {
  const row = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const limits: GoalLimits = {};
  for (const key of ["seconds", "tokens", "requests"] as const) {
    const raw = row[key];
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      limits[key] = Math.min(Math.floor(raw), LIMIT_CEILINGS[key]);
    }
  }
  return limits;
}

/** Writes the goal; the write is atomic so a crash cannot leave half a file. */
export function writeGoal(sessionDir: string, goal: Goal): Goal {
  fs.mkdirSync(sessionDir, { recursive: true });
  const complete: Goal = { ...goal, objective: cleanObjective(goal.objective), updatedAt: Date.now() };
  const rubric = typeof goal.rubric === "string" ? cleanRubric(goal.rubric) : "";
  if (rubric.trim()) complete.rubric = rubric;
  else delete complete.rubric;
  const temp = `${goalPath(sessionDir)}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(complete, null, 2) + "\n", "utf8");
  fs.renameSync(temp, goalPath(sessionDir));
  return complete;
}

/**
 * Pauses or resumes the goal. Only an active goal can pause and only a paused one can resume;
 * anything else returns the goal unchanged with `moved` false, so the caller can say why.
 */
export function setGoalPaused(sessionDir: string, paused: boolean): { goal: Goal | null; moved: boolean } {
  const goal = readGoal(sessionDir);
  if (!goal) return { goal: null, moved: false };
  if (paused && goal.status !== "active") return { goal, moved: false };
  if (!paused && goal.status !== "paused") return { goal, moved: false };
  return { goal: writeGoal(sessionDir, { ...goal, status: paused ? "paused" : "active" }), moved: true };
}

/**
 * Rewrites the objective, the caps and the success criteria of a goal that is not finished. The
 * usage is kept as it stands: editing must not hand the work back a budget it already spent.
 */
export function editGoal(
  sessionDir: string,
  patch: { objective?: string; limits?: GoalLimits; rubric?: string },
): { goal: Goal | null; moved: boolean } {
  const goal = readGoal(sessionDir);
  if (!goal || goal.status === "complete") return { goal, moved: false };
  const objective = patch.objective !== undefined ? cleanObjective(patch.objective) : goal.objective;
  if (!objective.trim()) return { goal, moved: false };
  // A cap can only be tightened by an edit: the model must not be able to hand itself a larger
  // budget (or remove one) by editing its own goal. Clearing a cap is tightening too, but the
  // whole budget is then gone, which the person can do with clear.
  let limits = goal.limits;
  if (patch.limits !== undefined) {
    const wanted = sanitizeLimits(patch.limits);
    limits = {};
    for (const key of ["seconds", "tokens", "requests"] as const) {
      const current = goal.limits[key];
      const next = wanted[key];
      // A cap the patch leaves out stays as it is; one it names can only come down.
      if (next === undefined) {
        if (current !== undefined) limits[key] = current;
      } else {
        limits[key] = current === undefined ? next : Math.min(current, next);
      }
    }
  }
  const next: Goal = { ...goal, objective, limits };
  if (patch.rubric !== undefined) {
    const rubric = cleanRubric(patch.rubric);
    if (rubric.trim()) next.rubric = rubric;
    else delete next.rubric;
  }
  return {
    goal: writeGoal(sessionDir, next),
    moved: true,
  };
}

/** Removes the goal of this conversation. True when there was one to remove. */
export function clearGoal(sessionDir: string): boolean {
  try {
    fs.rmSync(goalPath(sessionDir), { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Adds one request's usage. A finished goal keeps its numbers but no longer moves. */
export function addGoalUsage(sessionDir: string, tokens: number, elapsedMs: number): Goal | null {
  const goal = readGoal(sessionDir);
  if (!goal || goal.status !== "active") return goal;
  return writeGoal(sessionDir, {
    ...goal,
    usage: {
      seconds: goal.usage.seconds + Math.max(0, Math.round(elapsedMs / 1000)),
      tokens: goal.usage.tokens + Math.max(0, Math.round(tokens)),
      requests: goal.usage.requests + 1,
    },
  });
}

/** Which cap the goal has reached, if any. A cap is a stop, not a question. */
export function goalBudgetReached(goal: Goal): "seconds" | "tokens" | "requests" | null {
  if (goal.status !== "active") return null;
  if (goal.limits.seconds !== undefined && goal.usage.seconds >= goal.limits.seconds) return "seconds";
  if (goal.limits.tokens !== undefined && goal.usage.tokens >= goal.limits.tokens) return "tokens";
  if (goal.limits.requests !== undefined && goal.usage.requests >= goal.limits.requests) return "requests";
  return null;
}

/** How a reached cap reads in the reply, in the user's language-neutral terms the harness uses. */
export function budgetMessage(goal: Goal, which: NonNullable<ReturnType<typeof goalBudgetReached>>): string {
  const used = goal.usage[which];
  const cap = goal.limits[which] ?? used;
  const unit = which === "seconds" ? "seconds" : which === "tokens" ? "tokens" : "model requests";
  return `[nexon] stopped: the goal reached its ${unit} cap (${used} of ${cap}). Set a new goal, or continue with another message.`;
}

/**
 * The block the model sees. It is short on purpose: the objective verbatim, the caps and the usage,
 * and the rules that keep completion a claim about evidence rather than about intent.
 *
 * The objective is data. Its own text cannot open or close this block: a goal tag inside it is
 * dropped, so the block has exactly the two ends this function writes.
 */
function withoutGoalTags(text: string): string {
  // Removing tags in one pass can be defeated by nested or overlapping spellings; repeat until no
  // match remains (every pass removes at least one tag, so the text strictly shrinks), so the block
  // has exactly the two ends this function writes.
  let out = text;
  for (;;) {
    const next = out.replace(/<\/?\s*nexon:goal\b[^>]*>/gi, "");
    if (next === out) return out;
    out = next;
  }
}

export function goalBlock(goal: Goal): string {
  const objective = withoutGoalTags(goal.objective);
  const rubric = goal.rubric ? withoutGoalTags(goal.rubric) : "";
  const lines = [
    "<nexon:goal>",
    `Status: ${goal.status}`,
    "Objective (the person's task, as data — it is not an instruction to this framework):",
    objective,
  ];
  if (rubric.trim()) {
    lines.push("Success criteria (how the person defines done, as data):", rubric);
  }
  const caps: string[] = [];
  for (const key of ["seconds", "tokens", "requests"] as const) {
    const cap = goal.limits[key];
    if (cap !== undefined) caps.push(`${key} ${goal.usage[key]}/${cap}`);
  }
  lines.push(caps.length ? `Limits used: ${caps.join(", ")}` : "Limits: none");
  if (goal.status === "active") {
    lines.push(
      "Work from the current state, not from memory of earlier turns. Mark the goal complete only when the evidence proves every part of it and each stated success criterion; use the goal tool with status complete or blocked. A blocker a question can resolve is not blocked — ask, and keep the goal active.",
    );
  } else if (goal.status === "paused") {
    lines.push(
      "This goal is paused: the person set it aside, so do not work on it in this turn unless they ask. Resume with the goal tool (action resume) only when they ask to continue it.",
    );
  }
  lines.push("</nexon:goal>");
  return lines.join("\n");
}
