import { randomUUID } from "node:crypto";

/**
 * Stable machine execution protocol for non-interactive runs.
 *
 * stdout carries either one result envelope (`--output-format json`) or JSONL events followed by
 * one result envelope (`--output-format stream-json`). Progress and human logs stay on stderr.
 */

export const EXEC_SCHEMA_VERSION = 1 as const;

/** Process exit codes shared by the CLI and clients. */
export const EXIT_CODES = {
  OK: 0,
  RUN_FAILED: 1,
  USAGE: 2,
  FOLDER_REFUSED: 3,
  TAMPER_RECORD_FAILED: 4,
  OUTPUT_SCHEMA_MISMATCH: 5,
  OUTPUT_WRITE_FAILED: 6,
} as const;

export type ExecExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export type ExecErrorCode =
  | "usage_error"
  | "run_failed"
  | "cancelled"
  | "folder_refused"
  | "tamper_detected"
  | "tamper_record_failed"
  | "run_report_failed"
  | "output_schema_invalid"
  | "output_schema_mismatch"
  | "output_write_failed"
  | "internal_error";

export type ExecStatus =
  | "done"
  | "max_turns"
  | "max_cost"
  | "token_budget"
  | "goal_budget"
  | "stalled"
  | "empty_replies"
  | "error"
  | "interrupted";

export interface ExecError {
  code: ExecErrorCode;
  message: string;
  details?: unknown;
}

export interface ExecUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  modelCalls: number;
  toolCalls: number;
}

export interface ExecResult {
  schemaVersion: typeof EXEC_SCHEMA_VERSION;
  type: "result";
  runId: string;
  sessionId: string | null;
  turnId: string | null;
  status: ExecStatus;
  ok: boolean;
  output: string;
  error: ExecError | null;
  model: string | null;
  provider: string | null;
  usage: ExecUsage | null;
  durationMs: number;
  turns: number | null;
  bashCalls: number | null;
  toolCalls: number | null;
  exitCode: number;
  startedAt: string | null;
}

export interface ExecResultInit {
  runId: string;
  sessionId?: string | null;
  turnId?: string | null;
  status?: ExecStatus;
  ok?: boolean;
  output?: string;
  error?: ExecError | null;
  model?: string | null;
  provider?: string | null;
  usage?: ExecUsage | null;
  durationMs?: number;
  turns?: number | null;
  bashCalls?: number | null;
  toolCalls?: number | null;
  exitCode?: number;
  startedAt?: string | null;
}

/** Build a result envelope with every field present; unavailable values are null. */
export function makeExecResult(init: ExecResultInit): ExecResult {
  const status = init.status ?? "error";
  const error = init.error ?? null;
  return {
    schemaVersion: EXEC_SCHEMA_VERSION,
    type: "result",
    runId: init.runId,
    sessionId: init.sessionId ?? null,
    turnId: init.turnId ?? null,
    status,
    ok: init.ok ?? (status === "done" && error === null),
    output: init.output ?? "",
    error,
    model: init.model ?? null,
    provider: init.provider ?? null,
    usage: init.usage ?? null,
    durationMs: Math.max(0, init.durationMs ?? 0),
    turns: init.turns ?? null,
    bashCalls: init.bashCalls ?? null,
    toolCalls: init.toolCalls ?? null,
    exitCode: init.exitCode ?? EXIT_CODES.OK,
    startedAt: init.startedAt ?? null,
  };
}

export interface ExecEvent {
  schemaVersion: typeof EXEC_SCHEMA_VERSION;
  type: "event";
  event: string;
  runId: string;
  sessionId: string | null;
  turnId: string | null;
  seq: number;
  at: number;
  data: unknown;
}

export interface ExecEventInit {
  event: string;
  runId: string;
  sessionId?: string | null;
  turnId?: string | null;
  seq: number;
  data: unknown;
  at?: number;
}

export function makeExecEvent(init: ExecEventInit): ExecEvent {
  return {
    schemaVersion: EXEC_SCHEMA_VERSION,
    type: "event",
    event: init.event,
    runId: init.runId,
    sessionId: init.sessionId ?? null,
    turnId: init.turnId ?? null,
    seq: init.seq,
    at: init.at ?? Date.now(),
    data: init.data ?? null,
  };
}

