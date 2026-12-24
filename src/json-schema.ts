/**
 * A small, dependency-free JSON Schema validator used by model helpers that ask for structured
 * output. It covers the assertion keywords a model-authored schema commonly uses; unsupported
 * keywords (including `pattern`: a regular expression written by one model and run against
 * another's output could block the event loop) are refused at compile time rather than silently
 * ignored, and nesting and total work are bounded so a hostile schema cannot hang the process.
 */

const MAX_SCHEMA_DEPTH = 64;
const MAX_SCHEMA_VISITS = 50_000;
const MAX_ERRORS = 20;
const MAX_TEXT = 20_000;

export interface CompiledJsonSchema {
  /** Returns the list of problems; empty means the value matches. */
  validate: (value: unknown) => string[];
  /** The schema as serialized for the model prompt. */
  text: string;
}

type SchemaObject = Record<string, unknown> | boolean;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function schemaError(message: string): Error {
  return new Error(`schema is not a JSON Schema this runtime can validate: ${message}`);
}

/** Keywords this validator actually enforces, plus harmless annotations. Anything else is refused. */
const SUPPORTED_KEYWORDS = new Set([
  "type", "enum", "const",
  "minLength", "maxLength",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "minItems", "maxItems", "uniqueItems", "prefixItems", "items", "additionalItems", "contains",
  "minProperties", "maxProperties", "required", "properties", "additionalProperties",
  "allOf", "anyOf", "oneOf", "not", "$ref", "$defs", "definitions",
]);
const ANNOTATION_KEYWORDS = new Set([
  "$schema", "$id", "$comment", "title", "description", "default", "examples", "deprecated",
  "readOnly", "writeOnly", "contentEncoding", "contentMediaType",
]);
const NON_NEGATIVE_COUNT_KEYWORDS = ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"];
const FINITE_NUMBER_KEYWORDS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"];

function checkSchemaNode(node: unknown, at: string, depth = 0): asserts node is SchemaObject {
  if (depth > 200) throw schemaError(`${at} nests too deeply`);
  if (typeof node === "boolean") return;
  if (!isPlainObject(node)) throw schemaError(`${at} must be an object or a boolean`);
  for (const key of Object.keys(node)) {
    if (!SUPPORTED_KEYWORDS.has(key) && !ANNOTATION_KEYWORDS.has(key)) {
      throw schemaError(`${at} uses unsupported JSON Schema keyword ${JSON.stringify(key)}`);
    }
  }
  if (node.type !== undefined) {
    const types = Array.isArray(node.type) ? node.type : [node.type];
    const allowed = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
    for (const type of types) {
      if (typeof type !== "string" || !allowed.has(type)) throw schemaError(`${at}.type has an unknown type ${JSON.stringify(type)}`);
    }
  }
  if (node.$ref !== undefined && typeof node.$ref !== "string") {
    throw schemaError(`${at}.$ref must be a string`);
  }
  if (node.enum !== undefined && !Array.isArray(node.enum)) throw schemaError(`${at}.enum must be an array`);
  for (const key of NON_NEGATIVE_COUNT_KEYWORDS) {
    const value = node[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw schemaError(`${at}.${key} must be a non-negative integer`);
    }
  }
  for (const key of FINITE_NUMBER_KEYWORDS) {
    const value = node[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) throw schemaError(`${at}.${key} must be a finite number`);
  }
  if (node.multipleOf !== undefined && (typeof node.multipleOf !== "number" || !Number.isFinite(node.multipleOf) || node.multipleOf <= 0)) {
    throw schemaError(`${at}.multipleOf must be a positive number`);
  }
  if (node.uniqueItems !== undefined && typeof node.uniqueItems !== "boolean") {
    throw schemaError(`${at}.uniqueItems must be a boolean`);
  }
  if (node.properties !== undefined) {
    if (!isPlainObject(node.properties)) throw schemaError(`${at}.properties must be an object`);
    for (const [key, value] of Object.entries(node.properties)) checkSchemaNode(value, `${at}.properties.${key}`, depth + 1);
  }
  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || node.required.some((key) => typeof key !== "string")) {
      throw schemaError(`${at}.required must be an array of strings`);
    }
  }
  if (node.items !== undefined) {
    if (Array.isArray(node.items)) {
      node.items.forEach((item, index) => checkSchemaNode(item, `${at}.items[${index}]`, depth + 1));
    } else {
      checkSchemaNode(node.items, `${at}.items`, depth + 1);
    }
  }
  for (const key of ["additionalProperties", "additionalItems", "contains", "not"]) {
    if (node[key] !== undefined) checkSchemaNode(node[key], `${at}.${key}`, depth + 1);
  }
  for (const key of ["allOf", "anyOf", "oneOf", "prefixItems"]) {
    const list = node[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw schemaError(`${at}.${key} must be an array`);
    list.forEach((item, index) => checkSchemaNode(item, `${at}.${key}[${index}]`, depth + 1));
  }
  for (const key of ["$defs", "definitions"]) {
    if (node[key] === undefined) continue;
    if (!isPlainObject(node[key])) throw schemaError(`${at}.${key} must be an object`);
    for (const [name, value] of Object.entries(node[key] as Record<string, unknown>)) {
      checkSchemaNode(value, `${at}.${key}.${name}`, depth + 1);
    }
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]));
}

