/**
 * OpenAI Responses API adapter (`POST {apiBase}/responses`).
 *
 * Same contract as the Chat Completions providers: stream deltas and tool
 * calls through `onEvent`, return one `ModelReply`, and never let a key reach
 * an error message. The Responses API is a different wire format (input items,
 * `function_call` / `function_call_output`, named stream events), so this file
 * converts explicitly instead of reusing the Chat Completions parser.
 *
 * Streaming is used only when the caller passes `onEvent`; otherwise the
 * non-streaming JSON response is read. Redirects are not followed: an
 * `Authorization` header must not travel to another host.
 */

import type { ChatMessage, Config, ModelReply, ToolCall, Usage } from "../types.js";
import {
  createRetryWindow,
  DEFAULT_RETRY_BUDGET_MS,
  planRetryWait,
  recordRetryWait,
  refusesRequestField,
  refusesUnknownField,
  resolveMaxRetries,
  resolveOutputLimit,
  resolveReasoning,
  retryBudgetExceeded,
  toolArguments,
  waitForRetry,
  wireReasoningEffort,
  withRetryHint,
  type ChatOpts,
  type Provider,
} from "../provider.js";
import { sanitizeText, sanitizeUrl } from "../trace.js";
import { LoopDetectedError, createReplyLoopGuards, type ReplyLoopGuards } from "../reply-loop-guard.js";
import {
  announceRequestDegradation, announceRequestDegradeRetry, assertBoundedRequest, degradePreparedRequest, isRequestTooLargeError,
  prepareBoundedRequest, resolveRequestMediaLimits,
} from "../media.js";

export interface ResponsesOptions {
  /**
   * Explicit key from a resolved provider profile. `undefined` keeps the
   * `cfg.apiKeyEnv` path; `null` means "configured without a key" and never
   * consults the environment.
   */
  apiKey?: string | null;
  /** Base URL from a resolved profile, else `cfg.apiBase`. */
  baseUrl?: string;
  /** Model from a resolved profile, else `cfg.model`. */
  model?: string;
  /** Output limit from the resolved model entry; absent keeps the request body unchanged. */
  maxOutput?: number;
  /** Let the API run web search on its own side for this model. */
  nativeSearch?: boolean;
  /**
   * Headers a signed-in provider needs (Copilot's client identity). `authorization` and
   * `content-type` are ignored here: the bearer header is built from the key this transport was
   * given, so an extra header cannot change how the credential is sent.
   */
  extraHeaders?: Record<string, string>;
  /**
   * The ChatGPT Codex backend: requests are always streamed, never stored server-side, and ask
   * for encrypted reasoning so it can be replayed on the next turn.
   */
  codex?: boolean;
  /** Whether to send prompt_cache_key: auto (default on Responses) | on | off. */
  promptCacheKey?: "auto" | "on" | "off";
}

type Block = Record<string, unknown>;

/** Headers the caller supplies, minus the two the transport owns. */
function withExtraHeaders(
  headers: Record<string, string>,
  extra: Record<string, string> | undefined,
): Record<string, string> {
  if (!extra) return headers;
  const out = { ...headers };
  for (const [name, value] of Object.entries(extra)) {
    const lower = name.toLowerCase();
    if (lower === "authorization" || lower === "content-type") continue;
    out[name] = value;
  }
  return out;
}

const REQUEST_TIMEOUT_MS = 300_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Redact the actual credential, then let `sanitizeText` handle the rest. */
function redact(text: unknown, key: string | undefined): string {
  const raw = text instanceof Error ? text.message : typeof text === "string" ? text : String(text);
  return sanitizeText(key ? raw.split(key).join("[redacted]") : raw);
}

function textOnly(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((p) => p.type === "text").map((p) => p.text).join("");
}

/**
 * A tool result on the wire. A text-only result stays a string, which every
 * compatible gateway accepts; a result that carries an image becomes the
 * `function_call_output` content array the Responses API defines for image and
 * file objects. Flattening the image to `[image]` would lose it silently.
 */
function toolOutput(content: ChatMessage["content"]): string | Block[] {
  if (typeof content === "string") return content;
  if (content === null) return "";
  const parts: Block[] = [];
  let hasImage = false;
  for (const part of content) {
    if (part.type === "text") {
      if (part.text) parts.push({ type: "input_text", text: part.text });
      continue;
    }
    if (part.type === "image_url") {
      const url = part.image_url?.url;
      if (typeof url === "string" && url) {
        const image: Block = { type: "input_image", image_url: url };
        if (part.image_url.detail) image.detail = part.image_url.detail;
        parts.push(image);
        hasImage = true;
      }
    }
  }
  if (!hasImage) return content.map((part) => (part.type === "text" ? part.text : "[image]")).join("");
  return parts;
}

/** Chat Completions content parts -> Responses input content parts. */
function inputContent(content: ChatMessage["content"]): Block[] {
  if (content === null) return [];
  if (typeof content === "string") return content ? [{ type: "input_text", text: content }] : [];
  const parts: Block[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text) parts.push({ type: "input_text", text: part.text });
    } else if (part.type === "image_url") {
      const url = part.image_url?.url;
      if (typeof url === "string" && url) {
        const image: Block = { type: "input_image", image_url: url };
        if (part.image_url.detail) image.detail = part.image_url.detail;
        parts.push(image);
      }
    }
  }
  return parts;
}

