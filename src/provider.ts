import { REASONING_EFFORTS, REASONING_OFF, type Config, type ChatMessage, type ContentPart, type ModelReply, type ReasoningChoice, type ReasoningEffort, type ToolArguments, type ToolCall, type Usage } from "./types.js";
import {
  announceRequestDegradation, announceRequestDegradeRetry, assertBoundedRequest, degradePreparedRequest, isRequestTooLargeError,
  prepareBoundedRequest, resolveRequestMediaLimits, type MediaLimits,
} from "./media.js";
export { isRequestTooLargeError } from "./media.js";
import { LoopDetectedError, createReplyLoopGuards, type ReplyLoopGuards } from "./reply-loop-guard.js";
import { sanitizeText, sanitizeUrl } from "./trace.js";

export interface ChatOpts {
  toolChoice?: "auto" | "none";
  signal?: AbortSignal;
  /** Max retries across providers (0..10); overrides wire defaults when set. */
  maxRetries?: number;
  /** Max stream reconnections on a mid-stream drop (default 3). */
  streamMaxRetries?: number;
  /**
   * How long one call may run, in ms, measured from the first attempt's start. When the next wait
   * would take it past this, the last error is thrown instead of retried. Defaults to five minutes.
   */
  retryBudgetMs?: number;
  /** Media limits for this call; absent reads saved settings. */
  mediaLimits?: MediaLimits;
  /**
   * How many trailing messages are per-call context (environment, goal, wrap-up notes) rather than
   * conversation history. Explicit-cache providers put their message breakpoint before these, so a
   * tail that changes on every call does not move the cache prefix.
   */
  cacheTail?: number;
  /**
   * Stable key for automatic-cache endpoints that support routing by cache key (OpenAI's official
   * Chat Completions and Responses APIs). Derived per conversation; other endpoints ignore it.
   */
  cacheKey?: string;
  /** Extra per-call headers (session affinity), never overriding authorization or content-type. */
  headers?: Record<string, string>;
  /**
   * Override the provider's model-level server search for this call. A side question carries this
   * so a provider with `nativeSearch` enabled cannot add a server web-search tool beside its
   * read-only tool list.
   */
  disableNativeSearch?: boolean;
  /**
   * Per-call output budget in tokens. The wire sends the smaller of this and the provider's
   * configured limit, clamped to a known context window. A non-positive or fractional value is
   * ignored, and an absent value keeps the existing request body unchanged.
   */
  maxOutput?: number;
  /**
   * Called once per successful HTTP response, after its headers arrive and before its body is
   * read. A failed HTTP response never calls it.
   */
  onResponse?: () => void;
  /** Observe events without opting a normally buffered call into streaming. */
  observeOnly?: boolean;
}

/**
 * Effective output limit for one request: the smaller of the provider's configured limit and the
 * caller's per-call budget, capped by a known context window. Invalid request values are ignored;
 * when the caller gave none the configured value is returned untouched so existing requests keep
 * their exact shape.
 */
export function resolveOutputLimit(
  configured: number | undefined,
  requested: number | undefined,
  contextWindow?: number,
): number | undefined {
  if (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested <= 0) {
    return configured;
  }
  const providerCap = typeof configured === "number" && Number.isSafeInteger(configured) && configured > 0
    ? configured
    : undefined;
  let limit = providerCap !== undefined ? Math.min(providerCap, requested) : requested;
  if (typeof contextWindow === "number" && Number.isSafeInteger(contextWindow) && contextWindow > 0) {
    limit = Math.min(limit, contextWindow);
  }
  return limit;
}

/**
 * Hosts explicitly opted in to receive `prompt_cache_key`, comma-separated. Each entry is an
 * exact hostname or a `*.domain` wildcard covering its subdomains; an unset or malformed value
 * opts nothing in, so the default request body stays unchanged for relays that reject the field.
 */
export const PROMPT_CACHE_KEY_HOSTS_ENV = "NEXON_PROMPT_CACHE_KEY_HOSTS";

const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function validHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  return host.split(".").every((label) => HOSTNAME_LABEL.test(label));
}

/**
 * The validated host opt-ins from the environment. Malformed entries are ignored rather than
 * guessed, so a typo cannot widen the opt-in to a host the person did not name.
 */
export function promptCacheKeyHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[PROMPT_CACHE_KEY_HOSTS_ENV];
  if (typeof raw !== "string" || raw.trim() === "") return [];
  const hosts: string[] = [];
  for (const part of raw.split(",")) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    const wildcard = entry.startsWith("*.");
    const host = wildcard ? entry.slice(2) : entry;
    if (!validHostname(host)) continue;
    // A bare TLD wildcard would opt in far more than a domain the person named.
    if (wildcard && !host.includes(".")) continue;
    if (!hosts.includes(entry)) hosts.push(entry);
  }
  return hosts;
}

/**
 * Whether an endpoint is entitled to receive `prompt_cache_key`. The official OpenAI API is
 * always included; OpenAI-compatible relays may reject unknown request members, so they only get
 * the key when the person names their host in `NEXON_PROMPT_CACHE_KEY_HOSTS`.
 */
export function supportsPromptCacheKey(
  baseUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    const host = url.hostname.toLowerCase();
    if (url.protocol === "https:" && host === "api.openai.com") return true;
    return promptCacheKeyHosts(env).some((entry) =>
      entry.startsWith("*.")
        ? host.length > entry.length - 1 && host.endsWith(entry.slice(1))
        : host === entry);
  } catch {
    return false;
  }
}

/** Upper bound on configurable per-call model retries. */
export const MAX_MODEL_RETRIES = 999;

function requestFieldPattern(field: string): string {
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").toLowerCase();
  return `(?<![\\w-])${escaped}(?![\\w-])`;
}

/**
 * Whether an HTTP refusal names a request field (e.g. an endpoint refusing `prompt_cache_key`).
 * The caller still decides whether the request actually carried the field before retrying.
 */
export function refusesRequestField(status: number, bodyText: string, field: string): boolean {
  return (status === 400 || status === 422) && new RegExp(requestFieldPattern(field), "i").test(bodyText.slice(0, 8192));
}

/**
 * Whether an endpoint refused a field because it explicitly does not recognize/support that
 * parameter itself (whitelist phrases), rather than an invalid value, placement or budget error.
 * Non-matching errors retry once for the current request without disabling caching permanently.
 */
export function refusesUnknownField(status: number, bodyText: string, field: string): boolean {
  if (!refusesRequestField(status, bodyText, field)) return false;
  const name = requestFieldPattern(field);
  const f = `(?:[a-z0-9_.\\[\\]]*\\.)?${name}["'\`]?`;
  const text = bodyText.slice(0, 8192).toLowerCase();
  const patterns = [
    new RegExp(`unrecognized\\s+request\\s+argument[^:]*:\\s*${f}`),
    new RegExp(`${f}\\s*(?:is|are)\\s+not\\s+supported\\s+(?:by|in|on)\\s+(?:this|the)\\s+(?:endpoint|model|api|provider|server)`),
    new RegExp(`unknown\\s+(?:field|parameter|argument)\\s*[:'"\` ]+${f}`),
    new RegExp(`(?:unrecognized|unknown)\\s+(?:field|parameter|argument)\\s+${f}`),
    new RegExp(`${f}\\s*:?\\s*extra\\s+inputs?\\s+are\\s+not\\s+permitted`),
    new RegExp(`extra\\s+inputs?\\s+are\\s+not\\s+permitted[^\\n]{0,60}${f}`),
    new RegExp(`${f}\\s*:?\\s*extra\\s+fields?\\s+(?:not\\s+permitted|forbidden)`),
    new RegExp(`additional\\s+propert(?:y|ies)\\s+['"\`]?${name}['"\`]?\\s+(?:not\\s+allowed|is\\s+not\\s+allowed)`),
  ];
  return patterns.some((pattern) => pattern.test(text));
}

