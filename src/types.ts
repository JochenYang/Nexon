/** Shared types for the Nexon harness. */
export interface Config {
  /** Logical model name sent to the API. */
  model: string;
  /** OpenAI-compatible Chat Completions base URL (no trailing slash). */
  apiBase: string;
  /** Env var holding the API key (unset = no Authorization header). */
  apiKeyEnv: string;
  /** Working directory for bash and relative paths. */
  workdir: string;
  /** Default bash timeout in seconds. */
  bashTimeoutS: number;
  /** Max chars of a tool result kept in the transcript (middle-truncated). */
  toolOutputMaxChars: number;
  /** Model context window in tokens (0 = unknown / not shown). */
  contextWindow: number;
  /**
   * Optional safety cap on model loop iterations for one message. 0 (the default) means no cap:
   * a long task is bounded by the stall guard, a goal budget or a model/cost limit instead.
   */
  maxTurns: number;
  maxCostUsd: number | null;
  /** Consecutive no-progress tool turns before the harness nudges the model to wrap up. 0 disables. */
  stallThreshold: number;
  /** Consecutive no-progress turns before forced wrap-up (default 2x threshold). */
  stallHardStop: number;
  /** Ask the model once more with tool_choice=none to obtain a real final answer. */
  stallForceFinal: boolean;
  /** Timeout for that forced final call, in ms. */
  stallFinalTimeoutMs: number;
  /** Maximum nested Nexon sub-agent depth (bash recursion). 0 disables. */
  recursionMaxDepth: number;
  /** Compact the transcript on a context-overflow error, then retry. */
  compactionEnabled: boolean;
  /** How many recent transcript items to keep intact when compacting. */
  compactionKeepRecent: number;
  /** Max compaction+retry cycles per model call (prevents an overflow loop). */
  compactionMaxAttempts: number;
  /** Whether streamed replies are watched and cut when they repeat; absent or true means on. */
  loopGuard?: boolean;
  /** USD per 1M tokens for the cost estimate. */
  pricing: Pricing;
  /**
   * Optional reasoning effort. Providers treat it as an opt-in extension: when
   * absent the request body carries no `reasoning_effort` / `thinking` field.
   * `off` is the one choice that asks a model to stop reasoning; it is honoured
   * unless the model was said to refuse it (see {@link Config.reasoningOff}).
   */
  reasoningEffort?: ReasoningChoice;
  /**
   * The reasoning levels the selected model has. Absent means every level may be
   * sent; a list means only those may be; an empty list means none is sent.
   */
  reasoningEfforts?: ReasoningEffort[];
  /**
   * Whether the selected model refuses being told not to reason. Only an explicit `false` leaves
   * the request untouched when `off` is chosen: no reasoning field is sent, which is the model's
   * own default and not a request to stop. Absent means it may be asked.
   */
  reasoningOff?: boolean;
}

/**
 * The effort levels the providers know how to translate. `xhigh` and `max` are sent as named:
 * not every model has them, and one that does not refuses the request.
 */
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/**
 * The choice that asks a model not to reason. It is not a level: a model said to refuse it is
 * left on its own default instead.
 */
export const REASONING_OFF = "off";

/** What a person may choose for a request: one of the levels, or reasoning turned off. */
export type ReasoningChoice = ReasoningEffort | typeof REASONING_OFF;

/** Whether a value is a level or `off`; anything else is ignored, never guessed. */
export function isReasoningChoice(value: unknown): value is ReasoningChoice {
  return value === REASONING_OFF
    || (typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value));
}

/**
 * A provider's declared levels, mapped to Nexon's own vocabulary: lower-cased,
 * `none` dropped (it means "no reasoning", not a level), unknown names dropped,
 * and duplicates kept once in first-seen order. An array with nothing left is a
 * real answer: the provider listed levels and none of them is one Nexon has.
 * `undefined` means the input was not a list at all, so nothing was declared.
 */
export function normalizeReasoningLevels(values: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const levels: ReasoningEffort[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const level = value.trim().toLowerCase();
    if (level === "none") continue;
    if (!(REASONING_EFFORTS as readonly string[]).includes(level)) continue;
    if (!levels.includes(level as ReasoningEffort)) levels.push(level as ReasoningEffort);
  }
  return levels;
}

/**
 * The levels one declared list names. A list with no string entries at all says
 * nothing. `none` is not a level; when nothing survives, an empty list means the
 * model has no levels only when every entry was `none`, and "not said" otherwise.
 */
export function declaredReasoningLevels(values: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const named = values.filter((value): value is string => typeof value === "string");
  if (named.length === 0) return undefined;
  const levels = normalizeReasoningLevels(named) ?? [];
  if (levels.length > 0) return levels;
  // "no levels" is the answer only when that is all the list said: every entry, not just every string.
  return values.every((value) => typeof value === "string" && value.trim().toLowerCase() === "none")
    ? []
    : undefined;
}

