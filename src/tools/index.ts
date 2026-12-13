/**
 * The built-in tools the harness always offers next to `bash`.
 *
 * They are plain OpenAI function definitions plus one runner, so the agent
 * reaches them through the same seam it uses for MCP tools: permissions,
 * hooks, approval and tracing all see them as ordinary tool calls. `fetch` and
 * `websearch` reach the network; the five file tools stay inside the workdir.
 */

import type { ContentPart } from "../types.js";
import { sanitizeUrl } from "../trace.js";
import { blockedNetworkUrl } from "../policy.js";
import { AGENT_TOOL, BASH_TOOL, SEND_MESSAGE_TOOL, TOOL_SEARCH_TOOL } from "../prompt.js";
import { FETCH_TOOL, runFetch, type FetchOptions } from "./fetch.js";
import { WEBSEARCH_TOOL, runWebsearch, type WebsearchOptions } from "./websearch.js";
import { READ_TOOL, runRead } from "./read.js";
import { WRITE_TOOL, runWrite } from "./write.js";
import { EDIT_TOOL, runEdit } from "./edit.js";
import { GREP_TOOL, runGrep } from "./grep.js";
import { FIND_TOOL, runFind } from "./find.js";
import { MEMORY_TOOL, runMemory, type MemoryToolOutcome } from "./memory.js";
import { SESSION_SEARCH_TOOL, runSessionSearch, type SessionSearchOptions, type SessionSearchOutcome } from "./session-search.js";
import { SCHEDULE_TOOL, runScheduleTool, type ScheduleToolOptions, type ScheduleToolOutcome } from "./schedule.js";
import { BROWSER_TOOL, runBrowser, type BrowserBridge, type BrowserOutcome } from "./browser.js";
import type { MemoryOptions } from "../memory.js";

export { FETCH_TOOL, runFetch } from "./fetch.js";
export { WEBSEARCH_TOOL, runWebsearch, searchEndpointOf } from "./websearch.js";
export { READ_TOOL, runRead } from "./read.js";
export { WRITE_TOOL, runWrite } from "./write.js";
export { EDIT_TOOL, runEdit } from "./edit.js";
export { GREP_TOOL, runGrep } from "./grep.js";
export { FIND_TOOL, runFind } from "./find.js";
export { MEMORY_TOOL, runMemory } from "./memory.js";
export { SESSION_SEARCH_TOOL, runSessionSearch } from "./session-search.js";
export { SCHEDULE_TOOL, runScheduleTool } from "./schedule.js";
export { BROWSER_TOOL, runBrowser } from "./browser.js";
export type { MemoryToolOutcome } from "./memory.js";
export type { SessionSearchOptions, SessionSearchOutcome } from "./session-search.js";
export type { ScheduleToolOptions, ScheduleToolOutcome } from "./schedule.js";
export type { BrowserBridge, BrowserOutcome } from "./browser.js";
export type { FetchOptions, FetchOutcome } from "./fetch.js";
export type { WebsearchOptions, WebsearchOutcome } from "./websearch.js";
export type { ReadOptions, ReadOutcome } from "./read.js";
export type { WriteOptions, WriteOutcome } from "./write.js";
export type { EditOptions, EditOutcome } from "./edit.js";
export type { GrepOptions, GrepOutcome } from "./grep.js";
export type { FindOptions, FindOutcome } from "./find.js";

const FILE_TOOLS = new Set(["read", "write", "edit", "grep", "find"]);

/** Whether a name is one of the five file tools, which answer to `decideBuiltinTool`. */
export function isFileTool(name: string): boolean {
  return FILE_TOOLS.has(name);
}

export const BUILTIN_TOOL_DEFINITIONS: readonly unknown[] = [
  READ_TOOL,
  WRITE_TOOL,
  EDIT_TOOL,
  GREP_TOOL,
  FIND_TOOL,
  FETCH_TOOL,
  WEBSEARCH_TOOL,
  MEMORY_TOOL,
  SESSION_SEARCH_TOOL,
  SCHEDULE_TOOL,
  // Always offered, even when this service has no browser attached: the desktop registers its
  // bridge after the service starts, and a call before that states why instead of hiding the tool.
  BROWSER_TOOL,
];