/** Stable protocol event names keyed by the kernel's internal event kinds. */
const EVENT_NAMES: Record<string, string> = {
  text: "text_delta",
  reasoning: "reasoning_delta",
  tool_start: "tool_start",
  tool_end: "tool_end",
  tool_output: "tool_output",
  model_start: "model_start",
  model_call: "model_call",
  turn_end: "turn_end",
  error: "error",
  interrupted: "interrupted",
  retry: "retry",
  compaction: "compaction",
  compaction_start: "compaction_start",
  compaction_skipped: "compaction_skipped",
  compaction_failed: "compaction_failed",
  loop_detected: "loop_detected",
  todo: "todo",
  goal: "goal",
  goal_budget: "goal_budget",
  token_budget: "token_budget",
  context_edit: "context_edit",
  context_edit_undone: "context_edit_undone",
  media_degraded: "media_degraded",
  empty_reply: "empty_reply",
  output_limit_recovery: "output_limit_recovery",
  review_suggestion: "review_suggestion",
  steer_read: "steer_read",
  tool_window_changed: "tool_window_changed",
  fold_call: "fold_call",
};

/**
 * Map a kernel event to the stable protocol event shape.
 *
 * Raw provider stream chunks (`stream`) are internal and dropped; an unrecognised event is kept
 * as `unknown` with the original kind in `data` so clients can ignore it safely.
 */
export function mapExecEvent(kind: string, data: unknown): { event: string; data: unknown } | null {
  if (kind === "stream") return null;
  const event = EVENT_NAMES[kind];
  if (event) return { event, data: data ?? null };
  return { event: "unknown", data: { kind, data: data ?? null } };
}

export function serializeExecLine(value: ExecEvent | ExecResult): string {
  return JSON.stringify(value) + "\n";
}

export function newExecId(prefix: "run" | "turn"): string {
  return `${prefix}_${randomUUID()}`;
}

export function isExecResult(value: unknown): value is ExecResult {
  if (!isPlainObject(value)) return false;
  return value.schemaVersion === EXEC_SCHEMA_VERSION
    && value.type === "result"
    && typeof value.runId === "string"
    && typeof value.status === "string"
    && typeof value.ok === "boolean"
    && typeof value.output === "string"
    && typeof value.exitCode === "number";
}

export interface ExecSchemaError {
  path: string;
  keyword: string;
  message: string;
}

export interface ExecValidationResult {
  ok: boolean;
  value?: unknown;
  errors: ExecSchemaError[];
}

type JsonSchema = boolean | Record<string, unknown>;

const JSON_TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"] as const;

const ANNOTATION_KEYWORDS = new Set([
  "$schema", "$id", "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly",
]);

