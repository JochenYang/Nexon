/**
 * Tiny registry letting lazy-loaded renderer panels release stale per-session caches on session
 * switch or reset without forcing `App.tsx` to statically import those panel chunks.
 */

export type CachePruneMode = "keep" | "drop";
type PruneFn = (targetSessionId: string | null, keepCwd?: string | null, mode?: CachePruneMode) => void;

const pruners = new Set<PruneFn>();

export function registerSessionCachePruner(prune: PruneFn): () => void {
  pruners.add(prune);
  return () => {
    pruners.delete(prune);
  };
}

/** Evict caches belonging to other sessions while preserving `keepSessionId` (and optionally `keepCwd`). */
export function pruneSessionCaches(keepSessionId: string | null, keepCwd?: string | null): void {
  for (const prune of pruners) {
    try {
      prune(keepSessionId, keepCwd, "keep");
    } catch {
      // Cache pruning is best-effort and must never break navigation.
    }
  }
}

/** Drop cached entries specifically for `targetSessionId` (used when resetting a conversation). */
export function dropSessionCaches(targetSessionId: string | null): void {
  if (!targetSessionId) return;
  for (const prune of pruners) {
    try {
      prune(targetSessionId, null, "drop");
    } catch {
      // Cache pruning is best-effort and must never break navigation.
    }
  }
}

/** Parse a `JSON.stringify([ ... ])` tuple cache key safely without separator collisions. */
export function parseTupleKey(key: string): string[] | null {
  try {
    const parsed = JSON.parse(key);
    return Array.isArray(parsed) && parsed.every((part) => typeof part === "string") ? parsed : null;
  } catch {
    return null;
  }
}

export interface CacheBudgetOptions<V> {
  /** Maximum number of entries retained in the map. */
  maxEntries: number;
  /** Optional total estimated byte budget across retained entries. */
  maxBytes?: number;
  /** Optional single-entry limit; entries above this size are rejected without wiping the map. */
  maxEntryBytes?: number;
  /** Estimator returning approximate retained bytes for one value (negative/NaN treated as 0). */
  measureBytes?: (value: V) => number;
}

function safeBytes<V>(value: V, measureBytes: (v: V) => number): number {
  const raw = measureBytes(value);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** Evict oldest entries (Map insertion order) until both count and byte budgets fit. */
export function enforceCacheBudget<V>(
  map: Map<string, V>,
  opts: CacheBudgetOptions<V>,
): void {
  const maxEntries = Number.isFinite(opts.maxEntries) && opts.maxEntries >= 0 ? Math.floor(opts.maxEntries) : map.size;
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  if (opts.maxBytes === undefined || !opts.measureBytes) return;
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0 ? opts.maxBytes : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(maxBytes)) return;
  let total = 0;
  for (const value of map.values()) total += safeBytes(value, opts.measureBytes);
  while (total > maxBytes && map.size > 0) {
    const first = map.entries().next();
    if (first.done) break;
    const [key, value] = first.value;
    total -= safeBytes(value, opts.measureBytes);
    map.delete(key);
  }
}

/**
 * Insert (or refresh LRU order) and enforce budgets without letting a single oversized entry wipe
 * previously cached entries. Returns false when the entry was skipped due to `maxEntryBytes`.
 */
export function storeWithCacheBudget<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  opts: CacheBudgetOptions<V>,
): boolean {
  if (opts.measureBytes && opts.maxEntryBytes !== undefined && Number.isFinite(opts.maxEntryBytes)) {
    const size = safeBytes(value, opts.measureBytes);
    if (size > opts.maxEntryBytes) {
      map.delete(key);
      return false;
    }
  }
  map.delete(key);
  map.set(key, value);
  enforceCacheBudget(map, opts);
  return true;
}

/** Approximate V8 UTF-16 retained size for a JS string without allocating a temporary encoder buffer. */
export function estimateStringBytes(text: string | undefined): number {
  return text ? text.length * 2 : 0;
}
