import fs from "node:fs";
import path from "node:path";
import {
  isReasoningChoice,
  REASONING_EFFORTS,
  REASONING_OFF,
  type Config,
  type Pricing,
  type Meta,
} from "./types.js";
import { loadSettings } from "./session.js";

export type ConfigFieldType =
  | "string"
  | "number"
  | "boolean"
  | "pricing"
  | "reasoningEffort"
  | "reasoningEfforts";

/** Public description of one field `config.json` accepts. */
export interface ConfigFieldInfo {
  key: keyof Config;
  type: ConfigFieldType;
  optional: boolean;
  description: string;
  default?: unknown;
}

export interface ConfigValidationIssue {
  field: string;
  message: string;
}

/** Thrown by strict config validation; `issues` names every offending field. */
export class ConfigValidationError extends Error {
  readonly issues: ConfigValidationIssue[];

  constructor(issues: ConfigValidationIssue[]) {
    super(`Invalid config: ${issues.map((issue) => `${issue.field}: ${issue.message}`).join("; ")}`);
    this.name = "ConfigValidationError";
    this.issues = issues;
  }
}

export interface ConfigLoadOptions {
  /**
   * Validate the file and throw `ConfigValidationError` on unknown fields and bad values.
   * The default stays lenient so existing `config.json` files keep their previous behavior.
   */
  strict?: boolean;
}

interface FieldSpec {
  key: keyof Config;
  type: ConfigFieldType;
  description: string;
  optional: boolean;
  defaultValue?: unknown;
  integer?: boolean;
  min?: number;
  exclusiveMin?: number;
  nonEmpty?: boolean;
  nullable?: boolean;
}

const WORKDIR_DEFAULT = process.cwd();
const PRICING_DEFAULT: Pricing = { input: 0, output: 0, cachedInput: 0 };

/**
 * The single list of fields, defaults and constraints. `configDefaults()` and the catalog are
 * derived from it so the loader, strict validation and documentation cannot drift apart.
 */
const FIELD_SPECS: readonly FieldSpec[] = [
  { key: "model", type: "string", description: "Logical model name sent to the API.", optional: false, defaultValue: "" },
  { key: "apiBase", type: "string", description: "OpenAI-compatible Chat Completions base URL (no trailing slash).", optional: false, defaultValue: "" },
  { key: "apiKeyEnv", type: "string", description: "Env var holding the API key (empty = no Authorization header).", optional: false, defaultValue: "" },
  { key: "workdir", type: "string", description: "Working directory for bash and relative paths.", optional: false, defaultValue: WORKDIR_DEFAULT, nonEmpty: true },
  { key: "bashTimeoutS", type: "number", description: "Default bash timeout in seconds.", optional: false, defaultValue: 120, exclusiveMin: 0 },
  { key: "toolOutputMaxChars", type: "number", description: "Max chars of a tool result kept in the transcript.", optional: false, defaultValue: 40000, integer: true, exclusiveMin: 0 },
  { key: "contextWindow", type: "number", description: "Model context window in tokens (0 = unknown).", optional: false, defaultValue: 0, integer: true, min: 0 },
  { key: "maxTurns", type: "number", description: "Optional cap on model loop iterations per message (0 = no cap).", optional: false, defaultValue: 0, integer: true, min: 0 },
  { key: "maxCostUsd", type: "number", description: "Optional USD cost cap (null = no cap).", optional: false, defaultValue: null, min: 0, nullable: true },
  { key: "stallThreshold", type: "number", description: "Consecutive no-progress turns before a nudge (0 disables).", optional: false, defaultValue: 0, integer: true, min: 0 },
  { key: "stallHardStop", type: "number", description: "Consecutive no-progress turns before forced wrap-up (0 = derived).", optional: false, defaultValue: 0, integer: true, min: 0 },
  { key: "stallForceFinal", type: "boolean", description: "Ask once more for a final answer after a stall.", optional: false, defaultValue: true },
  { key: "stallFinalTimeoutMs", type: "number", description: "Timeout for the forced final call, in ms.", optional: false, defaultValue: 60_000, integer: true, exclusiveMin: 0 },
  { key: "recursionMaxDepth", type: "number", description: "Maximum nested sub-agent depth (0 disables).", optional: false, defaultValue: 2, integer: true, min: 0 },
  { key: "compactionEnabled", type: "boolean", description: "Compact the transcript on a context overflow and retry.", optional: false, defaultValue: true },
  { key: "compactionKeepRecent", type: "number", description: "Transcript items kept intact when compacting.", optional: false, defaultValue: 12, integer: true, min: 0 },
  { key: "compactionMaxAttempts", type: "number", description: "Max compaction + retry cycles per model call.", optional: false, defaultValue: 2, integer: true, exclusiveMin: 0 },
  { key: "pricing", type: "pricing", description: "USD per 1M tokens: input, output and cachedInput.", optional: false, defaultValue: PRICING_DEFAULT },
  { key: "reasoningEffort", type: "reasoningEffort", description: `Optional reasoning choice: one of ${REASONING_EFFORTS.join(", ")} or ${REASONING_OFF}.`, optional: true },
  { key: "reasoningEfforts", type: "reasoningEfforts", description: "Optional list of reasoning levels the model accepts.", optional: true },
  { key: "reasoningOff", type: "boolean", description: "Optional: whether the model refuses being told not to reason.", optional: true },
  { key: "loopGuard", type: "boolean", description: "Optional: watch streamed replies and cut repeated loops.", optional: true },
];

