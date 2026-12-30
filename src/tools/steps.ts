/**
 * The `update_steps` tool: the model's live checklist of the steps it is carrying out.
 *
 * The model calls the tool with the full ordered step list; each call replaces the previous list,
 * and the session's todo state is updated as soon as the call runs (not only after the reply).
 * Statuses follow the tool's own vocabulary (`pending`, `in_progress`, `done`, `skipped`, `failed`)
 * and are stored in the session's existing todo statuses so the page's TodoList keeps one shape.
 */

export type TodoStatus = "pending" | "in-progress" | "completed" | "cancelled";

export interface TodoItem {
  id: string;
  title: string;
  status: TodoStatus;
}

export const TODO_STATUSES: readonly string[] = ["pending", "in-progress", "completed", "cancelled"];
/** The model may plan, but not without limit: a runaway list is capped, not trusted. */
export const TODO_MAX_ITEMS = 50;
export const TODO_TITLE_MAX = 200;
/** The hard ceiling one call may carry; the guidance asks for far fewer (see the tool description). */
export const UPDATE_STEPS_MAX_ITEMS = 24;
/** Tool calls without an update before the harness reminds the model that its checklist is stale. */
export const UPDATE_STEPS_CHECK_EVERY = 8;

const UPDATE_STEP_STATUSES = ["pending", "in_progress", "done", "skipped", "failed"] as const;

