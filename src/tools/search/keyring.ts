/**
 * The per-engine key ring: which stored key to try, in what order, and what a rejection means.
 *
 * State is process-scoped and deliberately not persisted. A quota resets on the provider's own
 * schedule, so a persisted cooldown would be a guess that outlives its evidence; a restart
 * re-trying every key costs one request and is always safe.
 *
 * Order: each call starts at the key after the one last used (round-robin), skips keys that are
 * cooling off, and tries each key at most once. A 401/402/429 (or Exa's in-band equivalent) puts
 * that key in a five-minute cooldown and moves to the next. When every key is cooling or refused,
 * one anonymous call is still made: all three engines answer anonymously at a lower ceiling, so a
 * key list must degrade rather than fail.
 */

import { describeError, isAbortError, HttpError } from "./http.js";
import type { SearchAttempt, SearchEngineId, SearchHit, SearchKey } from "./types.js";

/** How long a rejected key stays out of rotation. */
export const KEY_COOLDOWN_MS = 5 * 60_000;

/** The statuses that mean "this key is spent or wrong", not "the engine broke". */
const KEY_REJECTION_STATUSES: readonly number[] = [401, 402, 429];

/** Whether an engine failure is the key's fault. A 5xx or a timeout is not. */
export function quotaStatusOf(error: unknown): number | null {
  if (error instanceof HttpError) {
    return KEY_REJECTION_STATUSES.includes(error.status) ? error.status : null;
  }
  const message = error instanceof Error ? error.message : String(error);
  // Exa reports the status in its text even when the transport is a 200; `HttpError` normally
  // carries it, but a wrapped error may have kept only the sentence.
  const match = /error\s*\((\d{3})\)/i.exec(message) ?? /\bHTTP\s+(\d{3})\b/i.exec(message);
  if (match === null) return null;
  const status = Number(match[1]);
  return KEY_REJECTION_STATUSES.includes(status) ? status : null;
}

interface RingState {
  /** The key the next call starts at; null means the first configured key. */
  nextId: string | null;
  keys: SearchKey[];
  /** key id -> the moment it becomes usable again. */
  cooling: Map<string, number>;
}

const rings = new Map<SearchEngineId, RingState>();

/** Adopt the current key list, keeping a cooldown for a key that is still configured. */
function ringFor(engine: SearchEngineId, keys: readonly SearchKey[]): RingState {
  let ring = rings.get(engine);
  if (ring === undefined) {
    ring = { nextId: null, keys: [], cooling: new Map() };
    rings.set(engine, ring);
  }
  ring.keys = keys.map((entry) => ({ ...entry }));
  for (const id of [...ring.cooling.keys()]) {
    if (!ring.keys.some((entry) => entry.id === id)) ring.cooling.delete(id);
  }
  if (ring.nextId !== null && !ring.keys.some((entry) => entry.id === ring.nextId)) ring.nextId = null;
  return ring;
}

/** Move the start pointer to the key after `keyId`, wrapping around. */
function advance(ring: RingState, keyId: string): void {
  const index = ring.keys.findIndex((entry) => entry.id === keyId);
  if (index === -1 || ring.keys.length === 0) {
    ring.nextId = null;
    return;
  }
  ring.nextId = ring.keys[(index + 1) % ring.keys.length].id;
}

export interface KeyRingInput {
  engine: SearchEngineId;
  keys: readonly SearchKey[];
  /** One attempt with one key, or anonymously when `key` is null. */
  run: (key: string | null) => Promise<SearchHit[]>;
  /** Called once per key/anonymous attempt, including the one that failed. */
  record: (attempt: SearchAttempt) => void;
  signal: AbortSignal;
  now?: () => number;
}

/**
 * Run one source across its key list, then once anonymously. Returns the first hits; throws when
 * every attempt failed. The error never carries a key, and each attempt was already reported.
 */
export async function runWithKeyRing(input: KeyRingInput): Promise<SearchHit[]> {
  const now = input.now ?? Date.now;
  const ring = ringFor(input.engine, input.keys);
  const startedAt = now();

  const size = ring.keys.length;
  const start = ring.nextId === null
    ? 0
    : Math.max(0, ring.keys.findIndex((entry) => entry.id === ring.nextId));
  const candidates: Array<{ key: SearchKey; label: string }> = [];
  for (let offset = 0; offset < size; offset += 1) {
    const index = (start + offset) % size;
    const key = ring.keys[index];
    const coolingUntil = ring.cooling.get(key.id) ?? 0;
    if (coolingUntil > now()) continue;
    candidates.push({ key, label: `stored#${index + 1}` });
  }

  const rejected: string[] = [];
  let lastTried: string | null = null;
  for (const candidate of candidates) {
    if (input.signal.aborted) {
      input.record({ id: input.engine, key: candidate.label, ms: Math.max(0, now() - startedAt), ok: false, error: "aborted" });
      throw new Error("search aborted");
    }
    lastTried = candidate.key.id;
    const attemptStart = now();
    try {
      const hits = await input.run(candidate.key.key);
      input.record({ id: input.engine, key: candidate.label, ms: Math.max(0, now() - attemptStart), ok: true });
      advance(ring, candidate.key.id);
      return hits;
    } catch (error) {
      const ms = Math.max(0, now() - attemptStart);
      if (isAbortError(error) || input.signal.aborted) {
        input.record({ id: input.engine, key: candidate.label, ms, ok: false, error: "aborted" });
        throw error;
      }
      const quota = quotaStatusOf(error);
      // Every key this call holds is removed, not only the one that was sent: a provider that saw
      // another key of this engine earlier can echo it here, and the text reaches the model.
      const message = describeError(error, input.keys.map((entry) => entry.key));
      input.record({
        id: input.engine,
        key: candidate.label,
        ms,
        ok: false,
        error: message,
        ...(quota !== null ? { quota } : {}),
      });
      rejected.push(message);
      if (quota !== null) {
        ring.cooling.set(candidate.key.id, now() + KEY_COOLDOWN_MS);
        continue;
      }
      // Not the key's fault: rotating would turn one failure into N requests against the same
      // broken endpoint. The anonymous tier may still answer, so fall through to it.
      break;
    }
  }
  if (lastTried !== null) advance(ring, lastTried);

  if (input.signal.aborted) throw new Error("search aborted");
  const anonymousStart = now();
  try {
    const hits = await input.run(null);
    input.record({ id: input.engine, key: "anonymous", ms: Math.max(0, now() - anonymousStart), ok: true });
    return hits;
  } catch (error) {
    if (isAbortError(error) || input.signal.aborted) {
      input.record({ id: input.engine, key: "anonymous", ms: Math.max(0, now() - anonymousStart), ok: false, error: "aborted" });
      throw error;
    }
    // The anonymous call carries no key, but a provider that saw one earlier in this search can
    // still echo it: every key this call holds is removed from the text, as in a keyed attempt.
    // `input.keys` is this call's own snapshot; the shared ring may already hold a newer list.
    const message = describeError(error, input.keys.map((entry) => entry.key));
    const quota = quotaStatusOf(error);
    input.record({
      id: input.engine,
      key: "anonymous",
      ms: Math.max(0, now() - anonymousStart),
      ok: false,
      error: message,
      ...(quota !== null ? { quota } : {}),
    });
    if (rejected.length === 0) throw error;
    throw new Error(
      `${input.engine}: ${rejected.length} configured key attempt(s) failed (${rejected[0]}); the anonymous call also failed (${message})`,
    );
  }
}

/** Test seam: forget every ring and cooldown. */
export function resetKeyrings(): void {
  rings.clear();
}
