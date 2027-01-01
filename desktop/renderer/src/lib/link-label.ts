/**
 * The label a bare URL shows in a reply: host plus the leading path, with the query and fragment
 * dropped, so a long address reads as one short link instead of filling several lines. The full
 * address stays in the link's `href`. Kept apart from the Markdown components so it can be checked
 * on its own.
 */

/** A bare URL longer than this shows as a short label instead of the whole address. */
export const LONG_LINK_LENGTH = 44;

/**
 * Returns the short label when the link's visible text is the address itself (a GFM autolink) and
 * the address is long; null when the text is a Markdown link title, is not an address, or the
 * address is short enough to read as is.
 */
export function shortLinkLabel(text: string, href: string): string | null {
  const trimmed = text.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  const bare = (value: string) => value.trim().replace(/\/+$/, "");
  if (bare(trimmed) !== bare(href)) return null;
  if (trimmed.length <= LONG_LINK_LENGTH) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.replace(/^www\./, "");
    const path = parsed.pathname.replace(/\/+$/, "");
    const full = `${host}${path}`;
    if (full.length <= LONG_LINK_LENGTH) return full;
    const segments = path.split("/").filter(Boolean);
    // As many leading path segments as fit: the more of the path that names the page, the better.
    let head = "";
    for (const segment of segments) {
      const candidate = head ? `${head}/${segment}` : segment;
      if (`${host}/${candidate}/…`.length > LONG_LINK_LENGTH) break;
      head = candidate;
    }
    return head ? `${host}/${head}/…` : `${host}/…`;
  } catch {
    return null;
  }
}
