/**
 * `edit`: exact text replacement inside one file.
 *
 * Every `oldText` must occur exactly once in the file as it was before this
 * call; zero matches and several matches are both refused with the line
 * numbers, never with the text itself (the label reaches events and logs). All
 * edits are computed in memory and written in one step, so a failed edit
 * leaves the file untouched. When the file uses CRLF, an `oldText` written with
 * LF is matched after its newlines are converted, and the replacement is
 * written back with CRLF.
 */

import fs from "node:fs";
import { isUtf8 } from "node:buffer";

import { lineDiff, type ToolDiff } from "../diff.js";
import { executionPlanOf } from "../execution-plan.js";
import { canonicalTargetOf, errorText, isCredentialFile, reachesCredentialThroughLink, resolvePath, withFileLock } from "./paths.js";

export const MAX_EDITS = 50;
// shortcut: the file is held in memory for the all-or-nothing replacement, so a file over 5 MB is
// refused. Revisit if a generated file of that size needs a precise edit.
export const MAX_EDIT_BYTES = 5 * 1024 * 1024;

export const EDIT_TOOL = {
  type: "function",
  function: {
    name: "edit",
    description:
      "Replace exact text in one existing file. Each edit's oldText must occur exactly once in the file before this call; "
      + "zero matches or several matches refuse the whole call and name the line numbers. "
      + `Up to ${MAX_EDITS} edits are applied together; either every edit succeeds or the file is left unchanged. `
      + "When the file uses CRLF, an oldText written with LF is matched after conversion and written back with CRLF. "
      + `The file must be at most ${MAX_EDIT_BYTES / (1024 * 1024)} MB. Returns the number of replacements and the new byte count. `
      + "Paths are relative to the working directory; absolute paths and paths containing .. are refused.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "The file to edit, relative to the working directory." },
        edits: {
          type: "array",
          minItems: 1,
          maxItems: MAX_EDITS,
          description: "Exact replacements; each oldText must be unique in the file.",
          items: {
            type: "object",
            properties: {
              oldText: { type: "string", description: "The exact text to replace; it must occur once." },
              newText: { type: "string", description: "The text that replaces it." },
            },
            required: ["oldText", "newText"],
            additionalProperties: false,
          },
        },
      },
      required: ["path", "edits"],
      additionalProperties: false,
    },
  },
};

export interface EditOptions {
  workdir: string;
  /** Extra writable directories: absolute paths inside them are accepted too. */
  extraDirs?: string[];
  /** The turn's abort signal: stops before the file is written. */
  signal?: AbortSignal;
}

export interface EditOutcome {
  ok: boolean;
  text: string;
  /** The lines this call changed, for the step row; absent when unknown or withheld. */
  diff?: ToolDiff;
}

interface EditInput {
  oldText: string;
  newText: string;
}

interface Range {
  edit: number;
  start: number;
  end: number;
  replacement: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function normalizeNewlines(text: string, crlf: boolean): string {
  return crlf ? text.replace(/\r?\n/g, "\r\n") : text.replace(/\r\n/g, "\n");
}

/** A mix of CRLF and bare LF, where one normalization cannot match every line. */
function hasMixedNewlines(content: string): boolean {
  return content.includes("\r\n") && content.split("\r\n").some((part) => part.includes("\n"));
}

function lineNumberAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content[i] === "\n") line += 1;
  }
  return line;
}

/** More than this many places is already a refusal; listing all of them helps nobody. */
const MAX_REPORTED_OCCURRENCES = 50;

function occurrences(content: string, needle: string): { positions: number[]; capped: boolean } {
  const positions: number[] = [];
  let capped = false;
  let from = 0;
  for (;;) {
    const at = content.indexOf(needle, from);
    if (at < 0) break;
    positions.push(at);
    if (positions.length > MAX_REPORTED_OCCURRENCES) {
      capped = true;
      break;
    }
    // Step by the needle's length: a hostile file with a million overlapping
    // copies must not turn the uniqueness check into quadratic work.
    from = at + Math.max(1, needle.length);
  }
  // One non-overlapping copy does not prove uniqueness: `aa` occurs twice in
  // `aaa`. Check the position right after the first match too.
  if (!capped && positions.length === 1) {
    const overlap = content.indexOf(needle, positions[0] + 1);
    if (overlap >= 0) positions.push(overlap);
  }
  return { positions, capped };
}

function parseEdits(raw: unknown): EditInput[] | string {
  if (!Array.isArray(raw) || raw.length === 0) {
    return 'a non-empty "edits" array is required; nothing was written.';
  }
  if (raw.length > MAX_EDITS) {
    return `at most ${MAX_EDITS} edits are allowed per call; nothing was written.`;
  }
  const edits: EditInput[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const row = asRecord(raw[index]);
    if (typeof row.oldText !== "string" || typeof row.newText !== "string") {
      return `edit #${index + 1}: both oldText and newText must be strings; nothing was written.`;
    }
    if (row.oldText === "") {
      return `edit #${index + 1}: oldText must not be empty; nothing was written.`;
    }
    if (row.oldText === row.newText) {
      return `edit #${index + 1}: oldText and newText are identical; nothing was written.`;
    }
    edits.push({ oldText: row.oldText, newText: row.newText });
  }
  return edits;
}

