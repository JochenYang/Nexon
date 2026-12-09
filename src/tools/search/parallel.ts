/**
 * Parallel — a hosted MCP endpoint (`https://mcp.parallel.ai/mcp`).
 *
 * The tool's text block is itself a JSON document:
 * `{ search_id, results: [{ url, title, publish_date, excerpts: [...] }] }`. The free tier is keyed
 * on `session_id`, so it must stay stable for the life of the process: a per-call value would
 * present every search as a new client and defeat the accounting the endpoint applies.
 */

import { callMcpTool } from "./mcp.js";
import { clipSnippet, dedupeHits, type SearchHit } from "./types.js";

export const PARALLEL_ENDPOINT = "https://mcp.parallel.ai/mcp";
const PARALLEL_TOOL = "web_search";

/** Stable for this process: Parallel's anonymous quota is counted per `session_id`. */
const SESSION_ID = `nexon-${process.pid.toString(36)}-${Date.now().toString(36)}`;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Parse Parallel's nested JSON payload. A wrong shape is an error, not "no results". */
export function parseParallel(text: string, limit: number): SearchHit[] {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("Parallel did not return valid JSON");
  }
  const root = asRecord(payload);
  if (!root) throw new Error("Parallel returned an unexpected shape");
  const results = root.results;
  if (!Array.isArray(results)) throw new Error("Parallel response has no results field");
  const hits: SearchHit[] = [];
  for (const raw of results) {
    const row = asRecord(raw);
    if (!row || typeof row.url !== "string" || row.url === "") continue;
    const title = typeof row.title === "string" && row.title.trim() !== "" ? row.title.trim() : "(untitled)";
    const excerpt = Array.isArray(row.excerpts)
      ? row.excerpts.find((item): item is string => typeof item === "string" && item.trim() !== "")
      : undefined;
    hits.push({
      title: title.slice(0, 200),
      url: row.url,
      snippet: typeof excerpt === "string" ? clipSnippet(excerpt) : "",
      ...(typeof row.publish_date === "string" && row.publish_date !== ""
        ? { publishedAt: row.publish_date.slice(0, 60) }
        : {}),
    });
  }
  return dedupeHits(hits, limit);
}

export interface ParallelInput {
  query: string;
  limit: number;
  key: string | null;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
}

export async function searchParallel(input: ParallelInput): Promise<SearchHit[]> {
  const text = await callMcpTool({
    endpoint: PARALLEL_ENDPOINT,
    tool: PARALLEL_TOOL,
    args: {
      objective: input.query,
      search_queries: [input.query],
      session_id: SESSION_ID,
    },
    ...(input.key !== null && input.key !== "" ? { headers: { "x-api-key": input.key } } : {}),
    fetchImpl: input.fetchImpl,
    signal: input.signal,
  });
  return parseParallel(text, input.limit);
}
