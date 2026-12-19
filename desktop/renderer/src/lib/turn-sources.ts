/**
 * The external pages a turn read, gathered from its tool events for the conversation's Sources
 * panel. Kept apart from the page so the validation and de-duplication can be checked on their own.
 */

export interface TurnSource {
  title: string;
  /** A web link; absent for a local file source. */
  url?: string;
  /** A local file path the read tool opened; absent for a web link. */
  path?: string;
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

function cleanPath(raw: string): string {
  // A local source is a display label, never a link: drop control characters and cap its length.
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 500);
}

/** Read the `sources` field an event or journal row carries; unreadable entries are dropped. */
export function sourcesOf(raw: unknown): TurnSource[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: TurnSource[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const item = row as { title?: unknown; url?: unknown; path?: unknown };
    if (typeof item.title !== "string") continue;
    if (typeof item.url === "string") {
      const url = cleanUrl(item.url);
      if (!url || seen.has(`u:${url}`)) continue;
      seen.add(`u:${url}`);
      out.push({ title: item.title.trim().slice(0, 200) || url, url });
    } else if (typeof item.path === "string") {
      const filePath = cleanPath(item.path);
      if (!filePath || seen.has(`f:${filePath}`)) continue;
      seen.add(`f:${filePath}`);
      out.push({ title: item.title.trim().slice(0, 200) || filePath, path: filePath });
    } else {
      continue;
    }
    if (out.length >= MAX_PER_CALL) break;
  }
  return out.length > 0 ? out : undefined;
}

/** Every source the given rows read, in first-seen order, de-duplicated by link or path. */
export function collectTurnSources(rows: ReadonlyArray<{ kind?: string; sources?: TurnSource[] }>): TurnSource[] {
  const seen = new Set<string>();
  const out: TurnSource[] = [];
  for (const row of rows) {
    if (row.kind !== "tool" || !row.sources?.length) continue;
    for (const source of row.sources) {
      if (typeof source.url === "string") {
        const url = cleanUrl(source.url);
        if (!url || seen.has(`u:${url}`)) continue;
        seen.add(`u:${url}`);
        out.push({ title: source.title || url, url });
      } else if (typeof source.path === "string") {
        const filePath = cleanPath(source.path);
        if (!filePath || seen.has(`f:${filePath}`)) continue;
        seen.add(`f:${filePath}`);
        out.push({ title: source.title || filePath, path: filePath });
      } else {
        continue;
      }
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
