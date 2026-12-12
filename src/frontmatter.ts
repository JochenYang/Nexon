/**
 * The YAML front matter that opens a skill or an agent file: fields between leading `---` fences,
 * then the body. One reader for both, so a file shape accepted for one kind is read the same way
 * for the other. Commands keep their own reader: for them the block is optional.
 */
import { parse as parseYaml } from "yaml";

export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
  /** Why the block could not be read, or why it is missing; absent when the fields were read. */
  error?: string;
}

const FRONTMATTER_OPEN = /^---\s*\r?\n/;
const FRONTMATTER_BLOCK = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Frontmatter is optional YAML between leading `---` fences. A missing or malformed block is
 * reported on the entry instead of aborting discovery, because one broken file must not hide the
 * others.
 */
export function parseFrontmatter(text: string): ParsedFrontmatter {
  if (!FRONTMATTER_OPEN.test(text)) {
    return { data: {}, body: text, error: "missing YAML frontmatter (a leading '---' block is required)" };
  }
  const match = FRONTMATTER_BLOCK.exec(text);
  if (!match) {
    return { data: {}, body: text, error: "unterminated YAML frontmatter (no closing '---')" };
  }
  const body = text.slice(match[0].length);
  let parsed: unknown;
  try {
    parsed = parseYaml(match[1]);
  } catch (err) {
    return { data: {}, body, error: `invalid YAML frontmatter: ${errorMessage(err)}` };
  }
  if (parsed === null || parsed === undefined) return { data: {}, body };
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    return { data: {}, body, error: "YAML frontmatter must be a mapping of field names to values" };
  }
  return { data: parsed as Record<string, unknown>, body };
}