const SPEC_BY_KEY = new Map<string, FieldSpec>(
  FIELD_SPECS.map((spec) => [String(spec.key), spec]),
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneDefault(value: unknown): unknown {
  if (value !== null && typeof value === "object") {
    return { ...(value as Record<string, unknown>) };
  }
  return value;
}

/** All non-optional defaults, resolved in one place. */
export function configDefaults(): Config {
  const cfg: Record<string, unknown> = {};
  for (const spec of FIELD_SPECS) {
    if (!spec.optional) cfg[String(spec.key)] = cloneDefault(spec.defaultValue);
  }
  return cfg as unknown as Config;
}

/** Every field `config.json` accepts, with its explicit default when it has one. */
export function configCatalog(): ConfigFieldInfo[] {
  return FIELD_SPECS.map((spec) => {
    const info: ConfigFieldInfo = {
      key: spec.key,
      type: spec.type,
      optional: spec.optional,
      description: spec.description,
    };
    if (!spec.optional) info.default = cloneDefault(spec.defaultValue);
    return info;
  });
}

export const CONFIG_CATALOG: readonly ConfigFieldInfo[] = Object.freeze(configCatalog());

function describeValueKind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function strictIssues(spec: FieldSpec, value: unknown): ConfigValidationIssue[] {
  const key = String(spec.key);
  if (spec.nullable && value === null) return [];

  const issue = (message: string, field = key): ConfigValidationIssue => ({ field, message });

  switch (spec.type) {
    case "string":
      if (typeof value !== "string") return [issue(`expected a string, got ${describeValueKind(value)}`)];
      if (spec.nonEmpty && value.trim() === "") return [issue("must be a non-empty string")];
      return [];
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return [issue(`expected a finite number, got ${describeValueKind(value)}`)];
      }
      if (spec.integer && !Number.isInteger(value)) return [issue("must be an integer")];
      if (spec.exclusiveMin !== undefined && value <= spec.exclusiveMin) {
        return [issue(`must be greater than ${spec.exclusiveMin}`)];
      }
      if (spec.min !== undefined && value < spec.min) return [issue(`must be at least ${spec.min}`)];
      return [];
    }
    case "boolean":
      return typeof value === "boolean"
        ? []
        : [issue(`expected a boolean, got ${describeValueKind(value)}`)];
    case "reasoningEffort":
      return isReasoningChoice(value)
        ? []
        : [issue(`must be one of ${[...REASONING_EFFORTS, REASONING_OFF].join(", ")}`)];
    case "reasoningEfforts": {
      if (!Array.isArray(value)) return [issue("must be an array of reasoning levels")];
      const issues: ConfigValidationIssue[] = [];
      for (let i = 0; i < value.length; i++) {
        const entry = value[i];
        if (typeof entry !== "string" || !(REASONING_EFFORTS as readonly string[]).includes(entry)) {
          issues.push(issue(
            `must be one of ${REASONING_EFFORTS.join(", ")}`,
            `${key}[${i}]`,
          ));
        }
      }
      return issues;
    }
    case "pricing": {
      if (!isPlainObject(value)) return [issue(`expected an object, got ${describeValueKind(value)}`)];
      const allowed = new Set(["input", "output", "cachedInput"]);
      const issues: ConfigValidationIssue[] = [];
      for (const [subKey, subValue] of Object.entries(value)) {
        if (!allowed.has(subKey)) {
          issues.push(issue("unknown field", `${key}.${subKey}`));
          continue;
        }
        if (typeof subValue !== "number" || !Number.isFinite(subValue) || subValue < 0) {
          issues.push(issue("must be a non-negative finite number", `${key}.${subKey}`));
        }
      }
      return issues;
    }
  }
}

