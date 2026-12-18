/**
 * Font settings and the CSS families they mean. A built-in token is kept as a short word; a family
 * picked from the machine's installed fonts is stored as `font:<Family>`. Both the code font and
 * the terminal font resolve through here, so the page, the composer and xterm agree.
 */

export const CUSTOM_FONT_PREFIX = "font:";

const MONO_FALLBACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';

const CODE_STACKS: Record<string, string> = {
  system: MONO_FALLBACK,
  cascadia: '"Cascadia Code", "Cascadia Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  jetbrains: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
};

const TERMINAL_STACKS: Record<string, string> = {
  system: "ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace",
  cascadia: "'Cascadia Code', 'Cascadia Mono', ui-monospace, Menlo, Consolas, monospace",
  jetbrains: "'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace",
};

/** A family name safe to quote inside a CSS font stack, or "" when it is not one. */
export function customFontFamily(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith(CUSTOM_FONT_PREFIX)) return "";
  const family = value.slice(CUSTOM_FONT_PREFIX.length).trim();
  return /^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,79}$/u.test(family) ? family : "";
}

/** The CSS family a code-font setting means. */
export function codeFontFamily(value: unknown): string {
  const family = customFontFamily(value);
  if (family) return `"${family}", ${MONO_FALLBACK}`;
  return (typeof value === "string" && CODE_STACKS[value]) || CODE_STACKS.system;
}

/** The CSS family a terminal-font setting means; `code` follows the code-font setting. */
export function terminalFontFamily(value: unknown, codeFont?: unknown): string {
  const family = customFontFamily(value);
  if (family) return `'${family}', ui-monospace, Menlo, Consolas, monospace`;
  if (value === "code") {
    const fromCode = customFontFamily(codeFont);
    if (fromCode) return `'${fromCode}', ui-monospace, Menlo, Consolas, monospace`;
    return TERMINAL_STACKS[String(codeFont ?? "system")] ?? TERMINAL_STACKS.system;
  }
  return (typeof value === "string" && TERMINAL_STACKS[value]) || TERMINAL_STACKS.jetbrains;
}

/** The value the terminal panel receives: the terminal setting, with `code` already followed. */
export function resolveTerminalFont(terminal: unknown, code: unknown): string {
  if (terminal === "code") return typeof code === "string" && code ? code : "system";
  if (typeof terminal === "string" && terminal) return terminal;
  return "jetbrains";
}
