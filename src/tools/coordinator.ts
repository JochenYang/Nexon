/**
 * Coordinator task tools: the assistant dispatches work to independent task conversations, keeps
 * track of them, and records a verified summary. Only the assistant conversation is offered these
 * tools (see `builtinToolDefinitions`); task sessions never carry them, so dispatch depth is 1.
 */

import type { CoordinatorTask, CoordinatorTaskService } from "../coordinator-tasks.js";

export const COORDINATOR_TASK_TOOL_NAMES: ReadonlySet<string> = new Set([
  "task_create",
  "task_send",
  "task_stop",
  "task_cancel",
  "task_take_over",
  "task_summary",
]);

const TASK_CREATE_TOOL = {
  type: "function",
  function: {
    name: "task_create",
    description:
      "Dispatch work to a new independent task conversation. The task runs in its own session with its own "
      + "permission gate (never full access from this tool), in the project folder the person chose (a trusted "
      + "folder or a scratch workspace, never one overlapping Nexon's home) or a managed git worktree. "
      + "Fields: a short title, the task brief, the person's own words when there are any, the completion "
      + "criteria done_when, project (required unless scratch is true), optional space_id, attachments (files "
      + "inside the project folder), worktree, and optional model/provider_id (defaults to inheriting the "
      + "assistant's current model and provider; pass both when choosing another). Never guess a project: ask the person which project when it "
      + "is unclear; set scratch=true only when they explicitly asked for a temporary task with no project. "
      + "The task reports back when its round finishes; it cannot dispatch further tasks. Returns the task id, "
      + "its session id and whether it is running or queued.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "A short task title." },
        brief: { type: "string", description: "The task description: goal, constraints and context the task needs." },
        user_words: { type: "string", description: "What the person actually said about this task, when relevant." },
        done_when: { type: "string", description: "The completion criteria the report will be checked against." },
        project: { type: "string", description: "Absolute project folder path chosen by the person." },
        scratch: { type: "boolean", description: "Use the assistant workspace for an explicitly requested temporary task with no project." },
        space_id: { type: "string", description: "The space (workline) this task belongs to." },
        attachments: {
          type: "array",
          items: { type: "string" },
          description: "Files inside the project folder to pass to the task.",
        },
        worktree: { type: "boolean", description: "Run in a managed git worktree on its own branch." },
        model: { type: "string", description: "Optional model id for the task session; defaults to the assistant's current model." },
        provider_id: { type: "string", description: "Provider profile id for an explicit model; pass with model." },
      },
      required: ["title", "brief", "done_when"],
      additionalProperties: false,
    },
  },
};

const TASK_SEND_TOOL = {
  type: "function",
  function: {
    name: "task_send",
    description:
      "Send a message to a task conversation. On a running task it is queued for the next turn, or with "
      + "delivery=steer delivered into the current turn immediately; on a queued task it is kept until "
      + "dispatch; on a done, failed or stopped task it starts a new round. A cancelled or accepted task is "
      + "closed and refuses more work.",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "The task id." },
        message: { type: "string", description: "The follow-up instruction or the answer the task asked for." },
        delivery: {
          type: "string",
          enum: ["queue", "steer"],
          description: "How a running task reads the message: queue (next turn, default) or steer (current turn).",
        },
      },
      required: ["task_id", "message"],
      additionalProperties: false,
    },
  },
};

const TASK_STOP_TOOL = {
  type: "function",
  function: {
    name: "task_stop",
    description:
      "Stop the current round of a task without closing it. The task keeps its record and can be resumed "
      + "with task_send. Use task_cancel to end a task permanently.",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "The task id." },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
};

const TASK_CANCEL_TOOL = {
  type: "function",
  function: {
    name: "task_cancel",
    description: "Permanently cancel a task. It is stopped if running, closed, and cannot be resumed.",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "The task id." },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
};

const TASK_TAKE_OVER_TOOL = {
  type: "function",
  function: {
    name: "task_take_over",
    description:
      "Take a task back from its task conversation: stop its current round and close it so the coordinator "
      + "continues the work itself. Returns the brief and the last reply for context.",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "The task id." },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
};

const TASK_SUMMARY_TOOL = {
  type: "function",
  function: {
    name: "task_summary",
    description:
      "Record the coordinator's verification of a task, or read a task when only task_id is given. "
      + "Pass conclusion and accepted (true only when the report meets done_when), plus deliverables (final "
      + "output files) and evidence (screenshots, logs, checks) as separate lists. accepted=false records "
      + "the check and leaves the task open for rework with task_send; accepted=true closes it.",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "The task id." },
        conclusion: { type: "string", description: "The verified conclusion: what was checked and what holds." },
        accepted: { type: "boolean", description: "True only when the report meets the completion criteria." },
        deliverables: {
          type: "array",
          items: { type: "string" },
          description: "Final deliverable file paths.",
        },
        evidence: {
          type: "array",
          items: { type: "string" },
          description: "Evidence file paths (screenshots, logs, test output).",
        },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
};

