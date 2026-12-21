/**
 * Lightweight offline evaluation runner.
 *
 * A spec names scripted arms and pairs of arms to compare over the same tasks. Each arm is driven
 * by a deterministic scripted provider (a function or the `scriptedArm` map helper), so the
 * runner needs no network or model endpoint. A pair that names an arm not present in the spec,
 * or a task the scripted provider did not supply a reply for, fails explicitly with `EvalError`
 * instead of being scored as a silent zero. The report contains no timestamps or wall-clock
 * durations, so the same spec always serializes to identical JSON.
 */

export interface EvalTask {
  id: string;
  prompt: string;
  /** Exact expected output (trimmed) when set. */
  expect?: string;
  /** Substring the output must contain when set. */
  expect_contains?: string;
}

export interface ScriptedUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface ScriptedReply {
  content: string;
  usage?: ScriptedUsage;
  /** A scripted failure: scored as an error and never thrown by the runner. */
  error?: string;
}

export type ScriptedReplyResult = ScriptedReply | string | undefined;

export type ScriptedProvider = (
  task: EvalTask,
  arm: EvalArm,
) => ScriptedReplyResult | Promise<ScriptedReplyResult>;

/** Alias kept for callers that prefer a neutral provider name. */
export type EvalProvider = ScriptedProvider;

export interface EvalArm {
  name: string;
  model?: string;
  reply: ScriptedProvider;
}

export interface EvalPair {
  left: string;
  right: string;
}

export interface EvalSpec {
  tasks: readonly EvalTask[];
  arms: readonly EvalArm[];
  pairs: readonly EvalPair[];
}

export type EvalErrorCode =
  | "invalid_spec"
  | "missing_arm"
  | "missing_reply"
  | "duplicate_task"
  | "duplicate_arm";

export class EvalError extends Error {
  readonly code: EvalErrorCode;

  constructor(message: string, code: EvalErrorCode) {
    super(message);
    this.name = "EvalError";
    this.code = code;
  }
}

export interface EvalTaskResult {
  arm: string;
  task_id: string;
  ok: boolean;
  score: number;
  output: string;
  error?: string;
  usage?: ScriptedUsage;
}

export interface EvalPairSummary {
  left: string;
  right: string;
  tasks: number;
  left_score: number;
  right_score: number;
  delta: number;
  wins: { left: number; right: number; ties: number };
  /** Tasks where the two arms scored differently, in task order. */
  changed: Array<{ task_id: string; left: number; right: number }>;
}

export interface EvalReport {
  schema_version: 1;
  tasks: EvalTaskResult[];
  pairs: EvalPairSummary[];
  summary: {
    tasks: number;
    arms: number;
    pairs: number;
    results: number;
    errors: number;
  };
}

/**
 * Build an arm whose scripted replies are looked up by task id. A missing task id returns
 * undefined so `runEval` raises an explicit missing-reply failure rather than inventing output.
 */
export function scriptedArm(
  name: string,
  replies: Readonly<Record<string, ScriptedReplyResult>>,
  extra: { model?: string } = {},
): EvalArm {
  return {
    name,
    ...(extra.model !== undefined ? { model: extra.model } : {}),
    reply: (task) => (Object.prototype.hasOwnProperty.call(replies, task.id) ? replies[task.id] : undefined),
  };
}

function validateSpec(spec: EvalSpec): void {
  const taskIds = new Set<string>();
  for (const task of spec.tasks) {
    if (!task || typeof task.id !== "string" || task.id.trim() === "") {
      throw new EvalError("Every eval task needs a non-empty id.", "invalid_spec");
    }
    if (task.id !== task.id.trim()) {
      throw new EvalError(`Eval task id "${task.id}" must not have surrounding whitespace.`, "invalid_spec");
    }
    if (taskIds.has(task.id)) {
      throw new EvalError(`Duplicate eval task id "${task.id}".`, "duplicate_task");
    }
    taskIds.add(task.id);
    if (typeof task.prompt !== "string") {
      throw new EvalError(`Eval task "${task.id}" must have a string prompt.`, "invalid_spec");
    }
  }
  const armNames = new Set<string>();
  for (const arm of spec.arms) {
    if (!arm || typeof arm.name !== "string" || arm.name.trim() === "") {
      throw new EvalError("Every eval arm needs a non-empty name.", "invalid_spec");
    }
    if (armNames.has(arm.name)) {
      throw new EvalError(`Duplicate eval arm "${arm.name}".`, "duplicate_arm");
    }
    if (typeof arm.reply !== "function") {
      throw new EvalError(`Eval arm "${arm.name}" is missing its scripted provider.`, "missing_arm");
    }
    armNames.add(arm.name);
  }
}

function missingArm(pair: EvalPair, side: "left" | "right", name: string): EvalError {
  return new EvalError(
    `Paired eval arm "${name}" (${side} of "${pair.left}" vs "${pair.right}") is missing from the spec.`,
    "missing_arm",
  );
}

