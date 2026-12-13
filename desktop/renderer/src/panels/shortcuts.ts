/**
 * The Alt+digit shortcuts of the side panels. The first nine launcher positions take Alt+1..9 and
 * the tenth takes Alt+0: a keyboard has no tenth digit to hold with Alt, so a tenth panel written
 * as "Alt+10" would be the label of a key that cannot be pressed. A panel after the tenth has no
 * key at all: it answers null, so a list shows none there rather than a key that cannot be pressed.
 */
export function panelAccelerator(index: number): string | null {
  if (index >= 10) return null;
  return index === 9 ? "Alt+0" : `Alt+${index + 1}`;
}

/** The launcher position a digit key names with Alt held, or null for any other key. `0` is the tenth. */
export function panelIndexForKey(key: string): number | null {
  if (/^[1-9]$/.test(key)) return Number(key) - 1;
  return key === "0" ? 9 : null;
}