/**
 * Chat Completions messages -> Responses `input` items.
 *
 * System messages become one top-level `instructions` string. Assistant tool
 * calls and tool results are separate items, not message fields, and tool
 * results use `call_id` (the value the model returned for the call).
 */
function convertInput(messages: ChatMessage[]): { instructions: string; input: Block[] } {
  const systemParts: string[] = [];
  const input: Block[] = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      const text = textOnly(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (msg.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: msg.tool_call_id ?? "",
        output: toolOutput(msg.content),
      });
      continue;
    }
    const content = inputContent(msg.content);
    if (msg.role === "assistant") {
      // A reply that used a server-side tool carries output items the client cannot rebuild from
      // `content` and `tool_calls`; they are echoed verbatim so the next request stays valid.
      // Only this API's own items are echoed: a conversation switched here from another wire
      // would otherwise send that wire's blocks as Responses input, and every later turn would be
      // refused. Such a message is rebuilt from its text and tool calls instead.
      if (Array.isArray(msg.native) && msg.native.length) {
        const native = msg.native.map(asRecord).filter((item): item is Block => item !== undefined);
        if (native.length && native.every(isResponsesItem)) {
          input.push(...native);
          continue;
        }
      }
      if (content.length) input.push({ role: "assistant", content });
      for (const call of msg.tool_calls ?? []) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.arguments ?? {}),
        });
      }
      continue;
    }
    if (content.length) input.push({ role: "user", content });
  }

  return { instructions: systemParts.join("\n\n"), input };
}

/** OpenAI Chat function tools -> Responses function tools (flat, no `function` wrapper). */
function convertTools(tools: unknown[]): Block[] {
  const out: Block[] = [];
  for (const raw of tools) {
    const rec = asRecord(raw);
    const fn = rec ? asRecord(rec.function) : undefined;
    if (!fn || typeof fn.name !== "string" || !fn.name) continue;
    const tool: Block = {
      type: "function",
      name: fn.name,
      parameters: asRecord(fn.parameters) ?? { type: "object", properties: {} },
    };
    if (typeof fn.description === "string") tool.description = fn.description;
    out.push(tool);
  }
  return out;
}

function usageOf(raw: unknown): Usage {
  const u = asRecord(raw) ?? {};
  const details = asRecord(u.input_tokens_details) ?? asRecord(u.prompt_tokens_details) ?? {};
  // The thought is reported apart on this wire: `output_tokens_details.reasoning_tokens`.
  const outputDetails = asRecord(u.output_tokens_details) ?? {};
  return {
    promptTokens: num(u.input_tokens ?? u.prompt_tokens),
    completionTokens: num(u.output_tokens ?? u.completion_tokens),
    cachedPromptTokens: num(details.cached_tokens),
    ...(typeof outputDetails.reasoning_tokens === "number" && Number.isFinite(outputDetails.reasoning_tokens)
      ? { reasoningTokens: outputDetails.reasoning_tokens as number }
      : {}),
  };
}

function toolCallFrom(item: Block, index: number): ToolCall {
  const callId = item.call_id;
  const id = typeof callId === "string" && callId
    ? callId
    : typeof item.id === "string" && item.id
      ? item.id
      : `call_${index}`;
  return {
    id,
    name: typeof item.name === "string" && item.name ? item.name : "bash",
    // The tool's own schema survives intact (bash or any MCP tool).
    arguments: toolArguments(item.arguments),
  };
}

/** Whether an output item is a server-side search (which the harness must never run). */
function isSearchItem(item: Block): boolean {
  return item.type === "web_search_call";
}

/**
 * Whether an item is one this API's Responses format has. A `native` list from another wire (a
 * conversation switched here after a provider-side search) holds none of these, and is not echoed.
 */
function isResponsesItem(item: Block): boolean {
  return typeof item.type === "string" && RESPONSES_ITEM_TYPES.has(item.type);
}

const RESPONSES_ITEM_TYPES = new Set([
  "message", "function_call", "function_call_output", "reasoning", "web_search_call",
  "file_search_call", "code_interpreter_call", "image_generation_call", "computer_call",
  "computer_call_output", "local_shell_call", "local_shell_call_output", "custom_tool_call",
  "custom_tool_call_output", "mcp_call", "mcp_list_tools", "mcp_approval_request", "item_reference",
]);

/**
 * The query or queries one `web_search_call` asked for. The action is documented as
 * `{ type: "search", query }`; a list is accepted defensively because the field has been
 * widened over time, and an unknown action leaves the args empty rather than guessing one.
 */
function searchQueries(item: Block): string[] {
  const action = asRecord(item.action);
  if (!action) return [];
  if (typeof action.query === "string" && action.query.trim()) return [action.query.trim()];
  if (Array.isArray(action.queries)) {
    return action.queries.filter((q): q is string => typeof q === "string" && q.trim() !== "").map((q) => q.trim());
  }
  return [];
}