export interface Pricing {
  input: number;
  output: number;
  cachedInput?: number;
}

/**
 * The model's arguments for one tool call, verbatim. `bash` reads `command` /
 * `timeout_s` / `description`; every other tool (an MCP tool) carries its own
 * schema, so a provider must never project the object down to the bash fields
 * — that would hand every MCP call an empty argument object.
 */
export type ToolArguments = { command?: string; timeout_s?: number; description?: string } & Record<string, unknown>;

export interface ToolCall {
  id: string;
  name: string;
  arguments: ToolArguments;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens?: number;
  /**
   * The part of `completionTokens` the model spent thinking, when the provider reports it apart
   * (OpenAI `reasoning_tokens`, Anthropic `thinking_tokens`, Gemini `thoughtsTokenCount`). Absent
   * when the wire gives one figure for both.
   */
  reasoningTokens?: number;
}

/** Text content, or a multimodal parts array (OpenAI Chat Completions shape). */
export type ContentPart =
  | {
      type: "text";
      text: string;
      /**
       * A provider cache breakpoint for this block. Only providers with explicit prompt caching
       * read it; the others drop it before sending the request.
       */
      cache_control?: { type: "ephemeral" };
    }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[] | null;
  /**
   * Nexon: the journal line this message was recorded as, on the person's own messages. It is the
   * message's identity for taking it back when the same words were sent more than once. Providers
   * send `role` and `content` only, so the field never reaches a model.
   */
  line?: number;
  /**
   * Nexon: marks the framework-written status/plan line stored in the transcript. It is kept out
   * of the request prefix and never reaches a provider; absent on older records, which are
   * recognised by the complete status-line shape.
   */
  status?: true;
  /**
   * Nexon: marks a durable context snapshot (plan, approved plan, project instructions or memory
   * index) that stays in history. The latest snapshot for a section supersedes earlier ones while
   * older messages keep their exact bytes, so the prefix stays cacheable across refreshes.
   */
  contextSnapshot?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  /**
   * Provider-native content blocks (Anthropic) or output items (Responses), kept verbatim so the
   * next request can send a server-side tool round back exactly as the API expects. Only set when
   * the reply used a server-side tool; ordinary turns stay reconstructed from `content` and
   * `tool_calls`, so the model's own transcript edits keep working.
   */
  native?: unknown[];
  /**
   * The model that produced signed thinking blocks in `native`. Anthropic accepts those blocks
   * back only for the same model, so a wire-internal model switch drops them from replay; older
   * records without it are treated as not matching.
   */
  nativeModel?: string;
}

/**
 * Why a reply stopped before it was whole. `output-limit` means the model hit the output limit its
 * provider enforces: the text may stop mid-sentence, and a tool call's arguments may be incomplete.
 * Providers without a reason leave it out.
 */
export type ReplyCut = "output-limit";

export interface ModelReply {
  content: string | null;
  toolCalls: ToolCall[];
  usage: Usage;
  /** See {@link ChatMessage.native}; absent for a reply that used no server-side tool. */
  native?: unknown[];
  /** See {@link ChatMessage.nativeModel}; set when `native` carries signed thinking blocks. */
  nativeModel?: string;
  /** Set when the provider says the reply was cut off by the model's output limit. */
  cut?: ReplyCut;
}

/**
 * How one model request's prefix relates to the request sent before it, reported on the
 * `model_call` event:
 * - `first`: the first request of the session, with nothing to compare it to.
 * - `identical`: the same system prompt, the same tools and the same messages, in the same order.
 * - `append-only`: everything the previous request carried is still there, in place, and the
 *   request only added messages after it — the shape a prefix cache can reuse.
 * - `diverged`: something in the shared prefix changed (or the request became shorter), so a cache
 *   built on the previous request cannot answer it. `prefixDiff` names the first difference:
 *   `"system"`, `"tools"`, or `"message <index>"` (the index in the request's message list).
 */
export type RequestPrefix = "first" | "identical" | "append-only" | "diverged";

export interface Meta {
  turn: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number;
  bashCalls: number;
  toolCalls: number;
  transcriptEdits: number;
  /** How many times the harness nudged a stalling model to wrap up. */
  stallWarnings: number;
  /** Consecutive empty no-tool replies seen (retry, then stop at 3). */
  emptyReplies: number;
  /** How many times the transcript was compacted to recover from overflow. */
  compactions: number;
  startedAt: number;
  modelLatencyMs: number;
  modelCalls: number;
  /** Reviewer calls and their tokens, kept apart from the working session's own figures. */
  reviewCalls?: number;
  reviewInputTokens?: number;
  reviewCachedTokens?: number;
  reviewOutputTokens?: number;
}

export interface RunResult {
  reply: string;
  meta: Meta;
  status: "done" | "max_turns" | "max_cost" | "token_budget" | "goal_budget" | "stalled" | "empty_replies" | "error" | "interrupted";
}