export const UPDATE_STEPS_TOOL = {
  type: "function",
  function: {
    name: "update_steps",
    description:
      "Shows the user a live checklist of the steps you are carrying out.\n\n"
      + "When to use:\n"
      + "- Call it once you have committed to an ordered list of steps for the current request, whatever their source: an approved plan, a list the user gave you, a skill's procedure, or steps you worked out yourself.\n"
      + "- Aim for 3 to 8 steps. Group small tasks into one step, and for a large request plan at the level of deliverable phases rather than every edit or file; keep the finer breakdown in your plan card or prose. At most 24 steps fit in one call.\n"
      + "- Skip it for requests that take 1-2 steps, pure questions, and open-ended exploration where you cannot name the steps yet. Never invent steps just to fill the list.\n\n"
      + "How to use:\n"
      + "- Always send the full list. Each call replaces the previous one, so to re-plan, send the new list. Keep steps in the order you do them: when you split or add a step, put it where it happens, not at the end.\n"
      + "- A step that was done stays in the list as \"done\" while the rest of the work continues; a phase that turns out to be much larger is replaced by its own steps in place. When a list would exceed the ceiling, send the phases that remain (the finished ones may drop off) rather than refusing the update.\n"
      + "- Mark the step you are working on \"in_progress\"; the rest are \"pending\", \"done\", \"skipped\" or \"failed\". When you work on several steps at once (for example, parallel subagents), mark each of them \"in_progress\".\n"
      + "- Send it in the same reply as the step's first tool call, with update_steps as the first call in that reply, so it adds no extra turn: once at the start (first step in_progress), then each time you move on (mark the finished step done and the next one in_progress in the same call).\n"
      + "- Before your final reply, call it once more: finished steps are \"done\", anything you did not do or could not finish is \"skipped\" or \"failed\" (say why in your reply), and no step is left \"in_progress\" or \"pending\" unless you stopped early. Only mark a step \"done\" when its work actually succeeded; never mark unfinished or failed work done.\n"
      + "- When the user asks to close, dismiss or clear the checklist, or the work ends with skipped/failed steps and the list should go away, call update_steps with an empty steps array (`steps: []`); saying it in text alone leaves the list on screen.\n"
      + "- A tool result that includes a `[nexon] step check` note means this list is overdue: call update_steps with the full list alongside your next tool call.\n\n"
      + "Titles:\n"
      + "- Short and imperative (2-6 words), in plain words the user would use, e.g. \"Merge branch into main\".\n"
      + "- No numbers, IDs or labels from your plan (\"0.1\", \"Step 2:\", \"P0\"), and no code identifiers unless the user named them.",
    parameters: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          maxItems: UPDATE_STEPS_MAX_ITEMS,
          description: `The full ordered list of steps (at most ${UPDATE_STEPS_MAX_ITEMS}). Replaces any previous list.`,
          items: {
            type: "object",
            properties: {
              title: {
                type: "string",
                description: "Short imperative title of the step (2-6 words), e.g. 'Merge branch into main'.",
              },
              status: {
                type: "string",
                enum: [...UPDATE_STEP_STATUSES],
                description: "Current status of the step.",
              },
            },
            required: ["title", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["steps"],
      additionalProperties: false,
    },
  },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The tool's status vocabulary mapped onto the session's todo statuses. */
function normalizeStatus(raw: string): TodoStatus | null {
  switch (raw) {
    case "pending":
      return "pending";
    case "in_progress":
    case "in-progress":
      return "in-progress";
    case "done":
    case "completed":
      return "completed";
    case "skipped":
    case "failed":
    case "cancelled":
      return "cancelled";
    default:
      return null;
  }
}

export interface UpdateStepsOutcome {
  ok: boolean;
  text: string;
  /** The complete replacement list when the call was accepted. */
  steps?: TodoItem[];
}

/** Whether a tool result text says a previous `update_steps` call was applied. */
export function isUpdateStepsAppliedText(text: string): boolean {
  return text.startsWith("[update_steps] updated ") || text.startsWith("[update_steps] cleared");
}

export function runUpdateSteps(raw: unknown): UpdateStepsOutcome {
  if (!isRecord(raw)) {
    return { ok: false, text: "[update_steps] arguments must be an object with a steps array." };
  }
  const rawSteps = raw.steps;
  if (!Array.isArray(rawSteps)) {
    return { ok: false, text: "[update_steps] steps must be an array of step objects." };
  }
  if (rawSteps.length > UPDATE_STEPS_MAX_ITEMS) {
    return {
      ok: false,
      text: `[update_steps] too many steps (${rawSteps.length}); send at most ${UPDATE_STEPS_MAX_ITEMS} steps in the full list.`,
    };
  }
  const steps: TodoItem[] = [];
  for (const [index, entry] of rawSteps.entries()) {
    if (!isRecord(entry)) {
      return { ok: false, text: `[update_steps] steps[${index}] must be an object with title and status.` };
    }
    const title = typeof entry.title === "string" ? entry.title.trim() : "";
    if (!title) {
      return { ok: false, text: `[update_steps] steps[${index}].title must be a non-empty string.` };
    }
    let status: TodoStatus = "pending";
    if (entry.status !== undefined) {
      if (typeof entry.status !== "string") {
        return {
          ok: false,
          text: `[update_steps] steps[${index}].status must be one of ${UPDATE_STEP_STATUSES.join(", ")}.`,
        };
      }
      const normalized = normalizeStatus(entry.status);
      if (normalized === null) {
        return {
          ok: false,
          text: `[update_steps] steps[${index}].status must be one of ${UPDATE_STEP_STATUSES.join(", ")}.`,
        };
      }
      status = normalized;
    }
    steps.push({ id: String(index), title: title.slice(0, TODO_TITLE_MAX), status });
  }
  if (steps.length === 0) {
    return { ok: true, text: "[update_steps] cleared the step list.", steps };
  }
  const count = (status: TodoStatus): number => steps.filter((step) => step.status === status).length;
  const parts = [
    `${count("completed")} done`,
    `${count("in-progress")} in progress`,
    `${count("pending")} pending`,
    ...(count("cancelled") > 0 ? [`${count("cancelled")} skipped/failed`] : []),
  ];
  return {
    ok: true,
    text: `[update_steps] updated ${steps.length} step${steps.length === 1 ? "" : "s"}: ${parts.join(", ")}.`,
    steps,
  };
}

/** Whether a checklist still has work the model has not finished or dropped. */
export function hasOpenSteps(todos: readonly TodoItem[]): boolean {
  return todos.some((step) => step.status === "pending" || step.status === "in-progress");
}

/**
 * The harness note appended to a tool result when the model has gone a while without updating a
 * still-open checklist. It carries the current list so acting on it needs no extra lookup, and
 * stays one bounded line so stale checks never bloat a tool result.
 */
export function stepCheckReminder(todos: readonly TodoItem[], toolCalls: number): string {
  const open = todos.filter((step) => step.status === "pending" || step.status === "in-progress");
  if (open.length === 0) return "";
  const mark = (step: TodoItem): string =>
    step.status === "completed" ? "[x]" : step.status === "in-progress" ? "[~]" : step.status === "cancelled" ? "[-]" : "[ ]";
  // Unfinished steps come first, so a long list's 480-character cut never hides the work left.
  const ordered = [...open, ...todos.filter((step) => !open.includes(step))];
  const list = ordered.map((step) => `${mark(step)} ${step.title}`).join(" · ");
  const shown = list.length > 480 ? `${list.slice(0, 480)}…` : list;
  return `[nexon] step check: ${toolCalls} tool calls since the last update_steps; ${open.length} of ${todos.length} ${todos.length === 1 ? "step is" : "steps are"} unfinished: ${shown}. If a step ended, call update_steps with the full list (mark it done, next step in_progress) alongside your next tool call.`;
}

/**
 * The one bounded nudge for a model that tries to finish a turn while steps are still open. It
 * names only the unfinished steps and leaves the choice (continue or say what is left) to the
 * model; the caller sends it at most once per unchanged list.
 */
export function stepFinishReminder(todos: readonly TodoItem[]): string {
  const open = todos.filter((step) => step.status === "pending" || step.status === "in-progress");
  if (open.length === 0) return "";
  const list = open.map((step) => `${step.status === "in-progress" ? "[~]" : "[ ]"} ${step.title}`).join(" · ");
  const shown = list.length > 360 ? `${list.slice(0, 360)}…` : list;
  return `[nexon] step finish: your reply ended with ${open.length} unfinished ${open.length === 1 ? "step" : "steps"}: ${shown}. If work remains, continue it and call update_steps with the full list; if you are stopping early, say what is left and why.`;
}
