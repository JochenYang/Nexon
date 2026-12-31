"use client";

import { useState } from "react";

/**
 * A number the person has set by dragging, kept for the next start: the width of the sidebar, the
 * width of a side panel, the height of the terminal. Stored on this machine only (it is the state
 * of one window, not a setting the service needs), and ignored when it cannot be read or is not a
 * usable number, so a damaged store falls back to the default instead of breaking the layout.
 */

const KEY = "nexon.layout";

export type LayoutKey =
  | "sidebarWidth"
  | "panelWidth"
  | "terminalHeight"
  | "tasksHeight"
  | "codeReviewListWidth"
  | "codeReviewTreeWidth"
  | "codeReviewRailWidth"
  | "codeReviewSideWidth";

export interface LayoutSize {
  value: number;
  /** The default, for when nothing has been set. */
  fallback: number;
}

const DEFAULTS: Record<LayoutKey, number> = {
  sidebarWidth: 16 * 16,
  panelWidth: 20 * 16,
  terminalHeight: 18 * 16,
  tasksHeight: 0,
  codeReviewListWidth: 24 * 16,
  codeReviewTreeWidth: 12 * 16,
  codeReviewRailWidth: 14 * 16,
  codeReviewSideWidth: 28 * 16,
};

function read(): Record<string, unknown> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function write(layout: Record<string, unknown>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(layout));
  } catch {
    // A full or refused store keeps the size for this window only.
  }
}

/** The size `key` was last dragged to, or its default; `set` remembers the next one. */
export function useLayoutSize(
  key: LayoutKey,
  fallback = DEFAULTS[key],
): [number, (next: number | ((current: number) => number)) => void] {
  const [value, setValue] = useState<number>(() => {
    const stored = read()[key];
    return typeof stored === "number" && Number.isFinite(stored) && stored > 0 ? stored : fallback;
  });
  const set = (next: number | ((current: number) => number)) => {
    // Functional updates let keyboard steps read the latest width without a stale closure.
    if (typeof next === "function") {
      setValue((current) => {
        const resolved = next(current);
        write({ ...read(), [key]: resolved });
        return resolved;
      });
      return;
    }
    setValue(next);
    write({ ...read(), [key]: next });
  };
  return [value, set];
}
