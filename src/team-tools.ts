/**
 * Model-facing tool definitions for Agent Teams.
 *
 * Lead tools manage the team and dispatch work; a Worker only receives `send_to_lead`, so the Lead
 * surface is not offered in a Worker's request at all (the service also refuses it if called).
 */

export const TEAM_LEAD_TOOL_NAMES = [
  "start_team",
  "create_workers",
  "send_to_worker",
  "interrupt_worker",
  "list_workers",
  "claim_reports",
  "team_control",
] as const;

export const TEAM_WORKER_TOOL_NAMES = ["send_to_lead", "read_lead"] as const;

export const TEAM_TOOL_ORDER: readonly string[] = [...TEAM_LEAD_TOOL_NAMES, ...TEAM_WORKER_TOOL_NAMES];

const ALL_TEAM_TOOL_NAMES: ReadonlySet<string> = new Set(TEAM_TOOL_ORDER);

export function isTeamToolName(name: string): boolean {
  return ALL_TEAM_TOOL_NAMES.has(name);
}

export function isLeadTeamToolName(name: string): boolean {
  return (TEAM_LEAD_TOOL_NAMES as readonly string[]).includes(name);
}

export function isWorkerTeamToolName(name: string): boolean {
  return (TEAM_WORKER_TOOL_NAMES as readonly string[]).includes(name);
}

const WORKER_SPEC_SCHEMA = {
  type: "object",
  properties: {
    role: { type: "string", description: "Role name (1-32 characters), for example developer, reviewer, tester or a custom role." },
    label: { type: "string", description: "Unique label in the team (1-32 letters, digits, _ or -); lowercased." },
    model: { type: "string", description: "Optional model override for this Worker." },
    provider_id: { type: "string", description: "Optional provider profile id for this Worker." },
    effort: { type: "string", description: "Optional reasoning effort: minimal, low, medium, high, xhigh or max." },
    mode: { type: "string", enum: ["plan", "confirm", "autonomous", "full"], description: "Optional permission mode; defaults to the team default, then the Lead's mode (full becomes confirm)." },
    working_dir: { type: "string", description: "Optional absolute working directory; defaults to the Lead's folder." },
    worktree: { type: "boolean", description: "Start this Worker in its own managed git worktree." },
    source_branch: { type: "string", description: "Optional source branch name for the worktree." },
    initial_task: { type: "string", description: "Optional first task to queue for this Worker." },
  },
  required: ["role", "label"],
  additionalProperties: false,
};

function startTeamTool(): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: "start_team",
      description:
        "Open an Agent Team with this session as its Lead. Workers are persistent sessions, not one-off sub-agents. One active team per Lead. Ask for confirmation first when the mode requires it; a Worker cannot start a team.",
      parameters: {
        type: "object",
        properties: {
          default_worker_mode: {
            type: "string",
            enum: ["inherit", "plan", "confirm", "autonomous", "full"],
            description: "Default permission mode for Workers created without an explicit mode. inherit follows the Lead (full becomes confirm).",
          },
          saved_team_id: { type: "string", description: "Optional saved team template id whose members are created with the team." },
        },
        additionalProperties: false,
      },
    },
  };
}

function createWorkersTool(): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: "create_workers",
      description:
        "Create one or more persistent Worker sessions on the active team. Batch several Workers in one call (2+ should be one call). Each Worker is a real session with its own role, label, model/permission mode and working directory or worktree. Labels must be unique in the team; create_workers respects the team's soft and hard limits.",
      parameters: {
        type: "object",
        properties: {
          workers: {
            type: "array",
            items: WORKER_SPEC_SCHEMA,
            description: "Worker specifications to create, in order.",
          },
          saved_team_id: { type: "string", description: "Optional saved team template id merged with workers (template members get suffixes on duplicate labels)." },
        },
        additionalProperties: false,
      },
    },
  };
}

function sendToWorkerTool(): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: "send_to_worker",
      description:
        "Send a task or follow-up to a Worker in this team; the worker is resolved by its worker_id or its unique label or role. Default delivery is queue: an idle Worker starts a turn and a busy Worker queues the message. Use delivery steer only for a correction that must enter the running turn. Workers cannot create or end teams.",
      parameters: {
        type: "object",
        properties: {
          worker: { type: "string", description: "Worker id, or a unique label or role in this team." },
          message: { type: "string", description: "The task or follow-up for the Worker." },
          delivery: {
            type: "string",
            enum: ["queue", "steer"],
            description: "queue (default): start when idle or wait for the current turn; steer: insert into the running turn when busy.",
          },
        },
        required: ["worker", "message"],
        additionalProperties: false,
      },
    },
  };
}