function normalizePricing(value: Record<string, unknown>): Pricing {
  return {
    input: typeof value.input === "number" ? value.input : 0,
    output: typeof value.output === "number" ? value.output : 0,
    cachedInput: typeof value.cachedInput === "number" ? value.cachedInput : 0,
  };
}

/** Validate a parsed `config.json` object, filling omitted fields from `configDefaults()`. */
export function validateConfig(raw: unknown): Config {
  if (!isPlainObject(raw)) {
    throw new ConfigValidationError([{ field: "config", message: "expected a JSON object" }]);
  }
  const issues: ConfigValidationIssue[] = [];
  const cfg = configDefaults();
  const target = cfg as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(raw)) {
    const spec = SPEC_BY_KEY.get(key);
    if (!spec) {
      issues.push({ field: key, message: "unknown field" });
      continue;
    }
    const fieldIssues = strictIssues(spec, value);
    if (fieldIssues.length > 0) {
      issues.push(...fieldIssues);
      continue;
    }
    if (spec.type === "pricing") {
      target[key] = normalizePricing(value as Record<string, unknown>);
    } else if (spec.type === "reasoningEfforts") {
      target[key] = [...(value as string[])];
    } else {
      target[key] = value;
    }
  }
  if (issues.length > 0) throw new ConfigValidationError(issues);
  return cfg;
}

type ConfigFileRead =
  | { ok: true; value: unknown }
  | { ok: false; kind: "missing" | "unreadable" | "parse"; message: string };

function readConfigFile(file: string): ConfigFileRead {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, kind: "missing", message: `config file not found: ${file}` };
    return {
      ok: false,
      kind: "unreadable",
      message: `cannot read config file ${file}: ${(err as Error).message}`,
    };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, kind: "parse", message: `invalid JSON in config file ${file}: ${(err as Error).message}` };
  }
}

/** Lenient shape checks preserve the historic behavior of dropping wrong-typed values. */
function lenientAccept(spec: FieldSpec, value: unknown): boolean {
  switch (spec.type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    case "pricing":
      return value !== null && typeof value === "object";
    case "reasoningEffort":
      return isReasoningChoice(value);
    case "reasoningEfforts":
      return Array.isArray(value)
        && value.every((entry) => typeof entry === "string"
          && (REASONING_EFFORTS as readonly string[]).includes(entry));
  }
}

function applyLenientConfig(file: Record<string, unknown>): Config {
  const cfg = configDefaults();
  const target = cfg as unknown as Record<string, unknown>;
  for (const spec of FIELD_SPECS) {
    const key = String(spec.key);
    if (!Object.prototype.hasOwnProperty.call(file, key)) continue;
    const value = file[key];
    if (!lenientAccept(spec, value)) continue;
    if (spec.type === "pricing") {
      target[key] = normalizePricing(value as Record<string, unknown>);
    } else if (spec.type === "reasoningEfforts") {
      target[key] = [...(value as string[])];
    } else {
      target[key] = value;
    }
  }
  return cfg;
}

/**
 * Load config from a JSON file, merged over defaults. Only known keys are taken.
 * Invalid JSON, a missing file and wrong-typed values fall back to defaults unless `strict` is set.
 */
export function loadConfig(file?: string, opts: ConfigLoadOptions = {}): Config {
  if (!file) return opts.strict ? validateConfig({}) : configDefaults();
  const read = readConfigFile(file);
  if (!read.ok) {
    if (opts.strict) throw new ConfigValidationError([{ field: "config", message: read.message }]);
    return configDefaults();
  }
  if (opts.strict) return validateConfig(read.value);
  if (!isPlainObject(read.value)) return configDefaults();
  return applyLenientConfig(read.value);
}

