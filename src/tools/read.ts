/**
 * `read`: show one file inside the workdir, as text or as an image.
 *
 * Text is returned byte-for-byte after a one-line header: lines are split on
 * `\n` and joined back the same way, so CRLF files keep their `\r` and no line
 * numbers are prefixed (a prefix would be copied into `edit`'s old text). The
 * range is bounded by 1000 lines by default, 2000 lines at most and 100 KB of
 * output; the note at the end gives `next_offset` and `offset_unit "line"` for
 * the next read.
 * Binary files are refused with their size, never decoded as text. An image is
 * returned as an image part next to the same header; one over 4 MB is named
 * instead of attached.
 */

import fs from "node:fs";
import path from "node:path";
import { isUtf8 } from "node:buffer";

import { sniffMime } from "../attachments.js";
import { isInlineImageMime } from "../media.js";
import type { ContentPart } from "../types.js";
import { cleanControls, errorText, isCredentialTarget, resolvePath } from "./paths.js";
import { detectOfficeFormat, readOfficeDocument } from "../office/index.js";

export const DEFAULT_READ_LINES = 1000;
export const MAX_READ_LINES = 2000;
export const MAX_READ_BYTES = 100 * 1024;
/** Inside a `code` program a read returns the whole file up to this budget, not the model's page. */
export const PTC_READ_MAX_BYTES = 3 * 1024 * 1024;
export const PTC_READ_MAX_LINES = 100_000;
// shortcut: the whole file is read to count its lines, so text over 20 MB is refused instead of
// streamed. Revisit if a real task needs an offset in a larger log or generated file.
export const MAX_TEXT_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const HEAD_BYTES = 4096;

export const READ_TOOL = {
  type: "function",
  function: {
    name: "read",
    description:
      "Read a file inside the working directory. Returns the file's text without line-number prefixes. "
      + `Starts at line offset (1-based, default 1) and reads limit lines (default ${DEFAULT_READ_LINES}, at most ${MAX_READ_LINES}), `
      + `and at most ${MAX_READ_BYTES / 1024} KB of output; when truncated, the last line gives next_offset and offset_unit "line" for the next read. `
      + "Reuse what is already in your context: do not re-read a file only to confirm that a write or edit succeeded. "
      + "The first line names the file, the line range and the total line count. "
      + `Files over ${MAX_TEXT_BYTES / (1024 * 1024)} MB are refused; files that are not valid UTF-8 or contain NUL bytes are refused as binary; a directory is an error. `
      + `A png, jpeg, gif or webp image is returned as an image part (up to ${MAX_IMAGE_BYTES / (1024 * 1024)} MB; larger images are only described). `
      + "Paths are relative to the working directory; an absolute path is accepted only inside an added directory or for a saved tool output (its receipt names the path), and paths containing .. are refused.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "The file to read, relative to the working directory." },
        offset: { type: "integer", description: "The first line to read, 1-based (default 1)." },
        limit: {
          type: "integer",
          description: `How many lines to read (default ${DEFAULT_READ_LINES}, at most ${MAX_READ_LINES}).`,
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
};

export interface ReadOptions {
  workdir: string;
  /** Extra writable directories: absolute paths inside them are accepted too. */
  extraDirs?: string[];
  /** Read-only roots (the session's saved tool outputs): absolute paths inside them are accepted. */
  readonlyDirs?: string[];
  /** The turn's abort signal: stops reading and truncating a large file. */
  signal?: AbortSignal;
  /** A call from inside a `code` program: use the program's wide read budget instead of the page cap. */
  wide?: boolean;
}

export interface ReadOutcome {
  ok: boolean;
  text: string;
  parts?: ContentPart[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function positiveInteger(raw: unknown, fallback: number, max: number): number {
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.max(1, Math.floor(value)), max);
}

function readHead(absolute: string, bytes: number): Buffer {
  let fd: number | null = null;
  try {
    fd = fs.openSync(absolute, "r");
    const head = Buffer.allocUnsafe(bytes);
    const read = fs.readSync(fd, head, 0, bytes, 0);
    return head.subarray(0, read);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* the open failed; nothing to close */ }
    }
  }
}

function imageMime(absolute: string, head: Buffer): string | null {
  const mime = sniffMime(path.basename(absolute), undefined, head);
  return isInlineImageMime(mime) ? mime : null;
}

function headerFor(relative: string, detail: string): string {
  return `[read] ${cleanControls(relative)} (${detail})`;
}

/** Read one file as text, with the line range and output caps applied. */
function readText(
  absolute: string,
  relative: string,
  offset: number,
  limit: number,
  bytes: number,
  signal?: AbortSignal,
  maxBytes = MAX_READ_BYTES,
): ReadOutcome {
  if (signal?.aborted) {
    return { ok: false, text: `[read] the turn was interrupted.` };
  }
  if (bytes > MAX_TEXT_BYTES) {
    return {
      ok: false,
      text: `[read] ${relative}: the file is ${bytes} bytes, over the ${MAX_TEXT_BYTES}-byte limit for text reads.`,
    };
  }
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(absolute);
  } catch (err) {
    return { ok: false, text: `[read] ${relative}: ${errorText(err)}` };
  }
  if (signal?.aborted) {
    return { ok: false, text: `[read] the turn was interrupted.` };
  }
  if (buffer.includes(0) || !isUtf8(buffer)) {
    return { ok: false, text: `[read] ${relative}: binary file (${bytes} bytes); not shown as text.` };
  }
  const content = buffer.toString("utf8");
  const rawLines = content.split("\n");
  const trailingEmpty = rawLines.length > 0 && rawLines[rawLines.length - 1] === "";
  const totalLines = rawLines.length - (trailingEmpty ? 1 : 0);
  const start = offset - 1;
  if (start >= totalLines) {
    const detail = `${totalLines} line(s)`;
    return {
      ok: true,
      text: headerFor(relative, detail)
        + `\n[read] no lines: the file has ${totalLines} line(s); offset ${offset} is past the end.`,
    };
  }

  const end = Math.min(start + limit, rawLines.length);
  const picked: string[] = [];
  let outputBytes = 0;
  let nextLine = start + 1;
  let cutInLine = false;
  for (let index = start; index < end; index += 1) {
    if (signal?.aborted) {
      return { ok: false, text: `[read] the turn was interrupted.` };
    }
    const line = rawLines[index];
    const separator = picked.length ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8") + separator;
    if (outputBytes + lineBytes > maxBytes) {
      if (picked.length === 0) {
        // One line larger than the whole budget: show its head and say so.
        picked.push(Buffer.from(line, "utf8").subarray(0, maxBytes).toString("utf8"));
        cutInLine = true;
      }
      nextLine = index + 1;
      break;
    }
    picked.push(line);
    outputBytes += lineBytes;
    nextLine = index + 2;
  }

  const shownLines = Math.max(1, picked.length);
  const lastLine = Math.min(start + shownLines, totalLines);
  const body = cleanControls(picked.join("\n"));
  const header = headerFor(relative, `lines ${start + 1}-${lastLine} of ${totalLines}`);
  const notes: string[] = [];
  const lineTruncated = lastLine < totalLines;
  if (cutInLine) {
    notes.push(
      `[truncated: line ${start + 1} is too long to show in one piece; `
      + `use bash cut -c 1-1000 ${JSON.stringify(relative)} or grep to read a slice]`,
    );
  } else if (lineTruncated) {
    notes.push(
      `[truncated: lines ${start + 1}-${lastLine} of ${totalLines} shown; next_offset ${nextLine}, offset_unit "line". `
      + "Call read again with the same path and this exact offset to continue.]",
    );
  }
  return { ok: true, text: [header, body, ...notes].join("\n") };
}

