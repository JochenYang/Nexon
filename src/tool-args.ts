/**
 * Argument validation for external (MCP) tools before they run. A tool's own JSON schema is the
 * contract; passing a malformed call through only makes the server answer with a vague error, so
 * the harness names the bad field, what was expected, and what was sent.
 */

export interface ValidationIssue {
  path: string;
  message: string;
}

const MAX_ISSUES = 5;
const MAX_SIGNATURE_CHARS = 1_200;
const MAX_PROVIDED_CHARS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(expected: unknown, value: unknown): boolean {
  const types = Array.isArray(expected) ? expected : [expected];
  const actual = kindOf(value);
  return types.some((type) => {
    if (type === "integer") return typeof value === "number" && Number.isInteger(value);
    if (type === "number") return typeof value === "number" && Number.isFinite(value);
    return type === actual;
  });
}

function describePath(base: string, key: string | number): string {
  if (typeof key === "number") return `${base}[${key}]`;
  return base ? `${base}.${key}` : key;
}

function push(issues: ValidationIssue[], path: string, message: string): void {
  if (issues.length < MAX_ISSUES) issues.push({ path: path || "(root)", message });
}

function check(schema: unknown, value: unknown, path: string, issues: ValidationIssue[], depth: number): void {
  if (issues.length >= MAX_ISSUES || !isRecord(schema)) return;
  if (depth > 12) {
    push(issues, path, "schema nesting is too deep to validate");
    return;
  }
  if (typeof schema.type === "string" || Array.isArray(schema.type)) {
    if (!typeMatches(schema.type, value)) {
      push(issues, path, `must be ${String(schema.type)} (received ${kindOf(value)})`);
      return;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => entry === value)) {
    push(issues, path, `must be one of ${schema.enum.map((entry) => JSON.stringify(entry)).join(", ")}`);
  }
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((option) => {
    const probe: ValidationIssue[] = [];
    check(option, value, path, probe, depth + 1);
    return probe.length === 0;
  })) {
    push(issues, path, "does not match any allowed shape");
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((option) => {
      const probe: ValidationIssue[] = [];
      check(option, value, path, probe, depth + 1);
      return probe.length === 0;
    }).length;
    if (matches !== 1) push(issues, path, "must match exactly one allowed shape");
  }
  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) check(part, value, path, issues, depth + 1);
  }
  if (kindOf(value) === "object" && isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === "string") : [];
    for (const key of required) {
      if (!Object.hasOwn(value, key)) push(issues, describePath(path, key), "is required");
    }
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) check(properties[key], entry, describePath(path, key), issues, depth + 1);
      else if (schema.additionalProperties === false) push(issues, describePath(path, key), "is not allowed by the schema");
    }
  }
  if (kindOf(value) === "array" && Array.isArray(value) && schema.items !== undefined) {
    const items = schema.items;
    if (Array.isArray(items)) {
      value.forEach((entry, index) => {
        if (index < items.length) check(items[index], entry, describePath(path, index), issues, depth + 1);
      });
    } else {
      value.forEach((entry, index) => check(items, entry, describePath(path, index), issues, depth + 1));
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) push(issues, path, `must be >= ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) push(issues, path, `must be <= ${schema.maximum}`);
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) push(issues, path, `must be > ${schema.exclusiveMinimum}`);
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) push(issues, path, `must be < ${schema.exclusiveMaximum}`);
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) push(issues, path, `must have at least ${schema.minLength} characters`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) push(issues, path, `must have at most ${schema.maxLength} characters`);
  }
}

/**
 * Returns an actionable refusal when `args` does not fit `schema`, or null when it does. The
 * caller treats null as valid and runs the tool; unknown schemas pass rather than block a tool
 * whose declaration the harness cannot interpret.
 */
export function validateToolArguments(toolName: string, schema: unknown, args: unknown): string | null {
  if (!isRecord(schema)) return null;
  const issues: ValidationIssue[] = [];
  check(schema, args, "", issues, 0);
  if (issues.length === 0) return null;
  const details = issues.map((issue) => `- ${issue.path}: ${issue.message}`).join("\n");
  const boundedJson = (value: unknown, maxChars: number): string => {
    let text: string;
    try {
      const serialized = JSON.stringify(value, null, 2);
      text = serialized === undefined ? "" : serialized;
    } catch {
      text = "[not serializable]";
    }
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n…` : text;
  };
  const shownSignature = boundedJson(schema, MAX_SIGNATURE_CHARS);
  const boundedArgs = boundedJson(args ?? {}, MAX_PROVIDED_CHARS);
  return [
    `Invalid arguments for tool "${toolName}":`,
    details,
    "",
    "Expected input schema:",
    shownSignature,
    "",
    "Arguments provided:",
    boundedArgs,
    "",
    "Update the arguments and call the tool again.",
  ].join("\n");
}

/** The function parameters of a tool definition, when it is an OpenAI function-calling definition. */
export function toolParameters(definition: unknown): unknown {
  if (!isRecord(definition)) return undefined;
  const fn = definition.function;
  return isRecord(fn) ? fn.parameters : undefined;
}
