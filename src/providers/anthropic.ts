import { REASONING_OFF, type ChatMessage, type Config, type ModelReply, type ToolCall, type Usage } from "../types.js";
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
  withRetryHint,
  type ChatOpts,
  type Provider,
  type ReasoningEffort,
} from "../provider.js";
import { sanitizeText, sanitizeUrl } from "../trace.js";
import { LoopDetectedError, createReplyLoopGuards, type ReplyLoopGuards } from "../reply-loop-guard.js";
import { anthropicBaseUrl } from "./url.js";
import {
  announceRequestDegradation, announceRequestDegradeRetry, assertBoundedRequest, degradePreparedRequest, isRequestTooLargeError,
  prepareBoundedRequest, resolveRequestMediaLimits,
} from "../media.js";

export interface AnthropicOptions {
  /** Env var holding the API key (unset = no x-api-key header). */
  apiKeyEnv?: string;
  /**
   * Explicit key from a resolved provider profile. `undefined` keeps the
   * `apiKeyEnv` behaviour; `null` means "configured without a key" and never
   * falls back to the environment.
   */
  apiKey?: string | null;
  /** Base URL, with or without the version segment; `/v1` is added when absent. */
  baseUrl?: string;
  /** Model from a resolved profile, else `cfg.model`. */
  model?: string;
  /** Output limit from the resolved model entry; absent keeps the default limit. */
  maxOutput?: number;
  /** Let the API run web search on its own side for this model. */
  nativeSearch?: boolean;
  /** Value for the required anthropic-version header. */
  version?: string;
  /**
   * How the credential travels. `x-api-key` is the API's own header; `bearer` is what a signed-in
   * subscription token needs. A bearer credential never also sends `x-api-key`.
   */
  authScheme?: "x-api-key" | "bearer";
}

type Block = Record<string, unknown>;
interface AnthropicMessage { role: "user" | "assistant"; content: Block[] }

const DEFAULT_BASE_URL = "https://api.anthropic.com/v1";
const DEFAULT_VERSION = "2023-06-01";
/**
 * `max_tokens` when nothing states the model's own output limit. The API requires the field, so
 * something has to be sent: this is a figure every current model accepts, not a cap on the reply.
 * It used to be 8192, which quietly limited a reply to a few hundred lines of code; the model's
 * own limit now comes from its profile entry or the catalog (see `resolveProvider`).
 */
export const DEFAULT_MAX_TOKENS = 32_000;
/** How many server-side searches one reply may make; the API requires a bound. */
const NATIVE_SEARCH_MAX_USES = 5;
/** The wire's own per-request picture limit; keeps long sessions from re-uploading dozens of old frames. */
const MAX_IMAGES_PER_REQUEST = 12;
const NATIVE_SEARCH_NAME = "web_search";
/**
 * Anthropic's smallest extended-thinking budget. A budget below it is refused, so an output limit
 * that leaves no room for a valid budget omits thinking instead of sending a rejected request.
 */
const MIN_THINKING_BUDGET = 1024;
const REQUEST_TIMEOUT_MS = 300_000;

/**
 * Extended-thinking budgets; Anthropic requires budget < max_tokens. The first four are the
 * published ones. `xhigh` and `max` are not Anthropic levels: each gets more room to think, in
 * step with the levels below it, and stays under the output limit.
 */
const THINKING_BUDGET: Record<ReasoningEffort, number> = {
  minimal: 1024,
  low: 1024,
  medium: 2048,
  high: 4096,
  xhigh: 6144,
  max: 7168,
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Caller-supplied headers minus the ones the transport owns (credential and wire version). */
function withExtraHeaders(
  headers: Record<string, string>,
  extra: Record<string, string> | undefined,
): Record<string, string> {
  if (!extra) return headers;
  const out = { ...headers };
  for (const [name, value] of Object.entries(extra)) {
    const lower = name.toLowerCase();
    if (lower === "authorization" || lower === "x-api-key" || lower === "content-type" || lower === "anthropic-version") continue;
    out[name] = value;
  }
  return out;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function textOnly(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((p) => p.type === "text").map((p) => p.text).join("");
}

function imageBlock(url: string): Block {
  const dataUrl = /^data:([^;,]+);base64,([\s\S]+)$/.exec(url);
  if (dataUrl) {
    return {
      type: "image",
      source: { type: "base64", media_type: dataUrl[1], data: dataUrl[2].replace(/\s+/g, "") },
    };
  }
  // Anthropic also accepts remote image URLs; pass them through untouched.
  return { type: "image", source: { type: "url", url } };
}

function contentBlocks(content: ChatMessage["content"]): Block[] {
  if (content === null) return [];
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  const blocks: Block[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text) {
        blocks.push({
          type: "text",
          text: part.text,
          ...(part.cache_control ? { cache_control: part.cache_control } : {}),
        });
      }
    } else if (part.type === "image_url") {
      const url = part.image_url?.url;
      if (typeof url === "string" && url) blocks.push(imageBlock(url));
    }
  }
  return blocks;
}