/** Resolves the retry count for one call, preferring explicit `maxRetries` over legacy `streamMaxRetries`. */
export function resolveMaxRetries(opts: ChatOpts | undefined, fallback: number): number {
  const raw = opts?.maxRetries ?? opts?.streamMaxRetries;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
    return Math.min(MAX_MODEL_RETRIES, raw);
  }
  return fallback;
}

function backoffBaseMs(attempt: number, schedule: readonly number[]): number {
  return attempt < schedule.length
    ? schedule[attempt]
    : Math.min(10_000, (schedule[schedule.length - 1] ?? 3_000) + (attempt - schedule.length + 1) * 2_000);
}

/** Computes retry wait for attempt `attempt`, respecting `Retry-After` headers. */
export function backoffDelayMs(
  attempt: number,
  err: unknown,
  schedule: readonly number[] = [1_000, 3_000],
): number {
  const base = backoffBaseMs(attempt, schedule);
  return Math.max(base, retryAfterOf(err) ?? 0);
}

/** How long one call may spend retrying by default: a person waiting on it should not wait forever. */
export const DEFAULT_RETRY_BUDGET_MS = 300_000;
/** Per-chunk idle timeout on streaming OpenAI Chat calls; keeps long outputs alive while catching stalled sockets. */
const CHAT_IDLE_TIMEOUT_MS = 180_000;
/** Cap outgoing historical images on OpenAI wire formats so immortal sessions do not re-upload megabytes of old screenshots. */
const MAX_WIRE_IMAGES = 12;
/** The longest `Retry-After` this harness will honour; a longer one is treated as this. */
export const RETRY_AFTER_MAX_MS = 60_000;
/** A timer that fires this much later than asked means the machine slept; the retry window starts fresh. */
export const SLEEP_OVERSHOOT_THRESHOLD_MS = 5_000;

function linkIdleAbort(signal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  touch: () => void;
  cancel: () => void;
} {
  const ctl = new AbortController();
  const forward = () => ctl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ctl.abort(signal.reason);
    else signal.addEventListener("abort", forward, { once: true });
  }
  const reason = Object.assign(new Error(`request timed out after ${Math.round(timeoutMs / 1000)}s without data`), { idle: true });
  let timer = setTimeout(() => ctl.abort(reason), timeoutMs);
  return {
    signal: ctl.signal,
    touch: () => {
      clearTimeout(timer);
      timer = setTimeout(() => ctl.abort(reason), timeoutMs);
    },
    cancel: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forward);
    },
  };
}

type HeaderSource = { get(name: string): string | null };

function headerValue(headers: HeaderSource | undefined, name: string): string | undefined {
  const raw = headers?.get(name);
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  return text === "" ? undefined : text;
}

/**
 * The wait a response asks for, from its `Retry-After` header. Both forms are accepted: a number of
 * seconds, or an HTTP date. Anything else is no instruction at all and yields `undefined`, and the
 * value is capped so a hostile or mistaken header cannot park a call for hours.
 */
export function parseRetryAfter(headers: HeaderSource, now = Date.now()): number | undefined {
  const text = headerValue(headers, "retry-after");
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(RETRY_AFTER_MAX_MS, Math.round(seconds * 1000));
  }
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return undefined;
  const ms = at - now;
  return ms <= 0 ? 0 : Math.min(RETRY_AFTER_MAX_MS, ms);
}

/** Where a retry wait came from; carried on `retry` events so a caller can say why it is waiting. */
export type RetryWaitSource =
  | "retry-after-ms"
  | "retry-after"
  | "body-hint"
  | "rate-limit-reset"
  | "offline"
  | "backoff";

export type ServerWaitSource = Exclude<RetryWaitSource, "offline" | "backoff">;

const SERVER_WAIT_SOURCES = new Set<string>([
  "retry-after-ms",
  "retry-after",
  "body-hint",
  "rate-limit-reset",
]);

/** What the response headers and body asked for: a veto, a wait and its source, or nothing. */
export interface RetryHint {
  vetoed: boolean;
  waitMs?: number;
  waitSource?: ServerWaitSource;
}

function parseRetryAfterMsHeader(headers: HeaderSource | undefined): number | undefined {
  const text = headerValue(headers, "retry-after-ms");
  if (!text || !/^\d+(?:\.\d+)?$/.test(text)) return undefined;
  const ms = Number(text);
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  return Math.min(RETRY_AFTER_MAX_MS, Math.round(ms));
}

const DURATION_TOKEN_RE = /(\d+(?:\.\d+)?)(ms|s|m|h)/gi;

function parseDurationMs(text: string): number | undefined {
  const re = new RegExp(DURATION_TOKEN_RE.source, DURATION_TOKEN_RE.flags);
  let total = 0;
  let consumed = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index !== consumed) return undefined;
    consumed = re.lastIndex;
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value < 0) return undefined;
    const unit = match[2].toLowerCase();
    total += value * (unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000);
  }
  return consumed === text.length && consumed > 0 ? total : undefined;
}

function parseResetValue(text: string, now: number): number | undefined {
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) return undefined;
    // Bare numbers are ambiguous: epoch milliseconds and epoch seconds are timestamps, while a
    // small number is a relative number of seconds (the common delta-seconds form).
    if (value >= 1e12) return Math.min(RETRY_AFTER_MAX_MS, Math.max(0, Math.round(value - now)));
    if (value >= 1e9) return Math.min(RETRY_AFTER_MAX_MS, Math.max(0, Math.round(value * 1000 - now)));
    return Math.min(RETRY_AFTER_MAX_MS, Math.round(value * 1000));
  }
  const duration = parseDurationMs(text);
  if (duration !== undefined) return Math.min(RETRY_AFTER_MAX_MS, Math.round(duration));
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return undefined;
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(0, Math.round(at - now)));
}

const RATE_LIMIT_RESET_HEADERS = [
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens",
  "x-ratelimit-reset",
  "x-rate-limit-reset",
  "anthropic-ratelimit-requests-reset",
  "anthropic-ratelimit-tokens-reset",
  "anthropic-ratelimit-input-tokens-reset",
  "anthropic-ratelimit-output-tokens-reset",
] as const;

const BODY_HINT_RE = /\b(?:try\s+again|retry|wait|back\s*off)\b[^.\n]{0,40}?\b(?:in\s+|after\s+|for\s+)?(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|minutes?|mins?|hours?|hrs?|s|m|h)\b/i;

function bodyHintUnitMs(unit: string): number | undefined {
  const lower = unit.toLowerCase();
  if (lower.startsWith("ms") || lower.startsWith("millisecond")) return 1;
  if (lower.startsWith("s")) return 1_000;
  if (lower.startsWith("m")) return 60_000;
  if (lower.startsWith("h")) return 3_600_000;
  return undefined;
}

/** A natural-language wait in an error body ("try again in 20 seconds", "retry after 5s"). */
export function parseBodyRetryHint(body: string): number | undefined {
  if (!body) return undefined;
  const match = BODY_HINT_RE.exec(body);
  if (!match) return undefined;
  const value = Number(match[1]);
  const unitMs = bodyHintUnitMs(match[2]);
  if (!Number.isFinite(value) || value < 0 || unitMs === undefined) return undefined;
  return Math.min(RETRY_AFTER_MAX_MS, Math.round(value * unitMs));
}

