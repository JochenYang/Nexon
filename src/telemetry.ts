/**
 * Minimal explicit telemetry contract.
 *
 * There is no global collector or mutable module state: callers pass a `TelemetryContext`
 * explicitly (or `undefined` to disable), so tests and concurrent sessions never share spans.
 * Instrumentation on the hot path uses two thin helpers:
 *
 *   withSpan(ctx, "turn", "turn", () => runTurn(), { attributes: { model } })
 *   withSpan(ctx, "tool", toolName, () => runTool(), { parent: turnSpan, attributes: { tool: toolName } })
 *   withSpan(ctx, "compact", "compact", () => compact(), { parent: turnSpan })
 *   withSpan(ctx, "retry", "provider retry", () => call(), { parent: turnSpan, attributes: { attempt } })
 *   recordEvent(ctx, "retry", "retry_scheduled", { attempt: 2 }, { parent: turnSpan })
 *
 * Integration points left for the calling modules (not edited here):
 *  - `src/controller.ts`: create one context per turn (or per server) and wrap each user turn
 *    in a root `turn` span; pass the handle as `parent` to tool/compact/retry spans.
 *  - `src/agent.ts`: wrap model call retries in `retry` spans/events, compaction in `compact`,
 *    and each tool execution in a `tool` span carrying only the tool name/ok flag.
 *  - Never place prompts, tool output, tokens, keys or raw provider bodies in attributes; the
 *    upload projection below also filters through a fixed attribute allowlist.
 */
export const TELEMETRY_KINDS = ["turn", "tool", "compact", "retry"] as const;

export type TelemetryKind = (typeof TELEMETRY_KINDS)[number];
export type TelemetryStatus = "ok" | "error";
export type TelemetryAttributeValue = string | number | boolean | null;
export type TelemetryAttributes = Record<string, TelemetryAttributeValue>;

export interface TelemetryEvent {
  id: string;
  kind: TelemetryKind;
  name: string;
  at: number;
  spanId: string | null;
  attributes: TelemetryAttributes;
}

export interface TelemetrySpanRecord {
  id: string;
  parentId: string | null;
  kind: TelemetryKind;
  name: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  status: TelemetryStatus | null;
  attributes: TelemetryAttributes;
  events: TelemetryEvent[];
  error?: string;
}

export interface TelemetrySpanNode {
  span: TelemetrySpanRecord;
  children: TelemetrySpanNode[];
}

export interface TelemetryCollector {
  onSpanStart?(span: TelemetrySpanRecord): void;
  onSpanEnd?(span: TelemetrySpanRecord): void;
  onEvent?(event: TelemetryEvent): void;
}

/** Collector that drops everything: the default for production paths without opt-in telemetry. */
export class NoopTelemetryCollector implements TelemetryCollector {
  onSpanStart(): void {}
  onSpanEnd(): void {}
  onEvent(): void {}
}

function cloneAttributes(attributes: TelemetryAttributes): TelemetryAttributes {
  return { ...attributes };
}

function cloneEvent(event: TelemetryEvent): TelemetryEvent {
  return { ...event, attributes: cloneAttributes(event.attributes) };
}

function cloneSpan(span: TelemetrySpanRecord): TelemetrySpanRecord {
  return { ...span, attributes: cloneAttributes(span.attributes), events: span.events.map(cloneEvent) };
}

/** In-memory collector for tests and local diagnostics; callers receive copies. */
export class MemoryTelemetryCollector implements TelemetryCollector {
  private readonly spans = new Map<string, TelemetrySpanRecord>();
  private readonly eventLog: TelemetryEvent[] = [];

  onSpanStart(span: TelemetrySpanRecord): void {
    this.spans.set(span.id, cloneSpan(span));
  }

  onSpanEnd(span: TelemetrySpanRecord): void {
    const next = cloneSpan(span);
    const existing = this.spans.get(span.id);
    if (existing) next.events = existing.events.map(cloneEvent);
    this.spans.set(span.id, next);
  }

  onEvent(event: TelemetryEvent): void {
    const copy = cloneEvent(event);
    this.eventLog.push(copy);
    if (event.spanId === null) return;
    const span = this.spans.get(event.spanId);
    if (span) span.events.push(copy);
  }

  /** Spans in deterministic start order (clock then id). */
  listSpans(): TelemetrySpanRecord[] {
    return [...this.spans.values()]
      .map(cloneSpan)
      .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  }

  events(): TelemetryEvent[] {
    return this.eventLog.map(cloneEvent);
  }

