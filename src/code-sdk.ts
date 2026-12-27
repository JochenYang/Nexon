/**
 * The `tools:sdk` prompt section for the `code` tool: one deterministic TypeScript-like declaration
 * per inner tool, built from the same OpenAI function definitions the model already receives.
 * Sorted by name so an unchanged tool set produces byte-identical prompt text (the prefix cache
 * then stays valid between turns).
 */

interface ToolSchemaNode {
  type?: string | string[];
  properties?: Record<string, ToolSchemaNode>;
  items?: ToolSchemaNode;
  required?: string[];
  enum?: unknown[];
  const?: unknown;
  anyOf?: ToolSchemaNode[];
  oneOf?: ToolSchemaNode[];
  description?: string;
}

const MAX_DESCRIPTION_CHARS = 180;
const MAX_SIGNATURE_CHARS = 900;

function collapseProse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function capProse(text: string, maxChars: number): string {
  const collapsed = collapseProse(text);
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function renderLiteral(value: unknown): string {
  return JSON.stringify(value);
}

function schemaToTs(node: unknown, depth = 0): string {
  if (!node || typeof node !== "object" || Array.isArray(node)) return "unknown";
  const schema = node as ToolSchemaNode;
  if (depth > 3) return "unknown";
  if (Object.prototype.hasOwnProperty.call(schema, "const")) return renderLiteral(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map(renderLiteral).join(" | ");
  }
  const union = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (union && union.length > 0) return union.map((row) => schemaToTs(row, depth + 1)).join(" | ");
  const type = Array.isArray(schema.type) ? schema.type.find((row) => row !== "null") : schema.type;
  if (type === "string") return "string";
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "boolean";
  if (type === "null") return "null";
  if (type === "array") return `${schemaToTs(schema.items, depth + 1)}[]`;
  if (type === "object" || schema.properties) {
    const properties = schema.properties ?? {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const entries = Object.entries(properties).slice(0, 24).map(([key, value]) => {
      const name = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
      return `${name}${required.has(key) ? "" : "?"}: ${schemaToTs(value, depth + 1)}`;
    });
    return entries.length > 0 ? `{ ${entries.join("; ")} }` : "Record<string, unknown>";
  }
  return "unknown";
}

interface FunctionDefinition {
  name: string;
  description: string;
  parameters: unknown;
}

function functionDefinition(entry: unknown): FunctionDefinition | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const row = entry as { type?: unknown; function?: unknown };
  const fn = row.function && typeof row.function === "object" && !Array.isArray(row.function)
    ? row.function as Record<string, unknown>
    : row as Record<string, unknown>;
  const name = typeof fn.name === "string" ? fn.name.trim() : "";
  if (!name) return null;
  return {
    name,
    description: typeof fn.description === "string" ? fn.description : "",
    parameters: fn.parameters,
  };
}

/** One MCP tool name split into its server and tool parts, or null for a built-in name. */
function mcpParts(name: string): { server: string; tool: string } | null {
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice("mcp__".length);
  const cut = rest.indexOf("__");
  if (cut <= 0 || cut + 2 >= rest.length) return null;
  return { server: rest.slice(0, cut), tool: rest.slice(cut + 2) };
}

/** A compact type label for server summaries: bounded enums and no deep expansion. */
function shallowTs(node: unknown, depth = 0): string {
  if (!node || typeof node !== "object" || Array.isArray(node)) return "unknown";
  const schema = node as ToolSchemaNode;
  if (depth > 1) return "unknown";
  if (Object.prototype.hasOwnProperty.call(schema, "const")) return "literal";
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const shown = schema.enum.slice(0, 3).map(renderLiteral).join(" | ");
    return schema.enum.length > 3 ? `${shown} | …` : shown;
  }
  const union = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (union && union.length > 0) {
    const shown = union.slice(0, 2).map((row) => shallowTs(row, depth + 1)).join(" | ");
    return union.length > 2 ? `${shown} | …` : shown;
  }
  const type = Array.isArray(schema.type) ? schema.type.find((row) => row !== "null") : schema.type;
  if (type === "string") return "string";
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "boolean";
  if (type === "null") return "null";
  if (type === "array") return `${shallowTs(schema.items, depth + 1)}[]`;
  if (type === "object" || schema.properties) return "object";
  return "unknown";
}

