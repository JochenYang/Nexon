/**
 * The external pages a turn read, gathered from its tool events for the conversation's Sources
 * panel. Kept apart from the page so the validation and de-duplication can be checked on their own.
 * A local file is working material, not a source; older rows that carried a path are skipped.
 */

export interface TurnSource {
  title: string;
  /** A web link. */
  url: string;
}

const MAX_PER_CALL = 20;
const MAX_PER_TURN = 12;

/** Query parameters whose value could be a credential: dropped before a URL reaches a link. */
const SENSITIVE_PARAM = /token|key|auth|password|secret|sig/i;

function cleanUrl(raw: string): string {
  const value = raw.trim();
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    // Defence in depth: the service sanitizes sources before they travel, but a link built here
    // must never carry userinfo or a credential-shaped query value whichever writer produced it.
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_PARAM.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return "";
  }
}

/** Read the `sources` field an event or journal row carries; unreadable entries are dropped. */
export function sourcesOf(raw: unknown): TurnSource[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: TurnSource[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const item = row as { title?: unknown; url?: unknown };
    if (typeof item.title !== "string" || typeof item.url !== "string") continue;
    const url = cleanUrl(item.url);
    if (!url || seen.has(`u:${url}`)) continue;
    seen.add(`u:${url}`);
    out.push({ title: item.title.trim().slice(0, 200) || url, url });
    if (out.length >= MAX_PER_CALL) break;
  }
  return out.length > 0 ? out : undefined;
}

/** Every external source the given rows read, in first-seen order, de-duplicated by link. */
export function collectTurnSources(rows: ReadonlyArray<{ kind?: string; sources?: TurnSource[] }>): TurnSource[] {
  const seen = new Set<string>();
  const out: TurnSource[] = [];
  for (const row of rows) {
    if (row.kind !== "tool" || !row.sources?.length) continue;
    for (const source of row.sources) {
      if (typeof source?.url !== "string") continue;
      const url = cleanUrl(source.url);
      if (!url || seen.has(`u:${url}`)) continue;
      seen.add(`u:${url}`);
      out.push({ title: source.title || url, url });
      if (out.length >= MAX_PER_TURN) return out;
    }
  }
  return out;
}

/** The host shown after a source's title; empty when the URL cannot be read. */
export function sourceDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}
