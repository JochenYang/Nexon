/**
 * How the operator's own endpoint and key are chosen.
 *
 * `NEXON_SEARCH_URL` wins over `settings.json`'s `search_url`. A key saved in the app belongs to
 * the address the person typed there: when the environment names an endpoint of its own, only the
 * environment's key may travel to it. These helpers are pure so the chain can resolve sources
 * without reading a file.
 */

/** A settings/env value as trimmed text; anything that is not a string is treated as absent. */
export function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Whether the built-in search is on. Only a boolean `true` or no value at all turns it on: a
 * hand-edited `"false"`, `null` or anything else of an unknown shape reads as off, the safe
 * direction for a switch that sends queries to third parties. Every reader goes through here, so
 * the page, the service and the model are never told different things.
 */
export function websearchEnabled(value: unknown): boolean {
  return value === true || value === undefined;
}

/**
 * The endpoint the tool would call: `NEXON_SEARCH_URL` wins, then `settings.json`'s `search_url`.
 */
export function searchEndpointOf(env: NodeJS.ProcessEnv, settingsUrl?: string | null): string {
  const fromEnv = asText(env.NEXON_SEARCH_URL);
  return fromEnv !== "" ? fromEnv : asText(settingsUrl);
}

/**
 * The key the tool would send, from the same source as the endpoint it goes to. When the
 * environment names an endpoint, only the environment's key may be sent there: a key saved in the
 * app was saved for the address the person typed there, and must not reach another service. When
 * the environment names none, the settings endpoint is the one in use, and the environment's key
 * still wins over the saved one.
 */
export function searchKeyOf(env: NodeJS.ProcessEnv, storedKey?: string | null): string {
  const fromEnv = asText(env.NEXON_SEARCH_KEY);
  if (fromEnv !== "") return fromEnv;
  // The environment names an endpoint of its own: only its key may be sent there.
  if (asText(env.NEXON_SEARCH_URL) !== "") return "";
  return asText(storedKey);
}

/**
 * Guidance for the endpoint-only path. The built-in engines make this rare: it is used when the
 * caller explicitly turns them off, or when a chain would otherwise have no source at all.
 */
export function configHint(env: NodeJS.ProcessEnv, settingsUrl?: string | null, storedKey?: string | null): string {
  const url = searchEndpointOf(env, settingsUrl);
  const key = searchKeyOf(env, storedKey);
  const envUrl = asText(env.NEXON_SEARCH_URL) !== "";
  const missing: string[] = [];
  if (!url) missing.push("NEXON_SEARCH_URL (or search_url in settings.json; an absolute https URL of a JSON search API)");
  if (!key) {
    missing.push(envUrl
      ? "NEXON_SEARCH_KEY (the environment names the endpoint, so only the environment's key is sent there)"
      : "NEXON_SEARCH_KEY (or the key saved for search in Settings)");
  }
  const lines = [
    `[websearch] not configured: set ${missing.join(" and ")}.`,
    "The tool sends no request until a source is available. Restart the service after changing the environment.",
    'Supported response shapes: {"results":[{"title","url","snippet"}]}, {"items":[...]}, {"webPages":{"value":[...]}}, {"organic_results":[...]}.',
    'The URL may contain {query} and {limit} placeholders; otherwise q and limit are appended as query params.',
    "The endpoint must use https, and the key is sent as an Authorization: Bearer header, never in the URL.",
  ];
  return lines.join("\n");
}