/**
 * The built-in definitions for one session. `websearch` is left out when it cannot work, and
 * `memory` when the folder is not trusted, so a model is never offered a tool that can only fail:
 * it would spend a turn on it. `sessionSearch` and `schedule` are off unless the caller asks for
 * them: only the assistant session carries them, so every other conversation keeps its tool list.
 * `browser` is left out when no desktop bridge is attached: every other caller (CLI, TUI, a
 * standalone service) would only be able to fail with it.
 */
export function builtinToolDefinitions(opts: {
  websearch?: boolean;
  memory?: boolean;
  sessionSearch?: boolean;
  schedule?: boolean;
  browser?: boolean;
} = {}): unknown[] {
  return BUILTIN_TOOL_DEFINITIONS.filter((definition) => {
    const fn = definition && typeof definition === "object"
      ? (definition as { function?: { name?: unknown } }).function
      : undefined;
    if (fn?.name === "websearch") return opts.websearch !== false;
    if (fn?.name === "memory") return opts.memory !== false;
    if (fn?.name === "session_search") return opts.sessionSearch === true;
    if (fn?.name === "schedule") return opts.schedule === true;
    if (fn?.name === "browser") return opts.browser !== false;
    return true;
  });
}

/** Whether a name belongs to a built-in tool. */
export function isBuiltinTool(name: string): boolean {
  return isFileTool(name) || name === "fetch" || name === "websearch" || name === "memory"
    || name === "session_search" || name === "schedule" || name === "browser";
}

/** The model-facing name of one tool definition, or null for a shape we do not recognize. */
export function toolDefinitionName(definition: unknown): string | null {
  const fn = definition && typeof definition === "object"
    ? (definition as { function?: { name?: unknown } }).function
    : undefined;
  return typeof fn?.name === "string" ? fn.name : null;
}

export interface BuiltinToolSummary {
  name: string;
  description: string;
}

/**
 * Every tool Nexon itself provides, in a stable order for the settings page. `websearch` is
 * always listed, even when it cannot work in this folder: the settings page still needs its row.
 * The loader is listed too, so it can be seen and switched off like any other built-in.
 */
