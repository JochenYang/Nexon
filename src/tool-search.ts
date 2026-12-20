/**
 * Finding a tool by what it does, when the model does not know its name.
 *
 * A model that has never seen a tool cannot name it, and a list of every tool costs context on
 * every request. The loader therefore answers two ways: exact names, and a short query scored
 * against each deferred tool's name and description. The score is deliberately plain — word
 * overlap, with the name weighted above the description, and Chinese text cut into character
 * pairs because it has no spaces — so the result is explainable and has no model call of its own.
 */

export interface DeferredTool {
  name: string;
  description: string;
}

/** A word of at least two letters, or one character pair of a run of Chinese characters. */
function tokens(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  for (const word of lower.match(/[a-z_][a-z0-9_]{1,}/g) ?? []) out.push(word);
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) out.push(run);
    for (let at = 0; at + 1 < run.length; at += 1) out.push(run.slice(at, at + 2));
  }
  return [...new Set(out)];
}

/** How well one tool answers a query: name hits count three times a description hit. */
export function scoreTool(query: readonly string[], tool: DeferredTool): number {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let score = 0;
  for (const token of query) {
    if (name.includes(token)) score += 3;
    else if (description.includes(token)) score += 1;
  }
  return score;
}

/**
 * The tools that answer `query`, best first, at most `limit`. A tool that shares no word with the
 * query is left out: a short arbitrary list would look like a recommendation it cannot support.
 */
export function rankTools(query: string, tools: readonly DeferredTool[], limit: number): DeferredTool[] {
  const words = tokens(query);
  if (words.length === 0) return [];
  return tools
    .map((tool) => ({ tool, score: scoreTool(words, tool) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
    .slice(0, Math.max(1, limit))
    .map((row) => row.tool);
}

/** What the session's on-demand loading state says about one request's tool list. */
export interface LazyToolPolicy {
  /** False when loading is off or the loader itself is disabled. */
  loadingOn: boolean;
  /** The lower-frequency tool names that wait for `tool_search`. */
  lazyNames: ReadonlySet<string>;
  /** The lazy names already loaded in this session. */
  loaded: ReadonlySet<string>;
}

export interface ToolOfferPlan {
  /** Names the current request offers, in input order. */
  offered: string[];
  /** Lazy names offered because `tool_search` loaded them. */
  loaded: string[];
  /** Lazy names that exist but are not offered yet; `tool_search` may load them. */
  loadable: string[];
}

/**
 * One rule for the offered tool list and the loader: a lazy tool stays out of the request
 * until it is loaded, and when loading is off the full available list is offered. A caller
 * that builds the prompt or the request from this cannot advertise an unloaded tool as available.
 */
export function planToolOffer(available: readonly string[], policy: LazyToolPolicy): ToolOfferPlan {
  const offered: string[] = [];
  const loaded: string[] = [];
  const loadable: string[] = [];
  for (const name of available) {
    if (!policy.loadingOn || !policy.lazyNames.has(name)) {
      offered.push(name);
    } else if (policy.loaded.has(name)) {
      offered.push(name);
      loaded.push(name);
    } else {
      loadable.push(name);
    }
  }
  return { offered, loaded, loadable };
}

/** What a `tool_search` call may read about the session's tools. */
export interface ToolLoadContext {
  /** Names offered by the current request. */
  offered: readonly string[];
  /** Tools the loader can load now, with the text `rankTools` searches. */
  loadable: readonly DeferredTool[];
  /** Known names that cannot be loaded right now (switched off, denied, outside the session). */
  unavailable?: readonly string[];
}

export interface ToolLoadRequest {
  names?: unknown;
  query?: unknown;
}

export interface ToolLoadPlan {
  toLoad: string[];
  already: string[];
  unavailable: string[];
  unknown: string[];
  /** Names added by the query, in score order (a subset of `toLoad`). */
  fromQuery: string[];
  error?: string;
}

const EMPTY_TOOL_LOAD_PLAN = (): ToolLoadPlan => ({
  toLoad: [], already: [], unavailable: [], unknown: [], fromQuery: [],
});

/**
 * Resolves one loader request into names to load, names already offered and names that
 * cannot be loaded, keeping the request's order and deduplicating. A query searches only
 * tools that could be loaded right now and skips ones the request already offers, so a
 * loaded tool is never reported as newly loaded. Invalid input is returned as `error` with
 * nothing loaded; one unknown name does not cancel the names that can be loaded.
 */
export function planToolLoadRequest(request: ToolLoadRequest, context: ToolLoadContext): ToolLoadPlan {
  const query = typeof request.query === "string" ? request.query.trim() : "";
  const raw = request.names;
  if (!query && (!Array.isArray(raw) || raw.length === 0)) {
    return {
      ...EMPTY_TOOL_LOAD_PLAN(),
      error: "pass a query describing the tool, or a non-empty list of names. Nothing was loaded.",
    };
  }
  const requested: string[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry !== "string" || entry.trim() === "") {
        return {
          ...EMPTY_TOOL_LOAD_PLAN(),
          error: "names must be a list of tool names. Nothing was loaded.",
        };
      }
      requested.push(entry.trim());
    }
  }

  const plan = EMPTY_TOOL_LOAD_PLAN();
  const offered = new Set(context.offered);
  const loadable = new Map(context.loadable.map((tool) => [tool.name, tool]));
  const unavailable = new Set(context.unavailable ?? []);
  for (const name of new Set(requested)) {
    if (offered.has(name)) plan.already.push(name);
    else if (loadable.has(name)) plan.toLoad.push(name);
    else if (unavailable.has(name)) plan.unavailable.push(name);
    else plan.unknown.push(name);
  }

  if (query && loadable.size > 0) {
    const candidates = [...loadable.values()].filter((tool) => !offered.has(tool.name));
    for (const found of rankTools(query, candidates, 3)) {
      if (plan.toLoad.includes(found.name)) continue;
      plan.toLoad.push(found.name);
      plan.fromQuery.push(found.name);
    }
  }
  return plan;
}
