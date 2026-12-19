/** Structured inline plan / proposal card tool (`present_plan`). */

export interface PlanCardPayload {
  id: string;
  title: string;
  summary?: string;
  body: string;
  steps?: string[];
  requestApproval: boolean;
}

export interface PresentPlanOutcome {
  ok: boolean;
  text: string;
  plan?: PlanCardPayload;
}

export const MAX_PLAN_BODY_BYTES = 64 * 1024;
const MAX_STEPS = 12;

export const PRESENT_PLAN_TOOL = {
  type: "function",
  function: {
    name: "present_plan",
    description:
      "Present a structured, reviewable Markdown plan or proposal card inline in the conversation thread before starting non-trivial changes or multi-step work. Supports tables, headings, checklists, code blocks, and optional step previews. When requestApproval is true, the card includes Approve, Revise, and Dismiss buttons so the user can review and confirm before execution.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short clear plan title (1-120 chars)." },
        summary: { type: "string", description: "Optional one- or two-line summary shown above the plan body (max 400 chars)." },
        body: { type: "string", description: "Markdown body of the plan (headings, tables, lists, risks, verification steps)." },
        steps: {
          type: "array",
          maxItems: MAX_STEPS,
          items: { type: "string" },
          description: "Optional short ordered step titles (up to 12) displayed as a checklist header.",
        },
        requestApproval: {
          type: "boolean",
          description: "Show Approve / Revise / Dismiss actions on the card. Default true.",
        },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
  },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Validate raw `present_plan` arguments and build the inline plan payload. */
export function runPresentPlan(
  raw: unknown,
  opts: { enabled?: boolean } = {},
): PresentPlanOutcome {
  if (opts.enabled === false) {
    return {
      ok: false,
      text: "[present_plan] inline plan cards are unavailable in this session; reply with concise markdown instead.",
    };
  }
  if (!isRecord(raw)) {
    return { ok: false, text: "[present_plan] arguments must be an object with title and body." };
  }
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title || title.length > 120) {
    return { ok: false, text: "[present_plan] title must be a non-empty string up to 120 characters." };
  }
  const body = typeof raw.body === "string" ? raw.body.trim() : "";
  if (!body) {
    return { ok: false, text: "[present_plan] body must be a non-empty markdown string." };
  }
  if (Buffer.byteLength(body, "utf8") > MAX_PLAN_BODY_BYTES) {
    return {
      ok: false,
      text: `[present_plan] body exceeds the ${MAX_PLAN_BODY_BYTES} byte limit; keep the plan focused and concise.`,
    };
  }
  const summaryRaw = typeof raw.summary === "string" ? raw.summary.trim() : "";
  const summary = summaryRaw ? summaryRaw.slice(0, 400) : undefined;
  let steps: string[] | undefined;
  if (raw.steps !== undefined) {
    if (!Array.isArray(raw.steps)) {
      return { ok: false, text: "[present_plan] steps must be an array of short strings." };
    }
    const cleaned = raw.steps
      .map((entry) => (typeof entry === "string" ? entry.trim().slice(0, 140) : ""))
      .filter(Boolean)
      .slice(0, MAX_STEPS);
    if (cleaned.length > 0) steps = cleaned;
  }
  const requestApproval = raw.requestApproval !== false;
  const id = `plan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  return {
    ok: true,
    text: requestApproval
      ? `[present_plan] presented plan card "${title}" for user review. Do not repeat its full contents in your reply; wait for approval or feedback before executing.`
      : `[present_plan] presented plan card "${title}" inline in the conversation thread. Do not repeat its full contents in your reply.`,
    plan: {
      id,
      title,
      ...(summary ? { summary } : {}),
      body,
      ...(steps ? { steps } : {}),
      requestApproval,
    },
  };
}
