/**
 * Google AI Ultra plan adapter (`POST {apiBase}/interactions:createPerUserQuota`).
 *
 * This is the stateless Interactions wire: every request sends `store: false`, `stream: true`
 * and the whole conversation as typed steps (`user_input`, `thought`, `function_call`,
 * `function_result`, `model_output`). Replies arrive as SSE `step.start` / `step.delta` /
 * `step.stop` events closed by `interaction.completed`. Signed thought steps are kept verbatim so
 * a tool round can be replayed with the signature Google expects; a function call rebuilt from
 * history without one gets Google's documented sentinel signature.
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
  type ChatOpts,
  type Provider,
} from "../provider.js";
import { sanitizeText, sanitizeUrl } from "../trace.js";
import { LoopDetectedError, createReplyLoopGuards, type ReplyLoopGuards } from "../reply-loop-guard.js";
import {
  announceRequestDegradation, announceRequestDegradeRetry, assertBoundedRequest, degradePreparedRequest, isRequestTooLargeError,
  prepareBoundedRequest, resolveRequestMediaLimits,
} from "../media.js";

export interface GoogleInteractionsOptions {
  apiKey?: string | null;
  baseUrl?: string;
  model?: string;
  maxOutput?: number;
  extraHeaders?: Record<string, string>;
}

type Block = Record<string, unknown>;

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const REQUEST_TIMEOUT_MS = 300_000;
const RETRY_DELAYS_MS = [1_000, 3_000];
/** The signature Google documents for replaying function calls the model did not sign. */
const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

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
    if (lower === "authorization" || lower === "content-type") continue;
    out[name] = value;
  }
  return out;
}

function baseOf(raw: string): string {
  return raw.replace(/\/+$/, "");
}

function inputContent(content: ChatMessage["content"]): Block[] {
  if (content === null) return [];
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  const parts: Block[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text) parts.push({ type: "text", text: part.text });
      continue;
    }
    const url = part.image_url?.url;
    const match = typeof url === "string" ? /^data:([^;,]+);base64,([\s\S]+)$/.exec(url) : null;
    if (match) {
      parts.push({ type: "image", mime_type: match[1], data: match[2].replace(/\s+/g, "") });
    } else if (typeof url === "string" && url) {
      parts.push({ type: "text", text: "[image]" });
    }
  }
  return parts;
}

function toolResultContent(content: ChatMessage["content"]): string | Block[] {
  if (typeof content === "string") return content;
  if (content === null) return "";
  const parts = inputContent(content);
  const hasImage = parts.some((part) => part.type === "image");
  if (!hasImage) return parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("");
  return parts;
}

function isInteractionsStep(step: Block): boolean {
  return typeof step.type === "string"
    && ["user_input", "thought", "function_call", "function_result", "model_output"].includes(step.type)
    && !("role" in step);
}

function convertInput(messages: ChatMessage[], currentModel: string): { system: string; steps: Block[] } {
  const system: string[] = [];
  const steps: Block[] = [];
  const callNames = new Map<string, string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "system") {
      const text = textOnly(msg.content);
      if (text) system.push(text);
      continue;
    }
    if (msg.role === "tool") {
      let j = i;
      while (j < messages.length && messages[j].role === "tool") {
        const result = messages[j];
        const callId = result.tool_call_id ?? "";
        const name = callNames.get(callId) ?? "tool";
        steps.push({
          type: "function_result",
          call_id: callId,
          name,
          result: toolResultContent(result.content),
        });
        j++;
      }
      i = j - 1;
      continue;
    }
    if (msg.role === "assistant") {
      for (const call of msg.tool_calls ?? []) callNames.set(call.id, call.name);
      const native = Array.isArray(msg.native)
        ? msg.native.map(asRecord).filter((step): step is Block => step !== undefined)
        : [];
      // A signed thought step belongs to the model that produced it; another model gets the turn
      // rebuilt from its text and tool calls.
      const sameModel = msg.nativeModel === undefined || msg.nativeModel === currentModel;
      if (sameModel && native.length && native.every(isInteractionsStep)) {
        steps.push(...native);
        continue;
      }
      let signed = false;
      const text = textOnly(msg.content);
      if (text) {
        steps.push({ type: "model_output", content: [{ type: "text", text }] });
      }
      for (const call of msg.tool_calls ?? []) {
        if (!signed) {
          steps.push({ type: "thought", signature: SKIP_THOUGHT_SIGNATURE });
          signed = true;
        }
        steps.push({
          type: "function_call",
          id: call.id,
          name: call.name,
          arguments: { ...call.arguments },
        });
      }
      continue;
    }
    const content = inputContent(msg.content);
    if (content.length) steps.push({ type: "user_input", content });
  }

  return { system: system.join("\n\n"), steps };
}

