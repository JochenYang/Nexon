/**
 * Google Gemini API adapter (`POST {apiBase}/models/{model}:generateContent`).
 *
 * The wire is Google's own `generativelanguage.googleapis.com` shape rather than the OpenAI
 * compatibility layer: system instructions, `contents` parts, `functionDeclarations` and
 * `functionResponse`, and `usageMetadata`. Streaming uses `:streamGenerateContent?alt=sse` with
 * the same JSON payload per event. Redirects are never followed so a key cannot travel to another
 * host, and every error redacts the key before it reaches a caller.
 */

import type { ChatMessage, Config, ModelReply, ToolCall, Usage } from "../types.js";
import {
  createRetryWindow,
  DEFAULT_RETRY_BUDGET_MS,
  planRetryWait,
  recordRetryWait,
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
import {
  announceRequestDegradation, announceRequestDegradeRetry, assertBoundedRequest, degradePreparedRequest, isRequestTooLargeError,
  prepareBoundedRequest, resolveRequestMediaLimits,
} from "../media.js";

export interface GoogleOptions {
  /** Explicit key from a resolved profile; `undefined` keeps `cfg.apiKeyEnv`, `null` sends none. */
  apiKey?: string | null;
  /** Base URL, e.g. `https://generativelanguage.googleapis.com/v1beta`. */
  baseUrl?: string;
  /** Model from a resolved profile, else `cfg.model`. */
  model?: string;
  /** Output limit from the resolved model entry. */
  maxOutput?: number;
  /** `bearer` sends an OAuth access token; absent uses the Gemini API key header. */
  authScheme?: "api-key" | "bearer";
  /** Headers a signed-in provider needs; authorization and content-type are owned here. */
  extraHeaders?: Record<string, string>;
}

type Block = Record<string, unknown>;

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const REQUEST_TIMEOUT_MS = 300_000;
const RETRY_DELAYS_MS = [1_000, 3_000];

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
  return content.filter((part) => part.type === "text").map((part) => part.text).join("");
}

function redact(text: unknown, key: string | undefined): string {
  const raw = text instanceof Error ? text.message : typeof text === "string" ? text : String(text);
  return sanitizeText(key ? raw.split(key).join("[redacted]") : raw);
}

function withExtraHeaders(headers: Record<string, string>, extra: Record<string, string> | undefined): Record<string, string> {
  if (!extra) return headers;
  const out = { ...headers };
  for (const [name, value] of Object.entries(extra)) {
    const lower = name.toLowerCase();
    if (lower === "authorization" || lower === "content-type" || lower === "x-goog-api-key") continue;
    out[name] = value;
  }
  return out;
}

function baseOf(raw: string): string {
  return raw.replace(/\/+$/, "");
}

function modelPath(model: string): string {
  return encodeURIComponent(model.replace(/^models\//, ""));
}

/** Data URLs become inlineData; remote image URLs cannot be sent inline and degrade to a note. */
function contentParts(content: ChatMessage["content"]): Block[] {
  if (content === null) return [];
  if (typeof content === "string") return content ? [{ text: content }] : [];
  const parts: Block[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text) parts.push({ text: part.text });
      continue;
    }
    const url = part.image_url?.url;
    const match = typeof url === "string" ? /^data:([^;,]+);base64,([\s\S]+)$/.exec(url) : null;
    if (match) {
      parts.push({ inlineData: { mimeType: match[1], data: match[2].replace(/\s+/g, "") } });
    } else if (typeof url === "string" && url) {
      parts.push({ text: "[image]" });
    }
  }
  return parts;
}

function toolPart(call: ToolCall): Block {
  const args: Block = { ...call.arguments };
  if (call.name !== "bash") return { functionCall: { name: call.name, args } };
  const input: Block = { command: call.arguments.command };
  if (call.arguments.timeout_s !== undefined) input.timeout_s = call.arguments.timeout_s;
  if (call.arguments.description !== undefined) input.description = call.arguments.description;
  return { functionCall: { name: call.name, args: input } };
}