  /** Span forest; spans whose parent is unknown or absent are roots. */
  tree(): TelemetrySpanNode[] {
    const nodes = new Map<string, TelemetrySpanNode>();
    for (const span of this.listSpans()) nodes.set(span.id, { span, children: [] });
    const roots: TelemetrySpanNode[] = [];
    for (const node of nodes.values()) {
      const parent = node.span.parentId === null ? undefined : nodes.get(node.span.parentId);
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
    const sortNodes = (list: TelemetrySpanNode[]): void => {
      list.sort((a, b) => a.span.startedAt - b.span.startedAt || a.span.id.localeCompare(b.span.id));
      for (const node of list) sortNodes(node.children);
    };
    sortNodes(roots);
    return roots;
  }

  clear(): void {
    this.spans.clear();
    this.eventLog.length = 0;
  }
}

export interface TelemetryContextOptions {
  collector?: TelemetryCollector;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Injectable id generator for deterministic tests. */
  newId?: () => string;
}

export interface StartSpanOptions {
  /** Parent span handle or id; span trees are built from this explicit link only. */
  parent?: TelemetrySpanHandle | string | null;
  attributes?: TelemetryAttributes;
}

export interface RecordEventOptions {
  /** Span handle or id to attach the event to; null/undefined leaves it standalone. */
  parent?: TelemetrySpanHandle | string | null;
}

export interface TelemetrySpanHandle {
  readonly id: string;
  readonly parentId: string | null;
  readonly kind: TelemetryKind;
  readonly name: string;
  /** End the span once; repeated calls are ignored. */
  end(status?: TelemetryStatus, attributes?: TelemetryAttributes, error?: string): void;
}

const MAX_ATTRIBUTES = 32;
const MAX_ATTRIBUTE_STRING = 200;
const MAX_ERROR_CHARS = 300;

function normalizeAttributes(input: TelemetryAttributes | undefined): TelemetryAttributes {
  const out: TelemetryAttributes = {};
  if (!input) return out;
  let count = 0;
  for (const [key, value] of Object.entries(input)) {
    if (count >= MAX_ATTRIBUTES) break;
    if (typeof key !== "string" || key.length === 0 || key.length > 64) continue;
    if (typeof value === "string") {
      out[key] = value.length > MAX_ATTRIBUTE_STRING ? `${value.slice(0, MAX_ATTRIBUTE_STRING - 1)}…` : value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === "boolean" || value === null) {
      out[key] = value;
    } else {
      continue;
    }
    count += 1;
  }
  return out;
}

function summarizeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ERROR_CHARS);
}

function parentIdOf(parent: TelemetrySpanHandle | string | null | undefined): string | null {
  if (!parent) return null;
  return typeof parent === "string" ? parent : parent.id;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function")
    && value !== null
    && typeof (value as { then?: unknown }).then === "function";
}

/** Explicit telemetry context: owns a collector, clock and id source; no global state. */
export class TelemetryContext {
  readonly collector: TelemetryCollector;
  private readonly clock: () => number;
  private readonly makeId: () => string;
  private sequence = 0;

  constructor(options: TelemetryContextOptions = {}) {
    this.collector = options.collector ?? new NoopTelemetryCollector();
    this.clock = options.now ?? Date.now;
    this.makeId = options.newId ?? (() => `span-${++this.sequence}`);
  }

  startSpan(kind: TelemetryKind, name: string, options: StartSpanOptions = {}): TelemetrySpanHandle {
    const id = this.makeId();
    const parentId = parentIdOf(options.parent);
    const startedAt = this.clock();
    const span: TelemetrySpanRecord = {
      id,
      parentId,
      kind,
      name,
      startedAt,
      endedAt: null,
      durationMs: null,
      status: null,
      attributes: normalizeAttributes(options.attributes),
      events: [],
    };
    this.collector.onSpanStart?.(cloneSpan(span));
    let ended = false;
    return {
      id,
      parentId,
      kind,
      name,
      end: (status: TelemetryStatus = "ok", attributes?: TelemetryAttributes, error?: string): void => {
        if (ended) return;
        ended = true;
        const endedAt = this.clock();
        span.endedAt = endedAt;
        span.durationMs = Math.max(0, endedAt - startedAt);
        span.status = status;
        if (attributes) span.attributes = { ...span.attributes, ...normalizeAttributes(attributes) };
        if (error !== undefined) {
          const summary = summarizeError(error);
          if (summary) span.error = summary;
        }
        this.collector.onSpanEnd?.(cloneSpan(span));
      },
    };
  }

  recordEvent(
    kind: TelemetryKind,
    name: string,
    attributes?: TelemetryAttributes,
    options: RecordEventOptions = {},
  ): TelemetryEvent {
    const event: TelemetryEvent = {
      id: `event-${++this.sequence}`,
      kind,
      name,
      at: this.clock(),
      spanId: parentIdOf(options.parent),
      attributes: normalizeAttributes(attributes),
    };
    this.collector.onEvent?.(cloneEvent(event));
    return cloneEvent(event);
  }