export function builtinToolSummaries(): BuiltinToolSummary[] {
  return [AGENT_TOOL(), SEND_MESSAGE_TOOL(), BASH_TOOL(), ...BUILTIN_TOOL_DEFINITIONS, TOOL_SEARCH_TOOL()].flatMap((definition) => {
    const name = toolDefinitionName(definition);
    if (name === null) return [];
    const description = (definition as { function?: { description?: unknown } }).function?.description;
    return [{ name, description: typeof description === "string" ? description : "" }];
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function textBytes(value: unknown): number {
  return typeof value === "string" ? Buffer.byteLength(value, "utf8") : 0;
}

/**
 * A display label for one tool call, safe to put in events, the journal and
 * traces. A fetch URL loses its userinfo and credential-looking query params;
 * write and edit never show the content being written, only the path, the
 * number of edits and the number of bytes.
 */
export function describeToolCall(name: string, args: unknown): string {
  const safe = redactArgs(name, args);
  return `${name} ${JSON.stringify(safe ?? {})}`;
}

function redactArgs(name: string, args: unknown): unknown {
  if (!isRecord(args)) return args;
  if (name === "write") {
    return { path: args.path, bytes: textBytes(args.content) };
  }
  if (name === "edit") {
    const edits = Array.isArray(args.edits) ? args.edits : [];
    const bytes = edits.reduce((sum, edit) => sum + (isRecord(edit) ? textBytes(edit.newText) : 0), 0);
    return { path: args.path, edits: edits.length, bytes };
  }
  // A memory entry's body is what the model wrote for itself; the card and the journal carry the
  // call, not a second copy of the text.
  if (name === "memory") {
    return { action: args.action, name: args.name, type: args.type, bytes: textBytes(args.body) };
  }
  // Browser text typed into a page may be a password, so only its length is shown. Clicked text is
  // the page's own label and is what an approval card needs to say.
  if (name === "browser") {
    const action = args.action;
    return {
      action,
      ...(typeof args.url === "string" ? { url: sanitizeUrl(args.url, { keepParams: true }) } : {}),
      ...(typeof args.label === "string" ? { label: args.label } : {}),
      ...(action === "click" && typeof args.text === "string" ? { text: args.text } : {}),
      ...(action === "type" && typeof args.text === "string" ? { chars: args.text.length } : {}),
    };
  }
  if (name !== "fetch") return args;
  if (typeof args.url !== "string") return args;
  // The card keeps the parameter's name: a fetch that carries data out under `?key=` has to be
  // visible to the person reading the card, even though the value itself never shows.
  return { ...args, url: sanitizeUrl(args.url, { keepParams: true }) };
}

export interface BuiltinToolOptions {
  fetch?: FetchOptions;
  websearch?: WebsearchOptions;
  /** The session workdir; required by the five file tools. */
  workdir?: string;
  /** Which home and folder the memory tool works in; trust is resolved from them. */
  memory?: MemoryOptions;
  /** Where `session_search` reads saved sessions from. */
  sessionSearch?: SessionSearchOptions;
  /** The scheduler `schedule` drives, when this session has one. */
  schedule?: ScheduleToolOptions;
  /** The desktop app's browser bridge, when this service was started by the desktop app. */
  browser?: { bridge: BrowserBridge | null; fetch?: typeof fetch };
}

export interface BuiltinToolOutcome {
  ok: boolean;
  text: string;
  /** Image parts a tool returns next to its text (read of an image). */
  parts?: ContentPart[];
}

function missingWorkdir(name: string): BuiltinToolOutcome {
  return { ok: false, text: `[${name}] the working directory is not configured.` };
}

/** Execute one built-in tool. Unknown names are reported, never run. */
export async function runBuiltinTool(
  name: string,
  args: unknown,
  signal?: AbortSignal,
  options: BuiltinToolOptions = {},
): Promise<BuiltinToolOutcome> {
  if (name === "read") {
    if (!options.workdir) return missingWorkdir(name);
    return runRead(args, { workdir: options.workdir, signal });
  }
  if (name === "write") {
    if (!options.workdir) return missingWorkdir(name);
    return runWrite(args, { workdir: options.workdir, signal });
  }
  if (name === "edit") {
    if (!options.workdir) return missingWorkdir(name);
    return runEdit(args, { workdir: options.workdir, signal });
  }
  if (name === "grep") {
    if (!options.workdir) return missingWorkdir(name);
    return runGrep(args, { workdir: options.workdir, signal });
  }
  if (name === "find") {
    if (!options.workdir) return missingWorkdir(name);
    return runFind(args, { workdir: options.workdir, signal });
  }
  if (name === "fetch") {
    // The gate hears the label, not these arguments, so the destination is checked again here:
    // this runner is also reached by an embedder that calls it directly. `websearch` is not
    // filtered: its destinations are the operator's configured endpoint and the engines compiled
    // into this build, not a host this call names.
    const url = isRecord(args) && typeof args.url === "string" ? args.url : "";
    const blocked = url ? blockedNetworkUrl(url) : [];
    if (blocked.length > 0) {
      const list = blocked.map((host) => `"${host}"`).join(", ");
      return {
        ok: false,
        text: `[fetch] ${list} is not on the network allowlist (NEXON_NETWORK_ALLOWLIST); nothing was fetched. Add the host there or use one that is listed.`,
      };
    }
    const outcome = await runFetch(args, { signal, ...(options.fetch ?? {}) });
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "websearch") {
    const outcome = await runWebsearch(args, { signal, ...(options.websearch ?? {}) });
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "memory") {
    const outcome: MemoryToolOutcome = runMemory(args, options.memory ?? {});
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "session_search") {
    if (!options.sessionSearch) return { ok: false, text: "[session_search] the session store is not configured." };
    const outcome: SessionSearchOutcome = runSessionSearch(args, options.sessionSearch);
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "schedule") {
    if (!options.schedule) return { ok: false, text: "[schedule] scheduling is not configured." };
    const outcome: ScheduleToolOutcome = runScheduleTool(args, options.schedule);
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "browser") {
    const outcome: BrowserOutcome = await runBrowser(args, {
      signal,
      ...(options.browser ?? { bridge: null }),
    });
    return { ok: outcome.ok, text: outcome.text };
  }
  return { ok: false, text: `[nexon] unknown tool: ${name}` };
}