function toolInput(call: ToolCall): Block {
  // bash keeps its historical three-field shape. Every other tool (MCP, the
  // built-in file tools, fetch) must travel with its own arguments: projecting
  // them to the bash fields handed the model's history an empty input object.
  if (call.name !== "bash") return { ...call.arguments };
  const input: Block = { command: call.arguments.command };
  if (call.arguments.timeout_s !== undefined) input.timeout_s = call.arguments.timeout_s;
  if (call.arguments.description !== undefined) input.description = call.arguments.description;
  return input;
}

function toolResultContent(content: ChatMessage["content"]): string | Block[] {
  if (typeof content === "string") return content;
  if (content === null) return "";
  const blocks = contentBlocks(content);
  return blocks.length ? blocks : "";
}

/**
 * OpenAI Chat Completions messages -> Anthropic Messages.
 *
 * Differences that matter:
 * - `system` is a top-level field, not a message.
 * - assistant tool calls become `tool_use` content blocks.
 * - `role:"tool"` becomes a *user* message with `tool_result` blocks; consecutive
 *   results are merged into one user message, which is what the API expects.
 */
function convertMessages(messages: ChatMessage[], model: string): { system: string; messages: AnthropicMessage[] } {
  const systemParts: string[] = [];
  const out: AnthropicMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "system") {
      const text = textOnly(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (msg.role === "tool") {
      const results: Block[] = [];
      let j = i;
      while (j < messages.length && messages[j].role === "tool") {
        const toolMsg = messages[j];
        results.push({
          type: "tool_result",
          tool_use_id: toolMsg.tool_call_id ?? "",
          content: toolResultContent(toolMsg.content),
        });
        j++;
      }
      if (results.length) out.push({ role: "user", content: results });
      i = j - 1;
      continue;
    }
    if (msg.role === "assistant") {
      // A reply that used a server-side tool carries blocks the client cannot rebuild from
      // `content` and `tool_calls`; they are echoed verbatim so the next request stays valid.
      // Only this API's own blocks are echoed: a conversation switched here from another wire
      // would otherwise send that wire's items as Messages content, and every later turn would be
      // refused. Such a message is rebuilt from its text and tool calls instead.
      if (Array.isArray(msg.native) && msg.native.length) {
        const parsed = msg.native.map(asRecord).filter((block): block is Block => block !== undefined);
        if (parsed.length && parsed.every(isAnthropicBlock)) {
          // Signed thinking is valid only for the model that produced it; a wire-internal model
          // switch keeps the rest of the echoed turn and drops those blocks.
          const native = msg.nativeModel === model
            ? parsed
            : parsed.filter((block) => block.type !== "thinking" && block.type !== "redacted_thinking");
          if (native.length) {
            out.push({ role: "assistant", content: native });
            continue;
          }
        }
      }
      const blocks = contentBlocks(msg.content);
      for (const call of msg.tool_calls ?? []) {
        blocks.push({ type: "tool_use", id: call.id, name: call.name, input: toolInput(call) });
      }
      if (blocks.length) out.push({ role: "assistant", content: blocks });
      continue;
    }
    const blocks = contentBlocks(msg.content);
    if (blocks.length) out.push({ role: "user", content: blocks });
  }

  return { system: systemParts.join("\n\n"), messages: out };
}

/** OpenAI `{type:"function",function:{...}}` -> Anthropic `{name,input_schema}`. */
function convertTools(tools: unknown[]): Block[] {
  const out: Block[] = [];
  for (const raw of tools) {
    const rec = asRecord(raw);
    const fn = rec ? asRecord(rec.function) : undefined;
    if (!fn || typeof fn.name !== "string" || !fn.name) continue;
    const tool: Block = {
      name: fn.name,
      input_schema: asRecord(fn.parameters) ?? { type: "object", properties: {} },
    };
    if (typeof fn.description === "string") tool.description = fn.description;
    out.push(tool);
  }
  return out;
}

/** The API's server-side search tool; it is declared next to the client's own tools. */
function nativeSearchTool(): Block {
  return { type: "web_search_20250305", name: NATIVE_SEARCH_NAME, max_uses: NATIVE_SEARCH_MAX_USES };
}

/** The query a server_tool_use block asked for; empty when the input is not the expected shape. */
function searchQuery(input: unknown): string {
  const rec = asRecord(input);
  return typeof rec?.query === "string" ? rec.query.trim() : "";
}

/** The query from accumulated `input_json_delta` fragments. */
function searchQueryJson(json: string): string {
  if (!json) return "";
  try {
    return searchQuery(JSON.parse(json));
  } catch {
    return "";
  }
}

/** A tool input assembled from `input_json_delta` fragments. */
function inputJson(json: string): Record<string, unknown> {
  if (!json) return {};
  try {
    return asRecord(JSON.parse(json)) ?? {};
  } catch {
    return {};
  }
}

