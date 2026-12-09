/**
 * The operator's own JSON search endpoint.
 *
 * The endpoint must be https, must not embed a key (`{key}`, userinfo or a credential-shaped
 * query parameter), and the key travels only in the `Authorization` header. The tool never follows
 * a redirect, so a key cannot be forwarded to a host the person did not name. A response is parsed
 * from the shapes the endpoint may use; an unknown shape is a failure, not "no results".
 */

import { sanitizeUrl } from "../../trace.js";
import { MAX_BODY_CHARS, HttpError, describeError, readCapped } from "./http.js";
import { dedupeHits, type SearchHit, type SearchSource } from "./types.js";

const SNIPPET_CHARS = 300;
const TITLE_CHARS = 200;

/** A configuration the tool refuses before it sends anything. */
export class SearchConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SearchConfigError";
  }
}

/**
 * Whether a parameter name looks like a credential. The long names match anywhere in the name;
 * the short ones (`sig`, `sign`) count only as a whole word of the name, where a word boundary is
 * a separator or a camel-case step. So `?design=`, `?format=`, `?signal=` and `?assign=` stay
 * allowed, while `?sig=`, `?x-sig=`, `?api_sig=`, `?apiSig=` and `?sign=` are refused. A name
 * written as one lowercase run (`xsig`) is not recognised: telling it from `design` would need a
 * dictionary. Shared with the route that saves an endpoint, so what is refused on save is what
 * the tool refuses.
 */
export function credentialName(name: string): boolean {
  if (/(?:token|key|auth|password|secret|credential|jwt|signature)/i.test(name)) return true;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== "")
    .map((word) => word.toLowerCase());
  return words.some((word) => word === "sig" || word === "sign");
}

/** Whether a URL carries a credential in its own address, in the query or in the fragment. */
function hasCredentialParam(url: URL): boolean {
  const names = [...url.searchParams.keys()];
  const hash = url.hash.startsWith("#") ? url.hash.slice(1) : "";
  if (hash !== "") names.push(...new URLSearchParams(hash).keys());
  return names.some(credentialName);
}

/** The authority text between `://` and the first path, query or fragment delimiter. */
function authorityOf(base: string): string | null {
  const schemeAt = base.indexOf("://");
  if (schemeAt === -1) return null;
  const rest = base.slice(schemeAt + 3);
  const end = rest.search(/[/?#]/);
  return end === -1 ? rest : rest.slice(0, end);
}

/** Reject an endpoint that would put a key somewhere other than a header, or send it in clear text. */
export function assertEndpoint(base: string): URL {
  if (/\{key\}/i.test(base)) {
    throw new SearchConfigError(
      "NEXON_SEARCH_URL must not contain a {key} placeholder: the key is sent as an Authorization header, never in the URL, where the endpoint's access log would keep it. Remove {key} from the endpoint; nothing was searched.",
    );
  }
  // The query is model-controlled. A placeholder in the authority would make the host name itself
  // the query, so the request and its Authorization header would go to a host the model chose.
  const authority = authorityOf(base);
  if (authority !== null && /[{}]/.test(authority)) {
    throw new SearchConfigError(
      "NEXON_SEARCH_URL must not put a placeholder in the host part: the search query is model-controlled, so a {query} in the host would send the request, and the Authorization key, to a host the query spells out. Put placeholders in the path or query string only; nothing was searched.",
    );
  }
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new SearchConfigError("NEXON_SEARCH_URL is not a valid absolute URL; nothing was searched.");
  }
  if (url.username || url.password) {
    throw new SearchConfigError(
      "NEXON_SEARCH_URL must not embed credentials: the key travels in the Authorization header, and a password in the URL would reach the model in an error message. Remove the user:password part; nothing was searched.",
    );
  }
  if (url.protocol !== "https:") {
    throw new SearchConfigError(
      "NEXON_SEARCH_URL must use https: the key travels in the Authorization header and must not go out in clear text. Nothing was searched.",
    );
  }
  if (hasCredentialParam(url)) {
    throw new SearchConfigError(
      "NEXON_SEARCH_URL must not carry a credential-shaped query parameter: the key travels in the Authorization header, never in the URL. Remove it; nothing was searched.",
    );
  }
  return url;
}

/** The endpoint URL for one query, with placeholders filled when present. */
function endpointUrl(base: string, query: string, limit: number): URL {
  if (/\{(?:query|limit)\}/i.test(base)) {
    // The placeholders may only stand in the path or query. Verify that filling them did not move
    // the request (and the key in its header) to another host than the one the base names.
    const expectedHost = new URL(base).host;
    const filled = base
      .replace(/\{query\}/gi, encodeURIComponent(query))
      .replace(/\{limit\}/gi, String(limit));
    const url = new URL(filled);
    if (url.host !== expectedHost) {
      throw new SearchConfigError(
        "NEXON_SEARCH_URL changed host after its placeholders were filled: a placeholder must stand in the path or query string, never the host. Nothing was searched.",
      );
    }
    return url;
  }
  const url = new URL(base);
  url.searchParams.set("q", query);
  url.searchParams.set("limit", String(limit));
  return url;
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
 * Convert one endpoint response into rows. Null means "this is not a shape the tool knows"; an
 * empty array means "a known shape with no hits".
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
    const published = textField(row, ["publishedAt", "published_at", "published", "date"]);
    hits.push({
      title: title.slice(0, TITLE_CHARS),
      url,
      snippet: snippet.length > SNIPPET_CHARS ? `${snippet.slice(0, SNIPPET_CHARS)}…` : snippet,
      ...(published !== "" ? { publishedAt: published.slice(0, 60) } : {}),
    });
  }
  return dedupeHits(hits, Number.POSITIVE_INFINITY);
}