function searchArgs(queries: string[]): Record<string, unknown> {
  if (queries.length === 1) return { query: queries[0] };
  return { queries };
}

interface Citation {
  title: string;
  url: string;
}

/** One URL citation attached to an output text part. */
function citationOf(annotation: Block): Citation | undefined {
  const detail = asRecord(annotation.url_citation) ?? annotation;
  const url = typeof detail.url === "string" ? detail.url.trim() : "";
  if (!url) return undefined;
  const title = typeof detail.title === "string" && detail.title.trim() ? detail.title.trim() : "(untitled)";
  return { title, url };
}

/** Every URL citation a message output item carries. */
function citationsOf(item: Block): Citation[] {
  if (item.type !== "message") return [];
  const out: Citation[] = [];
  const parts = Array.isArray(item.content) ? item.content : [];
  for (const rawPart of parts) {
    const part = asRecord(rawPart);
    if (!part || !Array.isArray(part.annotations)) continue;
    for (const rawAnnotation of part.annotations) {
      const annotation = asRecord(rawAnnotation);
      if (annotation?.type !== "url_citation") continue;
      const citation = citationOf(annotation);
      if (citation) out.push(citation);
    }
  }
  return out;
}

/** The result text for one search card: what was searched and the sources the reply cited. */
function searchOutput(queries: string[], citations: Citation[]): { ok: boolean; text: string } {
  const queried = queries.length ? queries.map((q) => JSON.stringify(q)).join(", ") : "(unknown query)";
  const lines = [`[websearch] server-side search for ${queried}`];
  if (!citations.length) {
    lines.push("(the model received no URL citation for this search)");
    return { ok: true, text: lines.join("\n") };
  }
  citations.forEach((citation, index) => {
    lines.push("", `${index + 1}. ${citation.title}`, `   ${sanitizeUrl(citation.url)}`);
  });
  return { ok: true, text: lines.join("\n") };
}

function errorMessageOf(payload: unknown): string {
  const root = asRecord(payload) ?? {};
  const err = asRecord(root.error) ?? root;
  return typeof err.message === "string" ? err.message : "the request failed";
}

function parseReply(
  payload: unknown,
  url: string,
  key: string | undefined,
  onEvent?: (e: unknown) => void,
): ModelReply {
  const root = asRecord(payload);
  if (!root) {
    throw new Error(`unexpected Responses payload from ${sanitizeUrl(url)}: expected an object`);
  }
  if ((root.error !== undefined && root.error !== null) || root.status === "failed") {
    const err = new Error(`Responses error: ${redact(errorMessageOf(root), key)}`);
    // A refusal for the request's own shape would come again: it is marked like a 4xx so the call
    // is not tried again. The streamed path marks the same errors.
    const shape = asRecord(root.error)?.code ?? asRecord(root.error)?.type;
    if (typeof shape === "string" && REQUEST_SHAPE_ERRORS.has(shape)) (err as { status?: number }).status = 400;
    throw err;
  }

  const output = Array.isArray(root.output) ? root.output : [];
  let content = "";
  const toolCalls: ToolCall[] = [];
  const items: Block[] = [];
  const searches: Array<{ queries: string[] }> = [];
  const citations: Citation[] = [];
  output.forEach((raw, index) => {
    const item = asRecord(raw);
    if (!item) return;
    items.push(item);
    citations.push(...citationsOf(item));
    if (item.type === "message") {
      const parts = Array.isArray(item.content) ? item.content : [];
      for (const rawPart of parts) {
        const part = asRecord(rawPart);
        if (part?.type === "output_text" && typeof part.text === "string") {
          content += part.text;
        }
      }
    } else if (item.type === "function_call") {
      toolCalls.push(toolCallFrom(item, index));
    } else if (isSearchItem(item)) {
      searches.push({ queries: searchQueries(item) });
    }
  });

  // A server-side search is reported once, after the whole reply is read: the citations that make
  // its card useful arrive in the message item, which may come after the search item itself.
  for (const search of searches) {
    const result = searchOutput(search.queries, citations);
    onEvent?.({ type: "tool_start", name: "websearch", args: searchArgs(search.queries) });
    onEvent?.({
      type: "tool_end", name: "websearch", args: searchArgs(search.queries),
      output: result.text, ok: result.ok, status: result.ok ? "ok" : "error",
    });
  }

  const cutByOutputLimit = root.status === "incomplete"
    && asRecord(root.incomplete_details)?.reason === "max_output_tokens";

  return {
    content: content || null,
    toolCalls,
    usage: usageOf(root.usage),
    ...(cutByOutputLimit ? { cut: "output-limit" as const } : {}),
    ...(searches.length ? { native: items } : {}),
  };
}

