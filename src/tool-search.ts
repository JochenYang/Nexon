/**
 * Finding a tool by what it does, when the model does not know its name.
 *
 * A model that has never seen a tool cannot name it, and a list of every tool costs context on
 * every request. The loader therefore answers two ways: exact names, and a short query scored
 * with BM25 over each deferred tool's name, description and JSON schema text. Chinese runs are
 * indexed as character pairs because they have no spaces. The scoring stays deterministic and
 * explainable: no model call, no external index.
 */

export interface DeferredTool {
  name: string;
  description: string;
  /** Optional JSON schema; keys, descriptions and enum values are indexed with the tool. */
  schema?: unknown;
  /** Optional namespace (for MCP tools, `mcp__<server>`). */
  namespace?: string;
}

const BM25_K1 = 1.5;
const BM25_B = 0.6;
const NAME_WEIGHT = 3;
const DESCRIPTION_WEIGHT = 1;
const SCHEMA_WEIGHT = 0.5;
const MAX_FIELD_TOKENS = 400;
const MAX_SCHEMA_CHARS = 8_000;

/** Words of at least two ASCII letters, plus adjacent character pairs of each Chinese run. */
function tokenize(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  for (const word of lower.match(/[a-z_][a-z0-9_]{1,}/g) ?? []) out.push(word);
  for (const run of lower.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? []) {
    if (run.length === 1) {
      out.push(run);
      continue;
    }
    for (let at = 0; at + 1 < run.length; at += 1) out.push(run.slice(at, at + 2));
  }
  return out;
}

/** Unique tokens of a query, in first-seen order. */
function queryTokens(query: string): string[] {
  return [...new Set(tokenize(query))];
}

/** Text carried inside a JSON schema: property keys, descriptions, enum values and defaults. */
function schemaStrings(value: unknown, out: string[], seen: WeakSet<object>, depth = 0): void {
  if (depth > 8 || out.length >= 200) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) schemaStrings(item, out, seen, depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out.push(key);
    schemaStrings(entry, out, seen, depth + 1);
  }
}

function schemaText(schema: unknown): string {
  if (schema === undefined) return "";
  const parts: string[] = [];
  schemaStrings(schema, parts, new WeakSet());
  return parts.join(" ").slice(0, MAX_SCHEMA_CHARS);
}

interface TokenizedTool {
  counts: Map<string, number>;
  length: number;
}

function weightedTokens(tokens: readonly string[], weight: number, counts: Map<string, number>): number {
  let length = 0;
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + weight);
    length += weight;
  }
  return length;
}

function tokenizeTool(tool: DeferredTool): TokenizedTool {
  const counts = new Map<string, number>();
  const nameTokens = tokenize(tool.name).slice(0, MAX_FIELD_TOKENS);
  const descriptionTokens = tokenize(tool.description ?? "").slice(0, MAX_FIELD_TOKENS);
  const schemaTokens = tokenize(schemaText(tool.schema)).slice(0, MAX_FIELD_TOKENS);
  let length = 0;
  length += weightedTokens(nameTokens, NAME_WEIGHT, counts);
  length += weightedTokens(descriptionTokens, DESCRIPTION_WEIGHT, counts);
  length += weightedTokens(schemaTokens, SCHEMA_WEIGHT, counts);
  return { counts, length };
}

/** How well one tool answers a query: name hits count three times a description hit. */
export function scoreTool(query: readonly string[], tool: DeferredTool): number {
  const name = tool.name.toLowerCase();
  const description = (tool.description ?? "").toLowerCase();
  const schema = schemaText(tool.schema).toLowerCase();
  let score = 0;
  for (const raw of query) {
    const token = raw.toLowerCase();
    if (!token) continue;
    if (name.includes(token)) score += NAME_WEIGHT;
    else if (description.includes(token)) score += DESCRIPTION_WEIGHT;
    else if (schema.includes(token)) score += SCHEMA_WEIGHT;
  }
  return score;
}

interface RankedTool {
  tool: DeferredTool;
  score: number;
}

function rankedTools(query: string, tools: readonly DeferredTool[]): RankedTool[] {
  const words = queryTokens(query);
  if (words.length === 0 || tools.length === 0) return [];
  const docs = tools.map((tool) => tokenizeTool(tool));
  const documentFrequency = new Map<string, number>();
  for (const doc of docs) {
    for (const token of doc.counts.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const total = tools.length;
  const averageLength = docs.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, total);
  const rows: RankedTool[] = [];
  for (let index = 0; index < tools.length; index += 1) {
    const doc = docs[index]!;
    const tool = tools[index]!;
    let score = 0;
    for (const token of words) {
      const df = documentFrequency.get(token) ?? 0;
      const tf = doc.counts.get(token) ?? 0;
      if (df === 0 || tf === 0) continue;
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
      const norm = 1 - BM25_B + BM25_B * (doc.length / Math.max(1e-9, averageLength));
      score += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm));
    }
    if (score > 0) rows.push({ tool, score });
  }
  rows.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  return rows;
}