const SCHEMA_KEYWORDS = new Set([
  ...ANNOTATION_KEYWORDS,
  "type", "enum", "const", "properties", "required", "additionalProperties", "items",
  "minItems", "maxItems", "uniqueItems", "minLength", "maxLength", "pattern",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "allOf", "anyOf", "oneOf", "not", "minProperties", "maxProperties",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSchemaValue(value: unknown): value is JsonSchema {
  return typeof value === "boolean" || isPlainObject(value);
}

function schemaChildPath(base: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

function valueChildPath(base: string, key: string): string {
  return schemaChildPath(base, key);
}

function schemaErrorsFor(schema: unknown, path: string, out: ExecSchemaError[]): void {
  if (typeof schema === "boolean") return;
  if (!isPlainObject(schema)) {
    out.push({ path, keyword: "schema_type", message: "schema must be an object or boolean" });
    return;
  }
  for (const [key, value] of Object.entries(schema)) {
    const at = schemaChildPath(path, key);
    if (!SCHEMA_KEYWORDS.has(key)) {
      out.push({ path: at, keyword: "unsupported_keyword", message: `unsupported schema keyword "${key}"` });
      continue;
    }
    if (ANNOTATION_KEYWORDS.has(key)) continue;
    switch (key) {
      case "type": {
        const types = Array.isArray(value) ? value : [value];
        if (types.length === 0 || !types.every((entry) => typeof entry === "string" && (JSON_TYPES as readonly string[]).includes(entry))) {
          out.push({ path: at, keyword: "schema_type", message: `type must be one of ${JSON_TYPES.join(", ")} or a non-empty array of them` });
        }
        break;
      }
      case "enum":
        if (!Array.isArray(value) || value.length === 0) {
          out.push({ path: at, keyword: "schema_enum", message: "enum must be a non-empty array" });
        }
        break;
      case "const":
        break;
      case "properties":
        if (!isPlainObject(value)) {
          out.push({ path: at, keyword: "schema_properties", message: "properties must be an object of schemas" });
        } else {
          for (const [name, sub] of Object.entries(value)) {
            if (!isSchemaValue(sub)) {
              out.push({ path: schemaChildPath(at, name), keyword: "schema_type", message: "property schema must be an object or boolean" });
            } else {
              schemaErrorsFor(sub, schemaChildPath(at, name), out);
            }
          }
        }
        break;
      case "required":
        if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
          out.push({ path: at, keyword: "schema_required", message: "required must be an array of strings" });
        } else if (new Set(value).size !== value.length) {
          out.push({ path: at, keyword: "schema_required", message: "required must not contain duplicates" });
        }
        break;
      case "additionalProperties":
        if (!isSchemaValue(value)) {
          out.push({ path: at, keyword: "schema_type", message: "additionalProperties must be a boolean or schema object" });
        } else {
          schemaErrorsFor(value, at, out);
        }
        break;
      case "items":
        if (!isSchemaValue(value)) {
          out.push({ path: at, keyword: "schema_items", message: "items must be a schema object or boolean" });
        } else {
          schemaErrorsFor(value, at, out);
        }
        break;
      case "minItems":
      case "maxItems":
      case "minLength":
      case "maxLength":
      case "minProperties":
      case "maxProperties":
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
          out.push({ path: at, keyword: "schema_number", message: `${key} must be a non-negative integer` });
        }
        break;
      case "uniqueItems":
        if (typeof value !== "boolean") {
          out.push({ path: at, keyword: "schema_boolean", message: "uniqueItems must be a boolean" });
        }
        break;
      case "pattern":
        if (typeof value !== "string") {
          out.push({ path: at, keyword: "schema_pattern", message: "pattern must be a string" });
        } else {
          try { new RegExp(value); } catch {
            out.push({ path: at, keyword: "schema_pattern", message: "pattern must be a valid regular expression" });
          }
        }
        break;
      case "minimum":
      case "maximum":
      case "exclusiveMinimum":
      case "exclusiveMaximum":
        if (typeof value !== "number" || !Number.isFinite(value)) {
          out.push({ path: at, keyword: "schema_number", message: `${key} must be a finite number` });
        }
        break;
      case "multipleOf":
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
          out.push({ path: at, keyword: "schema_number", message: "multipleOf must be a positive number" });
        }
        break;
      case "allOf":
      case "anyOf":
      case "oneOf":
        if (!Array.isArray(value) || value.length === 0) {
          out.push({ path: at, keyword: "schema_combinator", message: `${key} must be a non-empty array of schemas` });
        } else {
          value.forEach((sub, index) => {
            const subPath = `${at}[${index}]`;
            if (!isSchemaValue(sub)) {
              out.push({ path: subPath, keyword: "schema_type", message: "subschema must be an object or boolean" });
            } else {
              schemaErrorsFor(sub, subPath, out);
            }
          });
        }
        break;
      case "not":
        if (!isSchemaValue(value)) {
          out.push({ path: at, keyword: "schema_type", message: "not must be an object or boolean" });
        } else {
          schemaErrorsFor(value, at, out);
        }
        break;
      default:
        break;
    }
  }
}