/** One readable result list from a `web_search_tool_result` block. */
function searchOutput(query: string, content: unknown): { ok: boolean; text: string } {
  const heading = `[websearch] ${query ? `results for ${JSON.stringify(query)}` : "search results"}`;
  if (Array.isArray(content)) {
    const lines: string[] = [heading];
    content.forEach((raw, index) => {
      const hit = asRecord(raw);
      if (!hit) return;
      const title = typeof hit.title === "string" && hit.title.trim() ? hit.title.trim() : "(untitled)";
      const url = typeof hit.url === "string" && hit.url.trim() ? sanitizeUrl(hit.url.trim()) : "";
      lines.push("", `${index + 1}. ${title}`);
      if (url) lines.push(`   ${url}`);
    });
    return { ok: true, text: lines.length > 1 ? lines.join("\n") : `${heading}\n(no results)` };
  }
  const error = asRecord(content);
  if (error?.type === "web_search_tool_result_error") {
    const code = typeof error.error_code === "string" && error.error_code ? error.error_code : "unknown error";
    return { ok: false, text: `${heading}\n[websearch] the search failed: ${code}` };
  }
  return { ok: false, text: `${heading}\n[websearch] the search returned no usable result` };
}

/** Whether a block is one the server executed (and the client must never run). */
function isServerSearchBlock(block: Block): boolean {
  return block.type === "server_tool_use" || block.type === "web_search_tool_result";
}

/**
 * Whether a block is one this API's Messages format has. A `native` list from another wire (a
 * conversation switched here after a provider-side search) holds none of these, and is not echoed.
 */
function isAnthropicBlock(block: Block): boolean {
  return typeof block.type === "string" && ANTHROPIC_BLOCK_TYPES.has(block.type);
}

const ANTHROPIC_BLOCK_TYPES = new Set([
  "text", "thinking", "redacted_thinking", "tool_use", "server_tool_use", "web_search_tool_result",
  "image", "document", "tool_result",
]);

/**
 * Anthropic reports the cached part of a request beside `input_tokens`, where the other two wires
 * count it inside the prompt. `promptTokens` here is the whole request — what fills the context
 * window — and `cachedPromptTokens` the part of it that was read from cache, so that the context
 * size and the cost of a call mean the same thing whichever wire answered.
 */
function usageFrom(raw: unknown): Usage {
  const u = asRecord(raw) ?? {};
  const fresh = num(u.input_tokens);
  const cacheRead = num(u.cache_read_input_tokens);
  const cacheWritten = num(u.cache_creation_input_tokens);
  // `output_tokens_details.thinking_tokens` is the thought inside `output_tokens`, when present.
  const details = asRecord(u.output_tokens_details) ?? {};
  return {
    promptTokens: fresh + cacheRead + cacheWritten,
    completionTokens: num(u.output_tokens),
    cachedPromptTokens: cacheRead,
    ...(typeof details.thinking_tokens === "number" && Number.isFinite(details.thinking_tokens)
      ? { reasoningTokens: details.thinking_tokens as number }
      : {}),
  };
}

function toolCallFrom(block: Record<string, unknown>, index: number): ToolCall {
  return {
    id: typeof block.id === "string" && block.id ? block.id : `toolu_${index}`,
    name: typeof block.name === "string" && block.name ? block.name : "bash",
    // `input` is the tool's own schema (bash, or any MCP tool): keep all of it.
    arguments: toolArguments(block.input),
  };
}

/**
 * The reason a gateway put in a body that is not a Messages reply. Gateways name
 * the field differently (`error.message`, `error`, `message`, `msg`, `code`), so
 * every known shape is read and the first non-empty one wins. Only scalars are
 * returned; a structured field would otherwise be serialized wholesale.
 */
function upstreamReason(payload: unknown): string | undefined {
  const root = asRecord(payload);
  if (!root) return undefined;
  const err = asRecord(root.error);
  const candidates: unknown[] = [
    typeof root.error === "string" ? root.error : undefined,
    err?.message,
    err?.msg,
    err?.detail,
    root.message,
    root.msg,
    root.detail,
    err?.code,
    root.code,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    if (typeof candidate === "number" && Number.isFinite(candidate)) return `code ${candidate}`;
  }
  return undefined;
}

function errorMessage(payload: unknown): string {
  return upstreamReason(payload) ?? "the request failed";
}

/** Redact the actual credential before any upstream text reaches a caller. */
function redactKey(text: string, key: string | undefined): string {
  return sanitizeText(key ? text.split(key).join("[redacted]") : text);
}