/** A stable serialization for `uniqueItems`: object key order does not make two values different. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    default: return false;
  }
}

function resolveRef(root: SchemaObject, ref: string): SchemaObject {
  if (!ref.startsWith("#")) throw schemaError(`only local $ref values are supported (got ${JSON.stringify(ref)})`);
  if (ref === "#") return root;
  const pointer = ref.slice(2);
  if (!ref.startsWith("#/") || pointer === "") throw schemaError(`unsupported $ref ${JSON.stringify(ref)}`);
  let current: unknown = root;
  for (const raw of pointer.split("/")) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (current === null || typeof current !== "object" || Array.isArray(current)
      || !Object.prototype.hasOwnProperty.call(current, part)) {
      throw schemaError(`$ref ${JSON.stringify(ref)} names no schema in this document`);
    }
    current = (current as Record<string, unknown>)[part];
  }
  if (typeof current !== "boolean" && !isPlainObject(current)) throw schemaError(`$ref ${JSON.stringify(ref)} does not name a schema`);
  return current as SchemaObject;
}

/**
 * Validates a schema up front and returns a checker. Throws with a reason when the schema is not
 * one this validator can compile; the caller reports that to the script instead of spending a
 * model call on a schema that could never pass.
 */
export function compileJsonSchema(schema: unknown): CompiledJsonSchema {
  if (!isPlainObject(schema)) throw schemaError("the root must be a JSON Schema object");
  checkSchemaNode(schema, "$");
  let text: string;
  try {
    text = JSON.stringify(schema);
  } catch {
    throw schemaError("the schema is not JSON-serializable");
  }
  if (typeof text !== "string" || text.length > MAX_TEXT) throw schemaError(`the schema is larger than ${MAX_TEXT} characters`);
  const root = schema as SchemaObject;
  // Resolve every `$ref` now, before a model call is spent: a dangling or unsupported
  // reference is a schema mistake, not a model mistake. The visited set keeps a reference
  // cycle (a recursive schema) finite.
  const seen = new WeakSet<object>();
  let walked = 0;
  const preflight = (node: SchemaObject, at: string, depth: number): void => {
    if (typeof node === "boolean") return;
    if (seen.has(node)) return;
    seen.add(node);
    walked += 1;
    if (walked > 20_000) throw schemaError("the schema has too many nodes");
    if (depth > 128) throw schemaError("the schema nests too deeply");
    if (typeof node.$ref === "string") {
      const target = resolveRef(root, node.$ref);
      preflight(target, `${at}.$ref`, depth + 1);
    }
    if (isPlainObject(node.properties)) {
      for (const [key, value] of Object.entries(node.properties)) preflight(value as SchemaObject, `${at}.properties.${key}`, depth + 1);
    }
    if (Array.isArray(node.items)) node.items.forEach((item, index) => preflight(item as SchemaObject, `${at}.items[${index}]`, depth + 1));
    else if (node.items !== undefined) preflight(node.items as SchemaObject, `${at}.items`, depth + 1);
    for (const key of ["additionalProperties", "additionalItems", "contains", "not"]) {
      if (node[key] !== undefined) preflight(node[key] as SchemaObject, `${at}.${key}`, depth + 1);
    }
    for (const key of ["allOf", "anyOf", "oneOf", "prefixItems"]) {
      if (Array.isArray(node[key])) (node[key] as SchemaObject[]).forEach((item, index) => preflight(item, `${at}.${key}[${index}]`, depth + 1));
    }
    for (const key of ["$defs", "definitions"]) {
      if (isPlainObject(node[key])) {
        for (const [name, value] of Object.entries(node[key] as Record<string, unknown>)) {
          preflight(value as SchemaObject, `${at}.${key}.${name}`, depth + 1);
        }
      }
    }
  };
  preflight(root, "$", 0);
  let visits = 0;

  const check = (node: SchemaObject, value: unknown, at: string, depth: number, errors: string[]): void => {
    visits += 1;
    if (visits > MAX_SCHEMA_VISITS) throw new Error("schema validation exceeded its work limit");
    if (errors.length >= MAX_ERRORS) return;
    if (depth > MAX_SCHEMA_DEPTH) {
      errors.push(`${at}: schema nesting is too deep`);
      return;
    }
    if (node === true) return;
    if (node === false) {
      errors.push(`${at}: no value is allowed here`);
      return;
    }
    if (typeof node.$ref === "string") {
      const target = resolveRef(root, node.$ref);
      check(target, value, at, depth + 1, errors);
    }
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type as string[] : [node.type as string];
      if (!types.some((type) => typeMatches(type, value))) {
        errors.push(`${at}: expected ${types.join(" or ")}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`);
        return;
      }
    }
    if (Array.isArray(node.enum) && !node.enum.some((item) => deepEqual(item, value))) {
      errors.push(`${at}: must be one of the enumerated values`);
    }
    if (Object.prototype.hasOwnProperty.call(node, "const") && !deepEqual(node.const, value)) {
      errors.push(`${at}: must equal the constant value`);
    }
    if (typeof value === "string") {
      if (typeof node.minLength === "number" && value.length < node.minLength) {
        errors.push(`${at}: must be at least ${node.minLength} character(s)`);
      }
      if (typeof node.maxLength === "number" && value.length > node.maxLength) {
        errors.push(`${at}: must be at most ${node.maxLength} character(s)`);
      }
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      if (typeof node.minimum === "number" && value < node.minimum) errors.push(`${at}: must be >= ${node.minimum}`);
      if (typeof node.maximum === "number" && value > node.maximum) errors.push(`${at}: must be <= ${node.maximum}`);
      if (typeof node.exclusiveMinimum === "number" && value <= node.exclusiveMinimum) {
        errors.push(`${at}: must be > ${node.exclusiveMinimum}`);
      }
      if (typeof node.exclusiveMaximum === "number" && value >= node.exclusiveMaximum) {
        errors.push(`${at}: must be < ${node.exclusiveMaximum}`);
      }
      if (typeof node.multipleOf === "number" && node.multipleOf > 0) {
        const ratio = value / node.multipleOf;
        if (Math.abs(ratio - Math.round(ratio)) > 1e-9) errors.push(`${at}: must be a multiple of ${node.multipleOf}`);
      }
    }
    if (Array.isArray(value)) {
      if (typeof node.minItems === "number" && value.length < node.minItems) {
        errors.push(`${at}: must have at least ${node.minItems} item(s)`);
      }
      if (typeof node.maxItems === "number" && value.length > node.maxItems) {
        errors.push(`${at}: must have at most ${node.maxItems} item(s)`);
      }
      if (node.uniqueItems === true) {
        const seen = new Set<string>();
        for (const item of value) {
          const key = canonicalJson(item);
          if (seen.has(key)) {
            errors.push(`${at}: items must be unique`);
            break;
          }
          seen.add(key);
        }
      }
      if (Array.isArray(node.prefixItems)) {
        node.prefixItems.forEach((schema: SchemaObject, index: number) => {
          if (index < value.length) check(schema, value[index], `${at}/${index}`, depth + 1, errors);
        });
      } else if (Array.isArray(node.items)) {
        node.items.forEach((schema: SchemaObject, index: number) => {
          if (index < value.length) check(schema, value[index], `${at}/${index}`, depth + 1, errors);
        });
      }
      const tupleLength = Array.isArray(node.prefixItems) ? node.prefixItems.length : Array.isArray(node.items) ? node.items.length : 0;
      if (node.additionalItems !== undefined && (Array.isArray(node.items) || Array.isArray(node.prefixItems))) {
        value.forEach((item, index) => {
          if (index >= tupleLength) check(node.additionalItems as SchemaObject, item, `${at}/${index}`, depth + 1, errors);
        });
      }
      if (node.items !== undefined && !Array.isArray(node.items)) {
        value.forEach((item, index) => {
          if (Array.isArray(node.prefixItems) && index < tupleLength) return;
          check(node.items as SchemaObject, item, `${at}/${index}`, depth + 1, errors);
        });
      }
      if (node.contains !== undefined) {
        const matched = value.some((item, index) => {
          const probe: string[] = [];
          check(node.contains as SchemaObject, item, `${at}/${index}`, depth + 1, probe);
          return probe.length === 0;
        });
        if (!matched) errors.push(`${at}: must contain an item matching the required shape`);
      }
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      if (typeof node.minProperties === "number" && keys.length < node.minProperties) {
        errors.push(`${at}: must have at least ${node.minProperties} property(ies)`);
      }
      if (typeof node.maxProperties === "number" && keys.length > node.maxProperties) {
        errors.push(`${at}: must have at most ${node.maxProperties} property(ies)`);
      }
      if (Array.isArray(node.required)) {
        for (const key of node.required as string[]) {
          if (!Object.prototype.hasOwnProperty.call(record, key)) errors.push(`${at || "/"}: missing required property "${key}"`);
        }
      }
      const properties = isPlainObject(node.properties) ? node.properties as Record<string, SchemaObject> : {};
      for (const [key, schema] of Object.entries(properties)) {
        if (Object.prototype.hasOwnProperty.call(record, key)) check(schema, record[key], `${at}/${key}`, depth + 1, errors);
      }
      const extra = keys.filter((key) => !Object.prototype.hasOwnProperty.call(properties, key));
      if (node.additionalProperties === false && extra.length > 0) {
        errors.push(`${at}: unexpected propert${extra.length === 1 ? "y" : "ies"} ${extra.map((key) => JSON.stringify(key)).join(", ")}`);
      } else if (node.additionalProperties !== undefined && node.additionalProperties !== true) {
        for (const key of extra) {
          check(node.additionalProperties as SchemaObject, record[key], `${at}/${key}`, depth + 1, errors);
        }
      }
    }
    for (const [keyword, mode] of [["allOf", "all"], ["anyOf", "any"], ["oneOf", "one"]] as const) {
      const list = node[keyword];
      if (!Array.isArray(list)) continue;
      const passes = (list as SchemaObject[]).filter((branch) => {
        const probe: string[] = [];
        const before = visits;
        try {
          check(branch, value, at, depth + 1, probe);
        } catch (err) {
          visits = before;
          if (err instanceof Error && err.message.startsWith("schema validation exceeded")) throw err;
          probe.push(err instanceof Error ? err.message : String(err));
        }
        return probe.length === 0;
      }).length;
      if (mode === "all" && passes !== list.length) errors.push(`${at}: must satisfy every schema in allOf`);
      if (mode === "any" && passes === 0) errors.push(`${at}: must satisfy at least one schema in anyOf`);
      if (mode === "one" && passes !== 1) errors.push(`${at}: must satisfy exactly one schema in oneOf`);
    }
    if (node.not !== undefined) {
      const probe: string[] = [];
      check(node.not as SchemaObject, value, at, depth + 1, probe);
      if (probe.length === 0) errors.push(`${at}: must not match the schema in not`);
    }
  };

  return {
    text,
    validate: (value: unknown): string[] => {
      visits = 0;
      const errors: string[] = [];
      check(root, value, "", 0, errors);
      return errors;
    },
  };
}

/**
 * Extracts the first JSON value from a reply, tolerating one surrounding code fence. Fence
 * stripping uses prefix/suffix checks instead of a regex: a reply that opens with ```json and
 * then long whitespace without a closing fence must not trigger quadratic backtracking on the
 * host's event loop.
 */
export function parseJsonReply(text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  let trimmed = text.trim();
  if (!trimmed) return { ok: false, reason: "the reply was empty" };
  if (trimmed.startsWith("```") && trimmed.endsWith("```") && trimmed.length >= 7 && !trimmed.slice(3, -3).includes("```")) {
    const firstLineEnd = trimmed.indexOf("\n");
    if (firstLineEnd > 0) {
      const header = trimmed.slice(0, firstLineEnd).trim().toLowerCase();
      if (header === "```" || header === "```json") {
        const inner = trimmed.slice(firstLineEnd + 1, -3).trim();
        if (inner) trimmed = inner;
      }
    }
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
