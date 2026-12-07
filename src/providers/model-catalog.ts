/**
 * Context window, output limit, reasoning levels and input kinds for a model id, from the public
 * models.dev catalog.
 *
 * The catalog is downloaded once and kept under `<home>/cache/`; a download that fails
 * leaves the previous copy in place, and the caller never sees an error. Matching happens
 * locally against the cached ids: no model id or other user data is sent anywhere.
 *
 * Many providers list the same model, and they do not agree: a few copy the context window into
 * the output limit, and some cap a window lower than the rest. Each field is therefore the one
 * most of the entries state, not the largest one anyone states.
 */

import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson } from "../session.js";
import { oneLine } from "../text.js";
import { REASONING_EFFORTS, normalizeReasoningLevels, declaredReasoningLevels, type ReasoningEffort } from "../types.js";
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
/**
 * Bumped whenever the indexed fields change, so a copy an older build wrote is downloaded again
 * instead of answering with what that build happened to keep.
 */
const CACHE_VERSION = 2;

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
  /**
   * What the model takes as input, in the words the page shows (`pdf` reads as `file`).
   * Absent when no entry says; an empty list is never answered, because a model that takes
   * nothing is not a thing the catalog states.
   */
  inputs?: string[];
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
  contextWindow?: number;
  maxOutput?: number;
  /** Absent on entries written before levels were indexed; an empty list is a real answer. */
  efforts?: ReasoningEffort[];
  /** Absent on entries written before the input kinds were indexed. */
  inputs?: string[];
}

/** Lower-cased model id to every provider that lists it. */
type CatalogIndex = Record<string, CatalogEntry[]>;

interface CatalogCache {
  /** Which build wrote this copy; see `CACHE_VERSION`. */
  version: number;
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
 * like a missing one: the next download replaces it. A copy an older build wrote is still read —
 * it answers until a fresh one arrives — and carries the version it was written with.
 */
function readCacheFile(home: string): CatalogCache | null {
  try {
    const raw = asRecord(JSON.parse(fs.readFileSync(cachePath(home), "utf8")));
    if (!raw) return null;
    if (typeof raw.fetchedAt !== "number" || !Number.isFinite(raw.fetchedAt)) return null;
    const models = parseIndex(raw.models);
    if (!models) return null;
    const version = typeof raw.version === "number" && Number.isInteger(raw.version) ? raw.version : 1;
    return { version, fetchedAt: raw.fetchedAt, models };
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
      if (!entry) continue;
      const contextWindow = positiveInteger(entry.contextWindow);
      const maxOutput = outputLimit(entry.maxOutput);
      // A cache written before levels or input kinds were indexed has neither: they stay unknown.
      const efforts = normalizeReasoningLevels(entry.efforts);
      const inputs = storedInputs(entry.inputs);
      entries.push({
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutput !== undefined ? { maxOutput } : {}),
        ...(efforts !== undefined ? { efforts } : {}),
        ...(inputs !== undefined ? { inputs } : {}),
      });
    }
    index[id.toLowerCase()] = entries;
  }
  return Object.keys(index).length > 0 ? index : null;
}

/**
 * What the page can show as an input, in the order it shows them, with the catalog's word for each.
 * `pdf` is how the catalog names a document, which the page calls a file.
 */
const INPUT_KINDS: Array<[string, string]> = [
  ["text", "text"],
  ["image", "image"],
  ["pdf", "file"],
  ["audio", "audio"],
  ["video", "video"],
];

/**
 * The input kinds an entry says the model takes, in the page's words and order. A kind the page
 * cannot show is dropped, and an entry that names none of them says nothing rather than nothing
 * at all: the difference is "we do not know" against "it takes no input".
 */
function catalogInputs(model: Record<string, unknown>): string[] | undefined {
  const input = asRecord(model.modalities)?.input;
  if (!Array.isArray(input)) return undefined;
  const said = new Set<string>();
  for (const value of input) {
    if (typeof value === "string") said.add(value.trim().toLowerCase());
  }
  const kinds = INPUT_KINDS.filter(([word]) => said.has(word)).map(([, kind]) => kind);
  return kinds.length > 0 ? kinds : undefined;
}

