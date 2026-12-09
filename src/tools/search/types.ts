/**
 * Shared shapes for the built-in search chain.
 *
 * An engine's only job is to turn one query into citeable hits. It does not decide which source
 * runs, when to give up, or what is cached: that is `chain.ts`. Engines throw on failure, and a
 * thrown error is the chain's signal to fall through to the next source.
 */

import type { SearchEngineId } from "../../providers/store.js";

/** One result as every source normalizes it. */
export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  /** An ISO-ish date, when the source gives one. */
  publishedAt?: string;
}

/** One key a source may rotate through. `id` is the store's stable identifier. */
export interface SearchKey {
  id: string;
  key: string;
}

/** One attempt inside a source: one key, or the anonymous call. */
export interface SearchAttempt {
  /** `endpoint`, or one of the built-in engine ids. */
  id: string;
  /**
   * Which key the attempt used, as a label: `stored#<n>` or `anonymous`. It is never the key
   * itself, so an attempt can be shown to the model and written to an event without redaction.
   */
  key?: string;
  ms: number;
  /** True when the attempt answered, even with zero results; false when it failed or was skipped. */
  ok: boolean;
  /** A short, key-free reason for a failed attempt. */
  error?: string;
  /** The HTTP status when this attempt was a quota-class failure (401, 402 or 429). */
  quota?: number;
}

/**
 * One source in the chain: its identity, where it sends the request, the keys it may rotate
 * through, and the function that performs one attempt.
 */
export interface SearchSource {
  readonly id: string;
  readonly endpoint: string;
  /** Keys in configuration order; empty for the operator's single-key endpoint. */
  readonly keys: readonly SearchKey[];
  /**
   * Perform one source attempt. Every key/anonymous attempt is reported through `record` as it
   * finishes, so a failure still carries what was tried. A known shape with no matches is a normal
   * answer and returns an empty array; throw only when no attempt produced a usable answer.
   */
  run(
    query: string,
    limit: number,
    signal: AbortSignal,
    record: (attempt: SearchAttempt) => void,
  ): Promise<SearchHit[]>;
}

export type { SearchEngineId };

/** Only an http(s) URL may reach the model: `javascript:`, `data:` and the like are not results. */
function isHttpUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Drop duplicate URLs and cap the list; every engine applies this before returning. */
export function dedupeHits(hits: readonly SearchHit[], limit: number): SearchHit[] {
  const seen = new Set<string>();
  const out: SearchHit[] = [];
  for (const hit of hits) {
    if (!isHttpUrl(hit.url) || seen.has(hit.url)) continue;
    seen.add(hit.url);
    out.push(hit);
    if (out.length >= limit) break;
  }
  return out;
}

/** Collapse whitespace and cap a snippet; a source never carries a wall of text. */
export function clipSnippet(value: string, max = 300): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
