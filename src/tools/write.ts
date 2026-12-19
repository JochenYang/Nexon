/**
 * `write`: create or replace one file inside the workdir.
 *
 * The parent directory is created when it is missing, and the bytes are UTF-8.
 * Writes to the same path are serialized in this process, because the service
 * runs several sessions in one process and two turns may target one file.
 */

import fs from "node:fs";
import path from "node:path";
import { isUtf8 } from "node:buffer";

import { lineDiff, type ToolDiff } from "../diff.js";
import { executionPlanOf } from "../execution-plan.js";
import { canonicalTargetOf, errorText, isCredentialFile, reachesCredentialThroughLink, resolvePath, withFileLock } from "./paths.js";

export const MAX_WRITE_BYTES = 5 * 1024 * 1024;

export const WRITE_TOOL = {
  type: "function",
  function: {
    name: "write",
    description:
      "Write a whole file as UTF-8, creating missing parent directories. Use it for a new file or a complete rewrite; "
      + "use edit for a small change inside an existing file. Parent directories are created automatically, so do not run mkdir first, "
      + "and use this tool instead of shell redirection or a heredoc to create any file, including scratch scripts. "
      + `The content must be at most ${MAX_WRITE_BYTES / (1024 * 1024)} MB; a larger request is refused and the file is not touched. `
      + "Returns the path and the number of bytes written. Paths are relative to the working directory; "
      + "absolute paths and paths containing .. are refused.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "The file to write, relative to the working directory." },
        content: { type: "string", description: "The complete new contents of the file." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
};

export interface WriteOptions {
  workdir: string;
  /** Extra writable directories: absolute paths inside them are accepted too. */
  extraDirs?: string[];
  /** The turn's abort signal: stops before the file is written. */
  signal?: AbortSignal;
}

export interface WriteOutcome {
  ok: boolean;
  text: string;
  /** What the file changed from and to, for the step row; absent when unknown or withheld. */
  diff?: ToolDiff;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Run `write`; every failure is readable text, never an exception. */
export async function runWrite(rawArgs: unknown, options: WriteOptions): Promise<WriteOutcome> {
  const args = asRecord(rawArgs);
  try {
    if (options.signal?.aborted) {
      return { ok: false, text: "[write] the turn was interrupted; nothing was written." };
    }
    const resolved = resolvePath(options.workdir, args.path, options.extraDirs);
    const startTarget = canonicalTargetOf(resolved.absolute);
    if (reachesCredentialThroughLink(resolved.absolute, options.workdir, options.extraDirs)) {
      return { ok: false, text: `[write] ${resolved.relative}: this path reaches a credential file through a link; nothing was written.` };
    }
    if (typeof args.content !== "string") {
      return { ok: false, text: '[write] a string "content" is required; nothing was written.' };
    }
    const bytes = Buffer.byteLength(args.content, "utf8");
    if (bytes > MAX_WRITE_BYTES) {
      return {
        ok: false,
        text: `[write] ${resolved.relative}: the content is ${bytes} bytes, over the ${MAX_WRITE_BYTES}-byte limit; nothing was written.`,
      };
    }
    try {
      const stat = fs.statSync(resolved.absolute);
      if (stat.isDirectory()) {
        return { ok: false, text: `[write] ${resolved.relative}: this is a directory; nothing was written.` };
      }
    } catch {
      // The file does not exist yet: that is the normal case for a new file.
    }

    let interrupted = false;
    let reachedCredential = false;
    let movedTarget = false;
    /** The file's bytes before this write, when it existed and could be read for a diff. */
    let before: string | null = null;
    await withFileLock(resolved.absolute, async () => {
      if (options.signal?.aborted) {
        interrupted = true;
        return;
      }
      // Resolve once more under the lock: a link swapped after the first check
      // must not move the write outside the workdir, nor onto a credential file.
      const checked = resolvePath(options.workdir, args.path, options.extraDirs);
      const targetNow = canonicalTargetOf(checked.absolute);
      const expected = executionPlanOf(args)?.target;
      if (targetNow !== startTarget || (expected !== undefined && expected !== targetNow)) {
        movedTarget = true;
        return;
      }
      if (reachesCredentialThroughLink(checked.absolute, options.workdir, options.extraDirs)) {
        reachedCredential = true;
        return;
      }
      if (!isCredentialFile(checked.relative)) {
        try {
          const old = fs.readFileSync(checked.absolute);
          // Binary or non-UTF-8 content is replaced, not diffed: a line diff of it is noise.
          before = old.includes(0) || !isUtf8(old) ? null : old.toString("utf8");
        } catch { before = null; }
      }
      await fs.promises.mkdir(path.dirname(checked.absolute), { recursive: true });
      await fs.promises.writeFile(checked.absolute, args.content as string, "utf8");
    });
    if (interrupted) {
      return { ok: false, text: "[write] the turn was interrupted; nothing was written." };
    }
    if (movedTarget) {
      return { ok: false, text: `[write] ${resolved.relative}: the symbolic link target changed after the permission check; nothing was written.` };
    }
    if (reachedCredential) {
      return { ok: false, text: `[write] ${resolved.relative}: this path reaches a credential file through a link; nothing was written.` };
    }
    // What the step row draws inside its panel: the lines this write added and removed. A file
    // that holds a credential shows no diff at all — the change card does not show it either.
    const diff = isCredentialFile(resolved.relative)
      ? undefined
      : lineDiff(resolved.relative, before ?? "", args.content as string) ?? undefined;
    return { ok: true, text: `[write] ${resolved.relative}: wrote ${bytes} bytes.`, ...(diff ? { diff } : {}) };
  } catch (err) {
    return { ok: false, text: `[write] ${errorText(err)}` };
  }
}
