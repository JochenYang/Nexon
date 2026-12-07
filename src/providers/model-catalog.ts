/**
 * Context window, output limit and reasoning levels for a model id, from the public models.dev catalog.
 *
 * The catalog is downloaded once and kept under `<home>/cache/`; a download that fails
 * leaves the previous copy in place, and the caller never sees an error. Matching happens
 * locally against the cached ids: no model id or other user data is sent anywhere.
 */

import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson } from "../session.js";
import { oneLine } from "../text.js";
import { normalizeReasoningLevels, declaredReasoningLevels, type ReasoningEffort } from "../types.js";
import { MAX_OUTPUT_TOKENS } from "./store.js";

/** The only source this module ever requests. It is not a parameter. */
const CATALOG_URL = "https://models.dev/api.json";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_MODEL_ID_CHARS = 200;
/** A failed download is not retried for this long, so an offline service is not asked on every click. */
const FAILURE_COOLDOWN_MS = 60_000;
const CACHE_FILE = "models-dev.json";

export interface ModelCatalogAnswer {
  found: boolean;
  /** Present only when the catalog lists a positive integer for the selected model. */
  contextWindow?: number;
  /** Present only when the catalog lists a positive integer for the selected model. */
  maxOutput?: number;
  /**
   * Levels the catalog says the model takes. An empty array means it supports no
   * reasoning; absent means the catalog cannot express it (a toggle or a token
   * budget is not a level).
   */
  efforts?: ReasoningEffort[];
}

export interface ModelCatalogDeps {
  /** Tests inject a fetch that never leaves the process. */
  fetch?: typeof fetch;
  /** Tests inject a clock to move across the cache's 24-hour window and the failure cooldown. */
  now?: () => number;
  /** Where a failed download is reported; one line, never the model id or any user data. */
  log?: (message: string) => void;
}

interface CatalogEntry {
  /** The provider's id, kept as the catalog spells it: ties are broken by this, lexicographically. */
  provider: string;
  contextWindow?: number;
  maxOutput?: number;
  /** Absent on entries written before levels were indexed; an empty list is a real answer. */
  efforts?: ReasoningEffort[];
}

/** Lower-cased model id to every provider that lists it. */
type CatalogIndex = Record<string, CatalogEntry[]>;

interface CatalogCache {
  /** Milliseconds since the epoch, when this copy was downloaded. */
  fetchedAt: number;
  models: CatalogIndex;
}

/** A download already under way for this home: a second lookup waits for it instead of downloading again. */
const refreshing = new Map<string, Promise<CatalogCache | null>>();
/** Parsed copies by cache path, so a query does not read and parse the file again. */
const memoryCache = new Map<string, CatalogCache>();
/** When the last download for this cache path failed; no request is made again for the cooldown. */
const failedAt = new Map<string, number>();

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Only positive whole numbers are limits; zero and fractional catalog values are omitted. */
function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** An output limit the profile store will accept; a larger one is dropped rather than stored. */
function outputLimit(value: unknown): number | undefined {
  const limit = positiveInteger(value);
  return limit !== undefined && limit <= MAX_OUTPUT_TOKENS ? limit : undefined;
}

function cachePath(home: string): string {
  return path.join(home, "cache", CACHE_FILE);
}

/**
 * The copy on disk, or null when there is none this build can use. A corrupt file is treated
 * like a missing one: the next download replaces it.
 */
function readCacheFile(home: string): CatalogCache | null {
  try {
    const raw = asRecord(JSON.parse(fs.readFileSync(cachePath(home), "utf8")));
    if (!raw) return null;
    if (typeof raw.fetchedAt !== "number" || !Number.isFinite(raw.fetchedAt)) return null;
    const models = parseIndex(raw.models);
    if (!models) return null;
    return { fetchedAt: raw.fetchedAt, models };
  } catch {
    return null;
  }
}

