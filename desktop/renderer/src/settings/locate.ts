/**
 * Finding one setting's row in the settings content after the search palette picks it.
 *
 * The settings pages render their labels through the shared strings, so the row can be found by
 * its rendered text without tagging every row in every page. The match is exact on the trimmed
 * label (or "card · label" for rows whose own name is too short); the closest row or card is
 * scrolled into view and briefly outlined.
 */

export interface SettingTarget {
  /** The rendered label of the setting itself. */
  label: string;
  /** The rendered card title, when the entry names one to disambiguate the label. */
  within?: string;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Candidate texts for a setting, longest/most specific first. */
export function settingTitles(target: SettingTarget): string[] {
  const label = normalize(target.label);
  const within = target.within ? normalize(target.within) : "";
  return within ? [`${within} · ${label}`, label] : [label];
}

function highlightBox(element: HTMLElement, root: HTMLElement): HTMLElement {
  // A card title highlights the whole card; a row highlights the row that holds the label.
  const heading = element.closest<HTMLElement>("h2, h3");
  if (heading) return heading.closest<HTMLElement>("section") ?? heading;
  let node: HTMLElement = element;
  for (let depth = 0; depth < 8; depth += 1) {
    const parent = node.parentElement as HTMLElement | null;
    if (!parent || parent === root) break;
    const matches = (selector: string): boolean => (parent as HTMLElement).matches(selector);
    if (matches(".divide-y") || matches("section")) return node;
    if (matches("button, [role='tab'], label")) return parent;
    node = parent;
  }
  return element;
}

/**
 * Find the row or card a setting label belongs to inside the settings scroller, or null when the
 * label is not on the current page (a conditional row, a page that is still loading, a tab that
 * was not opened).
 */
export function findSettingRow(root: HTMLElement, target: SettingTarget): HTMLElement | null {
  const wanted = new Set(settingTitles(target));
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let found: HTMLElement | null = null;
  let node = walker.nextNode();
  while (node) {
    const text = node.nodeValue ?? "";
    if (wanted.has(normalize(text))) {
      const element = node.parentElement;
      if (element && typeof element.getClientRects === "function" && element.getClientRects().length === 0) {
        node = walker.nextNode();
        continue;
      }
      if (element) {
        found = element;
        // A longer match ("card · label") is more specific than a bare label; keep it.
        if (normalize(text) !== normalize(target.label)) break;
      }
    }
    node = walker.nextNode();
  }
  return found ? highlightBox(found, root) : null;
}

export interface HighlightHandle {
  cancel: () => void;
}

/** Outline a setting row for a moment, without changing its layout or leaving a class behind. */
export function flashSettingRow(element: HTMLElement, durationMs = 2000): HighlightHandle {
  const previousOutline = element.style.outline;
  const previousOutlineOffset = element.style.outlineOffset;
  const previousBackground = element.style.backgroundColor;
  const previousRadius = element.style.borderRadius;
  const previousTransition = element.style.transition;
  element.style.transition = "outline-color 160ms ease, background-color 160ms ease";
  // Use the semantic accent token the theme defines for the highlighter: the outline was invisible
  // while it named an undefined variable, and a transparent outline reads as no highlight at all.
  element.style.outline = "2px solid var(--accent)";
  element.style.outlineOffset = "2px";
  element.style.backgroundColor = "color-mix(in oklab, var(--accent) 18%, transparent)";
  if (!element.style.borderRadius) element.style.borderRadius = "8px";
  element.setAttribute("data-settings-located", "true");
  const restore = () => {
    element.style.outline = previousOutline ?? "";
    element.style.outlineOffset = previousOutlineOffset ?? "";
    element.style.backgroundColor = previousBackground ?? "";
    element.style.borderRadius = previousRadius ?? "";
    element.style.transition = previousTransition ?? "";
    element.removeAttribute("data-settings-located");
  };
  const timer = window.setTimeout(restore, durationMs);
  return {
    cancel: () => {
      window.clearTimeout(timer);
      restore();
    },
  };
}