/**
 * Whether a raw `config.json` value is usable for a key. Strict validation runs first when asked;
 * this guard keeps `loadHomeConfig` from carrying a wrong-typed or empty value as "explicit".
 */
function homeValueValid(key: keyof Config, value: unknown): boolean {
  switch (key) {
    case "model":
    case "apiBase":
    case "apiKeyEnv":
    case "workdir":
    case "reasoningEffort":
      return typeof value === "string" && value.trim() !== "";
    case "maxCostUsd":
      return value === null || (typeof value === "number" && Number.isFinite(value));
    case "pricing":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "stallForceFinal":
    case "compactionEnabled":
    case "reasoningOff":
    case "loopGuard":
      return typeof value === "boolean";
    case "reasoningEfforts":
      return Array.isArray(value)
        && value.every((entry) => typeof entry === "string"
          && (REASONING_EFFORTS as readonly string[]).includes(entry));
    default:
      return typeof value === "number" && Number.isFinite(value);
  }
}

/**
 * The file config a service reads from a home folder, as an override for a session: everything the
 * file says except the folder it would default to, since a session runs in its own.
 */
export function loadHomeConfig(home: string, opts: ConfigLoadOptions = {}): Partial<Config> {
  const file = path.join(home, "config.json");
  const read = readConfigFile(file);
  let full: Partial<Config>;
  let present: Record<string, unknown> = {};
  if (read.ok) {
    if (isPlainObject(read.value)) present = read.value;
    if (opts.strict) {
      full = validateConfig(read.value);
    } else {
      full = isPlainObject(read.value) ? applyLenientConfig(read.value) : configDefaults();
    }
  } else if (opts.strict && read.kind !== "missing") {
    throw new ConfigValidationError([{ field: "config", message: read.message }]);
  } else {
    full = opts.strict ? {} : configDefaults();
  }
  // Only what the file actually sets and what the value can mean. A framework default must not
  // outrank a provider profile's own model or endpoint when the request path resolves a profile,
  // and `{"model": null}` must not bring the default model back.
  for (const key of Object.keys(full) as Array<keyof Config>) {
    if (!(key in present) || !homeValueValid(key, present[key])) delete full[key];
  }
  delete full.workdir;
  full.loopGuard = loadSettings(home).loop_guard !== false;
  return full;
}

export function newMeta(): Meta {
  return {
    turn: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    bashCalls: 0,
    toolCalls: 0,
    transcriptEdits: 0,
    stallWarnings: 0,
    emptyReplies: 0,
    compactions: 0,
    startedAt: Date.now(),
    modelLatencyMs: 0,
    modelCalls: 0,
    reviewCalls: 0,
    reviewInputTokens: 0,
    reviewCachedTokens: 0,
    reviewOutputTokens: 0,
  };
}

/** Cost estimate in USD from token usage and per-1M pricing. */
export function costOf(
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  pricing: Pricing,
): number {
  const cached = cachedTokens || 0;
  const fresh = Math.max(0, inputTokens - cached);
  const input = (fresh * pricing.input) / 1e6;
  const cache = (cached * (pricing.cachedInput ?? pricing.input)) / 1e6;
  const output = (outputTokens * pricing.output) / 1e6;
  return input + cache + output;
}

/** The one status line appended after every turn. */
export function statusLine(meta: Meta, contextTokens: number, cfg: Config): string {
  const elapsed = ((Date.now() - meta.startedAt) / 1000).toFixed(1);
  const ctx = cfg.contextWindow > 0 ? `${contextTokens}/${cfg.contextWindow}` : `${contextTokens}`;
  const cost = meta.costUsd > 0 ? `$${meta.costUsd.toFixed(4)}` : "$0";
  const cached = meta.cachedTokens > 0 ? ` (${meta.cachedTokens} cached)` : "";
  return `[nexon] turn ${meta.turn} · ctx ${ctx} · ${meta.inputTokens}${cached} in / ${meta.outputTokens} out · ${cost} · ${elapsed}s`;
}