/** The parsed copy this process already has, else the one on disk; a cold start still reads the file. */
function cachedFor(home: string): CatalogCache | null {
  const key = cachePath(home);
  const known = memoryCache.get(key);
  if (known) return known;
  const fromDisk = readCacheFile(home);
  if (fromDisk) memoryCache.set(key, fromDisk);
  return fromDisk;
}

function parseIndex(value: unknown): CatalogIndex | null {
  const record = asRecord(value);
  if (!record) return null;
  // A null-prototype index keeps ids such as `constructor` or `__proto__` as ordinary keys.
  const index: CatalogIndex = Object.create(null) as CatalogIndex;
  for (const [id, entriesValue] of Object.entries(record)) {
    if (!Array.isArray(entriesValue)) return null;
    const entries: CatalogEntry[] = [];
    for (const entryValue of entriesValue) {
      const entry = asRecord(entryValue);
      if (!entry || typeof entry.provider !== "string" || entry.provider === "") continue;
      const contextWindow = positiveInteger(entry.contextWindow);
      const maxOutput = outputLimit(entry.maxOutput);
      // A cache written before levels were indexed has no `efforts`: it stays unknown.
      const efforts = normalizeReasoningLevels(entry.efforts);
      entries.push({
        provider: entry.provider,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutput !== undefined ? { maxOutput } : {}),
        ...(efforts !== undefined ? { efforts } : {}),
      });
    }
    index[id.toLowerCase()] = entries;
  }
  return Object.keys(index).length > 0 ? index : null;
}

/**
 * The levels a raw catalog entry declares. `reasoning: false` means none. Only an
 * `effort`-typed option is a list of levels; a toggle or a token budget cannot be
 * expressed as levels, so those stay absent instead of being guessed.
 */
function catalogEfforts(model: Record<string, unknown>): ReasoningEffort[] | undefined {
  if (model.reasoning === false) return [];
  const options = model.reasoning_options;
  if (!Array.isArray(options)) return undefined;
  let sawEffort = false;
  const values: unknown[] = [];
  for (const option of options) {
    const entry = asRecord(option);
    if (entry?.type !== "effort") continue;
    sawEffort = true;
    if (Array.isArray(entry.values)) values.push(...entry.values);
  }
  if (!sawEffort) return undefined;
  return declaredReasoningLevels(values);
}

/**
 * The catalog as seen on 2026-12-06: `{ [providerId]: { models: { [modelId]: { limit: { context, output }, reasoning, reasoning_options } } } }`.
 * Model ids are keys and may contain `/` or `:`; only the capability fields are read.
 */
function indexCatalog(value: unknown): CatalogIndex | null {
  const providers = asRecord(value);
  if (!providers) return null;
  // Same null-prototype reason as `parseIndex`: model ids are untrusted keys.
  const index: CatalogIndex = Object.create(null) as CatalogIndex;
  for (const [providerId, providerValue] of Object.entries(providers)) {
    if (!providerId) continue;
    const models = asRecord(asRecord(providerValue)?.models);
    if (!models) continue;
    for (const [modelId, modelValue] of Object.entries(models)) {
      const id = modelId.trim().toLowerCase();
      if (!id) continue;
      const model = asRecord(modelValue);
      const limit = asRecord(model?.limit);
      const contextWindow = positiveInteger(limit?.context);
      const maxOutput = outputLimit(limit?.output);
      const efforts = model ? catalogEfforts(model) : undefined;
      (index[id] ??= []).push({
        provider: providerId,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutput !== undefined ? { maxOutput } : {}),
        ...(efforts !== undefined ? { efforts } : {}),
      });
    }
  }
  return Object.keys(index).length > 0 ? index : null;
}

