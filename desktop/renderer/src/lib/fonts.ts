/**
 * Font settings and the CSS families they mean. A built-in token is kept as a short word; a family
 * picked from the machine's installed fonts is stored as `font:<Family>`. Both the code font and
 * the terminal font resolve through here, so the page, the composer and xterm agree.
 */

export const CUSTOM_FONT_PREFIX = "font:";

const MONO_FALLBACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';
const TERMINAL_FALLBACK = "ui-monospace, Menlo, Consolas, monospace";

const BUILTIN_FAMILIES: Record<string, string[]> = {
  cascadia: ["Cascadia Code", "Cascadia Mono"],
  jetbrains: ["JetBrains Mono"],
};

function formatStack(families: string[], quote: '"' | "'", fallback: string): string {
  return [...families.map((name) => `${quote}${name}${quote}`), fallback].join(", ");
}

/** A family name safe to quote inside a CSS font stack, or "" when it is not one. */
export function customFontFamily(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith(CUSTOM_FONT_PREFIX)) return "";
  const family = value.slice(CUSTOM_FONT_PREFIX.length).trim();
  return /^[\p{L}\p{N}][\p{L}\p{N} ._+\-&,()]{0,79}$/u.test(family) ? family : "";
}

/** The CSS family a code-font setting means. */
export function codeFontFamily(value: unknown): string {
  const family = customFontFamily(value);
  if (family) return formatStack([family], '"', MONO_FALLBACK);
  const builtin = typeof value === "string" ? BUILTIN_FAMILIES[value] : undefined;
  return builtin ? formatStack(builtin, '"', MONO_FALLBACK) : MONO_FALLBACK;
}

/** The CSS family a terminal-font setting means; `code` follows the code-font setting. */
export function terminalFontFamily(value: unknown, codeFont?: unknown): string {
  const resolved = value === "code" ? codeFont : value;
  const family = customFontFamily(resolved);
  if (family) return formatStack([family], "'", TERMINAL_FALLBACK);
  if (resolved === "system") return "ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace";
  const builtin = typeof resolved === "string" ? BUILTIN_FAMILIES[resolved] : undefined;
  if (builtin) return formatStack(builtin, "'", TERMINAL_FALLBACK);
  return value === "code"
    ? "ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace"
    : formatStack(BUILTIN_FAMILIES.jetbrains, "'", TERMINAL_FALLBACK);
}

/** The value the terminal panel receives: the terminal setting, with `code` already followed. */
export function resolveTerminalFont(terminal: unknown, code: unknown): string {
  if (terminal === "code") return typeof code === "string" && code ? code : "system";
  if (typeof terminal === "string" && terminal) return terminal;
  return "jetbrains";
}
