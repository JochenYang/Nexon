export function devWarn(...args: unknown[]) {
  if (typeof process === "undefined" || process.env.NODE_ENV === "production") return;
  console.warn(...args);
}
