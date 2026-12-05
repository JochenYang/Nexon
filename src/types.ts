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
  /** Safety caps. */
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
  /** USD per 1M tokens for the cost estimate. */
  pricing: Pricing;
  /**
   * Optional reasoning effort. Providers treat it as an opt-in extension: when
   * absent the request body carries no `reasoning_effort` / `thinking` field.
   */
  reasoningEffort?: ReasoningEffort;
}

/**
 * The effort levels the providers know how to translate. `xhigh` and `max` are sent as named:
 * not every model has them, and one that does not refuses the request.
 */
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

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
}

/** Text content, or a multimodal parts array (OpenAI Chat Completions shape). */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ModelReply {
  content: string | null;
  toolCalls: ToolCall[];
  usage: Usage;
}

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
}

export interface RunResult {
  reply: string;
  meta: Meta;
  status: "done" | "max_turns" | "max_cost" | "stalled" | "empty_replies" | "error" | "interrupted";
}
