/**
 * The ordered sources one search tries.
 *
 * The operator's own endpoint comes first, because a person who configured one meant it. The
 * built-in engines always follow as a fallback, in the order measured on 2026-12-09: AnySearch,
 * Exa, Parallel. Every built-in engine answers anonymously; a key list only raises its ceiling.
 *
 * Keys are read on every call and never cached here: a key saved in the app must apply to the
 * next search, and a stale key is worse than one extra file read.
 */

import { loadSettings } from "../../session.js";
import {
  SEARCH_ENGINE_IDS,
  readSearchEngineKeys,
  readSearchKey,
  type SearchEngineId,
} from "../../providers/store.js";
import { asText, searchEndpointOf, searchKeyOf } from "./config.js";
import { assertEndpoint, endpointSource } from "./endpoint.js";
import { runWithKeyRing } from "./keyring.js";
import { ANYSEARCH_ENDPOINT, searchAnySearch } from "./anysearch.js";
import { EXA_ENDPOINT, searchExa } from "./exa.js";
import { PARALLEL_ENDPOINT, searchParallel } from "./parallel.js";
import type { SearchHit, SearchKey, SearchSource } from "./types.js";

const ENGINE_ENDPOINTS: Record<SearchEngineId, string> = {
  anysearch: ANYSEARCH_ENDPOINT,
  exa: EXA_ENDPOINT,
  parallel: PARALLEL_ENDPOINT,
};

export interface BuildSourcesInput {
  env: NodeJS.ProcessEnv;
  settingsUrl?: string | null;
  storedKey?: string | null;
  /** Keys per engine, in configuration order. Absent means anonymous. */
  engineKeys?: Partial<Record<SearchEngineId, readonly SearchKey[]>>;
  fetchImpl?: typeof fetch;
  /** Test seam: restrict the chain to these engines and leave the endpoint out. */
  engines?: readonly SearchEngineId[];
  /** Test seam: false leaves only the operator's endpoint. */
  builtin?: boolean;
  /** The saved endpoint key exists but could not be read: the endpoint source must send nothing. */
  storedKeyError?: boolean;
  /** Clock for the per-source budget and key cooldowns; defaults to `Date.now`. */
  now?: () => number;
}

interface EngineRequest {
  query: string;
  limit: number;
  key: string | null;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
}

function runEngine(id: SearchEngineId, request: EngineRequest): Promise<SearchHit[]> {
  switch (id) {
    case "anysearch":
      return searchAnySearch(request);
    case "exa":
      return searchExa(request);
    case "parallel":
      return searchParallel(request);
    default: {
      // Adding an id to SEARCH_ENGINE_IDS without a case here is a compile error.
      const never: never = id;
      return Promise.reject(new Error(`unknown search engine: ${String(never)}`));
    }
  }
}

function engineSource(
  id: SearchEngineId,
  keys: readonly SearchKey[],
  fetchImpl: typeof fetch,
  now?: () => number,
): SearchSource {
  return {
    id,
    endpoint: ENGINE_ENDPOINTS[id],
    keys,
    run(query, limit, signal, record) {
      return runWithKeyRing({
        engine: id,
        keys,
        signal,
        record,
        ...(now !== undefined ? { now } : {}),
        run: (key) => runEngine(id, { query, limit, key, fetchImpl, signal }),
      });
    },
  };
}

/**
 * A source standing in for an endpoint whose saved key could not be read. It sends nothing: the
 * chain must not send an unauthenticated request to the person's endpoint, and it still falls
 * through to the built-in engines.
 */
function unreadableKeySource(endpoint: string): SearchSource {
  return {
    id: "endpoint",
    endpoint,
    keys: [],
    async run(_query, _limit, _signal, record): Promise<SearchHit[]> {
      record({
        id: "endpoint",
        ms: 0,
        ok: false,
        error: "the saved key could not be read; nothing was sent to your endpoint",
      });
      throw new Error("the saved key could not be read");
    },
  };
}

/** Build the sources from values a caller already read (the test seam, and the tool's own path). */
export function buildSearchSources(input: BuildSourcesInput): SearchSource[] {
  const fetchImpl = input.fetchImpl ?? fetch;
  const sources: SearchSource[] = [];
  const endpoint = searchEndpointOf(input.env, input.settingsUrl);
  // A named-engine probe (`engines`) is about that engine, not about the person's endpoint.
  if (endpoint !== "" && input.engines === undefined) {
    // A broken endpoint refuses the whole search, whatever the key store says: the person has to
    // see what is wrong with their own configuration, not a silent answer from a public engine.
    assertEndpoint(endpoint);
    sources.push(input.storedKeyError === true
      ? unreadableKeySource(endpoint)
      : endpointSource(endpoint, searchKeyOf(input.env, input.storedKey), fetchImpl));
  }
  if (input.builtin === false) return sources;
  for (const id of input.engines ?? SEARCH_ENGINE_IDS) {
    sources.push(engineSource(id, input.engineKeys?.[id] ?? [], fetchImpl, input.now));
  }
  return sources;
}

/** Read the settings and every key from `home`, then build the chain. */
export function resolveSearchSources(
  home: string,
  env: NodeJS.ProcessEnv,
  opts: {
    fetchImpl?: typeof fetch;
    engines?: readonly SearchEngineId[];
    builtin?: boolean;
    now?: () => number;
  } = {},
): SearchSource[] {
  const settings = loadSettings(home);
  const endpoint = searchEndpointOf(env, settings.search_url);
  // A stored key belongs to the settings endpoint only, and is unused when the environment names
  // its own endpoint or key. Read it only when it would be sent.
  const storeMatters = endpoint !== ""
    && opts.engines === undefined
    && asText(env.NEXON_SEARCH_URL) === ""
    && asText(env.NEXON_SEARCH_KEY) === "";
  let storedKey: string | null = null;
  let storedKeyError = false;
  if (storeMatters) {
    try {
      storedKey = readSearchKey(home);
    } catch {
      // "Could not be read" is not "no key": the endpoint must not receive an unauthenticated
      // request, and the chain falls through to the built-in engines.
      storedKeyError = true;
    }
  }
  const engineKeys: Partial<Record<SearchEngineId, readonly SearchKey[]>> = {};
  for (const id of opts.engines ?? SEARCH_ENGINE_IDS) {
    // Built-in engines answer anonymously, so an unreadable key store only means "no key".
    engineKeys[id] = safeRead(() => readSearchEngineKeys(home, id), []);
  }
  return buildSearchSources({
    env,
    settingsUrl: settings.search_url,
    storedKey,
    storedKeyError,
    engineKeys,
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.engines !== undefined ? { engines: opts.engines } : {}),
    ...(opts.builtin !== undefined ? { builtin: opts.builtin } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
}

function safeRead<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}
