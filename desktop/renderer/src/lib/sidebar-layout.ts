/**
 * Pure layout model for the sidebar's top navigation, shared by `sidebar.tsx` and Node tests.
 * Kept free of React and `@/` imports so the kernel test runner can import it directly.
 *
 * The layout is two lists: `order` (stable destination ids; labels follow the language) and
 * `hidden` (ids that live in the More menu instead of the sidebar itself). Anything hidden
 * stays reachable from More, so there is no third "pinned" state to keep consistent.
 *
 * A layout saved by an older version may not name a destination added later. Each unnamed id
 * is merged at its default position and keeps its default visibility, so an old layout neither
 * loses a destination nor reveals a new one that starts hidden.
 */

export type SidebarNavId =
  | "new"
  | "assistant"
  | "schedules"
  | "automations"
  | "plugins"
  | "connectors"
  | "codeReview";

export const SIDEBAR_NAV_IDS: readonly SidebarNavId[] = [
  "new",
  "assistant",
  "schedules",
  "automations",
  "plugins",
  "connectors",
  "codeReview",
];

/** Destinations that start in the More menu instead of the sidebar itself. */
export const SIDEBAR_DEFAULT_HIDDEN: readonly SidebarNavId[] = ["schedules", "codeReview"];

export interface SidebarLayout {
  order: SidebarNavId[];
  hidden: SidebarNavId[];
}

export interface SavedSidebarLayout {
  order?: string[];
  hidden?: string[];
}

const KNOWN_IDS = new Set<string>(SIDEBAR_NAV_IDS);

export function defaultSidebarLayout(): SidebarLayout {
  return { order: [...SIDEBAR_NAV_IDS], hidden: [...SIDEBAR_DEFAULT_HIDDEN] };
}

/** Keep known, de-duplicated ids in their given order. */
function knownIds(list: unknown): SidebarNavId[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: SidebarNavId[] = [];
  for (const item of list) {
    if (typeof item !== "string" || !KNOWN_IDS.has(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item as SidebarNavId);
  }
  return out;
}

/** Insert ids the saved order never named at their default position relative to the defaults. */
function mergeOrder(ids: SidebarNavId[]): SidebarNavId[] {
  const order = [...ids];
  for (const id of SIDEBAR_NAV_IDS) {
    if (order.includes(id)) continue;
    const at = SIDEBAR_NAV_IDS.indexOf(id);
    let insertAt = 0;
    for (let i = at - 1; i >= 0; i -= 1) {
      const found = order.indexOf(SIDEBAR_NAV_IDS[i]!);
      if (found >= 0) {
        insertAt = found + 1;
        break;
      }
    }
    order.splice(insertAt, 0, id);
  }
  return order;
}

export function fromSavedLayout(saved: SavedSidebarLayout | null | undefined): SidebarLayout {
  if (!saved || typeof saved !== "object") return defaultSidebarLayout();
  const rawOrder = knownIds(saved.order);
  if (rawOrder.length === 0) return defaultSidebarLayout();
  const order = mergeOrder(rawOrder);
  const named = new Set<string>(rawOrder);
  const savedHidden = new Set<string>(knownIds(saved.hidden));
  const hidden = order.filter((id) => (named.has(id) ? savedHidden.has(id) : SIDEBAR_DEFAULT_HIDDEN.includes(id)));
  return { order, hidden };
}

export function toSavedLayout(layout: SidebarLayout): Required<SavedSidebarLayout> {
  return {
    order: [...layout.order],
    hidden: layout.order.filter((id) => layout.hidden.includes(id)),
  };
}

export function isNavHidden(layout: SidebarLayout, id: SidebarNavId): boolean {
  return layout.hidden.includes(id);
}

/** Visible destinations in their layout order, ready for the sidebar itself. */
export function visibleNav(layout: SidebarLayout): SidebarNavId[] {
  return layout.order.filter((id) => !layout.hidden.includes(id));
}

/** Hidden destinations in their layout order, listed in the More menu. */
export function moreNav(layout: SidebarLayout): SidebarNavId[] {
  return layout.order.filter((id) => layout.hidden.includes(id));
}

/** Move one destination to a clamped index; returns the same array when nothing changes. */
export function moveNav(order: SidebarNavId[], id: SidebarNavId, toIndex: number): SidebarNavId[] {
  const from = order.indexOf(id);
  if (from < 0) return order;
  const clamped = Math.max(0, Math.min(order.length - 1, toIndex));
  if (clamped === from) return order;
  const next = [...order];
  next.splice(from, 1);
  next.splice(clamped, 0, id);
  return next;
}

/** Show or hide one destination; the hidden list always follows the layout order. */
export function setNavHidden(layout: SidebarLayout, id: SidebarNavId, hidden: boolean): SidebarLayout {
  if (!layout.order.includes(id)) return layout;
  if (isNavHidden(layout, id) === hidden) return layout;
  const hiddenIds = new Set(layout.hidden);
  if (hidden) hiddenIds.add(id);
  else hiddenIds.delete(id);
  return { order: [...layout.order], hidden: layout.order.filter((item) => hiddenIds.has(item)) };
}
