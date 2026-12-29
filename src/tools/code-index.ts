/**
 * `code_index_lookup`, `code_index_map` and `code_index_status`: read-only views of the project's
 * code index (symbols, callers, callees, impact, outline, import cycles, affected tests, a
 * repository map and the index state). All three run in the project's worker own thread; this
 * module holds their model-facing schemas and the dispatch into the manager.
 *
 * The tools are offered only when the code index is turned on in settings, the session's folder
 * is a trusted local project, the engine capability check passed and the session's files are on
 * this computer (a session whose file tools run over SSH has no local index).
 */
import type { CodeIndexManager, CodeIndexToolName } from "../code-index/manager.js";

export const CODE_INDEX_TOOL_NAMES: ReadonlySet<string> = new Set<CodeIndexToolName>([
  "code_index_status",
  "code_index_lookup",
  "code_index_map",
]);

const OPERATIONS = ["search", "symbol", "callers", "callees", "impact", "outline", "cycles", "affected"] as const;

const LOOKUP_PARAMETERS = {
  operation: {
    type: "string",
    enum: [...OPERATIONS],
    description:
      "search: symbols by name, or the places that use a name no symbol carries; symbol: one symbol with callers/callees/imports; "
      + "callers/callees: direct relationships; impact: transitive dependents up to depth; outline: symbols of one file in source order; "
      + "cycles: import cycles among files; affected: the test files that depend on given files.",
  },
  query: {
    type: "string",
    description:
      "search only: symbol name, prefix, or words in any order (\"parse config\", \"gift card redeem\"). "
      + "When no name holds every word, the longest ones anchor a partial-match search, best match first. "
      + "When no symbol carries the name, search lists where it is used: calls and type names from the index, and for JS/TS the "
      + "property reads (obj.field), the object keys ({ field }, also when destructuring), the attribute names of JSX elements and the "
      + "members of types of that name, found by scanning the source. Variables and parameters and words in strings are not in the "
      + "graph. Required for search.",
  },
  name: { type: "string", description: "symbol/callers/callees/impact only: bare symbol name. Required for those operations." },
  files: {
    type: "string",
    description: "affected only: \"/\"-separated paths relative to the workspace root, comma-separated, at most 50. Required for affected.",
  },
  file: {
    type: "string",
    description: "Path relative to the workspace root with \"/\" separators. Required for outline; optional elsewhere to pick one of several same-named symbols.",
  },
  depth: { type: "integer", minimum: 1, maximum: 6, description: "impact and affected only: relationship hops to follow. impact defaults to 2, affected to 3." },
  limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum rows returned; for cycles it is the number of cycles, for affected the test files. Default 20." },
  budget: { type: "integer", minimum: 200, maximum: 4000, description: "Token budget for the result. Default 1500." },
  body: { type: "boolean", description: "symbol only: include the source body (inline when at most 30 lines, otherwise a Read line with offset/limit). Default false." },
};

export const CODE_INDEX_LOOKUP_TOOL = {
  type: "function",
  function: {
    name: "code_index_lookup",
    description:
      "Locate symbols and relationships in the project's code index. Use this INSTEAD of Grep to find where a function/class/variable is defined, "
      + "who calls or uses it, what it calls, or what a change impacts. One line per symbol with exact file:line ranges; read only those ranges afterwards. "
      + "operation=search needs query; symbol/callers/callees/impact need name (add file to disambiguate); outline needs file. "
      + "cycles lists import cycles; affected lists the test files that depend on given files (files=...). "
      + "symbol with body=true returns the definition source in the same call. "
      + "Relations are marked: = import-resolved, ~ unique-name, ? unresolved/dynamic — verify ? with Grep if it matters. "
      + "The index may lag a few seconds after external edits; code_index_status reports staleness.",
    parameters: {
      type: "object",
      properties: LOOKUP_PARAMETERS,
      required: ["operation"],
    },
  },
};

export const CODE_INDEX_MAP_TOOL = {
  type: "function",
  function: {
    name: "code_index_map",
    description:
      "Repository map: directories -> files -> key symbols, ranked by reference count and cut to a token budget. "
      + "Use this INSTEAD of Glob plus reading file heads when you need to see what a project or directory contains. Symbols only, no source.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Limit the map to this directory or file (relative to the workspace root). Default: whole repository." },
        budget: { type: "integer", minimum: 200, maximum: 4000, description: "Token budget for the map. Default 1200." },
      },
    },
  },
};

export const CODE_INDEX_STATUS_TOOL = {
  type: "function",
  function: {
    name: "code_index_status",
    description:
      "Code index status for this project: ready/building/empty, file and symbol counts, covered languages, stale files. "
      + "Call it first when unsure whether the index is usable; refresh=true forces an incremental sync. "
      + "When the project is not indexed, fall back to Read/Grep.",
    parameters: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "Force an incremental sync (mtime scan + pending edits) before reporting." },
      },
    },
  },
};

export const CODE_INDEX_TOOL_DEFINITIONS: readonly unknown[] = [
  CODE_INDEX_LOOKUP_TOOL,
  CODE_INDEX_MAP_TOOL,
  CODE_INDEX_STATUS_TOOL,
];

/** Whether a name is one of the three code-index tools. */
export function isCodeIndexTool(name: string): boolean {
  return CODE_INDEX_TOOL_NAMES.has(name);
}

export interface CodeIndexToolOptions {
  manager: CodeIndexManager;
  /** The session's folder: the only root the index reads. */
  root: string;
  signal?: AbortSignal;
}

/** Run one code-index tool for a session. */
export async function runCodeIndexTool(
  name: CodeIndexToolName,
  args: unknown,
  options: CodeIndexToolOptions,
): Promise<{ ok: boolean; text: string }> {
  return options.manager.runTool(name, args, options.root, options.signal);
}