/**
 * The tools that answer `query`, best first, at most `limit`. A tool that shares no word with the
 * query is left out: a short arbitrary list would look like a recommendation it cannot support.
 */
export function rankTools(query: string, tools: readonly DeferredTool[], limit: number): DeferredTool[] {
  if (queryTokens(query).length === 0) return [];
  return rankedTools(query, tools)
    .slice(0, Math.max(1, limit))
    .map((row) => row.tool);
}

/** The MCP server namespace of a qualified tool name (`mcp__<server>`), or null. */
export function toolNamespace(name: string): string | null {
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice("mcp__".length);
  const separator = rest.indexOf("__");
  if (separator <= 0 || separator + 2 >= rest.length) return null;
  return `mcp__${rest.slice(0, separator)}`;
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
  namespace?: unknown;
  limit?: unknown;
  offset?: unknown;
}

export interface ToolLoadPlan {
  toLoad: string[];
  already: string[];
  unavailable: string[];
  unknown: string[];
  /** Names added by the query, in score order (a subset of `toLoad`). */
  fromQuery: string[];
  error?: string;
  /** Names that matched but did not fit this page. Present on valid plans. */
  deferred?: string[];
  /** Namespace filter that was applied, when one was requested. */
  namespace?: string;
  /** Exact names selected through `select:<name>,<name>`, when used. */
  selected?: string[];
  offset?: number;
  limit?: number;
  total?: number;
  hasMore?: boolean;
  nextOffset?: number | null;
}

const EMPTY_TOOL_LOAD_PLAN = (): ToolLoadPlan => ({
  toLoad: [], already: [], unavailable: [], unknown: [], fromQuery: [],
});

/** The default number of query matches loaded by one call. */
export const TOOL_SEARCH_DEFAULT_QUERY_LIMIT = 3;
/** The default number of exact names loaded by one call. */
export const TOOL_SEARCH_DEFAULT_NAMES_LIMIT = 20;
/** Hard cap on one loader page, whatever the caller asks for. */
export const TOOL_SEARCH_MAX_PAGE_SIZE = 20;

const NAMESPACE_RE = /^mcp__[A-Za-z0-9_-]+$/;

function parsePositiveInteger(value: unknown, field: string): number | string {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    return `${field} must be a positive integer. Nothing was loaded.`;
  }
  return value;
}

function parseNonNegativeInteger(value: unknown, field: string): number | string {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return `${field} must be a non-negative integer. Nothing was loaded.`;
  }
  return value;
}

function matchesNamespace(tool: DeferredTool, namespace: string): boolean {
  if (tool.namespace !== undefined) return tool.namespace === namespace;
  return toolNamespace(tool.name) === namespace;
}

/**
 * Resolves one loader request into names to load, names already offered and names that
 * cannot be loaded, keeping the request's order and deduplicating. A query searches only
 * tools that could be loaded right now and skips ones the request already offers, so a
 * loaded tool is never reported as newly loaded. Invalid input is returned as `error` with
 * nothing loaded; one unknown name does not cancel the names that can be loaded.
 *
 * `namespace` restricts query and name selection to one MCP server prefix (`mcp__<server>`);
 * with no query or names, it lists that server's loadable tools in name order.
 * `query: "select:<name>,<name>"` selects exact names like `names`. `limit`/`offset` page the
 * loadable matches; one page is capped by `TOOL_SEARCH_MAX_PAGE_SIZE`.
 */