function isGeminiPart(part: Block): boolean {
  return typeof part === "object"
    && !Array.isArray(part)
    && ["text", "thought", "functionCall", "functionResponse", "inlineData", "thoughtSignature"].some((key) => key in part)
    && !("role" in part)
    && !("type" in part);
}

/** Convert Nexon messages into Gemini `contents` plus the leading system instruction. */
function convertMessages(messages: ChatMessage[], currentModel: string): { systemInstruction?: Block; contents: Block[] } {
  const system: string[] = [];
  const contents: Block[] = [];
  const callNames = new Map<string, string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "system") {
      const text = textOnly(msg.content);
      if (text) system.push(text);
      continue;
    }
    if (msg.role === "tool") {
      const parts: Block[] = [];
      let j = i;
      while (j < messages.length && messages[j].role === "tool") {
        const result = messages[j];
        const callId = result.tool_call_id ?? "";
        const name = callNames.get(callId) ?? "tool";
        const text = typeof result.content === "string"
          ? result.content
          : Array.isArray(result.content)
            ? result.content.map((part) => (part.type === "text" ? part.text : "[image]")).join("")
            : "";
        parts.push({ functionResponse: { name, response: { result: text } } });
        j++;
      }
      if (parts.length) contents.push({ role: "user", parts });
      i = j - 1;
      continue;
    }
    if (msg.role === "assistant") {
      for (const call of msg.tool_calls ?? []) callNames.set(call.id, call.name);
      const native = Array.isArray(msg.native)
        ? msg.native.map(asRecord).filter((part): part is Block => part !== undefined)
        : [];
      // A signature belongs to the model that produced it: a conversation switched to another
      // Gemini model is rebuilt from its text and tool calls instead of replaying stale thoughts.
      const sameModel = msg.nativeModel === undefined || msg.nativeModel === currentModel;
      if (sameModel && native.length && native.every(isGeminiPart)) {
        contents.push({ role: "model", parts: native });
        continue;
      }
      const parts = contentParts(msg.content);
      for (const call of msg.tool_calls ?? []) parts.push(toolPart(call));
      if (parts.length) contents.push({ role: "model", parts });
      continue;
    }
    const parts = contentParts(msg.content);
    if (parts.length) contents.push({ role: "user", parts });
  }

  return {
    ...(system.length ? { systemInstruction: { parts: [{ text: system.join("\n\n") }] } } : {}),
    contents,
  };
}

/** Drop schema keywords Gemini's function declaration subset refuses. */
function sanitizeSchema(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map(sanitizeSchema);
  const rec = asRecord(raw);
  if (!rec) return raw;
  const out: Block = {};
  for (const [key, value] of Object.entries(rec)) {
    if (key === "additionalProperties" || key === "$schema" || key === "default") continue;
    out[key] = sanitizeSchema(value);
  }
  return out;
}

/** OpenAI function tools -> Gemini `functionDeclarations`. */
function convertTools(tools: unknown[]): Block[] {
  const declarations: Block[] = [];
  for (const raw of tools) {
    const rec = asRecord(raw);
    const fn = rec ? asRecord(rec.function) : undefined;
    if (!fn || typeof fn.name !== "string" || !fn.name) continue;
    const declaration: Block = {
      name: fn.name,
      parameters: sanitizeSchema(asRecord(fn.parameters) ?? { type: "object", properties: {} }),
    };
    if (typeof fn.description === "string") declaration.description = fn.description;
    declarations.push(declaration);
  }
  return declarations;
}

const THINKING_BUDGET: Record<ReasoningEffort, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 24576,
  xhigh: 32768,
  max: 32768,
};

