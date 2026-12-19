import fs from "node:fs";
import path from "node:path";
import { REASONING_EFFORTS, type Config, type Pricing, type Meta, type ReasoningEffort } from "./types.js";
import { loadSettings } from "./session.js";

const DEFAULTS: Config = {
  // A fresh install has no model or endpoint: the person configures a provider first. A legacy
  // `config.json` still supplies its own values through `loadConfig(file)`.
  model: "",
  apiBase: "",
  apiKeyEnv: "",
  workdir: process.cwd(),
  bashTimeoutS: 120,
  toolOutputMaxChars: 40000,
  contextWindow: 0,
  // No loop-iteration or stall cap by default: tasks run until the model finishes or the user stops them.
  // Explicit maxTurns / stallThreshold values in config or --max-turns still apply when set.
  maxTurns: 0,
  maxCostUsd: null,
  stallThreshold: 0,
  stallHardStop: 0, // derived: max(threshold+1, threshold*2)
  stallForceFinal: true,
  stallFinalTimeoutMs: 60_000,
  recursionMaxDepth: 2,
  compactionEnabled: true,
  compactionKeepRecent: 12,
  compactionMaxAttempts: 2,
  pricing: { input: 0, output: 0, cachedInput: 0 },
};

/** Load config from a JSON file, merged over defaults. Only known keys are taken. */
export function loadConfig(path?: string): Config {
  let file: Record<string, unknown> = {};
  if (path) {
    try {
      file = JSON.parse(fs.readFileSync(path, "utf8"));
    } catch {
      // Missing / invalid config falls back to defaults.
    }
  }
  const cfg: Config = { ...DEFAULTS };
  const scalar = ["model", "apiBase", "apiKeyEnv", "workdir"] as const;
  for (const k of scalar) if (typeof file[k] === "string") cfg[k] = file[k] as string;
  const num = ["bashTimeoutS", "toolOutputMaxChars", "contextWindow", "maxTurns", "stallThreshold",
    "stallHardStop", "stallFinalTimeoutMs", "recursionMaxDepth", "compactionKeepRecent", "compactionMaxAttempts"] as const;
  for (const k of num) if (typeof file[k] === "number") cfg[k] = file[k] as number;
  const bool = ["stallForceFinal", "compactionEnabled"] as const;
  for (const k of bool) if (typeof file[k] === "boolean") cfg[k] = file[k] as boolean;
  if (typeof file.maxCostUsd === "number") cfg.maxCostUsd = file.maxCostUsd;
  if (typeof file.reasoningEffort === "string" && (REASONING_EFFORTS as readonly string[]).includes(file.reasoningEffort)) {
    cfg.reasoningEffort = file.reasoningEffort as ReasoningEffort;
  }
  if (file.pricing && typeof file.pricing === "object") {
    const p = file.pricing as Partial<Pricing>;
    cfg.pricing = {
      input: typeof p.input === "number" ? p.input : 0,
      output: typeof p.output === "number" ? p.output : 0,
      cachedInput: typeof p.cachedInput === "number" ? p.cachedInput : 0,
    };
  }
  return cfg;
}

/**
 * Whether a raw `config.json` value is usable for a key. `loadConfig` already drops wrong
 * types, but it then keeps its own default; a null / number / object written by hand must be
 * treated as absent instead of being carried back as an "explicit" default.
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
      return value === null || typeof value === "number";
    case "pricing":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "stallForceFinal":
    case "compactionEnabled":
      return typeof value === "boolean";
    default:
      // Every remaining key is a numeric limit or window.
      return typeof value === "number" && Number.isFinite(value);
  }
}

/**
 * The file config a service reads from a home folder, as an override for a session: everything the
 * file says except the folder it would default to, since a session runs in its own.
 */
export function loadHomeConfig(home: string): Partial<Config> {
  const file = path.join(home, "config.json");
  const full: Partial<Config> = { ...loadConfig(file) };
  // Only what the file actually sets and what the value can mean. A framework default must not
  // outrank a provider profile's own model or endpoint when the request path resolves a profile,
  // and `{"model": null}` must not bring the default model back.
  let present: Record<string, unknown> = {};
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) present = raw as Record<string, unknown>;
  } catch {
    // Missing or invalid: `loadConfig` already fell back to its defaults.
  }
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
