import type { ChatMessage } from "./types.js";

/**
 * A snapshot of what fills the context window, split into the six places a request spends tokens.
 * Local estimates are always available; once the provider reports the real prompt size of a
 * request, that measurement anchors the total and later growth is added as a local estimate.
 * The anchor is dropped when the conversation is rewritten (a fold, a reset, a restored edit), so
 * the snapshot falls back to its own estimate rather than scaling a history that no longer exists.
 */

export const CONTEXT_COMPONENTS = [
  "SYSTEM_PROMPT",
  "MEMORY",
  "TOOLS",
  "SKILLS",
  "MESSAGES",
  "OTHER",
] as const;

export type ContextComponent = (typeof CONTEXT_COMPONENTS)[number];

/** Named constants, for callers that would rather not spell the literals. */
export const CONTEXT_COMPONENT = {
  SYSTEM_PROMPT: "SYSTEM_PROMPT",
  MEMORY: "MEMORY",
  TOOLS: "TOOLS",
  SKILLS: "SKILLS",
  MESSAGES: "MESSAGES",
  OTHER: "OTHER",
} as const satisfies Record<ContextComponent, ContextComponent>;

export const CONTEXT_USAGE_SOURCE = {
  LOCAL_ESTIMATE: "local_estimate",
  PROVIDER_USAGE_ANCHORED: "provider_usage_anchored",
} as const;

export type ContextUsageSource = (typeof CONTEXT_USAGE_SOURCE)[keyof typeof CONTEXT_USAGE_SOURCE];

/** A provider measurement of one request, and the local estimate it was measured against. */
export interface ContextUsageAnchor {
  /** Provider-reported prompt tokens for the anchored request. */
  promptTokens: number;
  /** Local estimate of the anchored request; the journal's transcript estimate on a reopen. */
  estimate: number;
  /** Local estimate of the full snapshot at anchor time, when a live request produced it. */
  localTotal?: number;
  /** Provider-reported cached prompt tokens for the anchored request. */
  cachedTokens?: number;
  /** When the measurement was taken, in milliseconds since the epoch. */
  at?: number;
}

export interface ContextUsageEstimator {
  /** The estimator that produced the local component figures. */
  kind: "local_estimate";
  /** True when the total is anchored to a provider measurement. */
  calibrated: boolean;
  /** totalTokens / localTotal, or 1 for an uncalibrated snapshot. */
  scale: number;
  /** The uncalibrated local total of all components. */
  localTotal: number;
}

export interface ContextUsageSnapshot {
  components: Record<ContextComponent, number>;
  totalTokens: number;
  /** The model's context window, or 0 when it is not known. */
  window: number;
  totalCountSource: ContextUsageSource;
  estimator: ContextUsageEstimator;
  anchor: ContextUsageAnchor | null;
}

/** The six components as inputs to the estimator. */
export interface ContextUsageParts {
  systemPrompt?: string;
  memory?: string;
  tools?: unknown;
  skills?: string;
  messages?: readonly ChatMessage[];
  other?: string | readonly ChatMessage[];
}

export interface ContextUsageOptions {
  window?: number;
  anchor?: ContextUsageAnchor | null;
}

function emptyComponents(): Record<ContextComponent, number> {
  return {
    SYSTEM_PROMPT: 0,
    MEMORY: 0,
    TOOLS: 0,
    SKILLS: 0,
    MESSAGES: 0,
    OTHER: 0,
  };
}

function sumComponents(components: Record<ContextComponent, number>): number {
  let total = 0;
  for (const component of CONTEXT_COMPONENTS) total += components[component];
  return total;
}

function countStringQuarters(input: string): number {
  let quarters = 0;
  for (const character of input) {
    quarters += (character.codePointAt(0) ?? 0) < 0x80 ? 1 : 4;
  }
  return quarters;
}

