import type { Config, ChatMessage, ModelReply, ToolCall, Usage } from "./types.js";

export interface ChatOpts {
  toolChoice?: "auto" | "none";
  signal?: AbortSignal;
  /** Max stream reconnections on a mid-stream drop (default 3). */
  streamMaxRetries?: number;
}

/** A provider that speaks OpenAI Chat Completions (the magpie/relay path). */
export interface Provider {
  chat(messages: ChatMessage[], tools: unknown[], cfg: Config, onEvent?: (e: unknown) => void, opts?: ChatOpts): Promise<ModelReply>;
}

function authHeader(cfg: Config): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const key = cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined;
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

function usageOf(raw: unknown): Usage {
  const u = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const prompt = u.prompt_tokens ?? u.input_tokens ?? 0;
  const completion = u.completion_tokens ?? u.output_tokens ?? 0;
  const details = (u.prompt_tokens_details ?? {}) as Record<string, unknown>;
  const cached = details.cached_tokens ?? u.cached_prompt_tokens ?? 0;
  return {
    promptTokens: Number(prompt) || 0,
    completionTokens: Number(completion) || 0,
    cachedPromptTokens: Number(cached) || 0,
  };
}

function toolCallsOf(msg: Record<string, unknown>): ToolCall[] {
  const raw = msg.tool_calls;
  if (!Array.isArray(raw)) return [];
  return raw.map((t, i) => {
    const tc = (t && typeof t === "object" ? t : {}) as Record<string, unknown>;
    const fn = (tc.function ?? {}) as Record<string, unknown>;
    let args: Record<string, unknown> = {};
    try {
      const a = fn.arguments;
      args = typeof a === "string" ? JSON.parse(a) : (a && typeof a === "object" ? a as Record<string, unknown> : {});
    } catch {
      args = {};
    }
    return {
      id: String(tc.id ?? `call_${i}`),
      name: String(fn.name ?? "bash"),
      arguments: {
        command: typeof args.command === "string" ? args.command : "",
        timeout_s: typeof args.timeout_s === "number" ? args.timeout_s : undefined,
        description: typeof args.description === "string" ? args.description : undefined,
      },
    };
  });
}

/**
 * Accumulated stream state, kept ACROSS reconnections so partial tool-call
 * arguments survive a mid-stream drop instead of being re-sent from scratch.
 */
export interface StreamState {
  content: string;
  calls: Map<number, { id: string; name: string; args: string }>;
  usage: Usage;
  sawDone: boolean;
  sawFinish: boolean;
}

export function newStreamState(): StreamState {
  return {
    content: "",
    calls: new Map(),
    usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
    sawDone: false,
    sawFinish: false,
  };
}

/** Detect a context-window overflow from a provider error. */
export function isOverflow(err: unknown): boolean {
  const text = String(
    (err && typeof err === "object" && "body" in err ? (err as { body: unknown }).body : "") ?? "",
  ) + " " + (err instanceof Error ? err.message : "");
  return /context (length|window)|prompt is too long|input token count.*exceeds|maximum context|token limit/i.test(text);
}

/**
 * Feed one SSE connection into a shared StreamState. If the stream ends
 * without [DONE], returns false (= incomplete, caller should reconnect).
 * Duplicate delta fragments (relay replay on reconnect) are deduped.
 */
function feedSSE(
  res: ReadableStream<Uint8Array>,
  state: StreamState,
  isReconnect: boolean,
  onEvent?: (e: unknown) => void,
): Promise<boolean> {
  const reader = res.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const handle = (line: string) => {
    const payload = line.trim();
    if (!payload) return;
    if (payload === "[DONE]") { state.sawDone = true; return; }
    let chunk: Record<string, unknown>;
    try { chunk = JSON.parse(payload); } catch { return; }
    if (chunk.usage) state.usage = usageOf(chunk.usage);
    const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    if (choice?.finish_reason) state.sawFinish = true;
    const delta = choice?.delta as Record<string, unknown> | undefined;
    if (!delta) return;
    if (typeof delta.content === "string" && delta.content) {
      // Dedup a replayed tail ONLY on a reconnect: a relay that re-sends a
      // fragment we already appended must not double it. On the first
      // connection every fragment is genuine (even repeated words).
      const replay = isReconnect && state.content.endsWith(delta.content);
      if (!replay) {
        state.content += delta.content;
        onEvent?.({ type: "delta", text: delta.content });
      }
    }
    const tcs = delta.tool_calls as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(tcs)) {
      for (const tc of tcs) {
        const idx = Number(tc.index ?? 0);
        const cur = state.calls.get(idx) ?? { id: "", name: "", args: "" };
        if (typeof tc.id === "string") cur.id = tc.id;
        const fn = (tc.function ?? {}) as Record<string, unknown>;
        if (typeof fn.name === "string" && fn.name && !cur.name) cur.name = fn.name;
        if (typeof fn.arguments === "string" && fn.arguments) {
          const frag = fn.arguments;
          // Dedup: a reconnect that replays a fragment we already appended
          // (our args end with it) must not append it twice.
          const replay = isReconnect && cur.args.endsWith(frag);
          if (!replay) {
            cur.args += frag;
            onEvent?.({ type: "tool_delta", index: idx });
          }
        }
        state.calls.set(idx, cur);
      }
    }
  };

  return (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.startsWith("data:")) handle(line.slice(5));
      }
    }
    if (buf.includes("data:")) handle(buf.slice(buf.indexOf("data:") + 5));
    return state.sawDone;
  })();
}