function linkAbort(signal: AbortSignal | undefined): { signal: AbortSignal; cancel: () => void; touch: () => void } {
  const ctl = new AbortController();
  const forward = () => ctl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ctl.abort(signal.reason);
    else signal.addEventListener("abort", forward, { once: true });
  }
  // The limit is on silence, not on the whole call: a long answer is still arriving after five
  // minutes, and cutting it off mid-sentence loses the turn. Every chunk that arrives re-arms it.
  // The reason is marked `idle`: five minutes of nothing is not worth a further attempt.
  const reason = Object.assign(new Error(timeoutText()), { idle: true });
  let timer = setTimeout(() => ctl.abort(reason), REQUEST_TIMEOUT_MS);
  return {
    signal: ctl.signal,
    touch: () => {
      clearTimeout(timer);
      timer = setTimeout(() => ctl.abort(reason), REQUEST_TIMEOUT_MS);
    },
    cancel: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forward);
    },
  };
}

/** What an aborted request says: it went this long without a byte, not that it took too long. */
function timeoutText(): string {
  return `request timed out after ${Math.round(REQUEST_TIMEOUT_MS / 1000)}s without data`;
}

/**
 * How long to wait before each further attempt at a call that failed before the model said
 * anything. The first failure is usually an upstream that is briefly unwell, not a request that
 * will never work, and the wait keeps a retry from arriving in the middle of the same trouble.
 */
const RETRY_DELAYS_MS = [1_000, 3_000];

/**
 * Whether a failed call is worth trying again: the caller did not stop it, and the upstream did
 * not refuse the request for its shape. A refusal with a status is judged by it; a stream that
 * broke, or an error the upstream sent inside the stream, carries none and is tried again.
 */
function worthRetrying(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return false;
  // Five minutes without a byte is not a blip to try again: the person has already waited.
  if ((err as { idle?: unknown } | null)?.idle === true) return false;
  // Something stopped this call on purpose; trying again would only fight it.
  if ((err as { stopped?: unknown } | null)?.stopped === true) return false;
  const status = (err as { status?: unknown }).status;
  if (typeof status === "number") return status === 429 || status >= 500;
  return true;
}

/**
 * Keeps on an error that is given a new message the marks that decide whether the call is worth
 * trying again: our own idle timeout, the status of a refusal, and an abort. Without this a
 * refusal for the request's shape, wrapped as a broken stream, would be tried again and refused
 * again.
 */
function keepMarks<T extends Error>(err: T, source: unknown): T {
  const from = source as { idle?: unknown; status?: unknown; name?: unknown } | null;
  if (from?.idle === true) (err as { idle?: boolean }).idle = true;
  if (typeof from?.status === "number") (err as { status?: number }).status = from.status;
  if (from?.name === "AbortError") (err as { stopped?: boolean }).stopped = true;
  return err;
}

/**
 * Whether a refusal is the endpoint saying it does not know the server-side search tool. Only a
 * shape error whose message names the tool counts: a 400 for any other reason must not silently
 * take search away.
 */
function rejectedSearchTool(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  if (status !== 400 && status !== 422) return false;
  const message = err instanceof Error ? err.message : String(err);
  return /web_search/i.test(message);
}

/**
 * What an upstream error says, field by field: its reason is often split across `type`, `code`
 * and a request id that the provider's own log is keyed by — and the id is as often beside the
 * error as inside it. Only these fields are read, so nothing else an error carries is echoed.
 */
function upstreamErrorText(payload: unknown): string {
  const root = asRecord(payload);
  // Some upstreams send the reason as a plain string where others send an object. The id the
  // provider's own log is keyed by is often beside the error, and is kept either way.
  if (typeof root?.error === "string" && root.error.trim()) {
    const ids = ["request_id", "trace_id"]
      .map((name) => [name, root[name]] as const)
      .filter(([, value]) => typeof value === "string" && value.trim() !== "")
      .map(([name, value]) => `${name}=${String(value).trim()}`);
    return [root.error.trim(), ...ids].join(" ");
  }
  const err = asRecord(root?.error) ?? root;
  const parts: string[] = [];
  for (const name of ["type", "code", "message", "msg", "detail", "request_id", "trace_id"]) {
    const value = err?.[name] ?? root?.[name];
    if (typeof value === "string" && value.trim()) parts.push(`${name}=${value.trim()}`);
    else if (typeof value === "number" && Number.isFinite(value)) parts.push(`${name}=${value}`);
  }
  if (parts.length > 0) return parts.join(" ");
  return "the request failed";
}

/**
 * Upstream error kinds that mean the request itself is wrong: it would be refused the same way
 * again, so it is not tried again. Everything else an upstream reports inside a stream is.
 */
const REQUEST_SHAPE_ERRORS = new Set([
  "invalid_request",
  "invalid_request_error",
  "not_found",
  "not_found_error",
  "authentication_error",
  "permission_error",
  "request_too_large",
  // The conversation no longer fits the window: the same request would be refused the same way.
  "context_length_exceeded",
]);

interface StreamState {
  content: string;
  calls: Map<number, { id: string; name: string; args: string }>;
  usage: Usage;
  completed: boolean;
  /** The API said the reply was cut off by the model's output limit. */
  cut: boolean;
  /** Output items by index, kept verbatim for a reply that used server-side search. */
  items: Map<number, Block>;
  /** The final output item list when the gateway sends one. */
  finalItems?: Block[];
  /** Searches seen, reported once each as tool events. */
  searches: Array<{ id: string; queries: string[] }>;
  started: Set<string>;
  ended: Set<string>;
}