/**
 * Bounded cache for text estimates: strings cannot be WeakMap keys, so entries are evicted
 * oldest-first once either the entry count or the total retained characters exceeds the limit.
 * A single string larger than the character budget is counted without being retained.
 */
const TEXT_CACHE_MAX_ENTRIES = 256;
const TEXT_CACHE_MAX_CHARS = 256 * 1024;
const textQuartersCache = new Map<string, number>();
let textCacheChars = 0;

function cachedStringQuarters(input: string): number {
  if (input.length === 0) return 0;
  const cached = textQuartersCache.get(input);
  if (cached !== undefined) {
    // Refresh recency so a hot string survives eviction of older entries.
    textQuartersCache.delete(input);
    textQuartersCache.set(input, cached);
    return cached;
  }
  const quarters = countStringQuarters(input);
  if (input.length <= TEXT_CACHE_MAX_CHARS) {
    while (
      textQuartersCache.size >= TEXT_CACHE_MAX_ENTRIES
      || textCacheChars + input.length > TEXT_CACHE_MAX_CHARS
    ) {
      const oldest = textQuartersCache.keys().next();
      if (oldest.done) break;
      textQuartersCache.delete(oldest.value);
      textCacheChars -= oldest.value.length;
    }
    textQuartersCache.set(input, quarters);
    textCacheChars += input.length;
  }
  return quarters;
}

/**
 * Count quarter-tokens the way the transcript does: an ASCII character is a quarter of a token,
 * any other code point is a whole one. Image payloads are skipped — their bytes are not text the
 * model reads as tokens. Returned as an integer number of quarters, rounded at the end.
 */
function countValueQuarters(value: unknown): number {
  if (typeof value === "string") return cachedStringQuarters(value);
  if (Array.isArray(value)) {
    let quarters = 0;
    for (const item of value) quarters += countValueQuarters(item);
    return quarters;
  }
  if (value && typeof value === "object") {
    let quarters = 0;
    for (const [key, item] of Object.entries(value)) {
      if (key === "image_url" || key === "image") continue;
      quarters += countValueQuarters(item);
    }
    return quarters;
  }
  return 0;
}

/**
 * Quarter-token counts per message object, shared with `Transcript.estimateTokens`. A message is
 * treated as immutable: a changed message is a new object, so its count is recomputed. The WeakMap
 * lets old message objects be collected with the transcript that owned them.
 */
const messageQuartersCache = new WeakMap<object, number>();

/** Quarter-tokens of one message, counted once per object identity. */
export function messageQuarters(message: ChatMessage): number {
  if (message !== null && typeof message === "object") {
    const cached = messageQuartersCache.get(message);
    if (cached !== undefined) return cached;
    const quarters = countValueQuarters(message);
    messageQuartersCache.set(message, quarters);
    return quarters;
  }
  return countValueQuarters(message);
}

/** Quarter-token counts per stable tool-definition object (array or object). */
const toolsQuartersCache = new WeakMap<object, number>();

/** Approximate tokens of plain text using the transcript's rule. */
export function estimateTextTokens(text: string): number {
  return Math.round((typeof text === "string" ? cachedStringQuarters(text) : countValueQuarters(text)) / 4);
}

/** Approximate tokens of a list of chat messages, skipping image payloads. */
export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  let quarters = 0;
  for (const message of messages) quarters += messageQuarters(message);
  return Math.round(quarters / 4);
}

/** Approximate tokens of tool definitions as the provider receives them. */
export function estimateToolsTokens(tools: unknown): number {
  if (tools === undefined || tools === null) return 0;
  if (typeof tools === "object" || typeof tools === "function") {
    const key = tools as object;
    let quarters = toolsQuartersCache.get(key);
    if (quarters === undefined) {
      quarters = countValueQuarters(tools);
      toolsQuartersCache.set(key, quarters);
    }
    return Math.round(quarters / 4);
  }
  return Math.round(countValueQuarters(tools) / 4);
}