/** Run `read`; every failure is readable text, never an exception. */
export async function runRead(rawArgs: unknown, options: ReadOptions): Promise<ReadOutcome> {
  const args = asRecord(rawArgs);
  try {
    if (options.signal?.aborted) {
      return { ok: false, text: "[read] the turn was interrupted." };
    }
    const resolved = resolvePath(options.workdir, args.path, options.extraDirs, options.readonlyDirs);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.absolute);
    } catch {
      return { ok: false, text: `[read] ${resolved.relative}: no such file.` };
    }
    if (stat.isDirectory()) {
      return {
        ok: false,
        text: `[read] ${resolved.relative}: this is a directory, not a file; use find or grep.`,
      };
    }
    if (!stat.isFile()) {
      return { ok: false, text: `[read] ${resolved.relative}: not a regular file.` };
    }
    // A harmless name can be a symlink to `.env`. The policy judged the text
    // path; this judges the file the path really names.
    if (isCredentialTarget(resolved.absolute)) {
      return {
        ok: false,
        text: `[read] ${resolved.relative}: the file resolves to a credential file; refusing to read it.`,
      };
    }

    const head = readHead(resolved.absolute, HEAD_BYTES);
    if (options.signal?.aborted) {
      return { ok: false, text: "[read] the turn was interrupted." };
    }
    const mime = imageMime(resolved.absolute, head);
    if (mime) {
      if (stat.size > MAX_IMAGE_BYTES) {
        return {
          ok: true,
          text: headerFor(resolved.relative, `image, ${mime}, ${stat.size} bytes`)
            + `\n[read] the image is over the ${MAX_IMAGE_BYTES / (1024 * 1024)} MB limit; only this description is returned.`,
        };
      }
      let payload: Buffer;
      try {
        payload = fs.readFileSync(resolved.absolute);
      } catch (err) {
        return { ok: false, text: `[read] ${resolved.relative}: ${errorText(err)}` };
      }
      if (options.signal?.aborted) {
        return { ok: false, text: "[read] the turn was interrupted." };
      }
      const header = headerFor(resolved.relative, `image, ${mime}, ${stat.size} bytes`);
      return {
        ok: true,
        text: header,
        parts: [
          { type: "text", text: header },
          { type: "image_url", image_url: { url: `data:${mime};base64,${payload.toString("base64")}`, detail: "auto" } },
        ],
      };
    }

    // Office documents are binary but readable as text: send them through the shared office
    // reader instead of refusing them as binary.
    const officeFormat = detectOfficeFormat(resolved.absolute);
    if (officeFormat) {
      const extracted = await readOfficeDocument(resolved.absolute);
      const header = headerFor(resolved.relative, `${officeFormat}, ${stat.size} bytes`);
      if (!extracted.ok) return { ok: false, text: `${header}\n${extracted.text}` };
      const truncated = extracted.truncated ? "\n[truncated: the document text hit a size limit.]" : "";
      return { ok: true, text: `${header}\n${extracted.text}${truncated}` };
    }

    const offset = positiveInteger(args.offset, 1, Number.MAX_SAFE_INTEGER);
    const wide = options.wide === true;
    const limit = positiveInteger(
      args.limit,
      wide ? PTC_READ_MAX_LINES : DEFAULT_READ_LINES,
      wide ? PTC_READ_MAX_LINES : MAX_READ_LINES,
    );
    return readText(
      resolved.absolute,
      resolved.relative,
      offset,
      limit,
      stat.size,
      options.signal,
      wide ? PTC_READ_MAX_BYTES : MAX_READ_BYTES,
    );
  } catch (err) {
    return { ok: false, text: `[read] ${errorText(err)}` };
  }
}