function looksRateLimited(status: number | undefined, text: string): boolean {
  if (status === 429) return true;
  return /rate[ _-]?limit|too many requests|quota exceeded|resource[ _-]?exhausted|requests per min|tokens per min/i.test(text);
}

/**
 * Single priority table for a server-specified retry wait: a millisecond header, then
 * `Retry-After` (seconds or HTTP date), then a natural-language hint in the body, and only for a
 * rate-limited error the rate-limit reset headers. A `x-should-retry: false` header vetoes the
 * retry before any wait is considered. Every value is capped by `RETRY_AFTER_MAX_MS`.
 */
export function parseRetryHint(
  headers: HeaderSource | undefined,
  body: string,
  opts: { status?: number; now?: number } = {},
): RetryHint {
  const now = opts.now ?? Date.now();
  const deny = headerValue(headers, "x-should-retry");
  if (deny !== undefined && /^(?:false|0|no|off)$/i.test(deny)) return { vetoed: true };

  if (headers) {
    const ms = parseRetryAfterMsHeader(headers);
    if (ms !== undefined) return { vetoed: false, waitMs: ms, waitSource: "retry-after-ms" };

    const after = parseRetryAfter(headers, now);
    if (after !== undefined) return { vetoed: false, waitMs: after, waitSource: "retry-after" };
  }

  const hint = parseBodyRetryHint(body);
  if (hint !== undefined) return { vetoed: false, waitMs: hint, waitSource: "body-hint" };

  if (headers && looksRateLimited(opts.status, body)) {
    let earliest: number | undefined;
    for (const name of RATE_LIMIT_RESET_HEADERS) {
      const value = headerValue(headers, name);
      if (value === undefined) continue;
      const ms = parseResetValue(value, now);
      if (ms === undefined) continue;
      earliest = earliest === undefined ? ms : Math.min(earliest, ms);
    }
    if (earliest !== undefined) return { vetoed: false, waitMs: earliest, waitSource: "rate-limit-reset" };
  }
  return { vetoed: false };
}

