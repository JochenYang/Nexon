import type { ChatMessage, Config, ModelReply, ToolCall, Usage } from "../types.js";
import { resolveReasoning, toolArguments, type ChatOpts, type Provider, type ReasoningEffort } from "../provider.js";
import { sanitizeText, sanitizeUrl } from "../trace.js";
import { anthropicBaseUrl } from "./url.js";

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
  /** Value for the required anthropic-version header. */
  version?: string;
}

type Block = Record<string, unknown>;
interface AnthropicMessage { role: "user" | "assistant"; content: Block[] }

const DEFAULT_BASE_URL = "https://api.anthropic.com/v1";
const DEFAULT_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 8192;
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
      if (part.text) blocks.push({ type: "text", text: part.text });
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
function convertMessages(messages: ChatMessage[]): { system: string; messages: AnthropicMessage[] } {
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

function usageFrom(raw: unknown): Usage {
  const u = asRecord(raw) ?? {};
  return {
    promptTokens: num(u.input_tokens),
    completionTokens: num(u.output_tokens),
    cachedPromptTokens: num(u.cache_read_input_tokens),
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

function parseReply(payload: unknown, url: string, key?: string): ModelReply {
  const root = asRecord(payload);
  if (!root) throw new Error(`unexpected Anthropic response from ${sanitizeUrl(url)}: expected an object`);
  if (root.type === "error") throw new Error(`Anthropic error: ${redactKey(errorMessage(root), key)}`);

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
  blocks.forEach((raw, index) => {
    const block = asRecord(raw);
    if (!block) return;
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    else if (block.type === "tool_use") toolCalls.push(toolCallFrom(block, index));
  });

  return {
    content: texts.length ? texts.join("") : null,
    toolCalls,
    usage: usageFrom(root.usage),
  };
}

function linkAbort(signal: AbortSignal | undefined): { signal: AbortSignal; cancel: () => void } {
  const ctl = new AbortController();
  const forward = () => ctl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ctl.abort(signal.reason);
    else signal.addEventListener("abort", forward, { once: true });
  }
  const timer = setTimeout(() => ctl.abort(new Error("request timed out")), REQUEST_TIMEOUT_MS);
  return {
    signal: ctl.signal,
    cancel: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forward);
    },
  };
}

interface StreamBlock { type: string; id: string; name: string; text: string; json: string }

function newStreamBlock(): StreamBlock {
  return { type: "", id: "", name: "", text: "", json: "" };
}

/**
 * Anthropic Messages provider.
 *
 * Streams only when the caller passes `onEvent` (the harness passes one for live
 * output); otherwise it uses the simpler non-streaming JSON response.
 */
export class AnthropicProvider implements Provider {
  private readonly apiKeyEnv: string;
  private readonly apiKey: string | null | undefined;
  private readonly baseUrl: string;
  private readonly model: string | undefined;
  private readonly maxOutput: number | undefined;
  private readonly version: string;

  constructor(opts: AnthropicOptions = {}) {
    this.apiKeyEnv = opts.apiKeyEnv ?? "ANTHROPIC_API_KEY";
    this.apiKey = opts.apiKey;
    // Gateway presets store the base without `/v1`; the official base already has it.
    this.baseUrl = anthropicBaseUrl(opts.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? DEFAULT_BASE_URL);
    this.model = opts.model;
    this.maxOutput = opts.maxOutput;
    this.version = opts.version ?? DEFAULT_VERSION;
  }

