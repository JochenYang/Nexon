// Pure helpers for the composer's input hot path: they keep the textarea DOM the source of
// truth while composing, merge the parent draft publication at composition boundaries, and
// decide when a caret move needs to reach the parent (only around command/mention tokens).

export interface ComposerPublicationState {
  lastPublished: string;
  pendingComposition: boolean;
}

export interface ComposerPublicationResult {
  publish: string | null;
  state: ComposerPublicationState;
}

/**
 * Decides what the parent draft owner receives after an input update.
 *
 * While an IME composition is active the composing text stays in the textarea DOM and the
 * parent receives nothing; the final text is published once composition ends (or on the next
 * ordinary update when the composition ended before the final input event arrived).
 */
export function resolveComposerPublication(params: {
  composing: boolean;
  nextText: string;
  state: ComposerPublicationState;
}): ComposerPublicationResult {
  if (params.composing) {
    return {
      publish: null,
      state: { ...params.state, pendingComposition: true },
    };
  }
  if (params.nextText === params.state.lastPublished) {
    return {
      publish: null,
      state: params.state.pendingComposition
        ? { ...params.state, pendingComposition: false }
        : params.state,
    };
  }
  return {
    publish: params.nextText,
    state: { lastPublished: params.nextText, pendingComposition: false },
  };
}

/** What a sent composer line asks the page to do instead of sending a chat message. */
export type ComposerAction =
  | { kind: "handoff"; instruction: string }
  | { kind: "compact"; args: string }
  | { kind: "worktree"; text: string };

/**
 * The page-side slash actions the composer sends directly: `/handoff` hands the conversation to
 * a new one, `/compact` folds the context in place (the same action as the context meter button;
 * it takes no arguments, and whatever follows the command is returned so the page can say so
 * instead of dropping it), and `/worktree` opens this task in a fresh worktree. Anything else is
 * an ordinary message.
 */
export function composerActionOf(text: string): ComposerAction | null {
  const clean = text.trim();
  const handoff = /^\/handoff(?:\s+([\s\S]*))?$/i.exec(clean);
  if (handoff) return { kind: "handoff", instruction: (handoff[1] ?? "").trim() };
  const compact = /^\/compact(?:\s+([\s\S]*))?$/i.exec(clean);
  if (compact) return { kind: "compact", args: (compact[1] ?? "").trim() };
  const worktree = /^\/worktree(?:\s+([\s\S]*))?$/i.exec(clean);
  if (worktree) return { kind: "worktree", text: (worktree[1] ?? "").trim() };
  return null;
}

/** A command's name and where it came from in the catalog. */
export interface CommandOrigin {
  value: string;
  source?: string;
}

/**
 * Whether `/compact` resolves to Nexon's built-in command. A user, project or plugin command of
 * the same name replaces the built-in one (the catalog reports the replacing source), and then
 * `/compact` is that command's prompt and not the page's compaction action.
 */
export function builtinCompactActive(commands: ReadonlyArray<CommandOrigin>): boolean {
  return commands.some((row) => row.value === "compact" && row.source === "builtin");
}

/** A slash command, mention or skill token ends right before the caret. */
export function caretHasCommandToken(text: string, caret: number): boolean {
  const clamped = Math.max(0, Math.min(text.length, caret));
  // Mentions accept paths and non-ASCII names (the mention matcher's own character set); slash
  // commands and skills are word-like names.
  return /(?:^|\s)(?:[/$][\w.-]*|@[^\s@]*)$/.test(text.slice(0, clamped));
}

/**
 * Caret position in the displayed text (which omits a leading chip prefix) after an edit.
 * `previousPrefixLength` was the chip prefix length before the edit, `selectionStart` is the
 * caret inside the textarea value before the edit, and `nextPrefixLength` is the prefix the
 * edit activates.
 */
export function displayedCaretAfterEdit(params: {
  previousPrefixLength: number;
  selectionStart: number;
  nextPrefixLength: number;
  nextDisplayedLength: number;
}): number {
  const fullCaret = params.previousPrefixLength + params.selectionStart;
  const shown = fullCaret - params.nextPrefixLength;
  return Math.max(0, Math.min(params.nextDisplayedLength, shown));
}

/** The chip prefix that a draft activates, if any. */
export function leadingChipPrefixOf(text: string, prefix: string | undefined): string {
  return prefix && text.startsWith(prefix) ? prefix : "";
}

/**
 * Insert a picked picker token (`/name`, `$name`, `@agent:name`) at `[start, end)` — the token
 * being typed, if any — so the words before and after stay where the person wrote them. A token
 * picked after text is not moved to the head: the sentence keeps its order, and the model reads
 * it the way it was written. Returns the new draft and the caret right after the token's space.
 */
export function insertPickerToken(draft: string, start: number, end: number, token: string): { text: string; caret: number } {
  const from = Math.max(0, Math.min(draft.length, start));
  const to = Math.max(from, Math.min(draft.length, end));
  const rawBefore = draft.slice(0, from);
  const rawAfter = draft.slice(to);
  const before = rawBefore && !/\s$/.test(rawBefore) ? `${rawBefore} ` : rawBefore;
  // A newline right after the token starts the next block: keep it and add no space. Horizontal
  // whitespace there is kept as written (the token's own single space stands for the first one).
  const newline = rawAfter.startsWith("\n") || rawAfter.startsWith("\r\n");
  const after = newline ? rawAfter : (rawAfter.startsWith(" ") || rawAfter.startsWith("\t") ? rawAfter.slice(1) : rawAfter);
  const sep = newline ? "" : " ";
  const text = `${before}${token}${sep}${after}`;
  return { text, caret: before.length + token.length + sep.length };
}

export interface SmoothCaretRect {
  left: number;
  top: number;
  height: number;
}

/**
 * Where a drawn caret should sit for a caret rectangle measured inside the textarea, relative to
 * its container. Returns null when the rectangle is unusable (no height) or outside the visible
 * text area, in which case the native caret stays visible.
 */
export function smoothCaretRect(
  caret: { left: number; right?: number; top: number; bottom: number; height: number },
  container: { left: number; right?: number; top: number; bottom: number },
): SmoothCaretRect | null {
  if (!caret.height) return null;
  if (caret.top < container.top - 1 || caret.bottom > container.bottom + 1) return null;
  if (caret.left < container.left - 1) return null;
  if (caret.right !== undefined && container.right !== undefined && caret.right > container.right + 1) return null;
  return {
    left: caret.left - container.left,
    top: caret.top - container.top,
    height: caret.height,
  };
}