function stateToReply(state: StreamState): ModelReply {
  const toolCalls: ToolCall[] = [...state.calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, c]) => {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(c.args || "{}"); } catch { args = {}; }
      return {
        id: c.id || `call_${Math.random().toString(36).slice(2)}`,
        name: c.name || "bash",
        arguments: {
          command: typeof args.command === "string" ? args.command : "",
          timeout_s: typeof args.timeout_s === "number" ? args.timeout_s : undefined,
          description: typeof args.description === "string" ? args.description : undefined,
        },
      };
    });
  return { content: state.content || null, toolCalls, usage: state.usage };
}

export class OpenAIChatProvider implements Provider {
  async chat(
    messages: ChatMessage[],
    tools: unknown[],
    cfg: Config,
    onEvent?: (e: unknown) => void,
    opts?: ChatOpts,
  ): Promise<ModelReply> {
    const url = `${cfg.apiBase.replace(/\/$/, "")}/chat/completions`;
    const body = {
      model: cfg.model, messages, tools,
      tool_choice: opts?.toolChoice ?? "auto",
      stream: true, temperature: 0,
      stream_options: { include_usage: true },
    };
    const headers = authHeader(cfg);
    const maxRetries = opts?.streamMaxRetries ?? 3;
    // State persists across reconnections: partial tool args survive a drop.
    const state = newStreamState();
    let lastErr: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST", headers, body: JSON.stringify(body),
          signal: opts?.signal ?? AbortSignal.timeout(300_000),
        });
        if (!res.ok) {
          const text = await res.text();
          const err = new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
          (err as { status?: number }).status = res.status;
          throw err;
        }
        if (!res.body) throw new Error("empty response body");
        const complete = await feedSSE(res.body, state, attempt > 0, onEvent);
        if (complete || state.sawFinish) return stateToReply(state);
        // Stream closed without [DONE]/finish: a mid-stream drop. Reconnect,
        // keeping the accumulated state; emit a retry event for observability.
        onEvent?.({ type: "retry", reason: "stream_dropped", attempt: attempt + 1, maxRetries });
      } catch (e) {
        lastErr = e;
        const status = (e as { status?: number }).status;
        if (status && status < 500 && status !== 429) break; // non-retryable
        if (attempt >= maxRetries) break;
        onEvent?.({ type: "retry", reason: "error", attempt: attempt + 1, maxRetries });
      }
      if (attempt < maxRetries) await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
    // If we accumulated anything useful, return it rather than throwing away
    // a partial answer (FreeHand: a completed-but-empty reply is still useful).
    if (state.content || state.calls.size) return stateToReply(state);
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}

/** Non-streaming provider, used as a fallback when a relay dislikes SSE. */
export class OpenAIJsonProvider implements Provider {
  async chat(messages: ChatMessage[], tools: unknown[], cfg: Config, _onEvent?: (e: unknown) => void, opts?: ChatOpts): Promise<ModelReply> {
    const url = `${cfg.apiBase.replace(/\/$/, "")}/chat/completions`;
    const res = await fetch(url, {
      method: "POST",
      headers: authHeader(cfg),
      body: JSON.stringify({ model: cfg.model, messages, tools, tool_choice: opts?.toolChoice ?? "auto", temperature: 0 }),
      signal: opts?.signal ?? AbortSignal.timeout(300_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const j = (await res.json()) as Record<string, unknown>;
    const choice = ((j.choices as Array<Record<string, unknown>>) ?? [])[0] ?? {};
    const msg = (choice.message ?? {}) as Record<string, unknown>;
    return {
      content: typeof msg.content === "string" ? msg.content : null,
      toolCalls: toolCallsOf(msg),
      usage: usageOf(j.usage),
    };
  }
}