/** Split a total into the component shapes without scaling anything. */
export function estimateContextParts(parts: ContextUsageParts): Record<ContextComponent, number> {
  const components = emptyComponents();
  components.SYSTEM_PROMPT = estimateTextTokens(parts.systemPrompt ?? "");
  components.MEMORY = estimateTextTokens(parts.memory ?? "");
  components.TOOLS = estimateToolsTokens(parts.tools);
  components.SKILLS = estimateTextTokens(parts.skills ?? "");
  components.MESSAGES = estimateMessagesTokens(parts.messages ?? []);
  components.OTHER = typeof parts.other === "string"
    ? estimateTextTokens(parts.other)
    : estimateMessagesTokens(parts.other ?? []);
  return components;
}

function scaleComponents(
  components: Record<ContextComponent, number>,
  target: number,
): Record<ContextComponent, number> {
  const localTotal = sumComponents(components);
  const out = emptyComponents();
  if (localTotal <= 0) {
    out.OTHER = Math.max(0, Math.round(target));
    return out;
  }
  const factor = target / localTotal;
  let sum = 0;
  let largest: ContextComponent = "OTHER";
  for (const component of CONTEXT_COMPONENTS) {
    out[component] = Math.max(0, Math.round(components[component] * factor));
    sum += out[component];
    if (out[component] > out[largest]) largest = component;
  }
  const diff = Math.round(target) - sum;
  if (diff !== 0) out[largest] = Math.max(0, out[largest] + diff);
  return out;
}