export function planToolLoadRequest(request: ToolLoadRequest, context: ToolLoadContext): ToolLoadPlan {
  const rawQuery = typeof request.query === "string" ? request.query.trim() : "";
  const raw = request.names;

  let namespace: string | undefined;
  if (request.namespace !== undefined && request.namespace !== null && request.namespace !== "") {
    if (typeof request.namespace !== "string" || !NAMESPACE_RE.test(request.namespace.trim())) {
      return {
        ...EMPTY_TOOL_LOAD_PLAN(),
        error: 'namespace must be a server prefix like "mcp__<server>". Nothing was loaded.',
      };
    }
    namespace = request.namespace.trim();
  }

  let offset = 0;
  if (request.offset !== undefined && request.offset !== null) {
    const parsed = parseNonNegativeInteger(request.offset, "offset");
    if (typeof parsed === "string") return { ...EMPTY_TOOL_LOAD_PLAN(), error: parsed };
    offset = parsed;
  }
  let explicitLimit: number | undefined;
  if (request.limit !== undefined && request.limit !== null) {
    const parsed = parsePositiveInteger(request.limit, "limit");
    if (typeof parsed === "string") return { ...EMPTY_TOOL_LOAD_PLAN(), error: parsed };
    explicitLimit = Math.min(parsed, TOOL_SEARCH_MAX_PAGE_SIZE);
  }

  let query = rawQuery;
  let selected: string[] = [];
  const select = /^select:(.*)$/is.exec(query);
  if (select) {
    selected = select[1]!.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
    query = "";
    if (selected.length === 0 && (!Array.isArray(raw) || raw.length === 0)) {
      return {
        ...EMPTY_TOOL_LOAD_PLAN(),
        error: "select: needs one or more tool names. Nothing was loaded.",
      };
    }
  }
  const limit = explicitLimit ?? (query ? TOOL_SEARCH_DEFAULT_QUERY_LIMIT : TOOL_SEARCH_DEFAULT_NAMES_LIMIT);
  // A namespace on its own lists that MCP server's loadable tools in name order, pageable with
  // limit/offset: the prompt and the schema both offer a namespace as a way to reach one server.
  if (!query && selected.length === 0 && (!Array.isArray(raw) || raw.length === 0) && !namespace) {
    return {
      ...EMPTY_TOOL_LOAD_PLAN(),
      error: "pass a query describing the tool, a non-empty list of names, or a namespace to list one server. Nothing was loaded.",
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
      const name = entry.trim();
      // `select:<name>,<name>` is accepted in `names` too, matching the query form.
      const inline = /^select:(.*)$/is.exec(name);
      if (inline) {
        const listed = inline[1]!.split(",").map((item) => item.trim()).filter((item) => item !== "");
        if (listed.length === 0) {
          return {
            ...EMPTY_TOOL_LOAD_PLAN(),
            error: "select: needs one or more tool names. Nothing was loaded.",
          };
        }
        requested.push(...listed);
      } else {
        requested.push(name);
      }
    }
  }
  for (const entry of selected) requested.push(entry);

  const offered = new Set(context.offered);
  const loadableAll = new Map(context.loadable.map((tool) => [tool.name, tool]));
  const unavailableKnown = new Set(context.unavailable ?? []);
  const plan = EMPTY_TOOL_LOAD_PLAN();
  const exactCandidates: string[] = [];
  const seenRequested = new Set<string>();
  for (const name of requested) {
    if (seenRequested.has(name)) continue;
    seenRequested.add(name);
    if (offered.has(name)) {
      plan.already.push(name);
    } else if (loadableAll.has(name)) {
      const tool = loadableAll.get(name)!;
      if (namespace && !matchesNamespace(tool, namespace)) plan.unavailable.push(name);
      else exactCandidates.push(name);
    } else if (unavailableKnown.has(name)) {
      plan.unavailable.push(name);
    } else {
      plan.unknown.push(name);
    }
  }

  // Rank over every loadable tool, including ones already offered: the match list must stay the
  // same between pages, or offset=nextOffset would skip tools that a previous page just loaded
  // (loaded tools leave the offered-candidates set). Offered entries in a page are reported as
  // already available and never loaded again.
  const queryMatches: string[] = [];
  if (query && loadableAll.size > 0) {
    const candidates = [...loadableAll.values()].filter((tool) =>
      !seenRequested.has(tool.name)
      && (!namespace || matchesNamespace(tool, namespace)));
    for (const found of rankedTools(query, candidates)) queryMatches.push(found.tool.name);
  } else if (!query && namespace && requested.length === 0 && loadableAll.size > 0) {
    for (const tool of [...loadableAll.values()]
      .filter((entry) => matchesNamespace(entry, namespace))
      .sort((a, b) => a.name.localeCompare(b.name))) {
      queryMatches.push(tool.name);
    }
  }

  const sequence = [...exactCandidates, ...queryMatches];
  const page = sequence.slice(offset, offset + limit);
  for (const name of page) {
    if (offered.has(name)) {
      if (!plan.already.includes(name)) plan.already.push(name);
    } else {
      plan.toLoad.push(name);
    }
  }
  // `fromQuery` names tools added by a text search; a namespace-only listing is not a query hit.
  const querySet = new Set(query ? queryMatches : []);
  plan.fromQuery = plan.toLoad.filter((name) => querySet.has(name));
  const deferred = sequence.slice(offset + limit);
  const hasMore = offset + page.length < sequence.length;
  plan.deferred = deferred;
  if (namespace !== undefined) plan.namespace = namespace;
  if (selected.length > 0) plan.selected = selected;
  plan.offset = offset;
  plan.limit = limit;
  plan.total = sequence.length;
  plan.hasMore = hasMore;
  plan.nextOffset = hasMore ? offset + page.length : null;
  return plan;
}