function grade(task: EvalTask, output: string): boolean {
  if (task.expect !== undefined && output.trim() !== task.expect.trim()) return false;
  if (task.expect_contains !== undefined && !output.includes(task.expect_contains)) return false;
  if (task.expect === undefined && task.expect_contains === undefined) return output.trim().length > 0;
  return true;
}

function normalizeUsage(usage: ScriptedUsage | undefined): ScriptedUsage | undefined {
  if (!usage) return undefined;
  const promptTokens = Number.isFinite(usage.promptTokens) && usage.promptTokens >= 0 ? Math.floor(usage.promptTokens) : 0;
  const completionTokens = Number.isFinite(usage.completionTokens) && usage.completionTokens >= 0 ? Math.floor(usage.completionTokens) : 0;
  return { promptTokens, completionTokens };
}

const MAX_EVAL_ERROR_CHARS = 300;

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_EVAL_ERROR_CHARS ? `${flat.slice(0, MAX_EVAL_ERROR_CHARS - 1)}…` : flat;
}

/**
 * Run every arm over every task and build a deterministic paired report. Throws `EvalError`
 * before or during a run when a pair references a missing arm, or when a scripted provider
 * supplies no reply for a task.
 */
export async function runEval(spec: EvalSpec): Promise<EvalReport> {
  validateSpec(spec);
  const armsByName = new Map(spec.arms.map((arm) => [arm.name, arm]));
  for (const pair of spec.pairs) {
    if (!armsByName.has(pair.left)) throw missingArm(pair, "left", pair.left);
    if (!armsByName.has(pair.right)) throw missingArm(pair, "right", pair.right);
    if (pair.left === pair.right) {
      throw new EvalError(`Eval pair "${pair.left}" must compare two different arms.`, "invalid_spec");
    }
  }

  const results: EvalTaskResult[] = [];
  const byKey = new Map<string, EvalTaskResult>();
  for (const arm of spec.arms) {
    for (const task of spec.tasks) {
      let raw: ScriptedReplyResult;
      try {
        raw = await arm.reply(task, arm);
      } catch (err) {
        const failed: EvalTaskResult = {
          arm: arm.name,
          task_id: task.id,
          ok: false,
          score: 0,
          output: "",
          error: errorText(err),
        };
        results.push(failed);
        byKey.set(`${arm.name}\u0000${task.id}`, failed);
        continue;
      }
      if (raw === undefined) {
        throw new EvalError(
          `No scripted reply for arm "${arm.name}" on task "${task.id}".`,
          "missing_reply",
        );
      }
      const reply: ScriptedReply = typeof raw === "string" ? { content: raw } : raw;
      const output = typeof reply.content === "string" ? reply.content : "";
      const usage = normalizeUsage(reply.usage);
      const scriptedError = typeof reply.error === "string" && reply.error.trim() !== ""
        ? errorText(reply.error)
        : undefined;
      const score = scriptedError === undefined && grade(task, output) ? 1 : 0;
      const result: EvalTaskResult = {
        arm: arm.name,
        task_id: task.id,
        ok: score === 1,
        score,
        output,
        ...(scriptedError !== undefined ? { error: scriptedError } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
      results.push(result);
      byKey.set(`${arm.name}\u0000${task.id}`, result);
    }
  }

  const pairs: EvalPairSummary[] = spec.pairs.map((pair) => {
    let leftScore = 0;
    let rightScore = 0;
    let leftWins = 0;
    let rightWins = 0;
    let ties = 0;
    const changed: EvalPairSummary["changed"] = [];
    for (const task of spec.tasks) {
      const left = byKey.get(`${pair.left}\u0000${task.id}`)?.score ?? 0;
      const right = byKey.get(`${pair.right}\u0000${task.id}`)?.score ?? 0;
      leftScore += left;
      rightScore += right;
      if (left > right) leftWins += 1;
      else if (right > left) rightWins += 1;
      else ties += 1;
      if (left !== right) changed.push({ task_id: task.id, left, right });
    }
    return {
      left: pair.left,
      right: pair.right,
      tasks: spec.tasks.length,
      left_score: leftScore,
      right_score: rightScore,
      delta: rightScore - leftScore,
      wins: { left: leftWins, right: rightWins, ties },
      changed,
    };
  });

  return {
    schema_version: 1,
    tasks: results,
    pairs,
    summary: {
      tasks: spec.tasks.length,
      arms: spec.arms.length,
      pairs: spec.pairs.length,
      results: results.length,
      errors: results.filter((result) => result.error !== undefined || !result.ok).length,
    },
  };
}

/** Stable pretty JSON with trailing newline; no clock or environment data is included. */
export function serializeEvalReport(report: EvalReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