function usesThinkingLevel(model: string): boolean {
  return /^gemini-(?:3|4)/i.test(model.replace(/^models\//, ""));
}

function thinkingConfigOf(model: string, cfg: Config): Block | undefined {
  const effort = resolveReasoning(cfg);
  if (!effort) return undefined;
  if (usesThinkingLevel(model)) {
    if (effort === "off") return undefined;
    const level = effort === "xhigh" || effort === "max" ? "HIGH" : effort.toUpperCase();
    return { thinkingLevel: level };
  }
  if (effort === "off") {
    // 2.5 Pro cannot stop thinking: a zero budget is refused, so the field is left out and the
    // model keeps its own default instead of failing the whole request.
    return model.includes("2.5-pro") ? undefined : { thinkingBudget: 0 };
  }
  const budget = THINKING_BUDGET[effort];
  // Flash models cap their thinking budget lower than Pro; a figure above the cap is refused.
  const capped = /flash/i.test(model) ? Math.min(budget, 24576) : budget;
  return { thinkingBudget: capped };
}

function usageOf(raw: unknown): Usage {
  const u = asRecord(raw) ?? {};
  const thoughts = num(u.thoughtsTokenCount);
  const candidates = num(u.candidatesTokenCount);
  return {
    promptTokens: num(u.promptTokenCount),
    completionTokens: candidates + thoughts,
    cachedPromptTokens: num(u.cachedContentTokenCount),
    ...(thoughts > 0 || typeof u.thoughtsTokenCount === "number" ? { reasoningTokens: thoughts } : {}),
  };
}

function toolCallFrom(part: Block, index: number, seed: string): ToolCall {
  const call = asRecord(part.functionCall) ?? {};
  const id = typeof call.id === "string" && call.id ? call.id : `${seed}_${index}`;
  return {
    id,
    name: typeof call.name === "string" && call.name ? call.name : "bash",
    arguments: toolArguments(call.args ?? call.arguments),
  };
}

function upstreamErrorText(payload: unknown): string {
  const root = asRecord(payload);
  const err = asRecord(root?.error) ?? root;
  for (const key of ["message", "status", "code"]) {
    const value = err?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return `code ${value}`;
  }
  return "the request failed";
}

const REQUEST_SHAPE_STATUS = new Set(["INVALID_ARGUMENT", "NOT_FOUND", "PERMISSION_DENIED", "UNAUTHENTICATED", "FAILED_PRECONDITION"]);
const REQUEST_SHAPE_ERRORS = new Set(["invalid_request_error", "authentication_error", "permission_error", "not_found_error"]);

function parseReply(payload: unknown, url: string, key: string | undefined, model: string, onEvent?: (event: unknown) => void): ModelReply {
  const root = asRecord(payload);
  if (!root) throw new Error(`unexpected Gemini response from ${sanitizeUrl(url)}: expected an object`);
  if (root.error !== undefined) {
    const err = new Error(`Gemini error: ${redact(upstreamErrorText(root), key)}`);
    const status = asRecord(root.error)?.status;
    if (typeof status === "string" && REQUEST_SHAPE_STATUS.has(status)) (err as { status?: number }).status = 400;
    throw err;
  }
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  const first = asRecord(candidates[0]);
  const content = asRecord(first?.content);
  const parts = Array.isArray(content?.parts) ? content.parts.map(asRecord).filter((p): p is Block => p !== undefined) : [];
  let text = "";
  const toolCalls: ToolCall[] = [];
  const native: Block[] = [];
  let hasThought = false;
  for (const [index, part] of parts.entries()) {
    if (part.thought === true) {
      hasThought = true;
      if (typeof part.text === "string" && part.text) onEvent?.({ type: "reasoning_delta", text: part.text });
      native.push({ ...part });
      continue;
    }
    if (part.functionCall) {
      toolCalls.push(toolCallFrom(part, index, "call"));
      native.push({ ...part });
      continue;
    }
    if (typeof part.text === "string") {
      text += part.text;
      if (part.text) native.push({ ...part });
      continue;
    }
    if (part.inlineData || part.thoughtSignature) native.push({ ...part });
  }
  const finish = typeof first?.finishReason === "string" ? first.finishReason : "";
  const keepNative = hasThought || parts.some((part) => typeof part.thoughtSignature === "string");
  return {
    content: text || null,
    toolCalls,
    usage: usageOf(root.usageMetadata),
    ...(finish === "MAX_TOKENS" ? { cut: "output-limit" as const } : {}),
    ...(keepNative && native.length ? { native, nativeModel: model } : {}),
  };
}

function linkAbort(signal: AbortSignal | undefined): { signal: AbortSignal; cancel: () => void; touch: () => void } {
  const ctl = new AbortController();
  const forward = () => ctl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ctl.abort(signal.reason);
    else signal.addEventListener("abort", forward, { once: true });
  }
  const reason = Object.assign(new Error(`request timed out after ${Math.round(REQUEST_TIMEOUT_MS / 1000)}s without data`), { idle: true });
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

function worthRetrying(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return false;
  if ((err as { idle?: unknown } | null)?.idle === true) return false;
  if ((err as { stopped?: unknown } | null)?.stopped === true) return false;
  const status = (err as { status?: unknown }).status;
  if (typeof status === "number") return status === 429 || status >= 500;
  return true;
}

function keepMarks<T extends Error>(err: T, source: unknown): T {
  const from = source as { idle?: unknown; status?: unknown; name?: unknown } | null;
  if (from?.idle === true) (err as { idle?: boolean }).idle = true;
  if (typeof from?.status === "number") (err as { status?: number }).status = from.status;
  if (from?.name === "AbortError") (err as { stopped?: boolean }).stopped = true;
  return err;
}

interface StreamPartState {
  parts: Block[];
  calls: Map<number, { id: string; name: string; args: string }>;
  usage: Usage;
  finish: string;
  sawData: boolean;
}

function absorbStreamChunk(state: StreamPartState, payload: unknown, onEvent: (event: unknown) => void, guards: ReplyLoopGuards, check: (verdict: { loop: boolean; sample: string[] }) => void): void {
  const root = asRecord(payload);
  if (!root) return;
  if (root.error !== undefined) {
    const err = new Error(`Gemini stream error: ${upstreamErrorText(root)}`);
    const status = asRecord(root.error)?.status;
    if (typeof status === "string" && REQUEST_SHAPE_STATUS.has(status)) (err as { status?: number }).status = 400;
    throw err;
  }
  state.sawData = true;
  if (root.usageMetadata !== undefined) state.usage = usageOf(root.usageMetadata);
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  const first = asRecord(candidates[0]);
  if (typeof first?.finishReason === "string" && first.finishReason) state.finish = first.finishReason;
  const content = asRecord(first?.content);
  const incoming = Array.isArray(content?.parts) ? content.parts.map(asRecord).filter((p): p is Block => p !== undefined) : [];
  for (const part of incoming) {
    if (part.thought === true) {
      if (typeof part.text === "string" && part.text) {
        check(guards.reasoning.push(part.text));
        onEvent({ type: "reasoning_delta", text: part.text });
        const last = state.parts[state.parts.length - 1];
        if (last && last.thought === true && typeof last.text === "string") {
          last.text += part.text;
          if (typeof part.thoughtSignature === "string" && part.thoughtSignature) last.thoughtSignature = part.thoughtSignature;
        } else {
          state.parts.push({ ...part });
        }
      }
      continue;
    }
    if (part.functionCall) {
      const index = state.calls.size;
      const call = toolCallFrom(part, index, "call");
      state.calls.set(index, { id: call.id, name: call.name, args: JSON.stringify(call.arguments ?? {}) });
      state.parts.push({ ...part });
      check(guards.tools.push(JSON.stringify(call.arguments ?? {})));
      check(guards.tools.endCall());
      onEvent({ type: "tool_delta", index });
      continue;
    }
    if (typeof part.text === "string") {
      if (part.text) {
        check(guards.content.push(part.text));
        onEvent({ type: "delta", text: part.text });
        const last = state.parts[state.parts.length - 1];
        if (last && typeof last.text === "string" && last.thought !== true && !last.functionCall) {
          last.text += part.text;
          if (typeof part.thoughtSignature === "string" && part.thoughtSignature) last.thoughtSignature = part.thoughtSignature;
        } else {
          state.parts.push({ ...part });
        }
      }
      continue;
    }
    if (part.inlineData) state.parts.push({ ...part });
  }
}

export class GoogleGenerativeAIProvider implements Provider {
  readonly promptCache = "automatic" as const;
  private readonly apiKey: string | null | undefined;
  private readonly baseUrl: string | undefined;
  private readonly model: string | undefined;
  private readonly maxOutput: number | undefined;
  private readonly authScheme: "api-key" | "bearer";
  private readonly extraHeaders: Record<string, string> | undefined;

  constructor(options: GoogleOptions = {}) {
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl;
    this.model = options.model;
    this.maxOutput = options.maxOutput;
    this.authScheme = options.authScheme ?? "api-key";
    this.extraHeaders = options.extraHeaders;
  }

  private credential(cfg: Config): string | undefined {
    if (this.apiKey !== undefined) return this.apiKey ?? undefined;
    return cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined;
  }

  private buildBody(messages: ChatMessage[], tools: unknown[], cfg: Config, opts: ChatOpts | undefined): Block {
    const model = this.model && this.model !== "" ? this.model : cfg.model;
    const converted = convertMessages(messages, model);
    const body: Block = { contents: converted.contents };
    if (converted.systemInstruction) body.systemInstruction = converted.systemInstruction;
    const declarations = convertTools(tools);
    if (declarations.length) {
      body.tools = [{ functionDeclarations: declarations }];
      body.toolConfig = {
        functionCallingConfig: { mode: opts?.toolChoice === "none" ? "NONE" : "AUTO" },
      };
    }
    const generationConfig: Block = {};
    const outputLimit = resolveOutputLimit(this.maxOutput, opts?.maxOutput, cfg.contextWindow);
    if (outputLimit !== undefined) generationConfig.maxOutputTokens = outputLimit;
    const thinking = thinkingConfigOf(model, cfg);
    if (thinking) generationConfig.thinkingConfig = thinking;
    if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
    return body;
  }

  async chat(
    messages: ChatMessage[],
    tools: unknown[],
    cfg: Config,
    onEvent?: (e: unknown) => void,
    opts?: ChatOpts,
  ): Promise<ModelReply> {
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
    const guards = createReplyLoopGuards({ enabled: cfg.loopGuard !== false });
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.request(messages, tools, cfg, report, opts, guards);
      } catch (err) {
        if (err instanceof LoopDetectedError) throw err;
        if (emitted || attempt >= maxRetries || opts?.signal?.aborted || !worthRetrying(err)) throw err;
        const plan = planRetryWait(attempt, err, RETRY_DELAYS_MS);
        if (plan.vetoed) throw err;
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
    const model = this.model && this.model !== "" ? this.model : cfg.model;
    const base = baseOf(this.baseUrl ?? cfg.apiBase ?? DEFAULT_BASE_URL);
    const stream = Boolean(onEvent) && !opts?.observeOnly;
    const url = stream
      ? `${base}/models/${modelPath(model)}:streamGenerateContent?alt=sse`
      : `${base}/models/${modelPath(model)}:generateContent`;
    const limits = resolveRequestMediaLimits(opts);
    const buildBody = (wireMessages: ChatMessage[]) => this.buildBody(wireMessages, tools, cfg, opts);
    let prepared = prepareBoundedRequest(messages, limits, buildBody);
    assertBoundedRequest(prepared, limits);
    announceRequestDegradation(onEvent, prepared);
    const key = this.credential(cfg);

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (key) {
      if (this.authScheme === "bearer") headers.Authorization = `Bearer ${key}`;
      else headers["x-goog-api-key"] = key;
    }
    const requestHeaders = withExtraHeaders(headers, this.extraHeaders);
    const abort = linkAbort(opts?.signal);
    try {
      let res: Response | null = null;
      let mediaRetryUsed = false;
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
          throw keepMarks(new Error(`Gemini request failed for ${sanitizeUrl(url)}: ${redact(err, key)}`), err);
        }
        if (res.ok) break;
        const text = await res.text().catch(() => "");
        let detail = text;
        try {
          detail = upstreamErrorText(JSON.parse(text)) || text;
        } catch {
          // Not JSON: keep the raw text, redacted below.
        }
        const err = new Error(`Gemini HTTP ${res.status} from ${sanitizeUrl(url)}: ${redact(detail, key)}`);
        (err as { status?: number }).status = res.status;
        const hinted = withRetryHint(err, res, text);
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
      if (!res) throw new Error(`Gemini request failed for ${sanitizeUrl(url)}`);
      opts?.onResponse?.();
      if (stream) {
        return await this.readStream(res, onEvent as (e: unknown) => void, key, model, abort.touch,
          guards ?? createReplyLoopGuards({ enabled: cfg.loopGuard !== false }));
      }
      return await this.readJson(res, url, key, model, onEvent, cfg.loopGuard !== false);
    } finally {
      abort.cancel();
    }
  }

  private async readJson(
    res: Response,
    url: string,
    key: string | undefined,
    model: string,
    onEvent?: (e: unknown) => void,
    loopGuardEnabled = true,
  ): Promise<ModelReply> {
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new Error(`Gemini returned invalid JSON from ${sanitizeUrl(url)}`);
    }
    const buffered: unknown[] = [];
    const reply = parseReply(payload, url, key, model, (event) => buffered.push(event));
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

  private async readStream(
    res: Response,
    onEvent: (e: unknown) => void,
    key: string | undefined,
    model: string,
    touch?: () => void,
    guards: ReplyLoopGuards = createReplyLoopGuards(),
  ): Promise<ModelReply> {
    if (!res.body) throw new Error("Gemini stream returned no body");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const state: StreamPartState = {
      parts: [],
      calls: new Map(),
      usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
      finish: "",
      sawData: false,
    };
    const check = (verdict: { loop: boolean; sample: string[] }): void => {
      if (!verdict.loop) return;
      onEvent({ type: "loop_detected", sample: verdict.sample });
      throw new LoopDetectedError(verdict.sample);
    };
    let buf = "";
    const handle = (line: string) => {
      const payload = line.trim();
      if (!payload || payload === "[DONE]") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return;
      }
      absorbStreamChunk(state, parsed, onEvent, guards, check);
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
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
      throw keepMarks(new Error(`Gemini stream interrupted: ${redact(err, key)}`), err);
    }

    if (!state.sawData) throw new Error("Gemini stream ended with no data");
    const toolCalls: ToolCall[] = [...state.calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, call]) => ({
        id: call.id,
        name: call.name,
        arguments: toolArguments(call.args || "{}"),
      }));
    const content = state.parts
      .filter((part) => part.thought !== true && !part.functionCall && typeof part.text === "string")
      .map((part) => String(part.text))
      .join("");
    const keepNative = state.parts.some((part) => part.thought === true || typeof part.thoughtSignature === "string");
    return {
      content: content || null,
      toolCalls,
      usage: state.usage,
      ...(state.finish === "MAX_TOKENS" ? { cut: "output-limit" as const } : {}),
      ...(keepNative && state.parts.length ? { native: state.parts, nativeModel: model } : {}),
    };
  }
}
