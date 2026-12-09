/**
 * AnySearch — a plain JSON search API (`https://api.anysearch.com/v1/search`).
 *
 * Anonymous calls are metered on the server (about 1,000 a day); past that it answers HTTP 402.
 * The envelope also carries a business `code` that is 0 on success, so a non-zero code is a
 * failure even when HTTP says 200. Checking only the HTTP status would let a rate-limited request
 * look like "no results".
 */

import { MAX_BODY_CHARS, HttpError, readCapped } from "./http.js";
import { clipSnippet, dedupeHits, type SearchHit } from "./types.js";

export const ANYSEARCH_ENDPOINT = "https://api.anysearch.com/v1/search";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Parse one AnySearch payload. Throws for a business error or an undocumented shape. */
export function parseAnySearch(payload: unknown, limit: number): SearchHit[] {
  const envelope = asRecord(payload);
  if (!envelope) throw new Error("AnySearch response is not a JSON object");
  if (envelope.code !== undefined && envelope.code !== 0) {
    const message = typeof envelope.message === "string" ? envelope.message : String(envelope.code);
    throw new Error(`AnySearch returned an error: ${message}`);
  }
  const data = asRecord(envelope.data);
  const results = data?.results;
  if (!Array.isArray(results)) throw new Error("AnySearch response has no data.results");
  const hits: SearchHit[] = [];
  for (const raw of results) {
    const row = asRecord(raw);
    if (!row || typeof row.url !== "string" || row.url === "") continue;
    const title = typeof row.title === "string" && row.title.trim() !== "" ? row.title.trim() : "(untitled)";
    // `snippet` is the short form; `content` is the longer body and is used only when there is no
    // snippet, so a source never carries a wall of text.
    const snippet = typeof row.snippet === "string" && row.snippet.trim() !== ""
      ? row.snippet
      : typeof row.content === "string" ? row.content : "";
    hits.push({ title: title.slice(0, 200), url: row.url, snippet: clipSnippet(snippet) });
  }
  return dedupeHits(hits, limit);
}

export interface AnySearchInput {
  query: string;
  limit: number;
  key: string | null;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
}

export async function searchAnySearch(input: AnySearchInput): Promise<SearchHit[]> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "Nexon-Websearch/1.0",
  };
  if (input.key !== null && input.key !== "") headers.authorization = `Bearer ${input.key}`;
  const response = await input.fetchImpl(ANYSEARCH_ENDPOINT, {
    method: "POST",
    headers,
    body: JSON.stringify({ query: input.query, max_results: input.limit }),
    redirect: "manual",
    signal: input.signal,
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`AnySearch answered HTTP ${response.status} redirect`);
  }
  if (!response.ok) throw new HttpError(response.status);
  const raw = await readCapped(response, MAX_BODY_CHARS);
  if (raw.length > MAX_BODY_CHARS) throw new Error("AnySearch response exceeded 1 MiB");
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error("AnySearch did not return JSON");
  }
  return parseAnySearch(payload, input.limit);
}
