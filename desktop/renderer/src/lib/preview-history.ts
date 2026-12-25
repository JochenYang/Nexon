/**
 * The preview history stack of the Files panel: paths the person opened, newest last, with a
 * cursor for back/forward navigation. Only paths are kept; file contents stay in the panel's
 * own short-lived cache.
 */

export const MAX_PREVIEW_HISTORY = 20;

export interface PreviewHistory {
  paths: string[];
  index: number;
}

/** Pushes a path onto the history, dropping the branch after the cursor and capping the list. */
export function pushPreviewHistory(history: PreviewHistory, path: string): PreviewHistory {
  if (history.paths[history.index] === path) return history;
  const next = [...history.paths.slice(0, history.index + 1), path];
  const trimmed = next.length > MAX_PREVIEW_HISTORY ? next.slice(next.length - MAX_PREVIEW_HISTORY) : next;
  return { paths: trimmed, index: trimmed.length - 1 };
}

/** Moves the cursor by one step; returns the same history when there is nowhere to go. */
export function stepPreviewHistory(history: PreviewHistory, delta: -1 | 1): PreviewHistory {
  const next = history.index + delta;
  if (next < 0 || next >= history.paths.length) return history;
  return { paths: history.paths, index: next };
}

/** The path the cursor currently names, when there is one. */
export function currentPreviewPath(history: PreviewHistory): string | null {
  return history.paths[history.index] ?? null;
}
