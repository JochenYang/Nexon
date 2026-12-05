export interface Layer {
  /** Whether `target` belongs to this layer for outside presses and focus. */
  contains: (target: Node) => boolean;
  /** True for focus traps and modal scopes, which pull stray focus back. */
  traps?: boolean;
  /** False for a layer that ignores Escape, so the key reaches the one below. */
  escape?: boolean;
}

const stack: Layer[] = [];
// The innermost layer when each Escape began, read before any handler runs,
// so a layer that closes itself mid-event can't hand the key to the one below.
const escapeOwners = new WeakMap<Event, Layer | undefined>();
let listening = false;

function innermostEscapeLayer() {
  for (let index = stack.length - 1; index >= 0; index--) {
    if (stack[index].escape !== false) return stack[index];
  }
  return undefined;
}

/**
 * Whether any layer would answer this Escape: a menu, an unfolded select, a dialog. A page that is
 * not itself a layer, the settings page, asks this before it takes the key, so one press never
 * closes both a menu and the page it was opened from.
 */
export function escapeClaimed(event: KeyboardEvent): boolean {
  return (escapeOwners.has(event) ? escapeOwners.get(event) : innermostEscapeLayer()) !== undefined;
}

/** For a walkthrough: how many layers are open, and which kind the one that would answer Escape is. Read-only. */
export function layersReport(): { open: number; innermost: "none" | "traps" | "dismissable" } {
  const owner = innermostEscapeLayer();
  return { open: stack.length, innermost: owner === undefined ? "none" : owner.traps ? "traps" : "dismissable" };
}

function recordEscapeOwner(event: KeyboardEvent) {
  if (event.key === "Escape") escapeOwners.set(event, innermostEscapeLayer());
}

/** Registers an open layer. Call the returned function when it closes. */
export function openLayer(layer: Layer) {
  if (!listening) {
    document.addEventListener("keydown", recordEscapeOwner, true);
    listening = true;
  }
  stack.push(layer);
  return () => {
    const index = stack.indexOf(layer);
    if (index !== -1) stack.splice(index, 1);
  };
}

/** Whether this Escape is `layer`'s to answer: it was innermost when the key went down. */
export function ownsEscape(layer: Layer, event: KeyboardEvent) {
  if (event.defaultPrevented) return false;
  const owner = escapeOwners.has(event)
    ? escapeOwners.get(event)
    : innermostEscapeLayer();
  return owner === layer;
}

/** Whether `target` sits in a layer opened on top of `layer`. */
export function inLayerAbove(layer: Layer, target: Node) {
  const index = stack.indexOf(layer);
  return stack.slice(index + 1).some((above) => above.contains(target));
}

/** Whether a focus trap is open on top of `layer`; stray focus is that one's to pull back. */
export function trapAbove(layer: Layer) {
  const index = stack.indexOf(layer);
  return stack.slice(index + 1).some((above) => above.traps);
}

/**
 * Whether `target` belongs to any open layer other than `layer`. Pass
 * `traps: false` to count only dismissable overlays, not the traps under them.
 */
export function inOtherLayer(layer: Layer, target: Node, { traps = true } = {}) {
  return stack.some(
    (other) => other !== layer && (traps || !other.traps) && other.contains(target),
  );
}