/** The wait an error carries, when the response it came from asked for one. */
export function retryAfterOf(err: unknown): number | undefined {
  const ms = (err as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/** Keep the server's retry instruction on the error about to be thrown, without changing its shape. */
export function withRetryHint<T extends Error>(err: T, res: Response, body: string): T {
  const ownStatus = (err as { status?: unknown }).status;
  const status = typeof ownStatus === "number" ? ownStatus : res.status;
  const hint = parseRetryHint(res.headers, body, { status });
  if (hint.vetoed) (err as { retryVetoed?: boolean }).retryVetoed = true;
  if (hint.waitMs !== undefined) {
    (err as { retryAfterMs?: number }).retryAfterMs = hint.waitMs;
    if (hint.waitSource) (err as { retryWaitSource?: RetryWaitSource }).retryWaitSource = hint.waitSource;
  }
  return err;
}

/** Whether an error is a transport failure with no HTTP response, i.e. the network is unavailable. */
export function isOfflineError(err: unknown): boolean {
  const status = err && typeof err === "object" ? (err as { status?: unknown }).status : undefined;
  if (typeof status === "number") return false;
  if (err instanceof Error && err.name === "AbortError") return false;
  if ((err as { idle?: unknown } | null)?.idle === true) return false;
  const text = providerErrorText(err);
  return /fetch failed|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|network (?:is )?unreachable|network error|internet connection|offline|socket hang up|premature close|stream interrupted/i.test(text);
}

/** What one retry should wait for and where that wait came from. */
export interface RetryPlan {
  delayMs: number;
  waitSource: RetryWaitSource;
  offline: boolean;
  vetoed: boolean;
}

/**
 * The single retry decision shared by every adapter: honour a server wait when one was attached to
 * the error (or announced in an error body), otherwise use the fixed backoff. Offline errors are
 * marked so their wait can be kept outside the retry budget.
 */
export function planRetryWait(
  attempt: number,
  err: unknown,
  schedule: readonly number[] = [1_000, 3_000],
  now = Date.now(),
): RetryPlan {
  const base = backoffBaseMs(attempt, schedule);
  const offline = isOfflineError(err);
  const rec = (err && typeof err === "object" ? err : {}) as {
    retryVetoed?: unknown;
    retryWaitSource?: unknown;
  };
  if (rec.retryVetoed === true) {
    return { delayMs: base, waitSource: offline ? "offline" : "backoff", offline, vetoed: true };
  }

  let waitMs = retryAfterOf(err);
  let waitSource: ServerWaitSource | undefined = typeof rec.retryWaitSource === "string"
    && SERVER_WAIT_SOURCES.has(rec.retryWaitSource)
    ? rec.retryWaitSource as ServerWaitSource
    : undefined;

  if (waitMs === undefined) {
    const status = err && typeof err === "object" ? (err as { status?: unknown }).status : undefined;
    const hint = parseRetryHint(undefined, providerErrorText(err), {
      status: typeof status === "number" ? status : undefined,
      now,
    });
    if (hint.vetoed) return { delayMs: base, waitSource: offline ? "offline" : "backoff", offline, vetoed: true };
    if (hint.waitMs !== undefined) {
      waitMs = hint.waitMs;
      waitSource = hint.waitSource;
    }
  }

  if (waitMs !== undefined) {
    return {
      delayMs: Math.min(RETRY_AFTER_MAX_MS, Math.max(0, Math.round(waitMs))),
      waitSource: waitSource ?? "retry-after",
      offline,
      vetoed: false,
    };
  }
  return { delayMs: base, waitSource: offline ? "offline" : "backoff", offline, vetoed: false };
}

/** Retry budget bookkeeping: wall clock elapsed, excluding offline waits, reset after a sleep. */
export interface RetryWindow {
  startedAt: number;
  offlineMs: number;
}

export function createRetryWindow(now = Date.now()): RetryWindow {
  return { startedAt: now, offlineMs: 0 };
}

export function retryWindowElapsedMs(window: RetryWindow, now = Date.now()): number {
  return Math.max(0, now - window.startedAt - window.offlineMs);
}

/** Whether the retry budget has no room for a wait; an offline wait uses its own window, not the budget. */
export function retryBudgetExceeded(
  window: RetryWindow,
  delayMs: number,
  offline: boolean,
  budgetMs: number,
  now = Date.now(),
): boolean {
  if (offline) return false;
  return retryWindowElapsedMs(window, now) + delayMs > budgetMs;
}

export interface RetryWaitOutcome {
  waitedMs: number;
  /** The timer fired far later than requested: the machine slept, so the clock jumped. */
  slept: boolean;
}

export interface RetryTimerOptions {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  sleepThresholdMs?: number;
}

/**
 * Wait before the next attempt, reporting how long the wait really took and whether the timer
 * overshot by more than the sleep threshold. The clock and timers are injectable for tests.
 */
export function waitForRetry(
  ms: number,
  signal: AbortSignal | undefined,
  opts: RetryTimerOptions = {},
): Promise<RetryWaitOutcome> {
  if (signal?.aborted) return Promise.resolve({ waitedMs: 0, slept: false });
  const now = opts.now ?? (() => Date.now());
  const setTimer = opts.setTimer ?? ((fn: () => void, delay: number) => setTimeout(fn, delay));
  const clearTimer = opts.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const threshold = opts.sleepThresholdMs ?? SLEEP_OVERSHOOT_THRESHOLD_MS;
  const startedAt = now();
  return new Promise((resolve) => {
    let settled = false;
    let timer: unknown;
    const finish = (slept: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      signal?.removeEventListener("abort", onAbort);
      const elapsed = Math.max(0, now() - startedAt);
      resolve({ waitedMs: elapsed, slept });
    };
    const onAbort = (): void => finish(false);
    timer = setTimer(() => {
      const overshoot = now() - startedAt - ms;
      finish(overshoot > threshold);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Record a completed wait in the retry window: sleep resets it, offline time stays outside it. */
export function recordRetryWait(
  window: RetryWindow,
  outcome: RetryWaitOutcome,
  offline: boolean,
  now = Date.now(),
): void {
  if (outcome.slept) {
    window.startedAt = now;
    window.offlineMs = 0;
    return;
  }
  if (offline) window.offlineMs += outcome.waitedMs;
}

/** A provider that speaks OpenAI Chat Completions. */
export interface Provider {
  chat(messages: ChatMessage[], tools: unknown[], cfg: Config, onEvent?: (e: unknown) => void, opts?: ChatOpts): Promise<ModelReply>;
  /**
   * True when this provider runs web search on its own side for the model in use. The built-in
   * `websearch` is then not offered: the model already has a search, and its own sees the results.
   */
  readonly searchesItself?: boolean;
  /**
   * How a repeated prompt prefix is cached: `"explicit"` needs a `cache_control` breakpoint on
   * a content block; `"automatic"` reuses the matching prefix by itself. Absent means unknown.
   */
  readonly promptCache?: "explicit" | "automatic";
}

function credentialOf(cfg: Config, explicitKey?: string | null): string | undefined {
  // An explicit key (from a provider profile) wins; `null` means the profile has
  // no usable key, so no credential header is sent and no environment variable
  // is consulted behind the caller's back. `undefined` keeps the legacy
  // `apiKeyEnv` behaviour.
  return explicitKey !== undefined
    ? explicitKey ?? undefined
    : cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined;
}

function authHeader(cfg: Config, explicitKey?: string | null): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const key = credentialOf(cfg, explicitKey);
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

/** Upstream bodies can echo the request headers; the key never leaves this function. */
function redactKey(text: string, key: string | undefined): string {
  return sanitizeText(key ? text.split(key).join("[redacted]") : text);
}

/**
 * Headers a caller supplies on top of the wire's own, minus the two the transport owns: the body
 * type and the authorization header are built from the key, so an extra header may not replace
 * them (that would let a stored profile change how its credential is sent).
 */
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

/** Options that let a resolved provider profile override config-derived values. */
export interface OpenAIProviderOptions {
  /** Explicit key; `null` means "configured without a key", `undefined` reads `cfg.apiKeyEnv`. */
  apiKey?: string | null;
  /** Base URL from the resolved profile, else `cfg.apiBase`. */
  baseUrl?: string;
  /** Model from the resolved profile, else `cfg.model`. */
  model?: string;
  /** Output limit from the resolved model entry; absent keeps the request body unchanged. */
  maxOutput?: number;
  /**
   * Headers a signed-in provider needs (Copilot's client identity). `authorization` and
   * `content-type` are ignored here: the transport sets both from the credential it was given.
   */
  extraHeaders?: Record<string, string>;
  /** For Chat Completions: auto (official OpenAI + opt-in hosts only), on (always send), off (never send). */
  promptCacheKey?: "auto" | "on" | "off";
}

function requestBase(cfg: Config, override?: string): string {
  return (override ?? cfg.apiBase).replace(/\/$/, "");
}

function requestModel(cfg: Config, override?: string): string {
  return override && override !== "" ? override : cfg.model;
}

export type { ReasoningEffort } from "./types.js";

/** Whether a value is one of the effort levels; anything else is ignored, never guessed. */
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value);
}

/**
 * Read the optional reasoning-effort setting.
 *
 * It is an opt-in extension: when absent the request body carries no
 * `reasoning_effort` / `thinking` field at all. Unknown values are ignored
 * rather than guessed, so a typo cannot silently change the request.
 *
 * `off` is honoured unless the model was said to refuse it; for such a model the request goes
 * without a reasoning field, which is that model's own default and not a request to stop.
 */
export function resolveReasoning(cfg: Config): ReasoningChoice | undefined {
  const raw = cfg.reasoningEffort;
  // Off is on by default: only an entry that says the model refuses it (`reasoningOff: false`)
  // leaves the request untouched when "off" is chosen.
  if (raw === REASONING_OFF) return cfg.reasoningOff === false ? undefined : REASONING_OFF;
  if (!isReasoningEffort(raw)) return undefined;
  // A model said to have certain levels is not asked for another: the request goes without one,
  // instead of being refused for a level the model does not have. An empty list means the model
  // has no levels at all, so nothing is sent.
  const has = cfg.reasoningEfforts;
  if (Array.isArray(has) && !has.includes(raw)) return undefined;
  return raw;
}

/** The word a wire uses for a choice: the OpenAI formats name the absence of reasoning `none`. */
export function wireReasoningEffort(choice: ReasoningChoice): string {
  return choice === REASONING_OFF ? "none" : choice;
}

/** Only add the field when the caller opted in; keep the default body unchanged. */
function reasoningField(cfg: Config): Record<string, unknown> {
  const effort = resolveReasoning(cfg);
  return effort ? { reasoning_effort: wireReasoningEffort(effort) } : {};
}

/** Chat Completions calls the output limit `max_tokens`; add it only when one was set. */
function maxTokensField(maxOutput: number | undefined): Record<string, unknown> {
  return maxOutput !== undefined ? { max_tokens: maxOutput } : {};
}

function usageOf(raw: unknown): Usage {
  const u = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const prompt = u.prompt_tokens ?? u.input_tokens ?? 0;
  const completion = u.completion_tokens ?? u.output_tokens ?? 0;
  const details = (u.prompt_tokens_details ?? {}) as Record<string, unknown>;
  // `prompt_tokens` is the whole request on this wire, cache reads inside it. Where the cached
  // part is reported differs: OpenAI and OpenRouter use `prompt_tokens_details.cached_tokens`,
  // DeepSeek `prompt_cache_hit_tokens`, and Kimi a top-level `cached_tokens`.
  const cached = details.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens ?? u.cached_prompt_tokens ?? 0;
  // The thought is reported apart on some wires; when it is, the answer's size is exact.
  const completionDetails = (u.completion_tokens_details ?? u.output_tokens_details ?? {}) as Record<string, unknown>;
  const reasoning = completionDetails.reasoning_tokens ?? u.reasoning_tokens;
  return {
    promptTokens: Number(prompt) || 0,
    completionTokens: Number(completion) || 0,
    cachedPromptTokens: Number(cached) || 0,
    ...(typeof reasoning === "number" && Number.isFinite(reasoning) && reasoning >= 0 ? { reasoningTokens: reasoning } : {}),
  };
}

/**
 * Normalise one tool call's arguments without losing any of them: `bash` reads
 * `command` / `timeout_s` / `description`, an MCP tool reads its own schema.
 * A string that is not JSON yields `{}`, which bash reports as a missing
 * command rather than running anything.
 *
 * Exported because the Anthropic adapter has to preserve arguments the same way.
 */
export function toolArguments(raw: unknown): ToolArguments {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  // Copy: tools receive this object, and the provider payload must stay untouched.
  return { ...(parsed as Record<string, unknown>) } as ToolArguments;
}

function toolCallsOf(msg: Record<string, unknown>): ToolCall[] {
  const raw = msg.tool_calls;
  if (!Array.isArray(raw)) return [];
  return raw.map((t, i) => {
    const tc = (t && typeof t === "object" ? t : {}) as Record<string, unknown>;
    const fn = (tc.function ?? {}) as Record<string, unknown>;
    return {
      id: String(tc.id ?? `call_${i}`),
      name: String(fn.name ?? "bash"),
      arguments: toolArguments(fn.arguments),
    };
  });
}

/**
 * Accumulated stream state, kept ACROSS reconnections so partial tool-call
 * arguments survive a mid-stream drop instead of being re-sent from scratch.
 */
export interface StreamState {
  content: string;
  /** What the model thought before it answered, when it sends that; only used to drop a replayed tail. */
  reasoning: string;
  calls: Map<number, { id: string; name: string; args: string }>;
  usage: Usage;
  sawDone: boolean;
  sawFinish: boolean;
  /** Why the provider says the reply stopped (`length`, `stop`, …); empty when it said nothing. */
  finishReason: string;
}

export function newStreamState(): StreamState {
  return {
    content: "",
    reasoning: "",
    calls: new Map(),
    usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
    sawDone: false,
    sawFinish: false,
    finishReason: "",
  };
}

/** Detect a context-window overflow from a provider error. */
export function isOverflow(err: unknown): boolean {
  const text = providerErrorText(err);
  return /context (length|window)|prompt is too long|input token count.*exceeds|maximum context|token limit/i.test(text);
}

/**
 * Detect a provider refusing the shape of the conversation itself: a tool call with no result, a
 * result with no call, messages out of order. Each provider words it differently; these are the
 * phrases they share, in the words each of them uses.
 *
 * A message named by position (`messages[3]`) is not enough on its own: providers also name a
 * message that way when its content is merely too long, and putting the conversation back would
 * not help with that. So a position counts only together with a word about shape.
 */
export function isMalformedConversation(err: unknown): boolean {
  const text = providerErrorText(err);
  if (/tool_call_id|tool_use ids|tool_use_id|tool call(?:s)? (?:id|output|result)|roles must alternate|response to a preceeding|function (?:call|response) parts|invalid (?:request|messages)|message (?:order|sequence)|must be (?:followed|preceded)|expected (?:a )?(?:tool|function)/i.test(text)) {
    return true;
  }
  return /messages\[\d+\]/i.test(text) && /role|tool|order|required|missing|expected|invalid/i.test(text) && !/too long|maximum length|exceeds/i.test(text);
}

/** Stable failure classes a caller can route on without parsing provider text. */
export type ProviderFailureCode =
  | "provider-overflow"
  | "provider-malformed"
  | "provider-auth"
  | "provider-rate-limit"
  | "provider-timeout"
  | "provider-aborted"
  | "provider-refused"
  | "provider-network"
  | "provider-failed";

/** Classifies one model-call error into a stable code for events, retry and the page. */
export function providerFailureCode(err: unknown): ProviderFailureCode {
  const record = err && typeof err === "object" ? err as Record<string, unknown> : {};
  const status = typeof record.status === "number" ? record.status : undefined;
  if (status === 401 || status === 403) return "provider-auth";
  if (status === 429) return "provider-rate-limit";
  if (status !== undefined && status >= 400 && status < 500) return "provider-refused";
  if (record.aborted === true || /aborted|stopped/i.test(providerErrorText(err))) return "provider-aborted";
  if (record.idle === true || /timed out|timeout/i.test(providerErrorText(err))) return "provider-timeout";
  if (isOverflow(err)) return "provider-overflow";
  if (isMalformedConversation(err)) return "provider-malformed";
  if (/fetch|network|ECONN|socket|connection/i.test(providerErrorText(err))) return "provider-network";
  return "provider-failed";
}

/** What a provider said about a failure, wherever in the error it put it. Exported for tests. */
export function providerErrorText(err: unknown): string {
  const body = err && typeof err === "object" && "body" in err ? String((err as { body: unknown }).body ?? "") : "";
  const message = err instanceof Error ? err.message : String(err ?? "");
  return `${body} ${message}`;
}

/**
 * Feed one SSE connection into a shared StreamState. If the stream ends
 * without [DONE], returns false (= incomplete, caller should reconnect).
 * Duplicate delta fragments (relay replay on reconnect) are deduped.
 */
const CHAT_SHAPE_ERROR_TYPES = new Set([
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "context_length_exceeded",
  "request_too_large",
]);

function isOutputEvent(event: unknown): boolean {
  const type = (event as { type?: unknown } | null)?.type;
  return type === "delta" || type === "tool_delta";
}

function feedSSE(
  res: ReadableStream<Uint8Array>,
  state: StreamState,
  isReconnect: boolean,
  key: string | undefined,
  onEvent: ((e: unknown) => void) | undefined,
  onChunk: (() => void) | undefined,
  guards: ReplyLoopGuards,
): Promise<boolean> {
  const reader = res.getReader();
  const decoder = new TextDecoder();
  const check = (verdict: { loop: boolean; sample: string[] }): void => {
    if (!verdict.loop) return;
    onEvent?.({ type: "loop_detected", sample: verdict.sample });
    throw new LoopDetectedError(verdict.sample);
  };
  let buf = "";
  // Per-reconnect prefix cursors: skip only an exact replayed prefix from the start of the stream
  // instead of checking `.endsWith(...)`, which dropped fresh repeated tokens like "\n" or "}".
  const replayContent = isReconnect ? state.content : "";
  let replayContentPos = 0;
  let replayContentDone = replayContent.length === 0;
  const replayReasoning = isReconnect ? state.reasoning : "";
  let replayReasoningPos = 0;
  let replayReasoningDone = replayReasoning.length === 0;
  const replayCalls = new Map<number, { text: string; pos: number; done: boolean }>();
  if (isReconnect) {
    for (const [idx, call] of state.calls) {
      replayCalls.set(idx, { text: call.args, pos: 0, done: call.args.length === 0 });
    }
  }
  // How much of `frag` the replay remainder at `pos` already holds. A matching whole fragment is
  // skipped outright; when a replayed fragment crosses the old boundary, its overlapping prefix is
  // cut and only the new tail is appended; no overlap appends the fragment whole.
  const replayedPrefix = (text: string, pos: number, frag: string): number => {
    if (text.startsWith(frag, pos)) return frag.length;
    const remaining = Math.max(0, text.length - pos);
    for (let k = Math.min(frag.length - 1, remaining); k >= 1; k -= 1) {
      if (text.startsWith(frag.slice(0, k), pos)) return k;
    }
    return 0;
  };

  const handle = (line: string) => {
    const payload = line.trim();
    if (!payload) return;
    if (payload === "[DONE]") { state.sawDone = true; return; }
    let chunk: Record<string, unknown>;
    try { chunk = JSON.parse(payload); } catch { return; }
    if (chunk.error) {
      const rec = typeof chunk.error === "object" && chunk.error !== null
        ? (chunk.error as Record<string, unknown>)
        : undefined;
      const msg = typeof chunk.error === "string"
        ? chunk.error
        : typeof rec?.message === "string"
          ? rec.message
          : JSON.stringify(chunk.error);
      const err = new Error(`Chat Completions stream error: ${redactKey(msg, key)}`);
      const kind = typeof rec?.code === "string" ? rec.code : typeof rec?.type === "string" ? rec.type : "";
      if (kind && CHAT_SHAPE_ERROR_TYPES.has(kind)) (err as { status?: number }).status = 400;
      throw err;
    }
    if (chunk.usage) state.usage = usageOf(chunk.usage);
    const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    if (choice?.finish_reason) {
      state.sawFinish = true;
      state.finishReason = String(choice.finish_reason);
    }
    const delta = choice?.delta as Record<string, unknown> | undefined;
    if (!delta) return;
    if (typeof delta.content === "string" && delta.content) {
      let text = delta.content;
      if (!replayContentDone) {
        const matched = replayedPrefix(replayContent, replayContentPos, text);
        if (matched === text.length) {
          replayContentPos += matched;
          if (replayContentPos >= replayContent.length) replayContentDone = true;
          text = "";
        } else {
          replayContentDone = true;
          text = text.slice(matched);
        }
      }
      if (text) {
        check(guards.content.push(text));
        state.content += text;
        onEvent?.({ type: "delta", text });
      }
    }
    // What the model thought before it answered. Gateways name it `reasoning_content`, some
    // `reasoning`; it is passed on as it arrives and never becomes part of the reply.
    const thought = delta.reasoning_content ?? delta.reasoning;
    if (typeof thought === "string" && thought) {
      let text = thought;
      if (!replayReasoningDone) {
        const matched = replayedPrefix(replayReasoning, replayReasoningPos, text);
        if (matched === text.length) {
          replayReasoningPos += matched;
          if (replayReasoningPos >= replayReasoning.length) replayReasoningDone = true;
          text = "";
        } else {
          replayReasoningDone = true;
          text = text.slice(matched);
        }
      }
      if (text) {
        check(guards.reasoning.push(text));
        state.reasoning += text;
        onEvent?.({ type: "reasoning_delta", text });
      }
    }
    const tcs = delta.tool_calls as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(tcs)) {
      for (const tc of tcs) {
        const idx = Number(tc.index ?? 0);
        // OpenAI's stream signals no end per tool call: a new `index` closes the previous one.
        if (idx > 0 && state.calls.size > 0 && idx === state.calls.size && state.calls.has(idx - 1)) {
          check(guards.tools.endCall());
        }
        const cur = state.calls.get(idx) ?? { id: "", name: "", args: "" };
        // Ignore empty `id: ""` on follow-up chunks so a real call id is never wiped out.
        if (typeof tc.id === "string" && tc.id) cur.id = tc.id;
        const fn = (tc.function ?? {}) as Record<string, unknown>;
        if (typeof fn.name === "string" && fn.name && !cur.name) cur.name = fn.name;
        if (typeof fn.arguments === "string" && fn.arguments) {
          const frag = fn.arguments;
          let append = frag;
          const replay = replayCalls.get(idx);
          if (replay && !replay.done) {
            const matched = replayedPrefix(replay.text, replay.pos, frag);
            if (matched === frag.length) {
              replay.pos += matched;
              if (replay.pos >= replay.text.length) replay.done = true;
              append = "";
            } else {
              replay.done = true;
              append = frag.slice(matched);
            }
          }
          if (append) {
            check(guards.tools.push(append));
            cur.args += append;
            onEvent?.({ type: "tool_delta", index: idx });
          }
        }
        state.calls.set(idx, cur);
      }
    }
  };

  return (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        onChunk?.();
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
      return state.sawDone;
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }
  })();
}

/**
 * Whether accumulated tool-call arguments can be handed to the agent: empty arguments keep the
 * historical `{}` default, while a non-empty string that is not a JSON object is a truncated or
 * malformed call and must not become an empty-argument execution.
 */
function callArgsUsable(raw: string): boolean {
  if (!raw) return true;
  try {
    const parsed: unknown = JSON.parse(raw);
    return !!parsed && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function hasUsableCall(state: StreamState): boolean {
  for (const call of state.calls.values()) {
    if (callArgsUsable(call.args)) return true;
  }
  return false;
}

function stateToReply(state: StreamState): ModelReply {
  const toolCalls: ToolCall[] = [...state.calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, c]) => callArgsUsable(c.args))
    .map(([, c]) => ({
      id: c.id || `call_${Math.random().toString(36).slice(2)}`,
      name: c.name || "bash",
      arguments: toolArguments(c.args || "{}"),
    }));
  return {
    content: state.content || null,
    toolCalls,
    usage: state.usage,
    // `length` is Chat Completions saying the reply was cut at the output limit, not that it ended.
    ...(state.finishReason === "length" ? { cut: "output-limit" as const } : {}),
  };
}

/**
 * Chat Completions only accepts text in a `role:"tool"` message. A tool result
 * that carries an image is sent as text plus a placeholder, and the images ride
 * in one user message after the whole tool-result group. The transcript itself
 * is never changed: this is a wire-only projection, rebuilt on every request.
 */
/** Whether a message carries text this wire can send. */
function hasWireText(content: ChatMessage["content"]): boolean {
  if (typeof content === "string") return content.trim() !== "";
  if (Array.isArray(content)) {
    return content.some((part) => part.type === "text" && part.text.trim() !== "");
  }
  return false;
}

/**
 * One tool call in the shape Chat Completions expects. The conversation keeps a call as an id, a
 * name and parsed arguments; this wire wants the name and the arguments inside a `function` object,
 * and the arguments as a JSON string. A call sent as it is stored is refused by every endpoint that
 * validates its request.
 */
function wireToolCall(call: ToolCall): Record<string, unknown> {
  const args: unknown = call.arguments;
  return {
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) },
  };
}

