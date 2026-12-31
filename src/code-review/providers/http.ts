/**
 * Shared HTTP and parsing helpers for platform adapters.
 *
 * Requests are restricted to each platform's official API origin. Non-2xx responses become
 * CodeReviewError values carrying status and a redacted platform message; tokens, request URLs
 * and secrets are never put in error text. Network failures throw instead of returning empty
 * lists so callers can tell an outage from a repository with no pull requests.
 */
import { CodeReviewError, platformName, type CodeReviewErrorCode } from "../errors.js";
import type { ChangedFileStatus, FetchLike, PlatformId } from "../types.js";

export interface ApiResponse {
  status: number;
  headers: Headers;
  text: string;
}

export interface RequestOptions {
  platform: PlatformId;
  url: string;
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  json?: unknown;
  form?: Record<string, string | number | boolean | undefined>;
  fetchImpl?: FetchLike;
  token: string;
  /** Empty 2xx bodies are allowed for write endpoints that return no content. */
  allowEmpty?: boolean;
}

const API_ORIGINS: Record<PlatformId, string> = {
  github: "https://api.github.com",
  gitee: "https://gitee.com",
  cnb: "https://api.cnb.cool",
};

/** Deadline for one platform API request; a stalled connection surfaces as a network error. */
const REQUEST_TIMEOUT_MS = 30_000;

const API_PATH_PREFIX: Record<PlatformId, string> = {
  github: "/",
  gitee: "/api/v5/",
  cnb: "/",
};

export function assertApiUrl(platform: PlatformId, url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: `${platformName(platform)} API URL is not valid`,
    });
  }
  if (parsed.protocol !== "https:" || parsed.origin !== API_ORIGINS[platform]) {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: `${platformName(platform)} requests must use the official API host`,
    });
  }
  if (!parsed.pathname.startsWith(API_PATH_PREFIX[platform])) {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: `${platformName(platform)} requests must stay under the official API path`,
    });
  }
  return parsed;
}

export function assertApiOrigin(platform: PlatformId, origin: string): void {
  if (origin !== API_ORIGINS[platform]) {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: `${platformName(platform)} base origin must be ${API_ORIGINS[platform]}`,
    });
  }
}

export function apiBaseOrigin(platform: PlatformId): string {
  return API_ORIGINS[platform];
}

export function parseRepo(repo: string, platform: PlatformId): [string, string] {
  if (typeof repo !== "string") {
    throw new CodeReviewError({ platform, code: "validation", message: "Repository must be owner/repo" });
  }
  const parts = repo.trim().split("/");
  if (
    parts.length !== 2 ||
    parts[0] === "" ||
    parts[1] === "" ||
    parts.some((part) => part === "." || part === ".." || /\s/.test(part))
  ) {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: "Repository must be in owner/repo form",
    });
  }
  return [parts[0], parts[1]];
}

export function assertPullNumber(number: number, platform: PlatformId): number {
  if (!Number.isInteger(number) || number <= 0) {
    throw new CodeReviewError({ platform, code: "validation", message: "Pull request number must be a positive integer" });
  }
  return number;
}

/** Issue ids are path segments: digits on GitHub/CNB, short alphanumerics on Gitee ("IL6YJX"). */
const ISSUE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function assertIssueId(id: string, platform: PlatformId): string {
  if (typeof id !== "string" || !ISSUE_ID_RE.test(id)) {
    throw new CodeReviewError({ platform, code: "validation", message: "Issue id must be a short alphanumeric identifier" });
  }
  return id;
}

export function clampPerPage(value: number | undefined, fallback = 50): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(100, Math.max(1, Math.trunc(value)));
}

export function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    query.set(key, String(value));
  }
  const text = query.toString();
  return text === "" ? "" : `?${text}`;
}

