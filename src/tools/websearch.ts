/**
 * `websearch`: query a search endpoint configured by the operator.
 *
 * `NEXON_SEARCH_URL` is the endpoint and `NEXON_SEARCH_KEY` its key. When
 * either is missing the tool fails safely with configuration guidance and
 * sends nothing: there is no silent scrape of a third-party page. The endpoint
 * must be https and the key travels only in the `Authorization` header, so it
 * never reaches an access log.
 *
 * Accepted response shapes (whatever the endpoint calls them):
 *   { results: [{ title, url, snippet }] }
 *   { items:   [{ name, url, snippet }] }            (Bing-style)
 *   { webPages: { value: [{ title, link, snippet }] } (Google CSE-style)
 *   { organic_results: [{ title, link, snippet }] }  (SerpAPI-style)
 *   { data: [...] }
 *
 * Result URLs are returned to the model as text only, never fetched here.
 */

import { sanitizeText, sanitizeUrl } from "../trace.js";

export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 10;
const MAX_BODY_CHARS = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const SNIPPET_CHARS = 300;
const TITLE_CHARS = 200;

export const WEBSEARCH_TOOL = {
  type: "function",
  function: {
    name: "websearch",
    description:
      "Search the web through the search endpoint the operator configured (NEXON_SEARCH_URL, or search_url in settings.json, plus NEXON_SEARCH_KEY or the key saved for search in Settings). "
      + "Returns titles, URLs and short snippets. It never fetches the result pages: call fetch on a URL you decide to read. "
      + "When the endpoint is not configured the tool is not offered to the model and no request is sent.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for." },
        limit: {
          type: "integer",
          description: `How many results to return (default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}).`,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
};

export interface WebsearchOptions {
  /** Environment to read the endpoint and key from; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /**
   * `search_url` from `settings.json`. It stands in for `NEXON_SEARCH_URL` when that is unset.
   */
  settingsUrl?: string | null;
  /**
   * The key stored for the search endpoint in `credentials.json`, passed in by the caller that
   * owns the home folder. It stands in for `NEXON_SEARCH_KEY` when that is unset; the tool itself
   * never reads a key file.
   */
  storedKey?: string | null;
  /** Test seam: a fetch that is never called when the endpoint is unconfigured. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * The endpoint the tool would call: `NEXON_SEARCH_URL` wins, then `settings.json`'s `search_url`.
 */
export function searchEndpointOf(env: NodeJS.ProcessEnv, settingsUrl?: string | null): string {
  const fromEnv = (env.NEXON_SEARCH_URL ?? "").trim();
  return fromEnv !== "" ? fromEnv : (settingsUrl ?? "").trim();
}

/**
 * The key the tool would send, from the same source as the endpoint it goes to. When the
 * environment names an endpoint, only the environment's key may be sent there: a key saved in the
 * app was saved for the address the person typed there, and must not reach another service. When
 * the environment names none, the settings endpoint is the one in use, and the environment's key
 * still wins over the saved one — changing that endpoint's host is what the service asks about
 * before any key travels to it.
 */
export function searchKeyOf(env: NodeJS.ProcessEnv, storedKey?: string | null): string {
  const fromEnv = (env.NEXON_SEARCH_KEY ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  // The environment names an endpoint of its own: only its key may be sent there.
  if ((env.NEXON_SEARCH_URL ?? "").trim() !== "") return "";
  return (storedKey ?? "").trim();
}

/** Whether the built-in tool can work at all: an endpoint and the key that belongs to it. */
export function searchConfigured(
  env: NodeJS.ProcessEnv = process.env,
  settingsUrl?: string | null,
  storedKey?: string | null,
): boolean {
  return searchEndpointOf(env, settingsUrl) !== "" && searchKeyOf(env, storedKey) !== "";
}

export interface WebsearchOutcome {
  ok: boolean;
  text: string;
  count?: number;
}

interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function textField(row: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function parseLimit(raw: unknown): number {
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.max(1, Math.floor(value)), MAX_LIMIT);
}

/** The endpoint URL, with placeholders supported for APIs that need them. The key is never one. */
function searchEndpoint(base: string, query: string, limit: number): URL {
  if (/\{(?:query|limit)\}/i.test(base)) {
    const filled = base
      .replace(/\{query\}/gi, encodeURIComponent(query))
      .replace(/\{limit\}/gi, String(limit));
    return new URL(filled);
  }
  const url = new URL(base);
  url.searchParams.set("q", query);
  url.searchParams.set("limit", String(limit));
  return url;
}

/** The first array of result rows the endpoint uses, or null when none matches. */
function resultRows(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data;
  const root = asRecord(data);
  if (!root) return null;
  if (Array.isArray(root.results)) return root.results;
  if (Array.isArray(root.items)) return root.items;
  if (Array.isArray(root.organic_results)) return root.organic_results;
  if (Array.isArray(root.data)) return root.data;
  const webPages = asRecord(root.webPages);
  if (webPages && Array.isArray(webPages.value)) return webPages.value;
  return null;
}

/**
 * Convert one endpoint response into rows. Null means "this is not a shape the
 * tool knows"; an empty array means "a known shape with no hits".
 */
export function parseSearchResults(data: unknown): SearchHit[] | null {
  const rows = resultRows(data);
  if (!rows) return null;
  const hits: SearchHit[] = [];
  for (const raw of rows) {
    const row = asRecord(raw);
    if (!row) continue;
    const url = textField(row, ["url", "link", "href"]);
    if (!url) continue;
    const title = textField(row, ["title", "name", "heading"]) || "(untitled)";
    const snippet = textField(row, ["snippet", "description", "content", "summary", "text"]);
    hits.push({
      title: title.slice(0, TITLE_CHARS),
      url,
      snippet: snippet.length > SNIPPET_CHARS ? `${snippet.slice(0, SNIPPET_CHARS)}…` : snippet,
    });
  }
  return hits;
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function configHint(env: NodeJS.ProcessEnv, settingsUrl?: string | null, storedKey?: string | null): string {
  const url = searchEndpointOf(env, settingsUrl);
  const key = searchKeyOf(env, storedKey);
  const envUrl = (env.NEXON_SEARCH_URL ?? "").trim() !== "";
  const missing: string[] = [];
  if (!url) missing.push("NEXON_SEARCH_URL (or search_url in settings.json; an absolute http(s) URL of a JSON search API)");
  // A key is only ever sent to the endpoint it belongs to, so the hint names the right one.
  if (!key) {
    missing.push(envUrl
      ? "NEXON_SEARCH_KEY (the environment names the endpoint, so only the environment's key is sent there)"
      : "NEXON_SEARCH_KEY (or the key saved for search in Settings)");
  }
  const lines = [
    `[websearch] not configured: set ${missing.join(" and ")}.`,
    "The tool sends no request until the endpoint and key are both set. Restart the service after changing the environment.",
    'Supported response shapes: {"results":[{"title","url","snippet"}]}, {"items":[...]}, {"webPages":{"value":[...]}}, {"organic_results":[...]}.',
    'The URL may contain {query} and {limit} placeholders; otherwise q and limit are appended as query params.',
    "The endpoint must use https, and the key is sent as an Authorization: Bearer header, never in the URL.",
  ];
  return lines.join("\n");
}

/** Remove the configured key from an error before it reaches the model. */
function safeMessage(err: unknown, key: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const withoutKey = key ? raw.split(key).join("[redacted]") : raw;
  return sanitizeText(withoutKey, 400) || "search failed";
}

/** Read at most `max` characters, so a huge response is never pulled into memory before it is judged. */
async function readCapped(response: Response, max: number): Promise<string> {
  const body = response.body;
  if (!body) return (await response.text()).slice(0, max + 1);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > max) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock?.();
  }
  return text;
}

/**
 * Run the `websearch` tool. Always returns readable text: an unconfigured
 * endpoint, a bad status, a malformed body and a timeout are outcomes, not
 * exceptions.
 */
export async function runWebsearch(rawArgs: unknown, opts: WebsearchOptions = {}): Promise<WebsearchOutcome> {
  const env = opts.env ?? process.env;
  const endpoint = searchEndpointOf(env, opts.settingsUrl);
  const key = searchKeyOf(env, opts.storedKey);
  if (!endpoint || !key) return { ok: false, text: configHint(env, opts.settingsUrl, opts.storedKey) };
  if (/\{key\}/i.test(endpoint)) {
    return {
      ok: false,
      text: "[websearch] NEXON_SEARCH_URL must not contain a {key} placeholder: the key is sent as an Authorization header, never in the URL, where the endpoint's access log would keep it. Remove {key} from the endpoint; nothing was searched.",
    };
  }

  const args = asRecord(rawArgs) ?? {};
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) return { ok: false, text: '[websearch] a non-empty "query" is required; nothing was searched.' };
  const limit = parseLimit(args.limit);

  let url: URL;
  try {
    url = searchEndpoint(endpoint, query, limit);
  } catch {
    return { ok: false, text: "[websearch] NEXON_SEARCH_URL is not a valid absolute URL; nothing was searched." };
  }
  if (url.username || url.password) {
    return {
      ok: false,
      text: "[websearch] NEXON_SEARCH_URL must not embed credentials: the key travels in the Authorization header, and a password in the URL would reach the model in an error message. Remove the user:password part; nothing was searched.",
    };
  }
  if (url.protocol !== "https:") {
    return {
      ok: false,
      text: "[websearch] NEXON_SEARCH_URL must use https: the key travels in the Authorization header and must not go out in clear text. Nothing was searched.",
    };
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // One signal bounds the request AND reading the body, and it still honours
  // the turn's abort: a search must not outlive the turn that asked for it.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abort = (): void => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) abort();
    else opts.signal.addEventListener("abort", abort, { once: true });
  }
  let response: Response;
  let raw: string;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "Nexon-Websearch/1.0",
        // One credential in one header: a key also sent as X-API-Key or
        // X-Subscription-Token is logged three times by the endpoint.
        Authorization: `Bearer ${key}`,
      },
      // A key must not travel to wherever a redirect points.
      redirect: "manual",
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        text: `[websearch] the search endpoint answered HTTP ${response.status} redirect; configure NEXON_SEARCH_URL to the final URL (a key is not forwarded across redirects).`,
      };
    }
    if (!response.ok) {
      return { ok: false, text: `[websearch] the search endpoint answered HTTP ${response.status}; no results.` };
    }
    raw = await readCapped(response, MAX_BODY_CHARS);
  } catch (err) {
    return { ok: false, text: `[websearch] the search request failed: ${safeMessage(err, key)}` };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", abort);
  }
  if (raw.length > MAX_BODY_CHARS) {
    return { ok: false, text: "[websearch] the search response exceeded 1 MiB; no results were parsed." };
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, text: "[websearch] the search endpoint did not return JSON; check NEXON_SEARCH_URL." };
  }

  const hits = parseSearchResults(data);
  if (!hits) {
    return {
      ok: false,
      text: '[websearch] the search endpoint returned an unknown shape. Expected {"results":[...]}, {"items":[...]}, {"webPages":{"value":[...]}} or {"organic_results":[...]}.',
    };
  }
  const limited = hits.slice(0, limit);
  if (limited.length === 0) {
    return { ok: true, count: 0, text: `[websearch] no results for ${JSON.stringify(clip(query, 200))}.` };
  }

  const lines = [
    `[websearch] ${limited.length} result(s) for ${JSON.stringify(clip(query, 200))}`,
    "(snippets come from the search endpoint; the result pages themselves were not fetched)",
  ];
  limited.forEach((hit, index) => {
    lines.push("", `${index + 1}. ${hit.title}`, `   ${hit.url}`);
    if (hit.snippet) lines.push(`   ${hit.snippet} [source: search result]`);
  });

  // Even a well-meant result URL may carry credentials; show it sanitized.
  const text = lines
    .map((line) => (/^\s+https?:\/\//i.test(line) ? `   ${sanitizeUrl(line.trim())}` : line))
    .join("\n");
  return { ok: true, count: limited.length, text };
}
