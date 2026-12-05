/**
 * Provider call tracing.
 *
 * Entries are recorded for observability only: they must never carry secrets.
 * Both `url` and `error` are sanitized before storage, because base URLs and
 * provider error bodies routinely echo tokens (query strings, `Bearer …`,
 * `sk-…` keys). A trace that leaks a key is worse than no trace at all.
 */

export interface TraceEntry {
  at: number;
  provider: string;
  model: string;
  url: string;
  status: number | null;
  stream: boolean;
  attempts: number;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  /** Sanitized, truncated error summary (never the raw provider body). */
  error?: string;
}

const DEFAULT_LIMIT = 200;
const MAX_ERROR_CHARS = 300;

/** Ring buffer of recent provider calls, newest first. */
export class TraceCollector {
  private entries: TraceEntry[] = [];
  private readonly limit: number;

  constructor(limit = DEFAULT_LIMIT) {
    this.limit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMIT;
  }

  add(entry: TraceEntry): void {
    this.entries.unshift(entry);
    if (this.entries.length > this.limit) this.entries.length = this.limit;
  }

  /** A copy, so callers cannot mutate collector state. */
  list(): TraceEntry[] {
    return this.entries.slice();
  }

  clear(): void {
    this.entries = [];
  }
}

/**
 * Query params whose values are likely credentials and must never be logged.
 *
 * Matched case-insensitively and by substring, not by exact name: providers
 * ship `api_key`, `apikey`, `x-api-key`, `access_token`, `Authorization`,
 * `client_secret`, … and an exact-name list silently lets every variant
 * through. This mirrors the textual fallback below, which already redacts any
 * param name containing one of these tokens. Over-redacting a harmless
 * `keyword` is the acceptable price of never logging a key.
 */
const SENSITIVE_PARAM = /token|key|auth|password|secret|sig/i;

/**
 * Remove credentials from a URL before logging it. Valid URLs lose userinfo and
 * sensitive query params; malformed/relative values fall back to a textual
 * redaction so a token embedded in a path/query still does not leak.
 */
export function sanitizeUrl(raw: string, opts: { keepParams?: boolean } = {}): string {
  try {
    const u = new URL(raw);
    u.username = "";
    u.password = "";
    for (const key of [...u.searchParams.keys()]) {
      if (!SENSITIVE_PARAM.test(key)) continue;
      // Logs and errors drop the parameter outright. A tool card has to show that a
      // credential-shaped parameter was sent at all, so there the name stays and only the value goes.
      if (opts.keepParams) u.searchParams.set(key, "[redacted]");
      else u.searchParams.delete(key);
    }
    const out = u.toString();
    // `URLSearchParams` percent-encodes the brackets; a tool card reads better with them as they are.
    return opts.keepParams ? out.replaceAll("%5Bredacted%5D", "[redacted]") : out;
  } catch {
    return raw
      .replace(/([?&])([^=&#]*(?:token|key|secret|sig|auth|password)[^=&#]*)=[^&#]*/gi, "$1$2=[redacted]")
      .replace(/(\/\/)[^/@\s]+@/g, "$1[redacted]@");
  }
}

/**
 * Redact credential-looking fragments from text and cap its length. Shared by
 * trace entries, model discovery and provider error messages: all of them may
 * surface upstream response bodies, which can contain the request headers.
 */
export function sanitizeText(input: unknown, max = MAX_ERROR_CHARS): string {
  const raw = input instanceof Error ? input.message : typeof input === "string" ? input : String(input);
  const text = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9._-]{4,}/g, "[redacted]")
    .replace(/(x-api-key|api[_-]?key|authorization)(\s*[:=]\s*)(["']?)[^\s"',;]{6,}\3/gi, "$1$2[redacted]")
    .replace(/[\r\n]+/g, " ");
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function statusOf(err: unknown): number | null {
  const status = err && typeof err === "object" ? (err as { status?: unknown }).status : undefined;
  return typeof status === "number" ? status : null;
}

/**
 * Wrap one provider call into a trace entry. The original value/error always
 * propagates unchanged; tracing must not alter provider behavior.
 */
export async function withTrace<T>(
  collector: TraceCollector | undefined,
  meta: { provider: string; model: string; url: string; stream: boolean },
  run: () => Promise<T>,
  finish?: (value: T) => {
    status?: number | null;
    promptTokens?: number;
    completionTokens?: number;
    cachedPromptTokens?: number;
  },
): Promise<T> {
  const started = Date.now();
  const base: Omit<TraceEntry, "durationMs" | "at" | "status" | "promptTokens" | "completionTokens" | "cachedPromptTokens" | "error"> = {
    provider: meta.provider,
    model: meta.model,
    url: sanitizeUrl(meta.url),
    stream: meta.stream,
    attempts: 1,
  };

  try {
    const value = await run();
    const info = finish?.(value) ?? {};
    collector?.add({
      ...base,
      at: started,
      status: info.status ?? null,
      durationMs: Math.max(0, Date.now() - started),
      promptTokens: info.promptTokens ?? 0,
      completionTokens: info.completionTokens ?? 0,
      cachedPromptTokens: info.cachedPromptTokens ?? 0,
    });
    return value;
  } catch (err) {
    collector?.add({
      ...base,
      at: started,
      status: statusOf(err),
      durationMs: Math.max(0, Date.now() - started),
      promptTokens: 0,
      completionTokens: 0,
      cachedPromptTokens: 0,
      error: sanitizeText(err),
    });
    throw err;
  }
}
