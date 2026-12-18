/** Interactive multi-choice user prompt tool (`ask`). */

export interface AskOption {
  label: string;
  description?: string;
}

export interface AskQuestion {
  id?: string;
  question: string;
  options: AskOption[];
  multiSelect?: boolean;
  allowOther?: boolean;
}

export interface AskRequestPayload {
  questions: AskQuestion[];
}

export interface AskAnswerRow {
  id?: string;
  question: string;
  selected: string[];
  other?: string;
}

export interface AskResultPayload {
  answers: AskAnswerRow[];
  cancelled?: boolean;
}

export type AskHandler = (
  req: AskRequestPayload,
  signal?: AbortSignal,
) => Promise<AskResultPayload>;

export interface AskOutcome {
  ok: boolean;
  text: string;
}

const MAX_QUESTIONS = 4;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;

export const ASK_TOOL = {
  type: "function",
  function: {
    name: "ask",
    description:
      "Ask the user 1-4 structured questions with clickable options whenever a requirement is ambiguous, multiple valid approaches have trade-offs, or you need a decision before proceeding. Available in all permission modes (including plan mode). Prefer crisp 2-5 option cards over long text questionnaires; do not add an 'Other' option because free-text input is added automatically when allowOther is true. Execution pauses until the user submits or dismisses.",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          maxItems: MAX_QUESTIONS,
          description: "Ordered list of structured questions (1 to 4).",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Optional stable key for this question." },
              question: { type: "string", description: "Concise question shown to the user." },
              options: {
                type: "array",
                minItems: MIN_OPTIONS,
                maxItems: MAX_OPTIONS,
                description: "Concrete choices (2 to 6). Put a recommended choice first when helpful.",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string", description: "Short choice label." },
                    description: { type: "string", description: "Optional trade-off or clarifying detail." },
                  },
                  required: ["label"],
                  additionalProperties: false,
                },
              },
              multiSelect: { type: "boolean", description: "Allow selecting multiple options. Default false." },
              allowOther: { type: "boolean", description: "Include a custom free-text 'Other' input. Default true." },
            },
            required: ["question", "options"],
            additionalProperties: false,
          },
        },
      },
      required: ["questions"],
      additionalProperties: false,
    },
  },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Validate raw `ask` arguments into a normalized request payload. */
export function parseAskArgs(
  raw: unknown,
): { ok: true; request: AskRequestPayload } | { ok: false; reason: string } {
  if (!isRecord(raw) || !Array.isArray(raw.questions)) {
    return { ok: false, reason: "questions must be an array of 1 to 4 question objects" };
  }
  if (raw.questions.length === 0 || raw.questions.length > MAX_QUESTIONS) {
    return { ok: false, reason: `questions must contain between 1 and ${MAX_QUESTIONS} entries` };
  }
  const questions: AskQuestion[] = [];
  for (let i = 0; i < raw.questions.length; i++) {
    const q = raw.questions[i];
    if (!isRecord(q)) return { ok: false, reason: `questions[${i}] must be an object` };
    const questionText = typeof q.question === "string" ? q.question.trim() : "";
    if (!questionText || questionText.length > 500) {
      return { ok: false, reason: `questions[${i}].question must be 1..500 characters` };
    }
    if (!Array.isArray(q.options) || q.options.length < MIN_OPTIONS || q.options.length > MAX_OPTIONS) {
      return {
        ok: false,
        reason: `questions[${i}].options must contain between ${MIN_OPTIONS} and ${MAX_OPTIONS} options`,
      };
    }
    const options: AskOption[] = [];
    for (let j = 0; j < q.options.length; j++) {
      const opt = q.options[j];
      if (!isRecord(opt)) return { ok: false, reason: `questions[${i}].options[${j}] must be an object` };
      const label = typeof opt.label === "string" ? opt.label.trim() : "";
      if (!label || label.length > 120) {
        return { ok: false, reason: `questions[${i}].options[${j}].label must be 1..120 characters` };
      }
      const description = typeof opt.description === "string" ? opt.description.trim() : "";
      options.push({
        label,
        ...(description ? { description: description.slice(0, 300) } : {}),
      });
    }
    const id = typeof q.id === "string" && q.id.trim() ? q.id.trim().slice(0, 64) : undefined;
    questions.push({
      ...(id ? { id } : {}),
      question: questionText,
      options,
      ...(typeof q.multiSelect === "boolean" ? { multiSelect: q.multiSelect } : {}),
      ...(typeof q.allowOther === "boolean" ? { allowOther: q.allowOther } : {}),
    });
  }
  return { ok: true, request: { questions } };
}

/** Run one interactive `ask` call via the session's UI handler. */
export async function runAsk(
  args: unknown,
  opts: { ask?: AskHandler; signal?: AbortSignal } = {},
): Promise<AskOutcome> {
  if (!opts.ask) {
    return {
      ok: false,
      text: "[ask] interactive questioning is unavailable in this run; make a sensible decision or state your assumption in your final reply.",
    };
  }
  const parsed = parseAskArgs(args);
  if (!parsed.ok) return { ok: false, text: `[ask] invalid arguments: ${parsed.reason}.` };
  if (opts.signal?.aborted) return { ok: false, text: "[ask] interrupted before asking." };
  try {
    const result = await opts.ask(parsed.request, opts.signal);
    if (result.cancelled) {
      return {
        ok: true,
        text: "[ask] the user dismissed the question card without answering; proceed sensibly or address the question in prose.",
      };
    }
    const lines = result.answers.map((row) => {
      const selected = row.selected.map((s) => s.trim()).filter(Boolean);
      const other = typeof row.other === "string" ? row.other.trim() : "";
      const summary = [
        ...selected,
        ...(other ? [`other: ${other}`] : []),
      ].join(", ") || "(skipped)";
      return `- ${row.question}: ${summary}`;
    });
    return {
      ok: true,
      text: lines.length > 0
        ? `[ask] user answered:\n${lines.join("\n")}`
        : "[ask] user submitted without selecting options.",
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, text: `[ask] aborted: ${msg}` };
  }
}
