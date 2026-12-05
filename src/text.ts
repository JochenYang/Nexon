/**
 * Untrusted text that reaches a terminal, a window title or a Markdown export must not carry
 * control characters: a raw ESC/BEL repaints a terminal, and the bidi overrides make a title read
 * as something it is not. C0/C1 controls, DEL and the bidi formatting characters are removed.
 */
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Remove control characters; line breaks and tabs stay (the caller decides how to lay them out). */
export function stripControls(text: unknown): string {
  return String(text ?? "").replace(CONTROL_CHARS, "");
}

/** One display line: controls removed, every run of whitespace collapsed. */
export function oneLine(text: unknown): string {
  return stripControls(text).replace(/\s+/g, " ").trim();
}