function chatWireMessages(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  let pendingImages: ContentPart[] = [];
  const flush = (): void => {
    if (!pendingImages.length) return;
    out.push({
      role: "user",
      content: [
        { type: "text", text: "Images returned by the tool call above:" },
        ...pendingImages,
      ],
    });
    pendingImages = [];
  };
  for (const message of messages) {
    if (message.role !== "tool") {
      flush();
      // `native` holds one provider's own blocks (a server-side search round). Chat Completions
      // knows nothing of them, and a conversation switched to this wire from another provider
      // would carry that provider's blocks into a request it cannot accept: the message goes out
      // as its text and its tool calls, which every wire understands.
      if (message.role === "assistant" && message.native
        && !hasWireText(message.content) && !(message.tool_calls?.length)) {
        // Nothing is left to send once the blocks are gone: an assistant message with no text and
        // no tool calls is refused by strict endpoints, so it is dropped as the other two wires do.
        continue;
      }
      // Strip internal bookkeeping (`line`, `native`, `nativeModel`): only standard message fields
      // reach the wire, so two identical conversations produce byte-identical requests and cache.
      const wire: Record<string, unknown> = { role: message.role, content: message.content };
      if (message.tool_calls?.length) wire.tool_calls = message.tool_calls.map(wireToolCall);
      if (message.tool_call_id !== undefined) wire.tool_call_id = message.tool_call_id;
      out.push(wire);
      continue;
    }
    if (!Array.isArray(message.content)) {
      out.push({ role: "tool", content: message.content, ...(message.tool_call_id !== undefined ? { tool_call_id: message.tool_call_id } : {}) });
      continue;
    }
    const images = message.content.filter((part) => part.type === "image_url");
    if (!images.length) {
      // Text-only parts join back into one string: every relay accepts a string, and a cache
      // breakpoint belongs to the provider that asked for it, never on this wire.
      out.push({
        role: "tool",
        content: message.content.filter((part) => part.type === "text").map((part) => part.text).join(""),
        ...(message.tool_call_id !== undefined ? { tool_call_id: message.tool_call_id } : {}),
      });
      continue;
    }
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    out.push({ role: "tool", content: text ? `${text}\n[image]` : "[image]", ...(message.tool_call_id !== undefined ? { tool_call_id: message.tool_call_id } : {}) });
    pendingImages.push(...images);
  }
  flush();
  return out;
}