/** Drop schema keywords the Interactions function declaration subset refuses. */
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

function convertTools(tools: unknown[]): Block[] {
  const out: Block[] = [];
  for (const raw of tools) {
    const rec = asRecord(raw);
    const fn = rec ? asRecord(rec.function) : undefined;
    if (!fn || typeof fn.name !== "string" || !fn.name) continue;
    const tool: Block = {
      type: "function",
      name: fn.name,
      parameters: sanitizeSchema(asRecord(fn.parameters) ?? { type: "object", properties: {} }),
    };
    if (typeof fn.description === "string") tool.description = fn.description;
    out.push(tool);
  }
  return out;
}

function thinkingLevelOf(cfg: Config): string | undefined {
  const effort = resolveReasoning(cfg);
  if (!effort || effort === "off") return undefined;
  if (effort === "xhigh" || effort === "max") return "HIGH";
  return effort.toUpperCase();
}

function usageOf(raw: unknown): Usage {
  const u = asRecord(raw) ?? {};
  const cached = num(u.total_cached_tokens);
  const thought = num(u.total_thought_tokens);
  const input = num(u.total_input_tokens);
  const output = num(u.total_output_tokens);
  return {
    promptTokens: input,
    completionTokens: output + thought,
    cachedPromptTokens: cached,
    ...(typeof u.total_thought_tokens === "number" ? { reasoningTokens: thought } : {}),
  };
}

function upstreamErrorText(payload: unknown): { message: string; reason?: string } {
  const root = asRecord(payload);
  const first = Array.isArray(payload) ? asRecord(payload[0]) : root;
  const err = asRecord(first?.error) ?? asRecord(root?.error);
  const message = typeof err?.message === "string" && err.message.trim() ? err.message.trim() : "the request failed";
  let reason: string | undefined;
  const details = Array.isArray(err?.details) ? err.details : [];
  for (const detail of details) {
    const rec = asRecord(detail);
    const type = typeof rec?.["@type"] === "string" ? rec["@type"] : "";
    if (type.endsWith("google.rpc.ErrorInfo") && typeof rec?.reason === "string") reason = rec.reason;
  }
  return { message, ...(reason ? { reason } : {}) };
}