/** Build the source for the operator's endpoint. Throws `SearchConfigError` before any request. */
export function endpointSource(base: string, key: string, fetchImpl: typeof fetch): SearchSource {
  assertEndpoint(base);
  return {
    id: "endpoint",
    endpoint: base,
    keys: [],
    async run(query: string, limit: number, signal: AbortSignal, record): Promise<SearchHit[]> {
      const startedAt = Date.now();
      try {
        const url = endpointUrl(base, query, limit);
        const headers: Record<string, string> = {
          Accept: "application/json",
          "User-Agent": "Nexon-Websearch/1.0",
        };
        // One credential in one header: a key also sent as X-API-Key is logged by the endpoint twice.
        if (key !== "") headers.Authorization = `Bearer ${key}`;
        const response = await fetchImpl(url.toString(), {
          method: "GET",
          headers,
          // A key must not travel to wherever a redirect points.
          redirect: "manual",
          signal,
        });
        if (response.status >= 300 && response.status < 400) {
          throw new Error(
            `the search endpoint answered HTTP ${response.status} redirect; configure NEXON_SEARCH_URL to the final URL (a key is not forwarded across redirects)`,
          );
        }
        if (!response.ok) throw new HttpError(response.status);
        const raw = await readCapped(response, MAX_BODY_CHARS);
        if (raw.length > MAX_BODY_CHARS) throw new Error("the search response exceeded 1 MiB; no results were parsed");
        let data: unknown;
        try {
          data = JSON.parse(raw);
        } catch {
          throw new Error("the search endpoint did not return JSON; check NEXON_SEARCH_URL");
        }
        const hits = parseSearchResults(data);
        if (!hits) {
          throw new Error(
            'the search endpoint returned an unknown shape; expected {"results":[...]}, {"items":[...]}, {"webPages":{"value":[...]}} or {"organic_results":[...]}',
          );
        }
        const limited = hits.slice(0, limit).map((hit) => ({ ...hit, url: sanitizeUrl(hit.url) }));
        record({ id: "endpoint", ms: Date.now() - startedAt, ok: true });
        return limited;
      } catch (error) {
        record({
          id: "endpoint",
          ms: Date.now() - startedAt,
          ok: false,
          error: describeError(error, [key]),
          ...(error instanceof HttpError && [401, 402, 429].includes(error.status) ? { quota: error.status } : {}),
        });
        throw error;
      }
    },
  };
}