async function readCapped(response: Response, limit: number): Promise<string> {
  const body = response.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`The model catalog is larger than ${limit} bytes.`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
  }

  // A test double may expose the body as bytes or text instead of a stream.
  const fallback = response as unknown as {
    arrayBuffer?: () => Promise<ArrayBuffer>;
    text?: () => Promise<string>;
    json?: () => Promise<unknown>;
  };
  if (typeof fallback.arrayBuffer === "function") {
    const buffer = await fallback.arrayBuffer();
    if (buffer.byteLength > limit) throw new Error(`The model catalog is larger than ${limit} bytes.`);
    return Buffer.from(buffer).toString("utf8");
  }
  if (typeof fallback.text === "function") {
    const text = await fallback.text();
    if (Buffer.byteLength(text, "utf8") > limit) throw new Error(`The model catalog is larger than ${limit} bytes.`);
    return text;
  }
  if (typeof fallback.json === "function") {
    const text = JSON.stringify(await fallback.json());
    if (Buffer.byteLength(text, "utf8") > limit) throw new Error(`The model catalog is larger than ${limit} bytes.`);
    return text;
  }
  throw new Error("The model catalog response had no body.");
}

/** Download and parse the catalog. Throws on every failure; the caller keeps the old cache. */
async function download(deps: ModelCatalogDeps, now: () => number): Promise<CatalogCache> {
  const fetcher = deps.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${FETCH_TIMEOUT_MS}ms`)), FETCH_TIMEOUT_MS);
  // The race covers a fetch implementation that ignores the abort signal as well as the body read.
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(new Error(`The model catalog download timed out after ${FETCH_TIMEOUT_MS}ms.`)),
      { once: true },
    );
  });

  try {
    const response = await Promise.race([
      fetcher(CATALOG_URL, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
        // The catalog URL is fixed; a redirect would silently move the source somewhere else.
        redirect: "error",
      }),
      aborted,
    ]);
    if (!response || response.ok === false
      || (typeof response.status === "number" && (response.status < 200 || response.status >= 300))) {
      throw new Error(`The model catalog download failed with HTTP ${response?.status ?? "unknown"}.`);
    }
    const text = await Promise.race([readCapped(response, MAX_BODY_BYTES), aborted]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // A SyntaxError message embeds a snippet of the input on current Node; the response body
      // must never reach the log, so this names only its size.
      throw new Error(`The model catalog returned invalid JSON (${Buffer.byteLength(text, "utf8")} bytes).`);
    }
    const models = indexCatalog(parsed);
    if (!models) throw new Error("The model catalog was not a provider object.");
    return { fetchedAt: now(), models };
  } finally {
    clearTimeout(timer);
  }
}

/** One line for the log: no control characters, no newlines, no response body, bounded length. */
function failureText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return oneLine(text).slice(0, 300) || "unknown error";
}

/** Report one failed download; a logger that throws must not escape the lookup. */
function reportFailure(deps: ModelCatalogDeps, error: unknown): void {
  const log = deps.log ?? ((message: string) => console.error(message));
  try {
    log(`nexon: model catalog: ${failureText(error)}`);
  } catch {
    // Logging is best effort; the answer still has to be returned.
  }
}

/**
 * A fresh copy for this home, or null when the download failed or is still cooling down. A copy
 * that downloads but cannot be written is still returned and kept in memory: this lookup answers,
 * and the file is written whenever the home allows it.
 */
async function refresh(home: string, deps: ModelCatalogDeps, now: () => number): Promise<CatalogCache | null> {
  const key = cachePath(home);
  const running = refreshing.get(key);
  if (running) return running;
  const lastFailure = failedAt.get(key);
  if (lastFailure !== undefined && now() - lastFailure < FAILURE_COOLDOWN_MS) return null;

  const task = (async () => {
    try {
      const cache = await download(deps, now);
      failedAt.delete(key);
      memoryCache.set(key, cache);
      try {
        atomicWriteJson(key, cache);
      } catch {
        // A read-only home is not a reason to hide an answer the download already has.
      }
      return cache;
    } catch (error) {
      failedAt.set(key, now());
      reportFailure(deps, error);
      return null;
    }
  })().finally(() => {
    refreshing.delete(key);
  });
  refreshing.set(key, task);
  return task;
}

/** The queried id as written, then with its vendor prefix removed, then with its trailing `:tag` removed. */
function candidateIds(raw: string): string[] {
  const base = raw.trim().toLowerCase();
  const out: string[] = [];
  const add = (value: string) => {
    if (value && !out.includes(value)) out.push(value);
  };
  add(base);
  add(stripVendor(base));
  add(stripTag(base));
  add(stripVendor(stripTag(base)));
  add(stripTag(stripVendor(base)));
  return out;
}

/** `vendor/model` to `model`; only the first path segment is the vendor. */
function stripVendor(id: string): string {
  const at = id.indexOf("/");
  return at >= 0 ? id.slice(at + 1) : "";
}

/** `model:free` to `model`; the tag is what follows the last colon. */
function stripTag(id: string): string {
  const at = id.lastIndexOf(":");
  return at > 0 ? id.slice(0, at) : "";
}

/** The largest context window wins; equal windows are settled by the provider id, smallest first. */
function prefer(entry: CatalogEntry, current: CatalogEntry): boolean {
  const entryWindow = entry.contextWindow ?? Number.NEGATIVE_INFINITY;
  const currentWindow = current.contextWindow ?? Number.NEGATIVE_INFINITY;
  if (entryWindow !== currentWindow) return entryWindow > currentWindow;
  return entry.provider < current.provider;
}

function answerFor(index: CatalogIndex, raw: string): ModelCatalogAnswer {
  for (const id of candidateIds(raw)) {
    const entries = index[id];
    if (!entries || entries.length === 0) continue;
    let selected = entries[0];
    for (const entry of entries.slice(1)) {
      if (prefer(entry, selected)) selected = entry;
    }
    return {
      found: true,
      ...(selected.contextWindow !== undefined ? { contextWindow: selected.contextWindow } : {}),
      ...(selected.maxOutput !== undefined ? { maxOutput: selected.maxOutput } : {}),
      ...(selected.efforts !== undefined ? { efforts: selected.efforts } : {}),
    };
  }
  return { found: false };
}

/**
 * Answer what the public catalog says about `model`. The parsed copy kept in memory is used
 * first; a copy younger than 24 hours is used as is. Older than that, the catalog is downloaded
 * again, a failed download is not retried for a minute and falls back to the previous copy.
 * With no usable copy at all the answer is `{ found: false }`. This function never throws.
 */
export async function lookupModel(
  home: string,
  model: string,
  deps: ModelCatalogDeps = {},
): Promise<ModelCatalogAnswer> {
  try {
    const query = typeof model === "string" ? model.trim() : "";
    // A real model id cannot be this long; refusing it before any IO keeps a hostile query cheap.
    if (!query || !home || query.length > MAX_MODEL_ID_CHARS) return { found: false };
    const now = deps.now ?? Date.now;
    let cache = cachedFor(home);

    const age = cache === null ? Number.POSITIVE_INFINITY : now() - cache.fetchedAt;
    if (cache === null || age < 0 || age >= CACHE_TTL_MS) {
      const fresh = await refresh(home, deps, now);
      if (fresh !== null) cache = fresh;
    }
    if (cache === null) return { found: false };
    return answerFor(cache.models, query);
  } catch {
    return { found: false };
  }
}

/**
 * What the copy already on disk says about `model`, without waiting for a download. A session
 * needs its window at the moment it is opened, so it cannot wait for the network; the copy is
 * normally there already, and a caller that wants a fresh one asks `lookupModel`. With no usable
 * copy the answer is `{ found: false }`. This function never throws.
 */
export function lookupModelCached(home: string, model: string): ModelCatalogAnswer {
  try {
    const query = typeof model === "string" ? model.trim() : "";
    if (!query || !home || query.length > MAX_MODEL_ID_CHARS) return { found: false };
    const cache = cachedFor(home);
    if (cache === null) return { found: false };
    return answerFor(cache.models, query);
  } catch {
    return { found: false };
  }
}