function classifyError(status: number, headers: Headers, body: string, model: string, key?: string): { message: string; final: boolean } {
  let parsed: unknown;
  let message = body.trim();
  let reason: string | undefined;
  try {
    parsed = JSON.parse(body);
    const info = upstreamErrorText(parsed);
    message = info.message;
    reason = info.reason;
  } catch {
    // SSE error frame or plain text: use the first data line when present.
    const line = body.split("\n").find((row) => row.startsWith("data:"));
    if (line) {
      try {
        const info = upstreamErrorText(JSON.parse(line.slice(5)));
        message = info.message;
        reason = info.reason;
      } catch {
        // Keep the raw text, capped below.
      }
    }
  }
  const safe = sanitizeText(key ? message.split(key).join("[redacted]") : message, 300);
  let hint: string | undefined;
  let final = false;
  if (status === 429) {
    const allowance = /reached (?:your monthly|today's) .*?(?:allowance|limit)/i.test(safe)
      || /rate limit exceeded.*per (?:month|day)/i.test(safe);
    const retryAfter = Number(headers.get("retry-after") ?? NaN);
    if (allowance || (Number.isFinite(retryAfter) && retryAfter >= 300)) {
      final = true;
      hint = "Plan allowance reached. Use a Gemini API key until it resets.";
    } else if (/please upgrade your tier/i.test(safe)) {
      final = true;
    }
  } else if (status === 400 && /not supported for per-user quota|isn't supported for this request/i.test(safe)) {
    hint = `${model} is not available on this plan. Choose another model.`;
    final = true;
  } else if (status === 401 || (status === 403 && (reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" || /insufficient authentication scopes/i.test(safe)))) {
    hint = "Please sign in again.";
    final = true;
  } else if (status === 403 && (reason === "SERVICE_DISABLED" || /oauth client is not authorized/i.test(safe))) {
    hint = "This OAuth client is not approved for Google AI Ultra. Use a Gemini API key.";
    final = true;
  } else if (status === 402 || status === 403) {
    hint = "Your Google account does not have an eligible Google AI Ultra plan. Use a Gemini API key.";
    final = true;
  }
  return { message: [String(status), safe, hint].filter(Boolean).join(" "), final };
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
  if ((err as { final?: unknown } | null)?.final === true) return false;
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

interface InteractionState {
  content: string;
  calls: Map<number, { id: string; name: string; args: string }>;
  /** Steps by wire index, kept for replay: thought, model_output, function_call. */
  steps: Map<number, Block>;
  usage: Usage;
  status?: string;
  sawEvent: boolean;
}

function newState(): InteractionState {
  return {
    content: "",
    calls: new Map(),
    steps: new Map(),
    usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
    sawEvent: false,
  };
}

function clampArgs(raw: unknown): string {
  if (typeof raw === "string") return raw;
  try {
    return JSON.stringify(raw ?? {});
  } catch {
    return "{}";
  }
}

function handleSseEvent(
  event: Record<string, unknown>,
  state: InteractionState,
  onEvent: (e: unknown) => void,
  guards: ReplyLoopGuards,
  check: (verdict: { loop: boolean; sample: string[] }) => void,
): void {
  const type = typeof event.event_type === "string" ? event.event_type : "";
  if (type === "error") {
    const err = asRecord(event.error);
    throw new Error(typeof err?.message === "string" ? err.message : "Google stream error");
  }
  if (type === "step.start") {
    state.sawEvent = true;
    const index = num(event.index);
    const step = asRecord(event.step);
    if (!step) return;
    if (step.type === "thought") {
      const summary = Array.isArray(step.summary) ? step.summary.map(asRecord).filter((s): s is Block => s !== undefined) : [];
      const text = summary.map((s) => (typeof s.text === "string" ? s.text : "")).join("");
      state.steps.set(index, { type: "thought", ...(typeof step.signature === "string" ? { signature: step.signature } : {}), ...(text ? { summary: [{ type: "text", text }] } : {}) });
      return;
    }
    if (step.type === "model_output") {
      state.steps.set(index, { type: "model_output", content: [] as Block[] });
      return;
    }
    if (step.type === "function_call") {
      const id = typeof step.id === "string" && step.id ? step.id : `call_${index}`;
      const name = typeof step.name === "string" && step.name ? step.name : "bash";
      state.calls.set(index, { id, name, args: "" });
      state.steps.set(index, { type: "function_call", id, name, arguments: {} });
    }
    return;
  }
  if (type === "step.delta") {
    state.sawEvent = true;
    const index = num(event.index);
    const delta = asRecord(event.delta);
    if (!delta) return;
    if (delta.type === "text") {
      const text = typeof delta.text === "string" ? delta.text : "";
      if (!text) return;
      check(guards.content.push(text));
      state.content += text;
      const step = state.steps.get(index);
      if (step?.type === "model_output" && Array.isArray(step.content)) {
        const last = asRecord(step.content[step.content.length - 1]);
        if (last && last.type === "text" && typeof last.text === "string") last.text += text;
        else step.content.push({ type: "text", text });
      }
      onEvent({ type: "delta", text });
      return;
    }
    if (delta.type === "thought_summary") {
      const content = asRecord(delta.content);
      const text = content?.type === "text" && typeof content.text === "string" ? content.text : "";
      if (!text) return;
      check(guards.reasoning.push(text));
      const step = state.steps.get(index);
      if (step?.type === "thought") {
        const summary = Array.isArray(step.summary) ? step.summary : [];
        const first = asRecord(summary[0]);
        if (first && typeof first.text === "string") first.text += text;
        else summary.push({ type: "text", text });
        step.summary = summary;
      }
      onEvent({ type: "reasoning_delta", text });
      return;
    }
    if (delta.type === "thought_signature") {
      const signature = typeof delta.signature === "string" ? delta.signature : "";
      if (!signature) return;
      const step = state.steps.get(index);
      if (step) step.signature = (typeof step.signature === "string" ? step.signature : "") + signature;
      return;
    }
    if (delta.type === "arguments_delta") {
      const fragment = typeof delta.arguments === "string" ? delta.arguments : "";
      if (!fragment) return;
      check(guards.tools.push(fragment));
      const call = state.calls.get(index);
      if (call) call.args += fragment;
      onEvent({ type: "tool_delta", index });
      return;
    }
    return;
  }
  if (type === "step.stop") {
    const step = state.steps.get(num(event.index));
    if (step?.type === "function_call") {
      const call = state.calls.get(num(event.index));
      step.arguments = toolArguments(call?.args ?? "{}");
      check(guards.tools.endCall());
    }
    return;
  }
  if (type === "interaction.completed") {
    state.sawEvent = true;
    const interaction = asRecord(event.interaction);
    if (typeof interaction?.status === "string") state.status = interaction.status;
    if (interaction?.usage !== undefined) state.usage = usageOf(interaction.usage);
  }
}

export class GoogleInteractionsProvider implements Provider {
  readonly promptCache = "automatic" as const;
  private readonly apiKey: string | null | undefined;
  private readonly baseUrl: string | undefined;
  private readonly model: string | undefined;
  private readonly maxOutput: number | undefined;
  private readonly extraHeaders: Record<string, string> | undefined;

  constructor(options: GoogleInteractionsOptions = {}) {
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl;
    this.model = options.model;
    this.maxOutput = options.maxOutput;
    this.extraHeaders = options.extraHeaders;
  }

  private credential(cfg: Config): string | undefined {
    if (this.apiKey !== undefined) return this.apiKey ?? undefined;
    return cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined;
  }

  private buildBody(messages: ChatMessage[], tools: unknown[], cfg: Config, opts: ChatOpts | undefined): Block {
    const model = this.model && this.model !== "" ? this.model : cfg.model;
    const converted = convertInput(messages, model);
    const body: Block = {
      model,
      store: false,
      stream: true,
      input: converted.steps,
    };
    if (converted.system) body.system_instruction = converted.system;
    const mappedTools = convertTools(tools);
    if (mappedTools.length) {
      body.tools = mappedTools;
      if (opts?.toolChoice === "none") body.generation_config = { ...(asRecord(body.generation_config) ?? {}), tool_choice: "none" };
    }
    const generation: Block = { ...(asRecord(body.generation_config) ?? {}) };
    const level = thinkingLevelOf(cfg);
    if (level) {
      generation.thinking_level = level;
      generation.thinking_summaries = "auto";
    }
    const outputLimit = resolveOutputLimit(this.maxOutput, opts?.maxOutput, cfg.contextWindow);
    if (outputLimit !== undefined) generation.max_output_tokens = outputLimit;
    if (Object.keys(generation).length) body.generation_config = generation;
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
    const base = baseOf(this.baseUrl ?? cfg.apiBase ?? DEFAULT_BASE_URL);
    const url = `${base}/interactions:createPerUserQuota`;
    const model = this.model && this.model !== "" ? this.model : cfg.model;
    const limits = resolveRequestMediaLimits(opts);
    const buildBody = (wireMessages: ChatMessage[]) => this.buildBody(wireMessages, tools, cfg, opts);
    let prepared = prepareBoundedRequest(messages, limits, buildBody);
    assertBoundedRequest(prepared, limits);
    announceRequestDegradation(onEvent, prepared);
    const key = this.credential(cfg);

    const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
    if (key) headers.Authorization = `Bearer ${key}`;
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
        const classified = classifyError(res.status, res.headers, text, model, key);
        const err = Object.assign(
          new Error(`Gemini HTTP ${classified.message.includes(String(res.status)) ? classified.message : `${res.status} ${classified.message}`}`),
          { status: res.status, ...(classified.final ? { final: true } : {}) },
        );
        if (!mediaRetryUsed && isRequestTooLargeError(err)) {
          const next = degradePreparedRequest(prepared, buildBody);
          if (next) {
            mediaRetryUsed = true;
            announceRequestDegradeRetry(onEvent, next.omitted - prepared.omitted, true);
            prepared = next;
            continue;
          }
        }
        throw err;
      }
      if (!res) throw new Error(`Gemini request failed for ${sanitizeUrl(url)}`);
      opts?.onResponse?.();
      return await this.readStream(res, onEvent ?? (() => undefined), key, model, abort.touch,
        guards ?? createReplyLoopGuards({ enabled: cfg.loopGuard !== false }));
    } finally {
      abort.cancel();
    }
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
    const state = newState();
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
      const event = asRecord(parsed);
      if (event) handleSseEvent(event, state, onEvent, guards, check);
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
    if (!state.sawEvent) throw new Error("Gemini stream ended with no events");
    if (state.status !== undefined && !["completed", "requires_action", "incomplete"].includes(state.status)) {
      throw new Error(`Gemini interaction ended with status ${redact(state.status, key)}`);
    }
    const toolCalls: ToolCall[] = [...state.calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, call]) => ({
        id: call.id,
        name: call.name,
        arguments: toolArguments(call.args || "{}"),
      }));
    const steps = [...state.steps.entries()].sort((a, b) => a[0] - b[0]).map(([, step]) => step);
    // A stream that ends before every function call's `step.stop` still has complete arguments in
    // its accumulated text: fill them in so the replayed turn carries what the reply carried.
    for (const [index, step] of state.steps.entries()) {
      if (step.type !== "function_call" || Object.keys(asRecord(step.arguments) ?? {}).length > 0) continue;
      const call = state.calls.get(index);
      if (call?.args) step.arguments = toolArguments(call.args);
    }
    const hasReplayable = steps.some((step) => step.type === "thought" || step.type === "function_call");
    return {
      content: state.content || null,
      toolCalls,
      usage: state.usage,
      ...(state.status === "incomplete" ? { cut: "output-limit" as const } : {}),
      ...(hasReplayable && steps.length ? { native: steps, nativeModel: model } : {}),
    };
  }
}
