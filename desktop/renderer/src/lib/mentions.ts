/**
 * Pure helpers for `@` mentions in the composer: detecting the token before the caret, deriving
 * folder candidates from the file-index listing, and inserting picked tokens cleanly.
 */

export interface MentionMatch {
  query: string;
  start: number;
  end: number;
}

/**
 * Find an active `@...` token immediately before `caret`, anchored at start-of-text or whitespace
 * so email addresses (e.g. `name@example.com`) never open the mention panel.
 */
export function findMentionMatch(draft: string, caret: number): MentionMatch | null {
  const clamped = Math.max(0, Math.min(draft.length, caret));
  const before = draft.slice(0, clamped);
  const found = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!found) return null;
  return {
    query: found[1] ?? "",
    start: found.index + found[0].indexOf("@"),
    end: clamped,
  };
}

/**
 * Collect unique parent directories from relative `/` paths matching `query`, shortest first.
 */
export function deriveMentionFolders(files: readonly string[], query: string, limit = 8): string[] {
  const needle = query.trim().toLowerCase().replace(/\\/g, "/");
  const seen = new Set<string>();
  for (const file of files) {
    const parts = file.split("/");
    let dir = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      dir = dir ? `${dir}/${parts[i]}` : parts[i];
      const withSlash = `${dir}/`;
      if (needle === "" || withSlash.toLowerCase().includes(needle)) seen.add(withSlash);
    }
  }
  return [...seen]
    .sort((a, b) => a.length - b.length || a.localeCompare(b))
    .slice(0, Math.max(0, limit));
}

/**
 * Insert a picked mention token into `draft`. File/folder mentions replace inline so multiple
 * references fit anywhere in a sentence; head-only tokens (`@agent:name`) move to the start.
 */
export function insertMentionToken(
  draft: string,
  match: MentionMatch,
  token: string,
  moveToHead = false,
): { text: string; caret: number } {
  const before = draft.slice(0, match.start);
  const after = draft.slice(match.end);
  if (moveToHead) {
    const rest = `${before}${after}`.trim();
    const head = `${token} `;
    const text = rest ? `${head}${rest}` : head;
    return { text, caret: text.length };
  }
  const suffix = /^\s/.test(after) ? after : ` ${after}`;
  const text = `${before}${token}${suffix}`;
  const caret = before.length + token.length + 1;
  return { text, caret };
}
