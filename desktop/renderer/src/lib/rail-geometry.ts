/**
 * Cached vertical geometry for the conversation navigation rail.
 *
 * The rail's active target is resolved on every scroll frame. Reading every target's rectangle
 * there turns an O(1) position check into O(number of loaded messages) layout work, so the
 * geometry is measured when the content changes and the scroll path only binary-searches it.
 */

export interface RailGeometry {
  id: string;
  top: number;
  bottom: number;
  center: number;
}

export interface RailGeometryIndex {
  /** Targets in DOM/top order; edge checks use the first and last of this order. */
  byTop: RailGeometry[];
  /** Targets sorted by center; the nearest-center lookup may include nested, overlapping rows. */
  byCenter: RailGeometry[];
  firstId: string;
  lastId: string;
}

export interface RailMeasurement {
  id: string;
  top: number;
  height: number;
}

export function buildRailGeometry(measurements: readonly RailMeasurement[]): RailGeometryIndex {
  const byTop = measurements
    .map((entry) => ({
      id: entry.id,
      top: entry.top,
      bottom: entry.top + entry.height,
      center: entry.top + entry.height / 2,
    }))
    .sort((a, b) => a.top - b.top || a.center - b.center);
  const byCenter = byTop.slice().sort((a, b) => a.center - b.center || a.top - b.top);
  return {
    byTop,
    byCenter,
    firstId: byTop[0]?.id ?? "",
    lastId: byTop.at(-1)?.id ?? "",
  };
}

export function pickRailId(
  index: RailGeometryIndex,
  view: { top: number; height: number; scrollHeight: number; threshold: number },
): string {
  const geometry = index.byCenter;
  if (geometry.length === 0) return "";
  if (view.top <= view.threshold) return index.firstId;
  const distanceFromEnd = view.scrollHeight - view.top - view.height;
  if (distanceFromEnd <= view.threshold) return index.lastId;

  const target = view.top + view.height / 2;
  let low = 0;
  let high = geometry.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (geometry[middle].center < target) low = middle + 1;
    else high = middle;
  }
  let nearest = geometry[low];
  let nearestDistance = Math.abs(nearest.center - target);
  const previous = geometry[low - 1];
  if (previous) {
    const distance = Math.abs(previous.center - target);
    // Keep the earlier message on an exact tie, as the previous traversal did.
    if (distance < nearestDistance || (distance === nearestDistance && previous.top < nearest.top)) {
      nearest = previous;
      nearestDistance = distance;
    }
  }
  return nearest.id;
}