/** A compact argument shape for a server summary: property names with optional marks, no deep types. */
function argShape(parameters: unknown): string {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return "unknown";
  const schema = parameters as ToolSchemaNode;
  const properties = schema.properties ?? {};
  const entries = Object.entries(properties);
  if (entries.length === 0) return "unknown";
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const parts = entries.slice(0, 8).map(([key, value]) => {
    const name = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
    return `${name}${required.has(key) ? "" : "?"}: ${shallowTs(value)}`;
  });
  const shape = parts.length > 0 ? `{ ${parts.join("; ")} }` : "unknown";
  return shape.length > 140 ? `${shape.slice(0, 139)}…` : shape;
}

export interface ToolsSdkOptions {
  codeOnly?: boolean;
  codeHelpers?: boolean;
  /** Return only tool sections, without the preamble, for appending a tool increment. */
  declarationsOnly?: boolean;
}

/** Whether the declared tools can start and manage background tasks (bash + task). */
function supportsBackgroundTasks(tools: readonly FunctionDefinition[]): boolean {
  const bash = tools.find((tool) => tool.name === "bash");
  if (!bash || !tools.some((tool) => tool.name === "task")) return false;
  const parameters = bash.parameters && typeof bash.parameters === "object" && !Array.isArray(bash.parameters)
    ? bash.parameters as ToolSchemaNode
    : undefined;
  return Boolean(parameters?.properties && Object.prototype.hasOwnProperty.call(parameters.properties, "run_in_background"));
}

/** One paragraph describing the background task contract, only when both bash and task are present. */
function backgroundTaskGuidance(tools: readonly FunctionDefinition[]): string[] {
  if (!supportsBackgroundTasks(tools)) return [];
  return [
    "",
    "Background tasks: `await tools.bash.json({ ...args, run_in_background: true })` resolves `{ task_id, status }` while the command keeps running; its completion is notified automatically unless its output is read after exit or the task is stopped, so do not poll it with sleep or repeated reads. `await tools.task.json({ action: \"list\" })` resolves `{ tasks: [{ task_id, status, exitCode?, description? }] }`; `await tools.task.json({ action: \"output\", task_id })` resolves `{ task_id, status, exitCode?, output }` (`block: true, timeout_s` waits, and a timeout while still running returns `status: \"running\"`); `await tools.task.json({ action: \"stop\", task_id })` resolves `{ task_id, status, exitCode?, stopReason? }`. An unknown task ID fails with code `task-not-found` (missing `task_id` or an unknown action fails with `invalid-arguments`). Judge three layers separately: the program (`[code] done` or `[code] failed`), each sub-call (`[subcalls]` id, name, ok), and the task (`task_id`, `status`, `exitCode`); only `status: \"exited\"` with exit code 0 means the command completed. `tools.<name>.safe(args)` resolves `{ ok, text, facts }` without throwing, and success facts may include `backgroundTaskId`.",
    "If a hook replaces a launch, list or stop result, `.json()` returns `{ ok, text, facts }` instead. Recover a started task from `facts.backgroundTaskId` before retrying. For output reads, `output` contains the replacement text.",
  ];
}