export const COORDINATOR_TASK_TOOL_DEFINITIONS: readonly unknown[] = [
  TASK_CREATE_TOOL,
  TASK_SEND_TOOL,
  TASK_STOP_TOOL,
  TASK_CANCEL_TOOL,
  TASK_TAKE_OVER_TOOL,
  TASK_SUMMARY_TOOL,
];

export interface CoordinatorTaskToolOptions {
  service: CoordinatorTaskService;
  /** The assistant turn's current permission mode; the task starts inheriting it (never full). */
  mode?: string;
  /** The assistant's current model/provider, inherited when task_create names no model. */
  inheritModel?: { providerId?: string | null; model?: string };
}

export interface CoordinatorTaskToolOutcome {
  ok: boolean;
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function describeTask(task: CoordinatorTask): string {
  const lines = [
    `task: ${task.id}`,
    `title: ${task.title}`,
    `status: ${task.status}`,
    `session: ${task.session_id ?? "(none)"}`,
    `project: ${task.cwd}`,
    ...(task.space_id ? [`space: ${task.space_id}`] : []),
    ...(task.model ? [`model: ${task.model}${task.provider_id ? ` (${task.provider_id})` : ""}`] : []),
    `done_when: ${task.done_when}`,
    `round: ${task.round}`,
    `queued: ${task.status === "queued" ? "yes" : "no"}`,
    ...(task.closed ? ["closed: yes"] : []),
    ...(task.stop_reason ? [`stop_reason: ${task.stop_reason}`] : []),
  ];
  if (task.last_reply) lines.push("last reply:", clip(task.last_reply, 2000));
  if (task.report) lines.push(`report: ${task.report.status} at ${new Date(task.report.at).toISOString()}`);
  if (task.summary) {
    lines.push(`summary: accepted=${task.summary.accepted ? "yes" : "no"}`);
    lines.push(`conclusion: ${task.summary.conclusion}`);
    if (task.summary.deliverables.length > 0) {
      lines.push(`deliverables:\n${task.summary.deliverables.map((row) => `- ${row.path}${row.note ? ` (${row.note})` : ""}`).join("\n")}`);
    }
    if (task.summary.evidence.length > 0) {
      lines.push(`evidence:\n${task.summary.evidence.map((row) => `- ${row.path}${row.note ? ` (${row.note})` : ""}`).join("\n")}`);
    }
  }
  return lines.join("\n");
}

function refuse(name: string, reason: string): CoordinatorTaskToolOutcome {
  return { ok: false, text: `[${name}] ${reason}` };
}

export function runCoordinatorTaskTool(
  name: string,
  args: unknown,
  options: CoordinatorTaskToolOptions,
): CoordinatorTaskToolOutcome {
  if (!COORDINATOR_TASK_TOOL_NAMES.has(name)) return refuse(name, "unknown task tool.");
  if (!isRecord(args)) return refuse(name, "arguments must be an object.");
  const service = options.service;
  try {
    if (name === "task_create") {
      const task = service.create({
        title: args.title,
        brief: args.brief,
        ...(args.user_words !== undefined ? { user_words: args.user_words } : {}),
        done_when: args.done_when,
        ...(args.project !== undefined ? { project: args.project } : {}),
        ...(args.scratch !== undefined ? { scratch: args.scratch } : {}),
        ...(args.space_id !== undefined ? { space_id: args.space_id } : {}),
        ...(args.attachments !== undefined ? { attachments: args.attachments } : {}),
        ...(args.worktree !== undefined ? { worktree: args.worktree } : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.provider_id !== undefined ? { provider_id: args.provider_id } : {}),
      }, {
        ...(options.mode ? { mode: options.mode } : {}),
        ...(options.inheritModel ? { inheritModel: options.inheritModel } : {}),
      });
      return { ok: true, text: `Created task ${task.id}.\n${describeTask(task)}` };
    }
    const taskId = typeof args.task_id === "string" ? args.task_id : "";
    if (!taskId) return refuse(name, "task_id is required.");
    if (name === "task_send") {
      const task = service.send(taskId, args.message, {
        ...(args.delivery !== undefined ? { delivery: args.delivery } : {}),
      });
      return { ok: true, text: describeTask(task) };
    }
    if (name === "task_stop") {
      const task = service.stop(taskId);
      return { ok: true, text: describeTask(task) };
    }
    if (name === "task_cancel") {
      const task = service.cancel(taskId);
      return { ok: true, text: describeTask(task) };
    }
    if (name === "task_take_over") {
      const task = service.takeOver(taskId);
      return {
        ok: true,
        text: `Took over task ${task.id}; its task conversation is stopped and closed.\n${describeTask(task)}\nBrief:\n${task.brief}`,
      };
    }
    const task = service.summary(taskId, {
      ...(args.conclusion !== undefined ? { conclusion: args.conclusion } : {}),
      ...(args.accepted !== undefined ? { accepted: args.accepted } : {}),
      ...(args.deliverables !== undefined ? { deliverables: args.deliverables } : {}),
      ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
    });
    return { ok: true, text: describeTask(task) };
  } catch (err) {
    return refuse(name, err instanceof Error ? err.message : String(err));
  }
}