  withSpan<T>(kind: TelemetryKind, name: string, fn: () => T, options: StartSpanOptions = {}): T {
    const span = this.startSpan(kind, name, options);
    let result: T;
    try {
      result = fn();
    } catch (err) {
      span.end("error", undefined, err instanceof Error ? err.message : String(err));
      throw err;
    }
    if (isPromiseLike(result)) {
      return Promise.resolve(result).then(
        (value) => {
          span.end("ok");
          return value;
        },
        (err: unknown) => {
          span.end("error", undefined, err instanceof Error ? err.message : String(err));
          throw err;
        },
      ) as unknown as T;
    }
    span.end("ok");
    return result;
  }
}

/** Thin hot-path helper; a missing context executes `fn` without allocating telemetry. */
export function withSpan<T>(
  telemetry: TelemetryContext | undefined | null,
  kind: TelemetryKind,
  name: string,
  fn: () => T,
  options?: StartSpanOptions,
): T {
  if (!telemetry) return fn();
  return telemetry.withSpan(kind, name, fn, options);
}

/** Thin hot-path helper for point events; a missing context is a no-op. */
export function recordEvent(
  telemetry: TelemetryContext | undefined | null,
  kind: TelemetryKind,
  name: string,
  attributes?: TelemetryAttributes,
  options?: RecordEventOptions,
): TelemetryEvent | null {
  if (!telemetry) return null;
  return telemetry.recordEvent(kind, name, attributes, options);
}

/* -------------------------------------------------------------------------- */
/* future upload projection (opt-in, counts + allowlisted attributes only)     */
/* -------------------------------------------------------------------------- */

export const TELEMETRY_UPLOAD_CHANNELS = ["counts"] as const;
export type TelemetryUploadChannel = (typeof TELEMETRY_UPLOAD_CHANNELS)[number];

/**
 * Fixed attribute allowlist for any future upload. Attributes outside these keys (prompts,
 * outputs, URLs, credentials, model messages) are dropped by `projectTelemetryForUpload`.
 */
export const TELEMETRY_UPLOAD_ATTRIBUTE_ALLOWLIST: Readonly<Record<TelemetryKind, readonly string[]>> = {
  turn: ["status", "model", "stop_reason"],
  tool: ["tool", "ok", "status"],
  compact: ["removed", "before_tokens", "after_tokens"],
  retry: ["attempt", "status", "reason"],
};

export const TELEMETRY_UPLOAD_SCHEMA = {
  schema_version: 1,
  channels: TELEMETRY_UPLOAD_CHANNELS,
  kinds: TELEMETRY_KINDS,
  attributes: TELEMETRY_UPLOAD_ATTRIBUTE_ALLOWLIST,
  fields: ["schema_version", "channel", "counts", "events", "errors", "attributes"],
} as const;

export interface TelemetryUploadProjection {
  schema_version: 1;
  channel: TelemetryUploadChannel;
  counts: Record<TelemetryKind, number>;
  events: Record<TelemetryKind, number>;
  errors: number;
  attributes: Array<{ kind: TelemetryKind; key: string; value: TelemetryAttributeValue }>;
}

export interface TelemetryUploadOptions {
  channel?: TelemetryUploadChannel;
  /** Per-channel opt-in: upload is disabled unless the caller explicitly sets this true. */
  optIn?: boolean;
}

const MAX_UPLOAD_ATTR_VALUE = 120;

function uploadValue(value: TelemetryAttributeValue): TelemetryAttributeValue {
  if (typeof value === "string" && value.length > MAX_UPLOAD_ATTR_VALUE) {
    return `${value.slice(0, MAX_UPLOAD_ATTR_VALUE - 1)}…`;
  }
  return value;
}

/**
 * Project a collector into the fixed upload schema. Returns null unless the caller opted in for
 * this channel. The result contains only counts, error totals and allowlisted primitive
 * attributes, with no timestamps or span ids, so the JSON is deterministic.
 */
export function projectTelemetryForUpload(
  collector: MemoryTelemetryCollector,
  options: TelemetryUploadOptions = {},
): TelemetryUploadProjection | null {
  if (options.optIn !== true) return null;
  if (options.channel === undefined || !TELEMETRY_UPLOAD_CHANNELS.includes(options.channel)) return null;
  const counts: Record<TelemetryKind, number> = { turn: 0, tool: 0, compact: 0, retry: 0 };
  const events: Record<TelemetryKind, number> = { turn: 0, tool: 0, compact: 0, retry: 0 };
  const attributes: TelemetryUploadProjection["attributes"] = [];
  let errors = 0;
  for (const span of collector.listSpans()) {
    counts[span.kind] += 1;
    if (span.status === "error" || span.error !== undefined) errors += 1;
    for (const key of TELEMETRY_UPLOAD_ATTRIBUTE_ALLOWLIST[span.kind]) {
      if (!(key in span.attributes)) continue;
      attributes.push({ kind: span.kind, key, value: uploadValue(span.attributes[key]) });
    }
  }
  for (const event of collector.events()) {
    events[event.kind] += 1;
  }
  attributes.sort((a, b) => a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
  return {
    schema_version: 1,
    channel: options.channel,
    counts,
    events,
    errors,
    attributes,
  };
}