function newStreamState(): StreamState {
  return {
    content: "",
    calls: new Map(),
    usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
    completed: false,
    cut: false,
    items: new Map(),
    searches: [],
    started: new Set(),
    ended: new Set(),
  };
}

function callAt(state: StreamState, index: number): { id: string; name: string; args: string } {
  let cur = state.calls.get(index);
  if (!cur) {
    cur = { id: "", name: "", args: "" };
    state.calls.set(index, cur);
  }
  return cur;
}

function absorbItem(state: StreamState, index: number, item: Block): void {
  if (item.type !== "function_call") return;
  const cur = callAt(state, index);
  if (typeof item.call_id === "string" && item.call_id) cur.id = item.call_id;
  else if (typeof item.id === "string" && item.id && !cur.id) cur.id = item.id;
  if (typeof item.name === "string" && item.name) cur.name = item.name;
  // `done` / terminal payloads carry the complete string; it replaces deltas
  // rather than being appended a second time.
  if (typeof item.arguments === "string" && item.arguments) cur.args = item.arguments;
}

/** Remember one output item and the search it reports, if any. */
function noteItem(state: StreamState, index: number, item: Block): void {
  state.items.set(index, item);
  if (!isSearchItem(item)) return;
  const id = typeof item.id === "string" && item.id ? item.id : `search_${index}`;
  const queries = searchQueries(item);
  const known = state.searches.find((search) => search.id === id);
  if (!known) state.searches.push({ id, queries });
  else if (!known.queries.length && queries.length) known.queries = queries;
}

/** A search card starts as soon as its query is known, so the page can draw the wait. */
function announceSearch(state: StreamState, onEvent: (e: unknown) => void): void {
  for (const search of state.searches) {
    if (state.started.has(search.id)) continue;
    state.started.add(search.id);
    onEvent({ type: "tool_start", name: "websearch", args: searchArgs(search.queries) });
  }
}

/** The output items a reply should echo back; empty when no server-side search ran. */
function nativeItems(state: StreamState, includeReasoning = false): Block[] {
  const final = state.finalItems;
  const worth = (items: Block[] | undefined): items is Block[] =>
    Array.isArray(items)
    && (items.some(isSearchItem) || (includeReasoning && items.some((item) => item.type === "reasoning")));
  if (worth(final)) return final;
  const collected = [...state.items.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => item);
  return worth(collected) ? collected : [];
}