/** The input kinds a cached entry carries, read back in the page's words and order. */
function storedInputs(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const said = new Set<string>();
  for (const kind of value) {
    if (typeof kind === "string") said.add(kind);
  }
  const kinds = INPUT_KINDS.filter(([, kind]) => said.has(kind)).map(([, kind]) => kind);
  return kinds.length > 0 ? kinds : undefined;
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
 * The catalog as seen on 2026-12-06: `{ [providerId]: { models: { [modelId]: { limit: { context, output }, modalities: { input, output }, reasoning, reasoning_options } } } }`.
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
      const inputs = model ? catalogInputs(model) : undefined;
      (index[id] ??= []).push({
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutput !== undefined ? { maxOutput } : {}),
        ...(efforts !== undefined ? { efforts } : {}),
        ...(inputs !== undefined ? { inputs } : {}),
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
    return { version: CACHE_VERSION, fetchedAt: now(), models };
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

/**
 * The number the most entries state. A tie keeps the larger one, so the answer does not depend on
 * the order the catalog happened to list the providers in.
 */
function mostCommonNumber(values: number[]): number | undefined {
  const counts = new Map<number, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: number | undefined;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (best === undefined || count > bestCount || (count === bestCount && value > best)) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/**
 * The list the most entries state, in the order this build keeps them. Two entries that state the
 * same levels in a different order are the same answer, so they are counted together; a tie keeps
 * the one whose text sorts first.
 */
function mostCommonList(values: string[][]): string[] | undefined {
  const counts = new Map<string, { list: string[]; count: number }>();
  for (const list of values) {
    const key = [...list].sort().join(",");
    const seen = counts.get(key);
    if (seen) seen.count += 1;
    else counts.set(key, { list, count: 1 });
  }
  let bestKey: string | undefined;
  let best: { list: string[]; count: number } | undefined;
  for (const [key, entry] of counts) {
    if (best === undefined || entry.count > best.count || (entry.count === best.count && key < bestKey!)) {
      bestKey = key;
      best = entry;
    }
  }
  return best?.list;
}

/** The levels in the order Nexon names them, whatever order the entry listed them in. */
function orderedLevels(levels: ReasoningEffort[]): ReasoningEffort[] {
  return REASONING_EFFORTS.filter((level) => levels.includes(level));
}

function answerFor(index: CatalogIndex, raw: string): ModelCatalogAnswer {
  for (const id of candidateIds(raw)) {
    const entries = index[id];
    if (!entries || entries.length === 0) continue;
    // Each field is the one most of the entries agree on: the providers that list a model do not
    // agree, and the largest value anyone states is as often a copy of the context window as it is
    // the real limit.
    const contextWindow = mostCommonNumber(entries.flatMap((entry) => (entry.contextWindow !== undefined ? [entry.contextWindow] : [])));
    const maxOutput = mostCommonNumber(entries.flatMap((entry) => (entry.maxOutput !== undefined ? [entry.maxOutput] : [])));
    const efforts = mostCommonList(entries.flatMap((entry) => (entry.efforts !== undefined ? [entry.efforts] : [])));
    const inputs = mostCommonList(entries.flatMap((entry) => (entry.inputs !== undefined ? [entry.inputs] : [])));
    return {
      found: true,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutput !== undefined ? { maxOutput } : {}),
      ...(efforts !== undefined ? { efforts: orderedLevels(efforts as ReasoningEffort[]) } : {}),
      ...(inputs !== undefined ? { inputs } : {}),
    };
  }
  return { found: false };
}

/**
 * Answer what the public catalog says about `model`. The parsed copy kept in memory is used
 * first; a copy younger than 24 hours is used as is. Older than that, or written by a build that
 * indexed less, the catalog is downloaded again, a failed download is not retried for a minute
 * and falls back to the previous copy. With no usable copy at all the answer is `{ found: false }`.
 * This function never throws.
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
    if (cache === null || cache.version !== CACHE_VERSION || age < 0 || age >= CACHE_TTL_MS) {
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