/** Check that a schema uses only the conservative JSON Schema subset this protocol supports. */
export function validateExecSchema(schema: unknown): ExecSchemaError[] {
  const errors: ExecSchemaError[] = [];
  schemaErrorsFor(schema, "$schema", errors);
  return errors;
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "object": return isPlainObject(value);
    case "array": return Array.isArray(value);
    case "null": return value === null;
    default: return false;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((entry, index) => deepEqual(entry, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

const MAX_VALIDATION_ERRORS = 100;

function validateValue(value: unknown, schema: JsonSchema, path: string, errors: ExecSchemaError[]): void {
  if (errors.length >= MAX_VALIDATION_ERRORS) return;
  if (schema === true) return;
  if (schema === false) {
    errors.push({ path, keyword: "false_schema", message: "no value is allowed by this schema" });
    return;
  }
  if (!isPlainObject(schema)) return;

  if ("type" in schema) {
    const rawTypes = schema.type;
    const types = (Array.isArray(rawTypes) ? rawTypes : [rawTypes]).filter((entry): entry is string => typeof entry === "string");
    if (!types.some((type) => matchesType(value, type))) {
      errors.push({ path, keyword: "type", message: `expected ${types.join(" | ")}, got ${jsonTypeOf(value)}` });
      return;
    }
  }

  if ("const" in schema && !deepEqual(value, schema.const)) {
    errors.push({ path, keyword: "const", message: "value does not match const" });
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqual(value, entry))) {
    errors.push({ path, keyword: "enum", message: "value is not one of the allowed enum values" });
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (isSchemaValue(sub)) validateValue(value, sub, path, errors);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.some((sub) => isSchemaValue(sub) && validateExecValue(value, sub));
    if (!matches) errors.push({ path, keyword: "anyOf", message: "value does not match any schema in anyOf" });
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((sub) => isSchemaValue(sub) && validateExecValue(value, sub)).length;
    if (matches !== 1) errors.push({ path, keyword: "oneOf", message: `value must match exactly one schema in oneOf (matched ${matches})` });
  }
  if ("not" in schema && isSchemaValue(schema.not) && validateExecValue(value, schema.not)) {
    errors.push({ path, keyword: "not", message: "value must not match the schema in not" });
  }

  if (typeof value === "string") {
    const length = Array.from(value).length;
    if (typeof schema.minLength === "number" && length < schema.minLength) {
      errors.push({ path, keyword: "minLength", message: `string is shorter than ${schema.minLength}` });
    }
    if (typeof schema.maxLength === "number" && length > schema.maxLength) {
      errors.push({ path, keyword: "maxLength", message: `string is longer than ${schema.maxLength}` });
    }
    if (typeof schema.pattern === "string") {
      let pattern: RegExp | null = null;
      try { pattern = new RegExp(schema.pattern); } catch { pattern = null; }
      if (pattern && !pattern.test(value)) {
        errors.push({ path, keyword: "pattern", message: `string does not match pattern ${schema.pattern}` });
      }
    }
  } else if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push({ path, keyword: "minimum", message: `number is less than ${schema.minimum}` });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push({ path, keyword: "maximum", message: `number is greater than ${schema.maximum}` });
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      errors.push({ path, keyword: "exclusiveMinimum", message: `number must be greater than ${schema.exclusiveMinimum}` });
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      errors.push({ path, keyword: "exclusiveMaximum", message: `number must be less than ${schema.exclusiveMaximum}` });
    }
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
      const quotient = value / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        errors.push({ path, keyword: "multipleOf", message: `number is not a multiple of ${schema.multipleOf}` });
      }
    }
  } else if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push({ path, keyword: "minItems", message: `array has fewer than ${schema.minItems} items` });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push({ path, keyword: "maxItems", message: `array has more than ${schema.maxItems} items` });
    }
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqual(value[i], value[j])) {
            errors.push({ path: `${path}[${j}]`, keyword: "uniqueItems", message: "array items must be unique" });
            i = value.length;
            break;
          }
        }
      }
    }
    if (isSchemaValue(schema.items)) {
      value.forEach((entry, index) => validateValue(entry, schema.items as JsonSchema, `${path}[${index}]`, errors));
    }
  } else if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) {
      errors.push({ path, keyword: "minProperties", message: `object has fewer than ${schema.minProperties} properties` });
    }
    if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) {
      errors.push({ path, keyword: "maxProperties", message: `object has more than ${schema.maxProperties} properties` });
    }
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const name of schema.required) {
        if (typeof name === "string" && !Object.prototype.hasOwnProperty.call(value, name)) {
          errors.push({ path: valueChildPath(path, name), keyword: "required", message: `missing required property "${name}"` });
        }
      }
    }
    for (const [name, sub] of Object.entries(properties)) {
      if (isSchemaValue(sub) && Object.prototype.hasOwnProperty.call(value, name)) {
        validateValue(value[name], sub, valueChildPath(path, name), errors);
      }
    }
    if ("additionalProperties" in schema && schema.additionalProperties !== true) {
      for (const name of keys) {
        if (Object.prototype.hasOwnProperty.call(properties, name)) continue;
        const at = valueChildPath(path, name);
        if (schema.additionalProperties === false) {
          errors.push({ path: at, keyword: "additionalProperties", message: `additional property "${name}" is not allowed` });
        } else if (isSchemaValue(schema.additionalProperties)) {
          validateValue(value[name], schema.additionalProperties, at, errors);
        }
      }
    }
  }
}

function validateExecValue(value: unknown, schema: JsonSchema): boolean {
  const errors: ExecSchemaError[] = [];
  validateValue(value, schema, "$", errors);
  return errors.length === 0;
}

/**
 * Parse the final answer as JSON and validate it against the conservative schema subset.
 *
 * Empty output and invalid JSON are reported as validation failures (not schema errors); an
 * unsupported or malformed schema is reported with keyword `invalid_schema`.
 */
export function validateExecOutput(output: string, schema: unknown): ExecValidationResult {
  const schemaErrors = validateExecSchema(schema);
  if (schemaErrors.length > 0) {
    return {
      ok: false,
      errors: schemaErrors.map((entry) => ({
        path: entry.path,
        keyword: "invalid_schema",
        message: entry.message,
      })),
    };
  }
  if (typeof output !== "string" || output.trim() === "") {
    return { ok: false, errors: [{ path: "$", keyword: "empty_output", message: "output is empty" }] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (err) {
    return {
      ok: false,
      errors: [{
        path: "$",
        keyword: "invalid_json",
        message: `output is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      }],
    };
  }
  const errors: ExecSchemaError[] = [];
  validateValue(parsed, schema as JsonSchema, "$", errors);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: parsed, errors: [] };
}
