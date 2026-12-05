import type { Config } from "../types.js";
import { sanitizeText, sanitizeUrl } from "../trace.js";

export interface ModelInfo {
  id: string;
  ownedBy?: string;
  created?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Discover models from an OpenAI-compatible gateway.
 *
 * Relays in the wild answer either `{ data: [...] }` (OpenAI) or
 * `{ models: [...] }` (Ollama-style gateways), so both are accepted. Any other
 * shape is an error: guessing there would silently hide a misconfigured base URL.
 */
export async function listModels(
  cfg: Config,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ModelInfo[]> {
  const url = `${cfg.apiBase.replace(/\/$/, "")}/models`;
  const headers: Record<string, string> = { Accept: "application/json" };
  const key = cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined;
  if (key) headers.Authorization = `Bearer ${key}`;

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ctl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctl.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) ctl.abort(opts.signal.reason);
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort(new Error(`timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    let res: Response;
    try {
      res = await fetch(url, { headers, signal: ctl.signal });
    } catch (err) {
      if (timedOut) {
        throw new Error(`model discovery timed out after ${timeoutMs}ms (${sanitizeUrl(url)})`);
      }
      throw new Error(`model discovery request failed for ${sanitizeUrl(url)}: ${sanitizeText(err)}`);
    }

    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `model discovery failed: HTTP ${res.status} from ${sanitizeUrl(url)}: ${sanitizeText(text)}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`model discovery returned invalid JSON from ${sanitizeUrl(url)}: ${sanitizeText(text, 160)}`);
    }
    return parseModelList(parsed, url);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseModelList(payload: unknown, url: string): ModelInfo[] {
  const root = asRecord(payload);
  if (!root) {
    throw new Error(`unexpected model list shape from ${sanitizeUrl(url)}: expected an object`);
  }

  const list = Array.isArray(root.data) ? root.data : Array.isArray(root.models) ? root.models : undefined;
  if (!list) {
    throw new Error(
      `unexpected model list shape from ${sanitizeUrl(url)}: expected { data: [...] } or { models: [...] }`,
    );
  }

  const models: ModelInfo[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    if (!rec || typeof rec.id !== "string" || !rec.id) continue;
    const ownedBy = typeof rec.owned_by === "string" ? rec.owned_by
      : typeof rec.ownedBy === "string" ? rec.ownedBy : undefined;
    const created = typeof rec.created === "number" ? rec.created : undefined;
    models.push({ id: rec.id, ...(ownedBy ? { ownedBy } : {}), ...(created !== undefined ? { created } : {}) });
  }
  return models;
}