export class OpenAIChatProvider implements Provider {
  readonly promptCache = "automatic" as const;
  private readonly options: OpenAIProviderOptions;

  constructor(options: OpenAIProviderOptions = {}) {
    this.options = options;
  }

  async chat(
    messages: ChatMessage[],
    tools: unknown[],
    cfg: Config,
    onEvent?: (e: unknown) => void,
    opts?: ChatOpts,
  ): Promise<ModelReply> {
    const base = requestBase(cfg, this.options.baseUrl);
    const url = `${base}/chat/completions`;
    const limits = resolveRequestMediaLimits(opts);
    const outputLimit = resolveOutputLimit(this.options.maxOutput, opts?.maxOutput, cfg.contextWindow);
    const buildBody = (wireMessages: ChatMessage[]) => ({
      model: requestModel(cfg, this.options.model), messages: chatWireMessages(wireMessages),
      // No tools means no tool fields at all: some endpoints refuse an empty `tools` array.
      ...(tools.length > 0 ? { tools, tool_choice: opts?.toolChoice ?? "auto" } : {}),
      // Official OpenAI routes requests with the same key to the same cached prefix. Compatible
      // relays may refuse unknown fields, so the key is only sent where it is known to work.
      ...(opts?.cacheKey && this.options.promptCacheKey !== "off"
        && (this.options.promptCacheKey === "on" || supportsPromptCacheKey(base)) ? { prompt_cache_key: String(opts.cacheKey).slice(0, 64) } : {}),
      stream: true, temperature: 0,
      stream_options: { include_usage: true },
      ...reasoningField(cfg),
      ...maxTokensField(outputLimit),
    });
    let prepared = prepareBoundedRequest(messages, limits, buildBody);
    assertBoundedRequest(prepared, limits);
    announceRequestDegradation(onEvent, prepared);
    let mediaRetryUsed = false;
    const headers = withExtraHeaders(withExtraHeaders(authHeader(cfg, this.options.apiKey), this.options.extraHeaders), opts?.headers);
    const key = credentialOf(cfg, this.options.apiKey);
    const maxRetries = resolveMaxRetries(opts, 3);
    const budget = opts?.retryBudgetMs ?? DEFAULT_RETRY_BUDGET_MS;
    const retryWindow = createRetryWindow();
    // State persists across reconnections: partial tool args survive a drop. The guards do too,
    // so the byte/time ceilings and the repetition state are not reset by a reconnect.
    const state = newStreamState();
    const guards = createReplyLoopGuards({ enabled: cfg.loopGuard !== false });
    let emitted = false;
    let loopReported = false;
    const report = onEvent
      ? (event: unknown) => {
          if ((event as { type?: unknown } | null)?.type === "loop_detected") {
            if (loopReported) return;
            loopReported = true;
          }
          if (isOutputEvent(event)) emitted = true;
          onEvent(event);
        }
      : undefined;
    let lastErr: unknown;
    let budgetHit = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const linked = linkIdleAbort(opts?.signal, CHAT_IDLE_TIMEOUT_MS);
      let retryReason: "stream_dropped" | "error" | undefined;
      try {
        const res = await fetch(url, {
          method: "POST", headers, body: prepared.serialized,
          signal: linked.signal,
          // A redirect could carry the Authorization header to another host.
          redirect: "manual",
        });
        if (!res.ok) {
          const text = await res.text();
          const hint = res.status >= 300 && res.status < 400
            ? " (redirects are not followed; point apiBase at the final address)" : "";
          const err = new Error(`HTTP ${res.status}${hint} from ${sanitizeUrl(url)}: ${redactKey(text.slice(0, 300), key)}`);
          (err as { status?: number }).status = res.status;
          throw withRetryHint(err, res, text);
        }
        opts?.onResponse?.();
        if (!res.body) throw new Error("empty response body");
        linked.touch();
        const complete = await feedSSE(res.body, state, attempt > 0, key, report, linked.touch, guards);
        if (complete || state.sawFinish) return stateToReply(state);
        // The person stopped the turn: the stream closing is that, not a drop worth reconnecting
        // to. Reconnecting would ask the model again after they said to stop.
        if (opts?.signal?.aborted) throw new Error("the turn was stopped");
        // Stream closed without [DONE]/finish: a mid-stream drop. Reconnect, keeping the
        // accumulated state; the retry event below is emitted with the wait it plans.
        retryReason = "stream_dropped";
      } catch (e) {
        lastErr = e;
        // A loop is a deliberate stop, not a transport error to reconnect or retry here: the
        // agent decides whether the turn may be retried and never sends the event twice.
        if (e instanceof LoopDetectedError) throw e;
        // A stop is not a failure to retry: the backoff below would only make the person wait
        // seconds for a turn they already ended, and the retries cannot succeed.
        if (opts?.signal?.aborted) throw e;
        // A body-over-limit refusal is recovered by dropping history media once and resending at
        // once, without spending the ordinary retry backoff or the retry count.
        if (!mediaRetryUsed && !emitted && isRequestTooLargeError(e)) {
          const next = degradePreparedRequest(prepared, buildBody);
          if (next) {
            mediaRetryUsed = true;
            announceRequestDegradeRetry(onEvent, next.omitted - prepared.omitted, true);
            prepared = next;
            attempt -= 1;
            continue;
          }
        }
        if ((e as { idle?: unknown } | null)?.idle === true) break;
        const status = (e as { status?: number }).status;
        if (status && status < 500 && status !== 429) break; // non-retryable
        // Never resend the entire request from scratch after a thrown error once output streamed.
        if (emitted) break;
        retryReason = "error";
      } finally {
        linked.cancel();
      }
      if (!retryReason || attempt >= maxRetries) break;
      // The person may have stopped the turn while the error was being handled; a wait they
      // asked to end must not keep them waiting for the Retry-After.
      if (opts?.signal?.aborted) throw lastErr instanceof Error ? lastErr : new Error("the turn was stopped");
      const errForPlan = retryReason === "stream_dropped" ? undefined : lastErr;
      const plan = planRetryWait(attempt, errForPlan, [1_500, 3_000, 4_500]);
      if (plan.vetoed) break;
      // The upstream may have named a wait; the call as a whole may not run past its budget.
      // Offline waits are tracked separately and never spend the budget.
      if (retryBudgetExceeded(retryWindow, plan.delayMs, plan.offline, budget)) {
        budgetHit = true;
        break;
      }
      onEvent?.({
        type: "retry",
        reason: retryReason,
        attempt: attempt + 1,
        maxRetries,
        waitMs: plan.delayMs,
        waitSource: plan.waitSource,
      });
      const outcome = await waitForRetry(plan.delayMs, opts?.signal);
      recordRetryWait(retryWindow, outcome, plan.offline);
      if (opts?.signal?.aborted) throw lastErr instanceof Error ? lastErr : new Error("the turn was stopped");
    }
    // The budget is a promise to the person waiting: an attempt that would start past it is not made.
    if (budgetHit) {
      throw lastErr instanceof Error ? lastErr : new Error("the reply did not arrive within the retry budget");
    }
    // If we accumulated anything useful, return it rather than throwing away
    // a partial answer (a completed-but-empty reply is still useful).
    if (state.content || hasUsableCall(state)) return stateToReply(state);
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}