function parseReply(
  payload: unknown,
  url: string,
  key?: string,
  onEvent?: (e: unknown) => void,
): ModelReply {
  const root = asRecord(payload);
  if (!root) throw new Error(`unexpected Anthropic response from ${sanitizeUrl(url)}: expected an object`);
  if (root.type === "error") {
    const err = new Error(`Anthropic error: ${redactKey(errorMessage(root), key)}`);
    // A refusal for the request's own shape would come again: it is marked like a 4xx so the call
    // is not tried again. The streamed path marks the same errors.
    const shape = asRecord(root.error)?.type;
    if (typeof shape === "string" && REQUEST_SHAPE_ERRORS.has(shape)) (err as { status?: number }).status = 400;
    throw err;
  }

  const blocks = root.content;
  if (!Array.isArray(blocks)) {
    // A gateway can answer 200 with an error body instead of a Messages reply.
    // Carry its reason (redacted and capped) so the caller sees why, not just
    // that the shape was wrong.
    const reason = upstreamReason(root);
    const detail = reason ? ` (${redactKey(reason, key)})` : "";
    throw new Error(`unexpected Anthropic response from ${sanitizeUrl(url)}: missing content[]${detail}`);
  }

  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  const native: Block[] = [];
  const queries = new Map<string, string>();
  // A server_tool_use block is only valid to echo with its result; an unpaired one (a truncated
  // response) is left out rather than stored in a shape the next request would refuse.
  const paired = new Set<string>();
  for (const raw of blocks) {
    const block = asRecord(raw);
    if (block?.type === "web_search_tool_result" && typeof block.tool_use_id === "string") {
      paired.add(block.tool_use_id);
    }
  }
  let usedServerTool = false;
  blocks.forEach((raw, index) => {
    const block = asRecord(raw);
    if (!block) return;
    if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
      onEvent?.({ type: "reasoning_delta", text: block.thinking });
      return;
    }
    if (block.type === "text" && typeof block.text === "string") {
      // An empty text block is not sent back: the API streams one at the start of a reply, and an
      // empty block in the echoed turn is not a message it accepts. The streamed path drops it too.
      if (block.text) native.push(block);
      texts.push(block.text);
      return;
    }
    if (block.type === "tool_use") {
      native.push(block);
      toolCalls.push(toolCallFrom(block, index));
      return;
    }
    // A server-side search: the API ran it, the harness must not. Its two blocks are reported as
    // ordinary tool events so the page can draw the card, and echoed back in `native`.
    if (!isServerSearchBlock(block)) return;
    if (block.type === "server_tool_use" && block.name === NATIVE_SEARCH_NAME) {
      const id = typeof block.id === "string" ? block.id : `server_tool_${index}`;
      if (!paired.has(id)) return;
      native.push(block);
      usedServerTool = true;
      const query = searchQuery(block.input);
      queries.set(id, query);
      onEvent?.({ type: "tool_start", name: "websearch", args: { query } });
      return;
    }
    if (block.type === "web_search_tool_result") {
      native.push(block);
      usedServerTool = true;
      const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
      const query = queries.get(id) ?? "";
      const result = searchOutput(query, block.content);
      onEvent?.({
        type: "tool_end", name: "websearch", args: { query },
        output: result.text, ok: result.ok, status: result.ok ? "ok" : "error",
      });
    }
  });

  return {
    content: texts.length ? texts.join("") : null,
    toolCalls,
    usage: usageFrom(root.usage),
    ...(root.stop_reason === "max_tokens" ? { cut: "output-limit" as const } : {}),
    ...(usedServerTool ? { native } : {}),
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
 * Upstream error types that mean the request itself is wrong: it would be refused the same way
 * again, so it is not tried again. Everything else an upstream reports inside a stream is.
 */
const REQUEST_SHAPE_ERRORS = new Set([
  "invalid_request_error",
  "not_found_error",
  "authentication_error",
  "permission_error",
  "request_too_large",
]);

interface StreamBlock {
  type: string;
  id: string;
  name: string;
  text: string;
  signature: string;
  data: string;
  json: string;
  /** The `content_block_start` payload; server tool results arrive whole there. */
  start: Block;
  /** Citations reported with a text block, kept so the echoed block stays faithful. */
  citations: Block[];
}

function newStreamBlock(start: Block): StreamBlock {
  return { type: "", id: "", name: "", text: "", signature: "", data: "", json: "", start, citations: [] };
}

/** Anthropic accepts at most four cache breakpoints across tools, system and messages. */
const MAX_CACHE_BREAKPOINTS = 4;

function hasCacheControl(block: Block): boolean {
  return block.cache_control !== undefined && block.cache_control !== null;
}

/** A copy without breakpoints, so a caller-owned echoed block is never mutated. */
function withoutCacheControl(blocks: readonly Block[]): Block[] {
  return blocks.map((block) => {
    if (!hasCacheControl(block)) return block;
    const copy = { ...block };
    delete copy.cache_control;
    return copy;
  });
}

/** Check only real breakpoint carriers: top-level tools and message content blocks, never nested schemas or inputs. */
function bodyHasCacheBreakpoints(body: Block): boolean {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  if (tools.some(tool => asRecord(tool) !== null && hasCacheControl(asRecord(tool)!))) return true;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages.some((message) => {
    const content = asRecord(message)?.content;
    return Array.isArray(content) && content.some(block => asRecord(block) !== null && hasCacheControl(asRecord(block)!));
  });
}

/**
 * One explicit cache breakpoint on the last content block of the conversation, so the next
 * request reads the whole earlier prefix back from the provider's cache instead of paying for it
 * again. A request that already carries a breakpoint (the reviewer marks its transcript prefix
 * itself) is left as it is. The block is copied, never mutated: an echoed native block belongs to
 * the transcript. Returns the updated breakpoint count.
 */
function markConversationCache(messages: AnthropicMessage[], cacheTail = 0, used = 0): number {
  if (used >= MAX_CACHE_BREAKPOINTS) return used;
  if (messages.some((message) => message.content.some(hasCacheControl))) return used;
  // The last stable message before the per-call tail: the environment, goal and wrap-up notes
  // change between calls, so a breakpoint on them would move every time and reuse nothing. A tail
  // covering the whole transcript leaves nothing stable, so no message breakpoint is placed.
  const tail = Number.isFinite(cacheTail) ? Math.max(0, Math.trunc(cacheTail)) : 0;
  const stableIndex = messages.length - tail - 1;
  if (stableIndex < 0) return used;
  // An empty message cannot carry a breakpoint; the nearest earlier non-empty message can.
  for (let index = stableIndex; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (!candidate || candidate.content.length === 0) continue;
    const lastBlock = candidate.content[candidate.content.length - 1];
    candidate.content = [...candidate.content.slice(0, -1), { ...lastBlock, cache_control: { type: "ephemeral" } }];
    return used + 1;
  }
  return used;
}

/**
 * Anthropic Messages provider.
 *
 * Streams only when the caller passes `onEvent` (the harness passes one for live
 * output); otherwise it uses the simpler non-streaming JSON response.
 */
export class AnthropicProvider implements Provider {
  /** Anthropic caches a prefix only where a content block carries `cache_control`. */
  readonly promptCache = "explicit" as const;
  private readonly apiKeyEnv: string;
  private readonly apiKey: string | null | undefined;
  private readonly baseUrl: string;
  private readonly model: string | undefined;
  private readonly maxOutput: number | undefined;
  private readonly nativeSearch: boolean;
  /** Set when the endpoint answered that it does not know the server-side search tool. */
  private nativeSearchRejected = false;
  /** Set when the endpoint refused `cache_control` breakpoints altogether. */
  private cacheRejected = false;
  private readonly version: string;
  private readonly authScheme: "x-api-key" | "bearer";

  constructor(opts: AnthropicOptions = {}) {
    this.apiKeyEnv = opts.apiKeyEnv ?? "ANTHROPIC_API_KEY";
    this.apiKey = opts.apiKey;
    // Gateway presets store the base without `/v1`; the official base already has it.
    this.baseUrl = anthropicBaseUrl(opts.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? DEFAULT_BASE_URL);
    this.model = opts.model;
    this.maxOutput = opts.maxOutput;
    this.nativeSearch = opts.nativeSearch === true;
    this.version = opts.version ?? DEFAULT_VERSION;
    this.authScheme = opts.authScheme ?? "x-api-key";
  }

  /** Whether this model searches on Anthropic's side; the agent then leaves the built-in search out. */
  get searchesItself(): boolean {
    return this.nativeSearch && !this.nativeSearchRejected;
  }

  /** The explicit profile model wins over the config's, as the request body names it. */
  private resolvedModel(cfg: Config): string {
    return this.model && this.model !== "" ? this.model : cfg.model;
  }

  /** Explicit profile key wins; `undefined` keeps the environment path. */
  private credential(): string | undefined {
    if (this.apiKey !== undefined) return this.apiKey ?? undefined;
    return this.apiKeyEnv ? process.env[this.apiKeyEnv] : undefined;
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
        // An endpoint that does not implement the server tool refuses the whole request with a
        // shape error. Dropping the tool and asking again keeps the conversation working, and the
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
    const url = `${this.baseUrl}/messages`;
    const stream = Boolean(onEvent) && !opts?.observeOnly;
    const model = this.resolvedModel(cfg);
    const limits = resolveRequestMediaLimits(opts);
    let stripCacheControlForRequest = false;
    const buildBody = (wireMessages: ChatMessage[]) =>
      this.buildBody(wireMessages, tools, cfg, opts, stream, stripCacheControlForRequest);
    let prepared = prepareBoundedRequest(messages, limits, buildBody);
    assertBoundedRequest(prepared, limits);
    announceRequestDegradation(onEvent, prepared);

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": this.version,
    };
    const key = this.credential();
    if (key) {
      if (this.authScheme === "bearer") headers.Authorization = `Bearer ${key}`;
      else headers["x-api-key"] = key;
    }
    const requestHeaders = withExtraHeaders(headers, opts?.headers);

    const abort = linkAbort(opts?.signal);
    try {
      let res: Response | null = null;
      let mediaRetryUsed = false;
      let cacheRetryUsed = false;
      const buildPreparedWithoutCacheControl = () => {
        stripCacheControlForRequest = true;
        const body = this.buildBody(messages, tools, cfg, opts, stream, true);
        return { ...prepared, body, serialized: JSON.stringify(body) };
      };
      for (;;) {
        try {
          res = await fetch(url, {
            method: "POST",
            headers: requestHeaders,
            body: prepared.serialized,
            signal: abort.signal,
            // A redirect could carry x-api-key to another host.
            redirect: "manual",
          });
        } catch (err) {
          if (err instanceof Error && err.name === "AbortError" && opts?.signal?.aborted) throw err;
          throw keepMarks(
            new Error(
              `Anthropic request failed for ${sanitizeUrl(url)}: ${redactKey(
                err instanceof Error ? err.message : String(err),
                key,
              )}`,
            ),
            err,
          );
        }

        if (res.ok) break;
        const text = await res.text().catch(() => "");
        const err = new Error(`Anthropic HTTP ${res.status} from ${sanitizeUrl(url)}: ${redactKey(text, key)}`);
        (err as { status?: number }).status = res.status;
        const hinted = withRetryHint(err, res, text);
        if (!cacheRetryUsed && bodyHasCacheBreakpoints(prepared.body)
          && refusesRequestField(res.status, text, "cache_control")) {
          // Each request that carried breakpoints may retry once without them, independently of
          // concurrent calls. Only a genuine capability refusal (unknown field) is remembered;
          // invalid values and breakpoint-budget errors must not permanently disable caching.
          if (refusesUnknownField(res.status, text, "cache_control")) this.cacheRejected = true;
          cacheRetryUsed = true;
          prepared = buildPreparedWithoutCacheControl();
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
      if (!res) throw new Error(`Anthropic request failed for ${sanitizeUrl(url)}`);
      opts?.onResponse?.();

      if (stream) {
        return await this.readStream(res, onEvent as (e: unknown) => void, key, abort.touch, model,
          guards ?? createReplyLoopGuards({ enabled: cfg.loopGuard !== false }));
      }
      return await this.readJson(res, url, key, onEvent, cfg.loopGuard !== false);
    } finally {
      abort.cancel();
    }
  }

  private buildBody(
    messages: ChatMessage[],
    tools: unknown[],
    cfg: Config,
    opts: ChatOpts | undefined,
    stream: boolean,
    stripCacheControl = false,
  ): Record<string, unknown> {
    const model = this.resolvedModel(cfg);
    const converted = convertMessages(messages, model);
    const explicitLimit = resolveOutputLimit(this.maxOutput, opts?.maxOutput, cfg.contextWindow);
    const maxTokens = explicitLimit ?? DEFAULT_MAX_TOKENS;
    const body: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      messages: converted.messages,
    };
    const mappedTools = convertTools(tools);
    // The server tool is declared next to the client's own; the API runs it itself, so it never
    // reaches the harness's tool runner. It keeps its declared shape: the breakpoint goes on the
    // last client tool rather than on a server-tool declaration.
    const clientToolCount = mappedTools.length;
    if (this.nativeSearch && !this.nativeSearchRejected && opts?.disableNativeSearch !== true) mappedTools.push(nativeSearchTool());
    if (mappedTools.length) {
      body.tools = mappedTools;
      body.tool_choice = opts?.toolChoice === "none" ? { type: "none" } : { type: "auto" };
    }

    if (this.cacheRejected || stripCacheControl) {
      for (const message of converted.messages) {
        if (message.content.some(hasCacheControl)) message.content = withoutCacheControl(message.content);
      }
      for (const tool of mappedTools) delete tool.cache_control;
      if (converted.system) body.system = [{ type: "text", text: converted.system }];
    } else {
      // Existing breakpoints (a caller marking its own transcript prefix) count toward the API's
      // four-breakpoint budget and are never stripped or added past the budget.
      let breakpoints = converted.messages.reduce(
        (sum, message) => sum + message.content.filter(hasCacheControl).length,
        0,
      );
      // The tools breakpoint caches the schema prefix; it is optional on relays that refuse it,
      // which the chat loop handles by retrying once without breakpoints.
      if (clientToolCount > 0 && breakpoints < MAX_CACHE_BREAKPOINTS) {
        mappedTools[clientToolCount - 1].cache_control = { type: "ephemeral" };
        breakpoints += 1;
      }
      // A breakpoint on the system block caches the tools and system prompt as a fallback: when
      // the conversation prefix changes (compaction, a tool list change), this part still hits.
      // The system prompt itself is always sent; only its breakpoint yields to a spent budget.
      if (converted.system) {
        const withBreakpoint = breakpoints < MAX_CACHE_BREAKPOINTS;
        body.system = [{
          type: "text",
          text: converted.system,
          ...(withBreakpoint ? { cache_control: { type: "ephemeral" } } : {}),
        }];
        if (withBreakpoint) breakpoints += 1;
      }
      markConversationCache(converted.messages, opts?.cacheTail ?? 0, breakpoints);
    }

    const effort = resolveReasoning(cfg);
    if (effort === REASONING_OFF) {
      // Anthropic names the absence of extended thinking; a model that thinks by default stops
      // here, which no level can ask for.
      body.thinking = { type: "disabled" };
    } else if (effort) {
      // Anthropic requires a thinking budget strictly below max_tokens. A model output limit also
      // has to leave room for the answer: a quarter of the limit, at least 256 tokens. Without a
      // limit the previous one-token margin stays, so the default body is unchanged.
      const room = explicitLimit !== undefined
        ? Math.max(256, Math.floor(maxTokens / 4))
        : 1;
      const budget = Math.min(THINKING_BUDGET[effort], maxTokens - room);
      if (budget >= MIN_THINKING_BUDGET) body.thinking = { type: "enabled", budget_tokens: budget };
    }
    if (stream) body.stream = true;
    return body;
  }

  private async readJson(
    res: Response,
    url: string,
    key?: string,
    onEvent?: (e: unknown) => void,
    loopGuardEnabled = true,
  ): Promise<ModelReply> {
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new Error(`Anthropic returned invalid JSON from ${sanitizeUrl(url)}`);
    }
    const buffered: unknown[] = [];
    const reply = parseReply(payload, url, key, (event) => buffered.push(event));
    const guards = createReplyLoopGuards({ enabled: loopGuardEnabled });
    const check = (verdict: { loop: boolean; sample: string[] }): void => {
      if (!verdict.loop) return;
      onEvent?.({ type: "loop_detected", sample: verdict.sample });
      throw new LoopDetectedError(verdict.sample);
    };
    let reasoning = "";
    for (const event of buffered) {
      const row = asRecord(event);
      if (row?.type === "reasoning_delta" && typeof row.text === "string") reasoning += row.text;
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

  /** Parse Anthropic SSE events; text and partial tool JSON are accumulated. */
  private async readStream(
    res: Response,
    onEvent: (e: unknown) => void,
    key?: string,
    touch?: () => void,
    model = "",
    guards: ReplyLoopGuards = createReplyLoopGuards(),
  ): Promise<ModelReply> {
    if (!res.body) throw new Error("Anthropic stream returned no body");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const blocks = new Map<number, StreamBlock>();
    const check = (verdict: { loop: boolean; sample: string[] }): void => {
      if (!verdict.loop) return;
      onEvent({ type: "loop_detected", sample: verdict.sample });
      throw new LoopDetectedError(verdict.sample);
    };
    const usage: Usage = { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 };
    /** Query by server_tool_use id, so its result block can be reported with it. */
    const queries = new Map<string, string>();
    /** Why the API says the reply stopped; `max_tokens` means it hit the output limit. */
    let stopReason = "";
    let buf = "";

    const handle = (line: string) => {
      const payload = line.trim();
      if (!payload) return;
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
      if (type === "error") {
        const err = new Error(`Anthropic stream error: ${redactKey(upstreamErrorText(event), key)}`);
        // A refusal for the request's own shape would come again: it is marked like a 4xx so the
        // call is not tried again.
        const shape = asRecord(event.error)?.type;
        if (typeof shape === "string" && REQUEST_SHAPE_ERRORS.has(shape)) (err as { status?: number }).status = 400;
        throw err;
      }
      if (type === "message_start") {
        const startUsage = usageFrom(asRecord(event.message)?.usage);
        usage.promptTokens = startUsage.promptTokens;
        usage.cachedPromptTokens = startUsage.cachedPromptTokens ?? 0;
        // The thought is inside `output_tokens`; the page needs its size to tell the answer apart.
        if (startUsage.reasoningTokens !== undefined) usage.reasoningTokens = startUsage.reasoningTokens;
        return;
      }
      if (type === "content_block_start") {
        const index = num(event.index);
        const block = asRecord(event.content_block) ?? {};
        const entry = newStreamBlock(block);
        entry.type = typeof block.type === "string" ? block.type : "";
        if (typeof block.id === "string") entry.id = block.id;
        if (typeof block.name === "string") entry.name = block.name;
        if (entry.type === "text" && typeof block.text === "string") {
          if (block.text) check(guards.content.push(block.text));
          entry.text = block.text;
        }
        // A block of thinking comes in parts; the first part is in the start event.
        if (entry.type === "thinking") {
          if (typeof block.thinking === "string" && block.thinking) {
            check(guards.reasoning.push(block.thinking));
            entry.text = block.thinking;
            onEvent({ type: "reasoning_delta", text: block.thinking });
          }
          if (typeof block.signature === "string") entry.signature = block.signature;
        } else if (entry.type === "redacted_thinking" && typeof block.data === "string") {
          entry.data = block.data;
        }
        blocks.set(index, entry);
        return;
      }
      if (type === "content_block_delta") {
        const index = num(event.index);
        const entry = blocks.get(index);
        if (!entry) return;
        const delta = asRecord(event.delta) ?? {};
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          check(guards.content.push(delta.text));
          entry.text += delta.text;
          onEvent({ type: "delta", text: delta.text });
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          check(guards.reasoning.push(delta.thinking));
          entry.text += delta.thinking;
          onEvent({ type: "reasoning_delta", text: delta.thinking });
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          entry.signature += delta.signature;
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          check(guards.tools.push(delta.partial_json));
          entry.json += delta.partial_json;
          onEvent({ type: "tool_delta", index });
        } else if (delta.type === "citations_delta") {
          const citation = asRecord(delta.citation);
          if (citation) entry.citations.push(citation);
        }
        return;
      }
      if (type === "content_block_stop") {
        const entry = blocks.get(num(event.index));
        if (!entry) return;
        if (entry.type === "tool_use" || entry.json !== "") check(guards.tools.endCall());
        // A server-side search: the API ran it, the harness must not. Report it as an ordinary
        // tool card now that its input (or result) is complete.
        if (entry.type === "server_tool_use" && entry.name === NATIVE_SEARCH_NAME) {
          const query = searchQueryJson(entry.json);
          queries.set(entry.id, query);
          onEvent({ type: "tool_start", name: "websearch", args: { query } });
        } else if (entry.type === "web_search_tool_result") {
          const id = typeof entry.start.tool_use_id === "string" ? entry.start.tool_use_id : "";
          const query = queries.get(id) ?? "";
          const result = searchOutput(query, entry.start.content);
          onEvent({
            type: "tool_end", name: "websearch", args: { query },
            output: result.text, ok: result.ok, status: result.ok ? "ok" : "error",
          });
        }
        return;
      }
      if (type === "message_delta") {
        // `stop_reason` travels in the delta object, not beside it.
        const stop = asRecord(event.delta)?.stop_reason;
        if (typeof stop === "string" && stop) stopReason = stop;
        const deltaUsage = asRecord(event.usage);
        if (deltaUsage) {
          if (typeof deltaUsage.output_tokens === "number") usage.completionTokens = deltaUsage.output_tokens;
          // A delta that restates the input side replaces what `message_start` said, the same way
          // the whole request is counted there: cached reads and writes beside the fresh tokens.
          if (typeof deltaUsage.input_tokens === "number") {
            usage.promptTokens = deltaUsage.input_tokens
              + num(deltaUsage.cache_read_input_tokens)
              + num(deltaUsage.cache_creation_input_tokens);
          }
          if (typeof deltaUsage.cache_read_input_tokens === "number") {
            usage.cachedPromptTokens = deltaUsage.cache_read_input_tokens;
          }
          const thinking = num(asRecord(deltaUsage.output_tokens_details)?.thinking_tokens);
          if (typeof asRecord(deltaUsage.output_tokens_details)?.thinking_tokens === "number") {
            usage.reasoningTokens = thinking;
          }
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
      throw keepMarks(
        new Error(
          `Anthropic stream interrupted: ${redactKey(
            err instanceof Error ? err.message : String(err),
            key,
          )}`,
        ),
        err,
      );
    }

    const ordered = [...blocks.entries()].sort((a, b) => a[0] - b[0]);
    const texts: string[] = [];
    const toolCalls: ToolCall[] = [];
    // Only a reply that used the server-side tool needs its blocks echoed; ordinary replies keep
    // being rebuilt from `content` and `tool_calls`, so a model's transcript edits still apply.
    const native: Block[] = [];
    // A server_tool_use block is only valid to echo with its result; a stream that dropped between
    // the two must not put an unpaired block into the transcript.
    const paired = new Set<string>();
    for (const [, block] of ordered) {
      const id = block.type === "web_search_tool_result" ? block.start.tool_use_id : undefined;
      if (typeof id === "string") paired.add(id);
    }
    let usedServerTool = false;
    let usedSignedThinking = false;
    for (const [index, block] of ordered) {
      if (block.type === "thinking" && block.signature) {
        usedSignedThinking = true;
        native.push({ type: "thinking", thinking: block.text, signature: block.signature });
      } else if (block.type === "redacted_thinking" && block.data) {
        usedSignedThinking = true;
        native.push({ type: "redacted_thinking", data: block.data });
      } else if (block.type === "text") {
        texts.push(block.text);
        // An empty text block is not sent back: the API streams one at start, and an empty block
        // in the echoed turn is not a message it accepted.
        if (block.text) {
          const text: Block = { type: "text", text: block.text };
          if (block.citations.length) text.citations = block.citations;
          native.push(text);
        }
      } else if (block.type === "tool_use") {
        const input = inputJson(block.json);
        toolCalls.push(toolCallFrom({ id: block.id, name: block.name, input }, index));
        native.push({ type: "tool_use", id: block.id, name: block.name, input });
      } else if (block.type === "server_tool_use") {
        if (!paired.has(block.id)) continue;
        usedServerTool = true;
        native.push({ type: "server_tool_use", id: block.id, name: block.name, input: inputJson(block.json) });
      } else if (block.type === "web_search_tool_result") {
        usedServerTool = true;
        native.push({ ...block.start });
      }
    }

    // Signed thinking is echoed only with the tool round it preceded: an ordinary text reply
    // must stay rebuildable from `content`, and a dropped thinking block must not block replay.
    // A round the server ran is a tool round too, even though it produces no client tool call.
    const keepThinking = toolCalls.length > 0 || usedServerTool;
    const nativeBlocks = keepThinking
      ? native
      : native.filter((block) => block.type !== "thinking" && block.type !== "redacted_thinking");
    const signed = nativeBlocks.some((block) => block.type === "thinking" || block.type === "redacted_thinking");
    return {
      content: texts.length ? texts.join("") : null,
      toolCalls,
      usage,
      ...(stopReason === "max_tokens" ? { cut: "output-limit" as const } : {}),
      ...((usedServerTool || (usedSignedThinking && keepThinking)) && nativeBlocks.length
        ? { native: nativeBlocks, ...(signed ? { nativeModel: model } : {}) }
        : {}),
    };
  }
}
