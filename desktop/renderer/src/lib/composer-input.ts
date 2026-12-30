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