function interruptWorkerTool(): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: "interrupt_worker",
      description:
        "Stop the Worker's current turn and replace it with a new instruction. The replacement is registered before the interrupt so it is not lost; queued messages that were already waiting stay queued unless you cancel them explicitly.",
      parameters: {
        type: "object",
        properties: {
          worker: { type: "string", description: "Worker id, or a unique label or role in this team." },
          message: { type: "string", description: "Replacement instruction for the Worker." },
        },
        required: ["worker", "message"],
        additionalProperties: false,
      },
    },
  };
}

function listWorkersTool(): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: "list_workers",
      description:
        "Read the active team's members, status, role/label, model, directory/worktree, queue counts and the number of pending conclusions. Worker reports are stored as pending conclusions and are not in your context until you claim them with claim_reports.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  };
}

function claimReportsTool(): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: "claim_reports",
      description:
        "Claim pending Worker conclusions (reports, questions and review conclusions) for this Lead. Conclusions are stored first and do not enter your context until you claim them with this tool or the person claims them in the team panel. Claiming returns the conclusion text and marks it read; repeating a claim is safe and never delivers the same conclusion twice.",
      parameters: {
        type: "object",
        properties: {
          report_ids: {
            type: "array",
            items: { type: "string" },
            description: "Pending conclusion ids to claim; omit to claim every pending conclusion.",
          },
        },
        additionalProperties: false,
      },
    },
  };
}

function teamControlTool(): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: "team_control",
      description:
        "Manage the team or one Worker. Actions: idle (stop the Worker's current turn and keep it idle), archive (remove one Worker from the team and archive its session), update (change role, label, model, provider_id, effort or mode), end (archive every Worker; the Lead stays), focus (mark one Worker as focused), queue_cancel (remove a queued message of that Worker), queue_promote (send a queued message into the Worker's running turn now), queue_edit (rewrite one queued message the Lead sent), queue_merge (combine two or more queued messages into the first named one), queue_top (move a queued message to the front), queue_move (move a queued message by direction or position). Worker is resolved by worker_id or unique label/role; only messages from the Lead/Worker are visible and editable, never the person's own queued messages.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "idle", "archive", "update", "end", "focus", "queue_cancel", "queue_promote",
              "queue_edit", "queue_merge", "queue_top", "queue_move",
            ],
            description: "The control action to perform.",
          },
          worker: { type: "string", description: "Worker id, or a unique label or role in this team. Not needed for end." },
          changes: {
            type: "object",
            properties: {
              role: { type: "string" },
              label: { type: "string" },
              model: { type: "string" },
              provider_id: { type: "string" },
              effort: { type: "string" },
              mode: { type: "string", enum: ["plan", "confirm", "autonomous", "full"] },
              role_prompt: { type: "string", description: "Optional role responsibilities for this Worker; empty clears it." },
            },
            additionalProperties: false,
            description: "Fields to change for action update.",
          },
          queue_id: { type: "string", description: "Queued message id for queue_cancel, queue_promote, queue_edit, queue_top or queue_move." },
          queue_ids: {
            type: "array",
            items: { type: "string" },
            description: "Queued message ids in merge order for queue_merge (at least two).",
          },
          message: { type: "string", description: "Replacement text for queue_edit." },
          direction: {
            type: "string",
            enum: ["up", "down", "top", "bottom"],
            description: "Movement for queue_move.",
          },
          position: { type: "number", description: "Zero-based target position for queue_move, as an alternative to direction." },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  };
}

function sendToLeadTool(): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: "send_to_lead",
      description:
        "Send a report, question or progress note from this Worker to its Lead. The conclusion is stored first and delivered to the Lead only when the Lead explicitly claims it; unclaimed conclusions are not in the Lead's context. kind report marks this turn's report as sent so the automatic final report is not duplicated; question and progress do not suppress the automatic final report. A Worker cannot create teams, create Workers or end a team; it finishes by reporting through this tool or ending its turn (the final reply is stored automatically for the Lead to claim).",
      parameters: {
        type: "object",
        properties: {
          message: { type: "string", description: "What to tell the Lead." },
          kind: {
            type: "string",
            enum: ["report", "question", "progress"],
            description: "report (default): final status; question: needs Lead input; progress: intermediate update.",
          },
        },
        required: ["message"],
        additionalProperties: false,
      },
    },
  };
}

function readLeadTool(): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: "read_lead",
      description:
        "Read a bounded view of the Lead's recent visible replies (from after this team was opened) and the team's queue counts for this Worker's own Lead. The person's private messages and other Workers' reports are not returned. Read-only; a Worker still cannot start teams, create Workers or change the Lead.",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 30, description: "How many recent messages of the Lead to read (default 12)." },
        },
        additionalProperties: false,
      },
    },
  };
}

export function teamLeadToolDefinitions(): unknown[] {
  return [startTeamTool(), createWorkersTool(), sendToWorkerTool(), interruptWorkerTool(), listWorkersTool(), claimReportsTool(), teamControlTool()];
}

export function teamWorkerToolDefinitions(): unknown[] {
  return [sendToLeadTool(), readLeadTool()];
}