function validWindow(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function normalizeAnchor(anchor: ContextUsageAnchor | null | undefined): ContextUsageAnchor | null {
  if (!anchor) return null;
  if (!(anchor.promptTokens > 0) || !Number.isFinite(anchor.promptTokens)) return null;
  return {
    promptTokens: Math.round(anchor.promptTokens),
    estimate: Number.isFinite(anchor.estimate) && anchor.estimate > 0 ? Math.round(anchor.estimate) : 0,
    ...(anchor.localTotal !== undefined && Number.isFinite(anchor.localTotal) && anchor.localTotal > 0
      ? { localTotal: Math.round(anchor.localTotal) }
      : {}),
    ...(anchor.cachedTokens !== undefined && Number.isFinite(anchor.cachedTokens)
      ? { cachedTokens: Math.max(0, Math.round(anchor.cachedTokens)) }
      : {}),
    ...(anchor.at !== undefined && Number.isFinite(anchor.at) ? { at: anchor.at } : {}),
  };
}

/**
 * Estimate the context from its parts. When an anchor is given, the provider's measured total is
 * used and any local growth after that request is appended; the components are scaled so they sum
 * to the anchored total. Without an anchor the local estimate stands as-is.
 */
export function estimateContextUsage(
  parts: ContextUsageParts,
  options: ContextUsageOptions = {},
): ContextUsageSnapshot {
  const raw = estimateContextParts(parts);
  const localTotal = sumComponents(raw);
  const window = validWindow(options.window);
  const anchor = normalizeAnchor(options.anchor);
  if (!anchor) {
    return {
      components: raw,
      totalTokens: localTotal,
      window,
      totalCountSource: CONTEXT_USAGE_SOURCE.LOCAL_ESTIMATE,
      estimator: { kind: "local_estimate", calibrated: false, scale: 1, localTotal },
      anchor: null,
    };
  }
  let total: number;
  if (anchor.localTotal !== undefined) {
    // A live request anchored against the full snapshot: grow by the local delta since then.
    total = anchor.promptTokens + Math.max(0, localTotal - anchor.localTotal);
  } else if (anchor.estimate > 0) {
    // A journal anchor only knows the transcript estimate: scale the snapshot by that ratio.
    const factor = Math.min(100, Math.max(0.1, anchor.promptTokens / anchor.estimate));
    total = Math.round(localTotal * factor);
  } else {
    total = anchor.promptTokens;
  }
  const components = scaleComponents(raw, total);
  return {
    components,
    totalTokens: total,
    window,
    totalCountSource: CONTEXT_USAGE_SOURCE.PROVIDER_USAGE_ANCHORED,
    estimator: {
      kind: "local_estimate",
      calibrated: true,
      scale: localTotal > 0 ? total / localTotal : 1,
      localTotal,
    },
    anchor,
  };
}

/**
 * Anchor an existing local snapshot to a provider usage report. The provider's prompt tokens are
 * the total; components are scaled to match, and the anchor is kept for later growth.
 */
export function anchorContextUsage(
  snapshot: ContextUsageSnapshot,
  usage: { promptTokens: number; cachedPromptTokens?: number },
  at = Date.now(),
): ContextUsageSnapshot {
  if (!(usage.promptTokens > 0) || !Number.isFinite(usage.promptTokens)) return snapshot;
  const localTotal = snapshot.estimator.localTotal > 0 ? snapshot.estimator.localTotal : snapshot.totalTokens;
  const promptTokens = Math.round(usage.promptTokens);
  const anchor: ContextUsageAnchor = {
    promptTokens,
    estimate: localTotal,
    ...(localTotal > 0 ? { localTotal } : {}),
    ...(usage.cachedPromptTokens !== undefined && Number.isFinite(usage.cachedPromptTokens)
      ? { cachedTokens: Math.max(0, Math.round(usage.cachedPromptTokens)) }
      : {}),
    at,
  };
  return {
    components: scaleComponents(snapshot.components, promptTokens),
    totalTokens: promptTokens,
    window: snapshot.window,
    totalCountSource: CONTEXT_USAGE_SOURCE.PROVIDER_USAGE_ANCHORED,
    estimator: {
      kind: "local_estimate",
      calibrated: true,
      scale: localTotal > 0 ? promptTokens / localTotal : 1,
      localTotal,
    },
    anchor,
  };
}

/**
 * Add an estimated delta to a snapshot, keeping its source: an anchored snapshot stays anchored
 * and grows by the local delta; a local snapshot stays local. A number is charged to OTHER; parts
 * are split across their own components.
 */
export function appendContextUsage(
  snapshot: ContextUsageSnapshot,
  delta: number | ContextUsageParts,
): ContextUsageSnapshot {
  const added = typeof delta === "number"
    ? (() => {
      const components = emptyComponents();
      components.OTHER = Math.max(0, Math.round(Number.isFinite(delta) ? delta : 0));
      return components;
    })()
    : estimateContextParts(delta);
  const deltaTotal = sumComponents(added);
  const components = emptyComponents();
  for (const component of CONTEXT_COMPONENTS) components[component] = snapshot.components[component] + added[component];
  const totalTokens = snapshot.totalTokens + deltaTotal;
  const localTotal = snapshot.estimator.localTotal + deltaTotal;
  const anchor = snapshot.anchor
    ? {
      ...snapshot.anchor,
      ...(snapshot.anchor.localTotal !== undefined ? { localTotal: snapshot.anchor.localTotal + deltaTotal } : {}),
    }
    : null;
  return {
    components,
    totalTokens,
    window: snapshot.window,
    totalCountSource: snapshot.totalCountSource,
    estimator: {
      kind: "local_estimate",
      calibrated: snapshot.totalCountSource === CONTEXT_USAGE_SOURCE.PROVIDER_USAGE_ANCHORED,
      scale: localTotal > 0 ? totalTokens / localTotal : snapshot.estimator.scale,
      localTotal,
    },
    anchor,
  };
}

/** A snapshot for a window that has no content yet. */
export function emptyContextUsage(window = 0): ContextUsageSnapshot {
  return {
    components: emptyComponents(),
    totalTokens: 0,
    window: validWindow(window),
    totalCountSource: CONTEXT_USAGE_SOURCE.LOCAL_ESTIMATE,
    estimator: { kind: "local_estimate", calibrated: false, scale: 1, localTotal: 0 },
    anchor: null,
  };
}
