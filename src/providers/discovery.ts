/**
 * Model discovery for one stored provider profile.
 *
 * Fetches the model list with the profile's key and returns model ids only.
 * The route depends on the protocol (see {@link modelsUrl}): OpenAI-shaped
 * gateways answer `{base}/models`, while an Anthropic base that already ends in
 * `/v1` answers `{base}/models` and one without it needs `{base}/v1/models`.
 * `openai-responses` shares the bearer header with `openai-chat` (see
 * `authHeaders`).
 * Accepted shapes are the ones seen in the wild: `{ data: [{ id }] }` (OpenAI)
 * and `{ models: [{ id }] }` / `{ models: ["id"] }` (Ollama-style gateways).
 *
 * Like the probe, the response is read with a cap and errors never echo the
 * key or the response body. Loopback and private base URLs are allowed here
 * (local Ollama / LM Studio / vLLM gateways), but link-local and cloud
 * metadata targets are refused before a request is made.
 */

import { sanitizeText, sanitizeUrl } from "../trace.js";
import { authHeaders, resolveProbeTarget } from "./probe.js";
import type { ProviderProtocol } from "./store.js";

export interface DiscoveryTarget {
  apiBase: string;
  protocol: ProviderProtocol;
  apiKey: string | null;
}

export interface DiscoveryOptions {
  timeoutMs?: number;
  /** Upper bound on returned ids (default {@link MAX_MODELS}). */
  limit?: number;
  /**
   * Test-only: resolve the host with this function instead of DNS. Production
   * callers never set it; it makes timeout/redaction paths deterministic.
   */
  resolver?: (host: string) => Promise<Array<{ address: string; family: number }>>;
}

/** A gateway with more models than this is almost certainly misconfigured. */
export const MAX_MODELS = 200;
/** Keep in sync with store.ts: ids longer than this cannot be stored. */
const MAX_MODEL_ID_CHARS = 200;
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 512 * 1024;

/**
 * The model-list URL for a stored base. OpenAI-shaped gateways expose
 * `{base}/models`. Anthropic exposes it under `/v1`, so a base that already
 * ends in `/v1` (the usual stored form) keeps `{base}/models`, and one without
 * it gets `{base}/v1/models`.
 *
 * Throws a plain Error when the base is not an absolute http(s) URL; callers
 * turn that into a user-facing message.
 */
export function modelsUrl(apiBase: string, protocol: ProviderProtocol): URL {
  const base = apiBase.replace(/\/+$/, "");
  const suffix =
    protocol === "anthropic" && !/\/v1$/.test(base) ? "/v1/models" : "/models";
  return new URL(`${base}${suffix}`);
}

/** Drop the configured key before an error text can travel back to the page. */
function safeMessage(err: unknown, apiKey: string | null, max?: number): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Redact even a short key: "ab" is still a credential when it is the key.
  const withoutKey = apiKey ? raw.split(apiKey).join("[redacted]") : raw;
  return sanitizeText(withoutKey, max);
}

export async function providerModels(
  target: DiscoveryTarget,
  opts: DiscoveryOptions = {},
): Promise<string[]> {
  const limit = opts.limit ?? MAX_MODELS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let url: URL;
  try {
    url = modelsUrl(target.apiBase, target.protocol);
  } catch {
    throw new Error("Model discovery requires an absolute http(s) URL.");
  }
  const label = sanitizeUrl(url.toString());

  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort(new Error(`timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const timeout = new Promise<never>((_, reject) => {
    const onAbort = () => reject(new Error(`timed out after ${timeoutMs}ms`));
    if (ctl.signal.aborted) onAbort();
    else ctl.signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    // Discovery allows loopback/private gateways (Ollama, LM Studio, vLLM), but
    // never link-local or cloud-metadata targets. DNS is inside the same
    // timeout window as the request.
    try {
      await Promise.race([
        resolveProbeTarget(url, {
          allowPrivate: true,
          forbidLinkLocal: true,
          resolver: opts.resolver,
        }),
        timeout,
      ]);
    } catch (err) {
      if (timedOut) {
        throw new Error(
          `Model discovery timed out after ${timeoutMs}ms while resolving ${label}.`,
        );
      }
      throw new Error(`Model discovery target is not allowed: ${safeMessage(err, target.apiKey)}`);
    }

    let res: Response;
    try {
      res = await fetch(url, {
        headers: authHeaders(target.protocol, target.apiKey),
        signal: ctl.signal,
        // A redirect could leave the configured host; discovery is GET-only, so
        // a moved model list is better reported than silently followed.
        redirect: "manual",
      });
    } catch (err) {
      if (timedOut || ctl.signal.aborted) {
        throw new Error(`Model discovery timed out after ${timeoutMs}ms for ${label}.`);
      }
      throw new Error(
        `Model discovery failed for ${label}: ${safeMessage(err, target.apiKey)}`,
      );
    }

    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel().catch(() => undefined);
      throw new Error(
        `Model discovery was redirected (HTTP ${res.status}) from ${label}; ` +
          "point apiBase at the final address.",
      );
    }
    if (!res.ok) {
      res.body?.cancel().catch(() => undefined);
      throw new Error(`Model discovery failed: HTTP ${res.status} from ${label}`);
    }

    let text: string;
    try {
      text = await readCapped(res, MAX_BODY_BYTES);
    } catch (err) {
      if (timedOut || ctl.signal.aborted) {
        throw new Error(`Model discovery timed out after ${timeoutMs}ms for ${label}.`);
      }
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Never echo the body: an internal service's error page is exactly the
      // content this route must not read back into the UI.
      const bytes = Buffer.byteLength(text, "utf8");
      throw new Error(`Model discovery returned invalid JSON from ${label} (${bytes} bytes).`);
    }
    return parseModelIds(parsed, label, limit);
  } finally {
    clearTimeout(timer);
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function readCapped(res: Response, limit: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`Model discovery response is larger than ${limit} bytes.`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

function parseModelIds(payload: unknown, url: string, limit: number): string[] {
  const root = asRecord(payload);
  if (!root) {
    throw new Error(`Unexpected model list from ${sanitizeUrl(url)}: expected an object.`);
  }
  const list = Array.isArray(root.data)
    ? root.data
    : Array.isArray(root.models)
      ? root.models
      : undefined;
  if (!list) {
    throw new Error(
      `Unexpected model list from ${sanitizeUrl(url)}: expected { data: [...] } or { models: [...] }.`,
    );
  }

  const ids: string[] = [];
  for (const item of list) {
    const id = typeof item === "string" ? item.trim() : asRecord(item)?.id;
    if (typeof id !== "string" || id.trim() === "") continue;
    const value = id.trim();
    // Store cannot hold it; truncation would produce an unusable id. Drop it.
    if (value.length > MAX_MODEL_ID_CHARS) continue;
    if (ids.includes(value)) continue;
    ids.push(value);
    if (ids.length >= limit) break;
  }
  return ids;
}
