/**
 * A small in-process cache for search results.
 *
 * The anonymous quota is the scarce resource, so an identical query within five minutes is
 * answered from memory and sends no request. The key is `query|limit|<source identities>`, so a
 * result from one endpoint is never reused after the person switches to another; the cap is 50
 * entries, and an entry is dropped the moment it is read after expiring. Only non-empty results are
 * cached: caching "nothing found" would hide a source that recovers a minute later.
 */

import type { SearchHit } from "./types.js";

export const CACHE_TTL_MS = 5 * 60_000;
export const CACHE_MAX = 50;

export interface CachedSearch {
  hits: SearchHit[];
  sourceId: string | null;
}

interface CacheEntry extends CachedSearch {
  expiresAt: number;
}

export class SearchCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly max: number;
  private readonly now: () => number;

  constructor(ttlMs = CACHE_TTL_MS, max = CACHE_MAX, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.now = now;
  }

  get(key: string): CachedSearch | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // Re-insert so the Map's insertion order stays the LRU order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { hits: entry.hits.map((hit) => ({ ...hit })), sourceId: entry.sourceId };
  }

  set(key: string, hits: SearchHit[], sourceId: string | null): void {
    if (hits.length === 0) return;
    const now = this.now();
    for (const [oldKey, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(oldKey);
    }
    this.entries.delete(key);
    this.entries.set(key, { hits: hits.map((hit) => ({ ...hit })), sourceId, expiresAt: now + this.ttlMs });
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** The cache every call shares unless a caller passes its own. */
export const sharedSearchCache = new SearchCache();

/**
 * The key one query and limit are cached under. Every source's identity and endpoint is part of the
 * key: results from one endpoint or engine must never answer a call that would go somewhere else.
 */
export function cacheKey(
  query: string,
  limit: number,
  sources: readonly { readonly id: string; readonly endpoint: string }[],
): string {
  const identity = sources.map((source) => `${source.id}@${source.endpoint}`).join(",");
  return `${query}|${limit}|${identity}`;
}