/** Non-streaming provider, used as a fallback when a relay dislikes SSE. */
export class OpenAIJsonProvider implements Provider {
  readonly promptCache = "automatic" as const;
  private readonly options: OpenAIProviderOptions;

  constructor(options: OpenAIProviderOptions = {}) {
    this.options = options;
  }

  async chat(messages: ChatMessage[], tools: unknown[], cfg: Config, onEvent?: (e: unknown) => void, opts?: ChatOpts): Promise<ModelReply> {
    const base = requestBase(cfg, this.options.baseUrl);
    const url = `${base}/chat/completions`;
    const key = credentialOf(cfg, this.options.apiKey);
    const limits = resolveRequestMediaLimits(opts);
    const outputLimit = resolveOutputLimit(this.options.maxOutput, opts?.maxOutput, cfg.contextWindow);
    const buildBody = (wireMessages: ChatMessage[]) => ({
      model: requestModel(cfg, this.options.model),
      messages: chatWireMessages(wireMessages),
      // No tools means no tool fields at all: some endpoints refuse an empty `tools` array.
      ...(tools.length > 0 ? { tools, tool_choice: opts?.toolChoice ?? "auto" } : {}),
      ...(opts?.cacheKey && this.options.promptCacheKey !== "off"
        && (this.options.promptCacheKey === "on" || supportsPromptCacheKey(base)) ? { prompt_cache_key: String(opts.cacheKey).slice(0, 64) } : {}),
      temperature: 0,
      ...reasoningField(cfg),
      ...maxTokensField(outputLimit),
    });
    let prepared = prepareBoundedRequest(messages, limits, buildBody);
    assertBoundedRequest(prepared, limits);
    announceRequestDegradation(onEvent, prepared);
    let mediaRetryUsed = false;
    // A caller's signal (the turn's stop) must not remove the timeout: combine both.
    const requestSignal = opts?.signal
      ? AbortSignal.any([opts.signal, AbortSignal.timeout(300_000)])
      : AbortSignal.timeout(300_000);
    let res: Response;
    for (;;) {
      res = await fetch(url, {
        method: "POST",
        headers: withExtraHeaders(withExtraHeaders(authHeader(cfg, this.options.apiKey), this.options.extraHeaders), opts?.headers),
        body: prepared.serialized,
        signal: requestSignal,
        redirect: "manual",
      });
      if (res.ok) break;
      const text = await res.text();
      const hint = res.status >= 300 && res.status < 400
        ? " (redirects are not followed; point apiBase at the final address)" : "";
      const err = new Error(`HTTP ${res.status}${hint} from ${sanitizeUrl(url)}: ${redactKey(text.slice(0, 300), key)}`);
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
    opts?.onResponse?.();
    let j: Record<string, unknown>;
    try {
      j = (await res.json()) as Record<string, unknown>;
    } catch {
      // A malformed 200 body may echo the key, and a parser message would carry a fragment of it out.
      throw new Error(`Chat Completions returned invalid JSON from ${sanitizeUrl(url)}`);
    }
    const choice = ((j.choices as Array<Record<string, unknown>>) ?? [])[0] ?? {};
    const msg = (choice.message ?? {}) as Record<string, unknown>;
    const thought = msg.reasoning_content ?? msg.reasoning;
    const textContent = typeof msg.content === "string"
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content
          .map((part) => (part && typeof part === "object" && (part as Record<string, unknown>).type === "text"
            ? String((part as Record<string, unknown>).text ?? "")
            : ""))
          .join("") || null
        : null;
    const toolCalls = toolCallsOf(msg);
    // The non-streaming transport carries the whole answer at once: judge all three channels
    // before any event is emitted, so a loop still becomes a LoopDetectedError with no delta.
    const guards = createReplyLoopGuards({ enabled: cfg.loopGuard !== false });
    const check = (verdict: { loop: boolean; sample: string[] }): void => {
      if (!verdict.loop) return;
      onEvent?.({ type: "loop_detected", sample: verdict.sample });
      throw new LoopDetectedError(verdict.sample);
    };
    check(guards.content.push(textContent ?? ""));
    check(guards.reasoning.push(typeof thought === "string" ? thought : ""));
    for (const call of toolCalls) {
      check(guards.tools.push(JSON.stringify(call.arguments ?? {})));
      check(guards.tools.endCall());
    }
    check(guards.content.finish());
    check(guards.reasoning.finish());
    check(guards.tools.finish());
    if (typeof thought === "string" && thought) onEvent?.({ type: "reasoning_delta", text: thought });
    return {
      content: textContent,
      toolCalls,
      usage: usageOf(j.usage),
      ...(choice.finish_reason === "length" ? { cut: "output-limit" as const } : {}),
    };
  }
}

function statusOf(err: unknown): number | undefined {
  const status = err && typeof err === "object" ? (err as { status?: unknown }).status : undefined;
  return typeof status === "number" ? status : undefined;
}

/**
 * A transport failure is worth retrying on another transport; a request-shape
 * error is not (the other provider would reject it identically). Caller aborts
 * are never retried.
 */
function isTransportFailure(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return false;
  const status = statusOf(err);
  if (status !== undefined) return status === 429 || status >= 500;
  const text = err instanceof Error ? err.message : String(err);
  // Only real transport symptoms. A bare `stream` / `socket` / `terminated`
  // matched unrelated text ("invalid stream option", a 4xx body quoting the
  // request) and replayed a request the other provider would reject too.
  return /fetch failed|network|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|stream terminated|premature close|empty response body|timed out/i.test(text);
}

function providerLabel(provider: Provider): string {
  const name = provider.constructor?.name;
  return name && name !== "Object" ? name : "provider";
}

/**
 * Try `primary`, and fall back to `secondary` only on transport failures
 * (network error, interrupted stream, 429/5xx). A 4xx means the request itself
 * is wrong, so it is rethrown untouched instead of being replayed elsewhere.
 */
export class FallbackProvider implements Provider {
  constructor(private readonly primary: Provider, private readonly secondary: Provider) {}

  /** Both transports of a profile share the same caching rule; the primary's answer decides. */
  get promptCache(): "explicit" | "automatic" | undefined {
    return this.primary.promptCache ?? this.secondary.promptCache;
  }

  async chat(
    messages: ChatMessage[],
    tools: unknown[],
    cfg: Config,
    onEvent?: (e: unknown) => void,
    opts?: ChatOpts,
  ): Promise<ModelReply> {
    let emitted = false;
    const report = onEvent
      ? (event: unknown) => {
          if (isOutputEvent(event)) emitted = true;
          onEvent(event);
        }
      : undefined;
    try {
      return await this.primary.chat(messages, tools, cfg, report, opts);
    } catch (err) {
      if (err instanceof LoopDetectedError) throw err;
      if (emitted || !isTransportFailure(err) || opts?.signal?.aborted) throw err;
      onEvent?.({
        type: "fallback",
        reason: sanitizeText(err),
        from: providerLabel(this.primary),
        to: providerLabel(this.secondary),
      });
      // The secondary error is what the caller sees; the primary reason above
      // is already in the fallback event for diagnostics.
      return this.secondary.chat(messages, tools, cfg, onEvent, opts);
    }
  }
}
