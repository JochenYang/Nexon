/**
 * Model discovery for one stored provider profile.
 *
 * Fetches the model list with the profile's key. {@link discoverProviderModels}
 * keeps the capabilities the payload declares (levels, context window, output
 * limit and input kinds), mapped to Nexon's vocabulary.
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
import { declaredReasoningLevels, type ReasoningEffort } from "../types.js";
import { authHeaders, resolveModelsUrl, resolveProbeTarget } from "./probe.js";
import type { OAuthDescriptor } from "./oauth-types.js";
import {
  MODEL_INPUTS,
  MAX_OUTPUT_TOKENS,
  type ModelInput,
  type ProviderProtocol,
} from "./store.js";

export interface DiscoveryTarget {
  apiBase: string;
  protocol: ProviderProtocol;
  apiKey: string | null;
  /** Send the key as `Authorization: Bearer` whatever the protocol is (a signed-in token). */
  bearer?: boolean;
  /** Extra request headers (a signed-in provider's client identity). */
  headers?: Record<string, string>;
  /** An explicit model-list URL from the profile's sign-in descriptor, when it has one. */
  modelsUrl?: string;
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
/** Some catalogues include the full instructions for every model. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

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
  return resolveModelsUrl({ apiBase, protocol });
}

/** The official Codex model list; the endpoint requires `client_version` on every request. */
export const CODEX_MODELS_URL = "https://chatgpt.com/backend-api/codex/models";

/**
 * The model-list URL a signed-in profile must request. Codex's endpoint is fixed to OpenAI's
 * backend and requires the running client version, so stored descriptors (including old ones
 * carrying a stale query, or none at all) are overridden at request time. Other contracts keep
 * their descriptor URL, or fall back to the apiBase route.
 */
export function oauthModelsUrl(oauth: OAuthDescriptor, version: string): string | undefined {
  if (oauth.contract === "openai-codex") {
    const url = new URL(CODEX_MODELS_URL);
    url.searchParams.set("client_version", version);
    return url.toString();
  }
  return oauth.modelsDiscoveryUrl;
}

/** Drop the configured key before an error text can travel back to the page. */
function safeMessage(err: unknown, apiKey: string | null, max?: number): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Redact even a short key: "ab" is still a credential when it is the key.
  const withoutKey = apiKey ? raw.split(apiKey).join("[redacted]") : raw;
  return sanitizeText(withoutKey, max);
}

/** One model a provider lists, with the capabilities the payload declared. */
export interface DiscoveredModel {
  id: string;
  /**
   * Levels Nexon can offer. An empty array means the model has none. Absent
   * means the provider said nothing.
   */
  efforts?: ReasoningEffort[];
  /** Context window in tokens; only a positive integer is kept. */
  contextWindow?: number;
  /** Output limit in tokens; only a value the profile store accepts is kept. */
  maxOutput?: number;
  /** What the model takes as input; only values from {@link MODEL_INPUTS}. */
  inputs?: ModelInput[];
}

export async function discoverProviderModels(
  target: DiscoveryTarget,
  opts: DiscoveryOptions = {},
): Promise<DiscoveredModel[]> {
  const { payload, label } = await fetchModelPayload(target, opts);
  return parseDiscoveredModels(payload, label, opts.limit ?? MAX_MODELS);
}

/** Fetch and parse the payload; `label` is the sanitized URL used in every error. */
async function fetchModelPayload(
  target: DiscoveryTarget,
  opts: DiscoveryOptions,
): Promise<{ payload: unknown; label: string }> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let url: URL;
  try {
    url = resolveModelsUrl(target);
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
        headers: authHeaders(target.protocol, target.apiKey, target.bearer === true, target.headers),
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
    return { payload: parsed, label };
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

/** The accepted list shapes: `{ data: [...] }` (OpenAI) and `{ models: [...] }` (Ollama-style). */
function modelList(payload: unknown, url: string): unknown[] {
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
  return list;
}

/** A plain string entry carries no capabilities; an object entry is read by its `id`, `slug` or `.name`. */
function modelEntryOf(item: unknown): { id: string; row?: Record<string, unknown> } {
  const row = asRecord(item);
  const rawId = typeof row?.id === "string"
    ? row.id
    : typeof row?.slug === "string"
      ? row.slug
      : typeof row?.name === "string"
        ? row.name
        : "";
  const id = typeof item === "string" ? item.trim() : rawId.trim().replace(/^models\//, "");
  return row ? { id, row } : { id };
}

/** A positive whole number from a number or a numeric string; every other value is dropped. */
function positiveInteger(value: unknown): number | undefined {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : undefined;
  return parsed !== undefined && Number.isFinite(parsed) && Number.isInteger(parsed) && parsed > 0
    ? parsed
    : undefined;
}

/** The levels the payload declared; absent when it named neither a list nor `reasoning: false`. */
function declaredEfforts(row: Record<string, unknown>): ReasoningEffort[] | undefined {
  if (row.reasoning === false || row.reasoning === "false") return [];
  if (Array.isArray(row.reasoning_levels)) {
    return declaredReasoningLevels(row.reasoning_levels);
  }
  if (Array.isArray(row.supported_reasoning_levels)) {
    return declaredReasoningLevels(row.supported_reasoning_levels.map((entry) => asRecord(entry)?.effort));
  }
  return undefined;
}

/**
 * The declared input kinds. A list that names anything the store cannot accept
 * says nothing at all: keeping only the known names would turn an unknown value
 * into a claim the model takes no images.
 */
function declaredInputs(raw: unknown): ModelInput[] | undefined {
  const input = asRecord(raw)?.input;
  if (!Array.isArray(input)) return undefined;
  const kinds: ModelInput[] = [];
  for (const value of input) {
    if (typeof value !== "string") return undefined;
    if (!(MODEL_INPUTS as readonly string[]).includes(value)) return undefined;
    if (!kinds.includes(value as ModelInput)) kinds.push(value as ModelInput);
  }
  return kinds.length > 0 ? kinds : undefined;
}

/** Input kinds from either `modalities.input` or the Codex `input_modalities` list. */
function inputsOf(row: Record<string, unknown>): ModelInput[] | undefined {
  const fromModalities = asRecord(row.modalities);
  if (fromModalities && "input" in fromModalities) return declaredInputs(fromModalities);
  return declaredInputs({ input: row.input_modalities });
}

function parseDiscoveredModels(
  payload: unknown,
  url: string,
  limit: number,
): DiscoveredModel[] {
  const list = modelList(payload, url);
  const models: DiscoveredModel[] = [];
  for (const item of list) {
    const { id, row } = modelEntryOf(item);
    if (id === "" || id.length > MAX_MODEL_ID_CHARS) continue;
    if (models.some((model) => model.id === id)) continue;
    const model: DiscoveredModel = { id };
    if (row) {
      const efforts = declaredEfforts(row);
      if (efforts !== undefined) model.efforts = efforts;
      const contextWindow = positiveInteger(row.context_window)
        ?? positiveInteger(row.context_length)
        ?? positiveInteger(row.inputTokenLimit);
      if (contextWindow !== undefined) model.contextWindow = contextWindow;
      const maxOutput = positiveInteger(row.max_output_tokens) ?? positiveInteger(row.outputTokenLimit);
      if (maxOutput !== undefined && maxOutput <= MAX_OUTPUT_TOKENS) model.maxOutput = maxOutput;
      const inputs = inputsOf(row);
      if (inputs !== undefined) model.inputs = inputs;
    }
    models.push(model);
    if (models.length >= limit) break;
  }
  return models;
}
