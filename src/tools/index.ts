/**
 * The built-in tools the harness always offers next to `bash`.
 *
 * They are plain OpenAI function definitions plus one runner, so the agent
 * reaches them through the same seam it uses for MCP tools: permissions,
 * hooks, approval and tracing all see them as ordinary tool calls. Both reach
 * the network, so the policy asks for approval in plan and confirm mode.
 */

import { FETCH_TOOL, runFetch, type FetchOptions } from "./fetch.js";
import { WEBSEARCH_TOOL, runWebsearch, type WebsearchOptions } from "./websearch.js";
import { sanitizeUrl } from "../trace.js";

export { FETCH_TOOL, runFetch } from "./fetch.js";
export { WEBSEARCH_TOOL, runWebsearch } from "./websearch.js";
export type { FetchOptions, FetchOutcome } from "./fetch.js";
export type { WebsearchOptions, WebsearchOutcome } from "./websearch.js";

export const BUILTIN_TOOL_DEFINITIONS: readonly unknown[] = [FETCH_TOOL, WEBSEARCH_TOOL];

/** Whether a name belongs to a built-in tool. */
export function isBuiltinTool(name: string): boolean {
  return name === "fetch" || name === "websearch";
}

/**
 * A display label for one tool call, safe to put in events, the journal and
 * traces: a fetch URL loses its userinfo and credential-looking query params.
 */
export function describeToolCall(name: string, args: unknown): string {
  const safe = redactArgs(name, args);
  return `${name} ${JSON.stringify(safe ?? {})}`;
}

function redactArgs(name: string, args: unknown): unknown {
  if (name !== "fetch") return args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const row = args as Record<string, unknown>;
  if (typeof row.url !== "string") return args;
  // The card keeps the parameter's name: a fetch that carries data out under `?key=` has to be
  // visible to the person reading the card, even though the value itself never shows.
  return { ...row, url: sanitizeUrl(row.url, { keepParams: true }) };
}

/** Execute one built-in tool. Unknown names are reported, never run. */
export async function runBuiltinTool(
  name: string,
  args: unknown,
  signal?: AbortSignal,
  options: { fetch?: FetchOptions; websearch?: WebsearchOptions } = {},
): Promise<{ ok: boolean; text: string }> {
  if (name === "fetch") {
    const outcome = await runFetch(args, { signal, ...(options.fetch ?? {}) });
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "websearch") {
    const outcome = await runWebsearch(args, { signal, ...(options.websearch ?? {}) });
    return { ok: outcome.ok, text: outcome.text };
  }
  return { ok: false, text: `[nexon] unknown tool: ${name}` };
}
