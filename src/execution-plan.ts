/**
 * A permission-approved execution plan. The plan is attached to the arguments object through a
 * non-enumerable symbol property: it never appears in JSON or in the model-visible tool
 * arguments, and a same-named property a model puts in its own arguments is never read.
 */

export const EXECUTION_PLAN_SYMBOL = Symbol.for("nexon.executionPlan");

export interface ExecutionPlan {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** The canonical path target the permission check saw, for write/edit symlink rechecks. */
  readonly target?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Attach a plan to `target` as a non-enumerable, frozen property. Returns `target`. */
export function attachExecutionPlan<T extends object>(target: T, plan: ExecutionPlan): T {
  const frozen: ExecutionPlan = Object.freeze({
    tool: plan.tool,
    args: Object.freeze({ ...plan.args }),
    ...(plan.target !== undefined ? { target: plan.target } : {}),
  });
  Object.defineProperty(target, EXECUTION_PLAN_SYMBOL, {
    value: frozen,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return target;
}

/**
 * The plan attached by this harness, or undefined. Only an own, non-enumerable symbol property
 * written by `attachExecutionPlan` counts; a string property or a forged object is ignored.
 */
export function executionPlanOf(value: unknown): ExecutionPlan | undefined {
  if (!isObject(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, EXECUTION_PLAN_SYMBOL);
  if (!descriptor || descriptor.enumerable || !("value" in descriptor)) return undefined;
  const plan = descriptor.value as unknown;
  if (!isObject(plan)) return undefined;
  if (typeof plan.tool !== "string" || !isObject(plan.args)) return undefined;
  if (plan.target !== undefined && typeof plan.target !== "string") return undefined;
  return plan as unknown as ExecutionPlan;
}

/** A copy of tool arguments for execution with the plan attached on write/edit only. */
export function executionArgsOf(args: unknown, plan: ExecutionPlan): Record<string, unknown> {
  const copy: Record<string, unknown> = isObject(args) ? { ...args } : {};
  if (plan.tool === "write" || plan.tool === "edit") attachExecutionPlan(copy, plan);
  return copy;
}
