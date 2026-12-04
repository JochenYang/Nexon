import fs from "node:fs";
import type { Config, Pricing, Meta } from "./types.js";

const DEFAULTS: Config = {
  model: "auto/hy4flash-free",
  apiBase: "https://cpa.geluman.cn/magpie/v1",
  apiKeyEnv: "HERMES_MAGPIE_API_KEY",
  workdir: process.cwd(),
  bashTimeoutS: 120,
  toolOutputMaxChars: 40000,
  contextWindow: 0,
  maxTurns: 60,
  maxCostUsd: null,
  stallThreshold: 3,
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