/** Renders the SDK block for the tools exposed inside `code`. `definitions` are OpenAI tool specs. */
export function toolsSdkText(definitions: readonly unknown[], options: ToolsSdkOptions = {}): string {
  const all = definitions
    .map(functionDefinition)
    .filter((row): row is FunctionDefinition => row !== null && row.name !== "code")
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (all.length === 0) return "";
  // MCP tools are one line per server: a large server would otherwise repeat a full signature for
  // every tool it offers. A server whose name is already a direct tool stays a direct section,
  // because the runtime keeps the direct tool at that name.
  const flatNames = new Set(all.filter((tool) => mcpParts(tool.name) === null).map((tool) => tool.name));
  const servers = new Map<string, FunctionDefinition[]>();
  const tools: FunctionDefinition[] = [];
  for (const tool of all) {
    const parts = mcpParts(tool.name);
    // A later batch may add more methods to the same server. Only a full SDK declares its namespace.
    if (!parts || options.declarationsOnly || flatNames.has(parts.server)) {
      tools.push(tool);
      continue;
    }
    const rows = servers.get(parts.server) ?? [];
    rows.push(tool);
    servers.set(parts.server, rows);
  }
  const sections = tools.map((tool) => {
    const access = options.declarationsOnly && mcpParts(tool.name)
      ? `tools[${JSON.stringify(tool.name)}]` : `tools.${tool.name}`;
    const signature = `${access}: (args: ${schemaToTs(tool.parameters)}) => Promise<string>`;
    const capped = signature.length > MAX_SIGNATURE_CHARS
      ? `${signature.slice(0, MAX_SIGNATURE_CHARS - 1)}…`
      : signature;
    const description = capProse(tool.description, MAX_DESCRIPTION_CHARS);
    return [
      `### ${access}${description ? ` — ${description}` : ""}`,
      "```ts",
      capped,
      "```",
    ].join("\n");
  });
  const serverSections = [...servers.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([server, rows]) => {
      const sorted = [...rows].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const signature = `tools.${server}: { ${sorted.map((tool) => {
        const parts = mcpParts(tool.name)!;
        const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(parts.tool) ? parts.tool : JSON.stringify(parts.tool);
        return `${key}: (args: ${argShape(tool.parameters)}) => Promise<string>`;
      }).join("; ")} }`;
      const capped = signature.length > MAX_SIGNATURE_CHARS
        ? `${signature.slice(0, MAX_SIGNATURE_CHARS - 1)}…`
        : signature;
      return [
        `### tools.${server} — MCP server (${sorted.length} tool${sorted.length === 1 ? "" : "s"})`,
        "```ts",
        capped,
        "```",
      ].join("\n");
    });
  if (options.declarationsOnly === true) return [...sections, ...serverSections].join("\n\n");
  const preamble = [
    "## Writing code for `code`",
    "",
    "`code` runs one JavaScript program against the tools below. Call them as `await tools.<name>(args)` (quoted access for other names: `tools[\"my-tool\"](args)`); each returns its text result and rejects on failure. `tools.<name>.safe(args)` resolves `{ ok, text, facts }` instead of throwing, and `tools.<name>.json(args)` resolves the structured value when the tool provides one.",
    ...(options.codeOnly === true
      ? [
        "",
        "In this session only `code` and the interactive control tools (such as `task`) are declared directly; call operational tools (such as `fetch` or `websearch`) inside a `code` program — a direct top-level call to one is refused with an error.",
      ]
      : []),
    ...backgroundTaskGuidance(all),
    "",
    "```ts",
    "declare function inspect(...values: unknown[]): void;",
    "declare const images: Array<{ id: string; name?: string; path?: string }>;",
    "declare const store: (key: string, value: unknown, desc?: string) => Promise<void>;",
    "declare const load: (key: string) => Promise<unknown>;",
    "declare const state: Record<string, unknown>;",
    "declare function resetState(): void;",
    "declare function search(query: string): Promise<string[]>;",
    ...(options.codeHelpers === true
      ? [
        "declare function agent(prompt: string, options?: { description?: string; subagent_type?: string }): Promise<string>;",
        "declare function llm(prompt: string, options?: { system?: string; schema?: object; retries?: number }): Promise<unknown>;",
      ]
      : []),
    "```",
    "",
    "Call `inspect(...values)` to show selected text or images; once a program calls `inspect`, only the inspected images are attached to the result.",
    "`state` is an in-memory object that persists across `code` calls in this session (values and closures); `resetState()` clears it, and a timeout, abort, crash or idle recycle restarts the worker with empty state. Use `store`/`load` for JSON that must survive a restart.",
    "`await search(query)` finds tools that are not loaded yet; the names it returns are callable right away (also under their MCP namespace, `tools.<server>.<tool>`).",
    ...(options.codeHelpers === true
      ? [
        "`await agent(prompt, opts)` runs a foreground sub-agent and returns its report; one code run may call it at most 2 times. `await llm(prompt, opts)` makes a model call (with `schema`, one per attempt) with no tools or history and returns its text or the checked value; at most 8 `llm()` calls (16 model attempts including schema retries) per run. After a usage or rate-limit error, further agent()/llm() calls fail immediately.",
        "Use `agent()` only when the person asks for parallel sub-agents or the task clearly needs several independent workers; use `llm()` to classify, extract, summarize or verify text the script already has.",
        "With `schema` (a JSON Schema object) `llm()` returns the checked value instead of text: the reply is parsed, validated, retried up to `retries` times (0-3, default 1) with the validation errors, and then throws if it still does not match. Supported keywords: type, enum, const, properties, required, additionalProperties, items, prefixItems, additionalItems, contains, length/size/item/property bounds, uniqueItems, numeric bounds/multipleOf, allOf/anyOf/oneOf/not, local $ref/$defs; any other keyword is refused before a call.",
      ]
      : []),
    "MCP tools can also be called by full name: `tools[\"mcp__<server>__<tool>\"](args)`.",
    "Arguments may contain promises: they are awaited before the tool receives them, so a missing `await` inside an argument does not send `{}`.",
  ];
  return [preamble.join("\n"), ...sections, ...serverSections].join("\n\n");
}
