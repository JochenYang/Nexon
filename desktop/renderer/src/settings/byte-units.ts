/**
 * Byte limits are stored in bytes and shown to a person in megabytes. These two helpers keep
 * that conversion in one place so every settings field reads and writes the same way.
 */

export const MEGABYTE = 1024 * 1024;

/** Bytes as a person writes megabytes: `20`, `1.5`; short enough to keep six significant digits. */
export function megabytesText(bytes: number): string {
  return String(Number((bytes / MEGABYTE).toPrecision(6)));
}

/** Megabytes as bytes, or NaN when the text is not a positive amount; never returns a fraction. */
export function parseMegabytes(text: string): number {
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return Number.NaN;
  const megabytes = Number(text);
  const bytes = Math.round(megabytes * MEGABYTE);
  return Number.isFinite(megabytes) && megabytes > 0 && Number.isSafeInteger(bytes) && bytes >= 1 ? bytes : Number.NaN;
}