/** Run `edit`; every failure is readable text, never an exception. */
export async function runEdit(rawArgs: unknown, options: EditOptions): Promise<EditOutcome> {
  const args = asRecord(rawArgs);
  try {
    if (options.signal?.aborted) {
      return { ok: false, text: "[edit] the turn was interrupted; nothing was written." };
    }
    const resolved = resolvePath(options.workdir, args.path, options.extraDirs);
    const startTarget = canonicalTargetOf(resolved.absolute);
    // Reading the file is part of `edit`: a link from an ordinary name onto a credential file would
    // turn "oldText was not found" into a way to read it. Naming a credential file directly is
    // still allowed; reaching one through a link is not.
    if (reachesCredentialThroughLink(resolved.absolute, options.workdir, options.extraDirs)) {
      return { ok: false, text: `[edit] ${resolved.relative}: this path reaches a credential file through a link; nothing was written.` };
    }
    const parsed = parseEdits(args.edits);
    if (typeof parsed === "string") return { ok: false, text: `[edit] ${resolved.relative}: ${parsed}` };

    // The whole read-modify-write runs under the path's lock. Locking only the
    // write would let two turns read the same old bytes and lose one change.
    return await withFileLock(resolved.absolute, async () => {
      if (options.signal?.aborted) {
        return { ok: false, text: "[edit] the turn was interrupted; nothing was written." };
      }
      // Resolve once more under the lock: a link swapped after the first check
      // must not move the edit outside the workdir.
      const target = resolvePath(options.workdir, args.path, options.extraDirs);
      const targetNow = canonicalTargetOf(target.absolute);
      const expected = executionPlanOf(args)?.target;
      if (targetNow !== startTarget || (expected !== undefined && expected !== targetNow)) {
        return { ok: false, text: `[edit] ${resolved.relative}: the symbolic link target changed after the permission check; nothing was written.` };
      }
      if (reachesCredentialThroughLink(target.absolute, options.workdir, options.extraDirs)) {
        return { ok: false, text: `[edit] ${resolved.relative}: this path reaches a credential file through a link; nothing was written.` };
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(target.absolute);
      } catch {
        return { ok: false, text: `[edit] ${resolved.relative}: no such file.` };
      }
      if (stat.isDirectory()) {
        return { ok: false, text: `[edit] ${resolved.relative}: this is a directory; nothing was written.` };
      }
      if (stat.size > MAX_EDIT_BYTES) {
        return {
          ok: false,
          text: `[edit] ${resolved.relative}: the file is ${stat.size} bytes, over the ${MAX_EDIT_BYTES}-byte limit; nothing was written.`,
        };
      }

      let buffer: Buffer;
      try {
        buffer = fs.readFileSync(target.absolute);
      } catch (err) {
        return { ok: false, text: `[edit] ${resolved.relative}: ${errorText(err)}` };
      }
      if (buffer.includes(0) || !isUtf8(buffer)) {
        return { ok: false, text: `[edit] ${resolved.relative}: binary file (${stat.size} bytes); not edited.` };
      }
      if (options.signal?.aborted) {
        return { ok: false, text: "[edit] the turn was interrupted; nothing was written." };
      }

      const content = buffer.toString("utf8");
      const crlf = content.includes("\r\n");
      const ranges: Range[] = [];
      for (let index = 0; index < parsed.length; index += 1) {
        const edit = parsed[index];
        const oldText = normalizeNewlines(edit.oldText, crlf);
        const newText = normalizeNewlines(edit.newText, crlf);
        if (oldText === "") {
          return { ok: false, text: `[edit] ${resolved.relative}: edit #${index + 1}: oldText is empty after newline normalization; nothing was written.` };
        }
        if (oldText === newText) {
          return { ok: false, text: `[edit] ${resolved.relative}: edit #${index + 1}: oldText and newText are identical; nothing was written.` };
        }
        const found = occurrences(content, oldText);
        if (found.positions.length === 0) {
          const mixed = hasMixedNewlines(content)
            ? " (the file has mixed line endings; oldText was also tried with CRLF newlines)"
            : "";
          return { ok: false, text: `[edit] ${resolved.relative}: edit #${index + 1}: oldText was not found${mixed}; nothing was written.` };
        }
        if (found.positions.length > 1) {
          const lines = found.positions.map((at) => lineNumberAt(content, at)).join(", ");
          const times = found.capped ? `at least ${found.positions.length}` : `${found.positions.length}`;
          return {
            ok: false,
            text: `[edit] ${resolved.relative}: edit #${index + 1}: oldText occurs ${times} times (lines ${lines}${found.capped ? ", …" : ""}); nothing was written.`,
          };
        }
        ranges.push({ edit: index + 1, start: found.positions[0], end: found.positions[0] + oldText.length, replacement: newText });
      }

      const ordered = [...ranges].sort((a, b) => a.start - b.start);
      for (let index = 1; index < ordered.length; index += 1) {
        if (ordered[index].start < ordered[index - 1].end) {
          return {
            ok: false,
            text: `[edit] ${resolved.relative}: edit #${ordered[index].edit} overlaps edit #${ordered[index - 1].edit}; nothing was written.`,
          };
        }
      }

      let updated = content;
      for (const range of [...ordered].sort((a, b) => b.start - a.start)) {
        updated = updated.slice(0, range.start) + range.replacement + updated.slice(range.end);
      }
      const bytes = Buffer.byteLength(updated, "utf8");
      if (bytes > MAX_EDIT_BYTES) {
        return {
          ok: false,
          text: `[edit] ${resolved.relative}: the result would be ${bytes} bytes, over the ${MAX_EDIT_BYTES}-byte limit; nothing was written.`,
        };
      }

      if (options.signal?.aborted) {
        return { ok: false, text: "[edit] the turn was interrupted; nothing was written." };
      }
      await fs.promises.writeFile(target.absolute, updated, "utf8");
      const diff = isCredentialFile(target.relative)
        ? undefined
        : lineDiff(target.relative, content, updated) ?? undefined;
      return { ok: true, text: `[edit] ${resolved.relative}: ${ranges.length} replacement(s), ${bytes} bytes.`, ...(diff ? { diff } : {}) };
    });
  } catch (err) {
    return { ok: false, text: `[edit] ${errorText(err)}` };
  }
}