  /** The explicit profile key wins; `undefined` keeps the environment path. */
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
    const url = `${this.baseUrl}/messages`;
    const stream = Boolean(onEvent);
    const body = this.buildBody(messages, tools, cfg, opts, stream);

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": this.version,
    };
    const key = this.credential();
    if (key) headers["x-api-key"] = key;

    const abort = linkAbort(opts?.signal);
    try {
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: abort.signal,
          // A redirect could carry x-api-key to another host.
          redirect: "manual",
        });
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError" && opts?.signal?.aborted) throw err;
        throw new Error(
          `Anthropic request failed for ${sanitizeUrl(url)}: ${redactKey(
            err instanceof Error ? err.message : String(err),
            key,
          )}`,
        );
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const err = new Error(`Anthropic HTTP ${res.status} from ${sanitizeUrl(url)}: ${redactKey(text, key)}`);
        (err as { status?: number }).status = res.status;
        throw err;
      }

      if (stream) return await this.readStream(res, onEvent as (e: unknown) => void, key);
      return await this.readJson(res, url, key);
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
  ): Record<string, unknown> {
    const converted = convertMessages(messages);
    const maxTokens = this.maxOutput ?? DEFAULT_MAX_TOKENS;
    const body: Record<string, unknown> = {
      model: this.model && this.model !== "" ? this.model : cfg.model,
      max_tokens: maxTokens,
      messages: converted.messages,
    };
    if (converted.system) body.system = converted.system;

    const mappedTools = convertTools(tools);
    if (mappedTools.length) {
      body.tools = mappedTools;
      body.tool_choice = opts?.toolChoice === "none" ? { type: "none" } : { type: "auto" };
    }

    const effort = resolveReasoning(cfg);
    if (effort) {
      // Anthropic requires a thinking budget strictly below max_tokens. A model output limit also
      // has to leave room for the answer: a quarter of the limit, at least 256 tokens. Without a
      // limit the previous one-token margin stays, so the default body is unchanged.
      const room = this.maxOutput !== undefined
        ? Math.max(256, Math.floor(maxTokens / 4))
        : 1;
      const budget = Math.min(THINKING_BUDGET[effort], maxTokens - room);
      if (budget >= MIN_THINKING_BUDGET) body.thinking = { type: "enabled", budget_tokens: budget };
    }
    if (stream) body.stream = true;
    return body;
  }

  private async readJson(res: Response, url: string, key?: string): Promise<ModelReply> {
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new Error(`Anthropic returned invalid JSON from ${sanitizeUrl(url)}`);
    }
    return parseReply(payload, url, key);
  }

  /** Parse Anthropic SSE events; text and partial tool JSON are accumulated. */
  private async readStream(
    res: Response,
    onEvent: (e: unknown) => void,
    key?: string,
  ): Promise<ModelReply> {
    if (!res.body) throw new Error("Anthropic stream returned no body");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const blocks = new Map<number, StreamBlock>();
    const usage: Usage = { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 };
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
        throw new Error(`Anthropic stream error: ${redactKey(errorMessage(event), key)}`);
      }
      if (type === "message_start") {
        const startUsage = usageFrom(asRecord(event.message)?.usage);
        usage.promptTokens = startUsage.promptTokens;
        usage.cachedPromptTokens = startUsage.cachedPromptTokens ?? 0;
        return;
      }
      if (type === "content_block_start") {
        const index = num(event.index);
        const block = asRecord(event.content_block) ?? {};
        const entry = newStreamBlock();
        entry.type = typeof block.type === "string" ? block.type : "";
        if (typeof block.id === "string") entry.id = block.id;
        if (typeof block.name === "string") entry.name = block.name;
        if (entry.type === "text" && typeof block.text === "string") entry.text = block.text;
        // A block of thinking comes in parts; the first part is in the start event.
        if (entry.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
          onEvent({ type: "reasoning_delta", text: block.thinking });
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
          entry.text += delta.text;
          onEvent({ type: "delta", text: delta.text });
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          onEvent({ type: "reasoning_delta", text: delta.thinking });
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          entry.json += delta.partial_json;
          onEvent({ type: "tool_delta", index });
        }
        return;
      }
      if (type === "message_delta") {
        const deltaUsage = asRecord(event.usage);
        if (deltaUsage) {
          if (typeof deltaUsage.output_tokens === "number") usage.completionTokens = deltaUsage.output_tokens;
          if (typeof deltaUsage.input_tokens === "number") usage.promptTokens = deltaUsage.input_tokens;
          if (typeof deltaUsage.cache_read_input_tokens === "number") {
            usage.cachedPromptTokens = deltaUsage.cache_read_input_tokens;
          }
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (line.startsWith("data:")) handle(line.slice(5));
        }
      }
      if (buf.startsWith("data:")) handle(buf.slice(5));
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      if (err instanceof Error && err.name === "AbortError") throw err;
      throw new Error(
        `Anthropic stream interrupted: ${redactKey(
          err instanceof Error ? err.message : String(err),
          key,
        )}`,
      );
    }

    const ordered = [...blocks.entries()].sort((a, b) => a[0] - b[0]);
    const texts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const [index, block] of ordered) {
      if (block.type === "text") texts.push(block.text);
      else if (block.type === "tool_use") {
        let input: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(block.json || "{}");
          input = asRecord(parsed) ?? {};
        } catch {
          input = {};
        }
        toolCalls.push(toolCallFrom({ id: block.id, name: block.name, input }, index));
      }
    }

    return {
      content: texts.length ? texts.join("") : null,
      toolCalls,
      usage,
    };
  }
}