/** Citations across the message items, each kept once. */
function collectCitations(items: Block[]): Citation[] {
  const out: Citation[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    for (const citation of citationsOf(item)) {
      const key = `${citation.url}\n${citation.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(citation);
    }
  }
  return out;
}

/**
 * Report the search cards a streamed reply made. The result text carries the citations, so it is
 * only known once the reply is whole; the start was already sent when the query arrived.
 */
function finishSearchEvents(state: StreamState, onEvent: (e: unknown) => void): void {
  const items = nativeItems(state);
  const citations = collectCitations(items);
  for (const search of state.searches) {
    if (!state.started.has(search.id)) {
      state.started.add(search.id);
      onEvent({ type: "tool_start", name: "websearch", args: searchArgs(search.queries) });
    }
    if (state.ended.has(search.id)) continue;
    state.ended.add(search.id);
    const result = searchOutput(search.queries, citations);
    onEvent({
      type: "tool_end", name: "websearch", args: searchArgs(search.queries),
      output: result.text, ok: result.ok, status: result.ok ? "ok" : "error",
    });
  }
}

function stateToReply(state: StreamState, includeReasoning = false): ModelReply {
  const toolCalls: ToolCall[] = [...state.calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, c]) => ({
      id: c.id || `call_${Math.random().toString(36).slice(2)}`,
      name: c.name || "bash",
      arguments: toolArguments(c.args || "{}"),
    }));
  const native = nativeItems(state, includeReasoning);
  return {
    content: state.content || null,
    toolCalls,
    usage: state.usage,
    ...(state.cut ? { cut: "output-limit" as const } : {}),
    ...(native.length ? { native } : {}),
  };
}

export class OpenAIResponsesProvider implements Provider {
  readonly promptCache = "automatic" as const;
  private readonly apiKey: string | null | undefined;
  private readonly baseUrl: string | undefined;
  private readonly model: string | undefined;
  private readonly maxOutput: number | undefined;
  private readonly nativeSearch: boolean;
  private readonly extraHeaders: Record<string, string> | undefined;
  private readonly codex: boolean;
  /** Set when the endpoint answered that it does not know `web_search_preview`. */
  private nativeSearchRejected = false;
  private readonly promptCacheKeyMode: "auto" | "on" | "off";
  private promptCacheKeyRejected = false;

  constructor(options: ResponsesOptions = {}) {
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl;
    this.model = options.model;
    this.maxOutput = options.maxOutput;
    this.nativeSearch = options.nativeSearch === true;
    this.extraHeaders = options.extraHeaders;
    this.codex = options.codex === true;
    this.promptCacheKeyMode = options.promptCacheKey ?? "auto";
  }

  /** Whether this model searches on the provider's side; the agent then leaves the built-in search out. */
  get searchesItself(): boolean {
    return this.nativeSearch && !this.nativeSearchRejected;
  }

  private credential(cfg: Config): string | undefined {
    if (this.apiKey !== undefined) return this.apiKey ?? undefined;
    return cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined;
  }

  private buildBody(
    messages: ChatMessage[],
    tools: unknown[],
    cfg: Config,
    opts: ChatOpts | undefined,
    stream: boolean,
  ): Block {
    const converted = convertInput(messages);
    const base = (this.baseUrl ?? cfg.apiBase).replace(/\/$/, "");
    const body: Block = {
      model: this.model && this.model !== "" ? this.model : cfg.model,
      input: converted.input,
    };
    if (converted.instructions) body.instructions = converted.instructions;
    if (opts?.cacheKey && !this.promptCacheKeyRejected && this.promptCacheKeyMode !== "off") {
      body.prompt_cache_key = String(opts.cacheKey).slice(0, 64);
    }

    const mappedTools = convertTools(tools);
    // The server tool is declared next to the client's own; the API runs it itself, so it never
    // reaches the harness's tool runner.
    if (this.nativeSearch && !this.nativeSearchRejected && opts?.disableNativeSearch !== true) mappedTools.push({ type: "web_search_preview" });
    if (mappedTools.length) {
      body.tools = mappedTools;
      body.tool_choice = opts?.toolChoice === "none" ? "none" : "auto";
    }

    // Responses uses `reasoning.effort`; adding it only when opted in keeps the
    // default body usable by non-reasoning models.
    const effort = resolveReasoning(cfg);
    if (effort) body.reasoning = { effort: wireReasoningEffort(effort) };

    // Responses names the output limit `max_output_tokens`; add it only when one was set.
    const outputLimit = resolveOutputLimit(this.maxOutput, opts?.maxOutput, cfg.contextWindow);
    if (outputLimit !== undefined) body.max_output_tokens = outputLimit;

    if (this.codex) {
      body.store = false;
      body.stream = true;
      body.include = ["reasoning.encrypted_content"];
    }
    if (stream) body.stream = true;
    return body;
  }

  async chat(
    messages: ChatMessage[],
    tools: unknown[],
    cfg: Config,
    onEvent?: (e: unknown) => void,
    opts?: ChatOpts,
  ): Promise<ModelReply> {
    // Nothing the model says may reach the caller twice, so a call is tried again only while it
    // has said nothing: a stream that drops, or an upstream that answers with an error, before the
    // first token costs a retry. A failure half way through an answer ends the turn as it always
    // did, with what was said kept in the message.
    let emitted = false;
    let loopReported = false;
    const report = onEvent
      ? (event: unknown) => {
          if ((event as { type?: unknown } | null)?.type === "loop_detected") {
            if (loopReported) return;
            loopReported = true;
          }
          emitted = true;
          onEvent(event);
        }
      : undefined;
    const budget = opts?.retryBudgetMs ?? DEFAULT_RETRY_BUDGET_MS;
    const maxRetries = resolveMaxRetries(opts, RETRY_DELAYS_MS.length);
    const retryWindow = createRetryWindow();
    // Guards live across reconnect attempts: a dropped stream must not reset the byte/time
    // ceilings or the repetition state it already accumulated.
    const guards = createReplyLoopGuards({ enabled: cfg.loopGuard !== false });
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.request(messages, tools, cfg, report, opts, guards);
      } catch (err) {
        if (err instanceof LoopDetectedError) throw err;
        // An endpoint that does not implement `web_search_preview` refuses the whole request with
        // a shape error. Dropping the tool and asking again keeps the conversation working, and the
        // built-in search returns to the tool list on the next model call.
        if (!emitted && this.nativeSearch && !this.nativeSearchRejected && opts?.disableNativeSearch !== true && rejectedSearchTool(err)) {
          this.nativeSearchRejected = true;
          continue;
        }
        if (emitted || attempt >= maxRetries || opts?.signal?.aborted || !worthRetrying(err)) throw err;
        const plan = planRetryWait(attempt, err, RETRY_DELAYS_MS);
        if (plan.vetoed) throw err;
        // A response that asked for a wait gets it, unless the call as a whole would then run
        // past its budget. Offline waits are tracked separately and never spend the budget.
        if (retryBudgetExceeded(retryWindow, plan.delayMs, plan.offline, budget)) throw err;
        onEvent?.({
          type: "retry",
          reason: "error",
          attempt: attempt + 1,
          maxRetries,
          waitMs: plan.delayMs,
          waitSource: plan.waitSource,
        });
        const outcome = await waitForRetry(plan.delayMs, opts?.signal);
        recordRetryWait(retryWindow, outcome, plan.offline);
        if (opts?.signal?.aborted) throw err;
      }
    }
  }

  private async request(
    messages: ChatMessage[],
    tools: unknown[],
    cfg: Config,
    onEvent?: (e: unknown) => void,
    opts?: ChatOpts,
    guards?: ReplyLoopGuards,
  ): Promise<ModelReply> {
    const base = (this.baseUrl ?? cfg.apiBase).replace(/\/$/, "");
    const url = `${base}/responses`;
    const stream = (Boolean(onEvent) && !opts?.observeOnly) || this.codex;
    const limits = resolveRequestMediaLimits(opts);
    // A later media retry must keep this request's cache fallback, even for a value-only error.
    let promptKeyRetryUsed = false;
    const buildBody = (wireMessages: ChatMessage[]) => {
      const body = this.buildBody(wireMessages, tools, cfg, opts, stream);
      if (promptKeyRetryUsed) delete body.prompt_cache_key;
      return body;
    };
    let prepared = prepareBoundedRequest(messages, limits, buildBody);
    assertBoundedRequest(prepared, limits);
    announceRequestDegradation(onEvent, prepared);
    const key = this.credential(cfg);

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (key) headers.Authorization = `Bearer ${key}`;
    const requestHeaders = withExtraHeaders(withExtraHeaders(headers, this.extraHeaders), opts?.headers);

    const abort = linkAbort(opts?.signal);
    try {
      let res: Response | null = null;
      let mediaRetryUsed = false;
      const carriesPromptCacheKey = (): boolean =>
        Object.prototype.hasOwnProperty.call(prepared.body, "prompt_cache_key");
      for (;;) {
        try {
          res = await fetch(url, {
            method: "POST",
            headers: requestHeaders,
            body: prepared.serialized,
            signal: abort.signal,
            redirect: "manual",
          });
        } catch (err) {
          if (err instanceof Error && err.name === "AbortError" && opts?.signal?.aborted) throw err;
          throw keepMarks(new Error(`Responses request failed for ${sanitizeUrl(url)}: ${redact(err, key)}`), err);
        }

        if (res.ok) break;
        const text = await res.text().catch(() => "");
        const err = new Error(`Responses HTTP ${res.status} from ${sanitizeUrl(url)}: ${redact(text, key)}`);
        (err as { status?: number }).status = res.status;
        const hinted = withRetryHint(err, res, text);
        if (!promptKeyRetryUsed && carriesPromptCacheKey()
          && refusesRequestField(res.status, text, "prompt_cache_key")) {
          // Only a request that actually carried the field retries once, and each concurrent call
          // makes that decision for itself. The instance remembers only a genuine capability
          // refusal (unknown field), never an invalid value or a transient validation error.
          if (refusesUnknownField(res.status, text, "prompt_cache_key")) this.promptCacheKeyRejected = true;
          promptKeyRetryUsed = true;
          prepared = prepareBoundedRequest(prepared.messages, limits, buildBody);
          assertBoundedRequest(prepared, limits);
          continue;
        }
        if (!mediaRetryUsed && isRequestTooLargeError(hinted)) {
          const next = degradePreparedRequest(prepared, buildBody);
          if (next) {
            mediaRetryUsed = true;
            announceRequestDegradeRetry(onEvent, next.omitted - prepared.omitted, true);
            prepared = next;
            continue;
          }
        }
        throw hinted;
      }
      if (!res) throw new Error(`Responses request failed for ${sanitizeUrl(url)}`);
      opts?.onResponse?.();

      if (stream) {
        return await this.readStream(res, onEvent ?? (() => undefined), key, abort.touch,
          guards ?? createReplyLoopGuards({ enabled: cfg.loopGuard !== false }));
      }
      return await this.readJson(res, url, key, onEvent, cfg.loopGuard !== false);
    } finally {
      abort.cancel();
    }
  }

  private async readJson(
    res: Response,
    url: string,
    key: string | undefined,
    onEvent?: (e: unknown) => void,
    loopGuardEnabled = true,
  ): Promise<ModelReply> {
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new Error(`Responses returned invalid JSON from ${sanitizeUrl(url)}`);
    }
    const buffered: unknown[] = [];
    const reply = parseReply(payload, url, key, (event) => buffered.push(event));
    const guards = createReplyLoopGuards({ enabled: loopGuardEnabled });
    const check = (verdict: { loop: boolean; sample: string[] }): void => {
      if (!verdict.loop) return;
      onEvent?.({ type: "loop_detected", sample: verdict.sample });
      throw new LoopDetectedError(verdict.sample);
    };
    const root = asRecord(payload);
    const output = Array.isArray(root?.output) ? root.output : [];
    let reasoning = "";
    for (const raw of output) {
      const item = asRecord(raw);
      if (!item || item.type !== "reasoning") continue;
      for (const field of [item.summary, item.content]) {
        if (!Array.isArray(field)) continue;
        for (const rawPart of field) {
          const part = asRecord(rawPart);
          if (part && typeof part.text === "string") reasoning += part.text;
        }
      }
    }
    check(guards.content.push(reply.content ?? ""));
    check(guards.reasoning.push(reasoning));
    for (const call of reply.toolCalls) {
      check(guards.tools.push(JSON.stringify(call.arguments ?? {})));
      check(guards.tools.endCall());
    }
    check(guards.content.finish());
    check(guards.reasoning.finish());
    check(guards.tools.finish());
    for (const event of buffered) onEvent?.(event);
    return reply;
  }

  private async readStream(
    res: Response,
    onEvent: (e: unknown) => void,
    key: string | undefined,
    touch?: () => void,
    guards: ReplyLoopGuards = createReplyLoopGuards(),
  ): Promise<ModelReply> {
    if (!res.body) throw new Error("Responses stream returned no body");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const state = newStreamState();
    const check = (verdict: { loop: boolean; sample: string[] }): void => {
      if (!verdict.loop) return;
      onEvent({ type: "loop_detected", sample: verdict.sample });
      throw new LoopDetectedError(verdict.sample);
    };
    let buf = "";

    const handle = (line: string) => {
      const payload = line.trim();
      if (!payload || payload === "[DONE]") {
        if (payload === "[DONE]") state.completed = true;
        return;
      }
      let event: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(payload);
        const rec = asRecord(parsed);
        if (!rec) return;
        event = rec;
      } catch {
        return; // SSE comments / non-JSON keepalives
      }

      const type = typeof event.type === "string" ? event.type : "";
      if (type === "error" || type === "response.failed") {
        const failed = asRecord(event.response);
        const err = new Error(`Responses stream error: ${redact(upstreamErrorText(failed ?? event), key)}`);
        // A refusal for the request's own shape would come again: it is marked like a 4xx so the
        // call is not tried again.
        const shape = asRecord((failed ?? event).error)?.code ?? asRecord((failed ?? event).error)?.type;
        if (typeof shape === "string" && REQUEST_SHAPE_ERRORS.has(shape)) (err as { status?: number }).status = 400;
        throw err;
      }

      if (type === "response.output_item.added" || type === "response.output_item.done") {
        const index = num(event.output_index);
        const item = asRecord(event.item);
        if (item) {
          absorbItem(state, index, item);
          noteItem(state, index, item);
          announceSearch(state, onEvent);
        }
        return;
      }

      if (type === "response.output_text.delta") {
        if (typeof event.delta === "string" && event.delta) {
          check(guards.content.push(event.delta));
          state.content += event.delta;
          onEvent({ type: "delta", text: event.delta });
        }
        return;
      }

      // What the model thought before it answered, as a summary or as text; it never becomes part
      // of the reply.
      if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
        if (typeof event.delta === "string" && event.delta) {
          check(guards.reasoning.push(event.delta));
          onEvent({ type: "reasoning_delta", text: event.delta });
        }
        return;
      }

      if (type === "response.function_call_arguments.delta") {
        if (typeof event.delta === "string" && event.delta) {
          check(guards.tools.push(event.delta));
          const index = num(event.output_index);
          callAt(state, index).args += event.delta;
          onEvent({ type: "tool_delta", index });
        }
        return;
      }

      if (type === "response.function_call_arguments.done") {
        // Ignore empty `.done` payloads so previously streamed deltas are not wiped out.
        if (typeof event.arguments === "string" && event.arguments) {
          callAt(state, num(event.output_index)).args = event.arguments;
        }
        check(guards.tools.endCall());
        return;
      }

      if (type === "response.completed" || type === "response.incomplete") {
        state.completed = true;
        const response = asRecord(event.response);
        if (type === "response.incomplete"
          && asRecord(response?.incomplete_details)?.reason === "max_output_tokens") {
          state.cut = true;
        }
        if (response) {
          state.usage = usageOf(response.usage);
          // Some gateways only send the final item list; fill in anything the
          // incremental events did not carry.
          const output = Array.isArray(response.output) ? response.output : [];
          if (output.length) state.finalItems = output.map((raw) => asRecord(raw)).filter((item): item is Block => item !== undefined);
          output.forEach((raw, index) => {
            const item = asRecord(raw);
            if (!item) return;
            absorbItem(state, index, item);
            noteItem(state, index, item);
            if (item.type === "message" && !state.content) {
              const parts = Array.isArray(item.content) ? item.content : [];
              let filled = "";
              for (const rawPart of parts) {
                const part = asRecord(rawPart);
                if (part?.type === "output_text" && typeof part.text === "string") filled += part.text;
              }
              if (filled) {
                check(guards.content.push(filled));
                state.content = filled;
                onEvent({ type: "delta", text: filled });
              }
            }
          });
          announceSearch(state, onEvent);
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        // Bytes arrived: the request is alive, whatever the clock says about the whole call.
        touch?.();
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (line.startsWith("data:")) handle(line.slice(5));
        }
      }
      if (buf.startsWith("data:")) handle(buf.slice(5));
      check(guards.content.finish());
      check(guards.reasoning.finish());
      check(guards.tools.finish());
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      if (err instanceof LoopDetectedError) throw err;
      if (err instanceof Error && err.name === "AbortError") throw err;
      throw keepMarks(new Error(`Responses stream interrupted: ${redact(err, key)}`), err);
    }

    // Close the search cards even when the stream ended badly: the page must not keep a pending
    // card for a search that is over.
    finishSearchEvents(state, onEvent);

    // A drop after useful output still returns what arrived; only an empty,
    // unfinished stream is an error.
    if (!state.completed && !state.content && state.calls.size === 0) {
      throw new Error("Responses stream ended before response.completed");
    }
    return stateToReply(state, this.codex);
  }
}