export function sanitizeText(text: string, token: string): string {
  let out = text;
  // Only replace secrets long enough not to mangle ordinary words ("t" turned "position" into
  // "posi[redacted]ion"). Real tokens are far longer than this threshold.
  if (token && token.length >= 6) out = out.split(token).join("[redacted]");
  out = out.replace(/(access_token|refresh_token|client_secret|token)=([^&\s"']+)/gi, "$1=[redacted]");
  const trimmed = out.trim();
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}...` : trimmed;
}

function parseRetryAfter(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) {
    const reset = headers.get("x-ratelimit-reset");
    if (reset && /^\d+$/.test(reset.trim())) {
      const ms = Number(reset.trim()) * 1000 - Date.now();
      return ms > 0 ? ms : 0;
    }
    return undefined;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) {
    const ms = date - Date.now();
    return ms > 0 ? ms : 0;
  }
  return undefined;
}

function extractPlatformMessage(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of ["message", "error_description", "error", "msg"]) {
        const value = record[key];
        if (typeof value === "string" && value.trim() !== "") return value.trim();
      }
      const nested = record.error;
      if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
        const message = (nested as Record<string, unknown>).message;
        if (typeof message === "string" && message.trim() !== "") return message.trim();
      }
    }
  } catch {
    // Not JSON; fall back to the raw text snippet.
  }
  return text.trim();
}

function errorCodeFor(status: number, headers: Headers, retryAfterMs: number | undefined): CodeReviewErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) {
    if (retryAfterMs !== undefined || headers.get("x-ratelimit-remaining") === "0") return "rate_limited";
    return "forbidden";
  }
  if (status === 429) return "rate_limited";
  if (status === 404) return "not_found";
  if (status === 422) return "validation";
  return "http";
}

export function responseError(platform: PlatformId, response: Response, text: string, token: string): CodeReviewError {
  const retryAfterMs = parseRetryAfter(response.headers);
  const code = errorCodeFor(response.status, response.headers, retryAfterMs);
  const detail = sanitizeText(extractPlatformMessage(text), token);
  const message = `${platformName(platform)} API request failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`;
  const init: ConstructorParameters<typeof CodeReviewError>[0] = {
    platform,
    code,
    status: response.status,
    message,
  };
  if (retryAfterMs !== undefined) init.retryAfterMs = retryAfterMs;
  return new CodeReviewError(init);
}

export async function requestText(options: RequestOptions): Promise<ApiResponse> {
  const { platform, token } = options;
  assertApiUrl(platform, options.url);
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let body: string | undefined;
  if (options.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.json);
  } else if (options.form !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(options.form)) {
      if (value !== undefined) form.set(key, String(value));
    }
    body = form.toString();
  }
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchFn(options.url, {
      method: options.method ?? "GET",
      headers,
      body,
      // A redirect must never replay a token-bearing request (headers or form body) to another
      // origin; the official API hosts do not redirect, so refusing one is always safe.
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new CodeReviewError({
      platform,
      code: "network",
      message: `${platformName(platform)} API request could not be completed: ${sanitizeText(cause, token)}`,
      cause: error,
    });
  }
  let text = "";
  try {
    text = await response.text();
  } catch (error) {
    throw new CodeReviewError({
      platform,
      code: "network",
      message: `${platformName(platform)} API response could not be read`,
      cause: error,
    });
  }
  if (!response.ok) throw responseError(platform, response, text, token);
  return { status: response.status, headers: response.headers, text };
}

export async function requestJson<T>(options: RequestOptions): Promise<T> {
  const response = await requestText(options);
  if (response.text.trim() === "") {
    if (options.allowEmpty) return undefined as T;
    throw new CodeReviewError({
      platform: options.platform,
      code: "invalid_response",
      message: `${platformName(options.platform)} API returned an empty response`,
    });
  }
  try {
    return JSON.parse(response.text) as T;
  } catch {
    throw new CodeReviewError({
      platform: options.platform,
      code: "invalid_response",
      message: `${platformName(options.platform)} API returned invalid JSON (HTTP ${response.status})`,
    });
  }
}

export function expectRecord(value: unknown, platform: PlatformId, context: string): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new CodeReviewError({
    platform,
    code: "invalid_response",
    message: `${platformName(platform)} ${context} was not a JSON object`,
  });
}

export function expectArray(value: unknown, platform: PlatformId, context: string): unknown[] {
  if (Array.isArray(value)) return value;
  throw new CodeReviewError({
    platform,
    code: "invalid_response",
    message: `${platformName(platform)} ${context} was not a JSON array`,
  });
}

export function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function readNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function readId(value: unknown): string | undefined {
  if (typeof value === "string" && value !== "") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

export function readNested(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = record[key];
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export function normalizeFileStatus(raw: string | undefined): ChangedFileStatus {
  const value = (raw ?? "").toLowerCase();
  if (value === "added" || value === "add") return "added";
  if (value === "modified" || value === "modify") return "modified";
  if (value === "deleted" || value === "delete" || value === "removed") return "deleted";
  if (value === "renamed" || value === "rename") return "renamed";
  if (value === "copied" || value === "copy") return "copied";
  return "changed";
}

export function isoOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}
