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

/** Renders the SDK block for the tools exposed inside `code`. `definitions` are OpenAI tool specs. */
export function toolsSdkText(definitions: readonly unknown[], options: { codeOnly?: boolean } = {}): string {
  const tools = definitions
    .map(functionDefinition)
    .filter((row): row is FunctionDefinition => row !== null && row.name !== "code")
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (tools.length === 0) return "";
  const preamble = [
    "## Writing code for `code`",
    "",
    "`code` runs one JavaScript program against the tools below. Call them as `await tools.<name>(args)` (quoted access for other names: `tools[\"my-tool\"](args)`); each returns its text result and rejects on failure. `tools.<name>.safe(args)` resolves `{ ok, text, facts }` instead of throwing, and `tools.<name>.json(args)` resolves the structured value when the tool provides one.",
    ...(options.codeOnly === true
      ? [
        "",
        "In this session only `code` and the interactive control tools are declared directly; call every `tools.<name>` below from inside a `code` program instead of as a top-level tool call.",
      ]
      : []),
    "",
    "```ts",
    "declare function inspect(...values: unknown[]): void;",
    "declare const images: Array<{ id: string; name?: string; path?: string }>;",
    "declare const store: (key: string, value: unknown, desc?: string) => Promise<void>;",
    "declare const load: (key: string) => Promise<unknown>;",
    "declare const state: Record<string, unknown>;",
    "declare function resetState(): void;",
    "```",
    "",
    "Call `inspect(...values)` to show selected text or images; once a program calls `inspect`, only the inspected images are attached to the result.",
    "`state` is an in-memory object that persists across `code` calls in this session (values and closures); `resetState()` clears it, and a timeout, abort, crash or idle recycle restarts the worker with empty state. Use `store`/`load` for JSON that must survive a restart.",
  ];
  const sections = tools.map((tool) => {
    const signature = `tools.${tool.name}: (args: ${schemaToTs(tool.parameters)}) => Promise<string>`;
    const capped = signature.length > MAX_SIGNATURE_CHARS
      ? `${signature.slice(0, MAX_SIGNATURE_CHARS - 1)}…`
      : signature;
    const description = capProse(tool.description, MAX_DESCRIPTION_CHARS);
    return [
      `### tools.${tool.name}${description ? ` — ${description}` : ""}`,
      "```ts",
      capped,
      "```",
    ].join("\n");
  });
  return [preamble.join("\n"), ...sections].join("\n\n");
}
