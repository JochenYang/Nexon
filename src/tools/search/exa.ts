/**
 * Exa — a hosted MCP endpoint (`https://mcp.exa.ai/mcp`), anonymous at a rate-limited tier and
 * keyed above it. A user key goes in the `x-api-key` header.
 *
 * The tool answers with a plain-text block, one result per group:
 *
 *   Title: <title>
 *   URL: <url>
 *   Published: <date|N/A>
 *   Author: <name|N/A>
 *   Highlights:
 *   <highlight lines…>
 *
 * The parser is line-oriented so a result missing its `Published` line still yields a hit, and
 * `N/A` placeholders are treated as absent.
 */

import { callMcpTool } from "./mcp.js";
import { clipSnippet, dedupeHits, type SearchHit } from "./types.js";

export const EXA_ENDPOINT = "https://mcp.exa.ai/mcp";
const EXA_TOOL = "web_search_exa";

/** True for a real ISO-ish date; filters Exa's `N/A` and free-text placeholders. */
function isDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}/.test(value);
}

/** Parse Exa's text block into hits. Groups start at each `Title:` line. */
export function parseExa(text: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const block of text.split(/\n(?=Title:)/)) {
    const url = /^URL: (\S+)$/m.exec(block)?.[1];
    if (url === undefined) continue;
    const title = /^Title: (.+)$/m.exec(block)?.[1]?.trim() || "(untitled)";
    const published = /^Published: (.+)$/m.exec(block)?.[1]?.trim();
    // Highlights run until the next section or the end; `...` is Exa's elision marker.
    const highlight = block
      .split(/^Highlights:$/m)[1]
      ?.split(/\r?\n/)
      .filter((line) => line.trim() !== "" && !line.trim().startsWith("..."))
      .slice(0, 3)
      .join(" ")
      .trim();
    hits.push({
      title: title.slice(0, 200),
      url,
      snippet: highlight === undefined || highlight === "" ? "" : clipSnippet(highlight),
      ...(published !== undefined && isDate(published) ? { publishedAt: published } : {}),
    });
  }
  return dedupeHits(hits, limit);
}

export interface ExaInput {
  query: string;
  limit: number;
  key: string | null;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
}

export async function searchExa(input: ExaInput): Promise<SearchHit[]> {
  const text = await callMcpTool({
    endpoint: EXA_ENDPOINT,
    tool: EXA_TOOL,
    args: { query: input.query, numResults: input.limit },
    ...(input.key !== null && input.key !== "" ? { headers: { "x-api-key": input.key } } : {}),
    fetchImpl: input.fetchImpl,
    signal: input.signal,
  });
  return parseExa(text, input.limit);
}
