/**
 * One check for "is this path still inside the folder once links are followed".
 *
 * A lexical check (`path.resolve` + `startsWith`) is not enough on Windows: a directory junction
 * inside the folder is an ordinary directory to `git status`, to `git apply` and to `fs.readFile`,
 * so a path such as `sub/secret.txt` reads and writes the file the junction points at, outside the
 * folder. The deepest ancestor that exists is therefore resolved for real, and that real path has
 * to lie within the real root.
 *
 * Shared by the git module and by the workbench's file routes so the answer is the same
 * everywhere.
 */

import fs from "node:fs";
import path from "node:path";

/** The root as the file system sees it: links and junctions already followed. */
function realOf(target: string): string | null {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}

/** Whether `value` is `base` itself or lies under it. */
function within(base: string, value: string): boolean {
  const relative = path.relative(base, value);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
}

/**
 * Whether `candidate`, resolved against `root`, stays inside `root` once links and junctions are
 * followed. A path that does not exist yet is judged by its deepest existing ancestor, so a file
 * about to be created through a junction is refused as well.
 */
export function insideRoot(root: string, candidate: string): boolean {
  // A NUL byte, or a name that ends in a dot or a space, is not a name any file system here
  // resolves as written; refusing them here means no caller has to remember. `.` and `..` are not
  // such names: they name the folder itself and its parent, `path.resolve` settles them, and the
  // real check below decides whether that is still inside.
  if (candidate.includes("\0")) return false;
  const parts = candidate.split(/[\\/]/);
  if (parts.some((part) => part !== "" && part !== "." && part !== ".." && /[. ]$/.test(part))) return false;
  const base = realOf(root);
  if (base === null) return false;
  let current = path.resolve(root, candidate);
  for (;;) {
    const real = realOf(current);
    if (real !== null) return within(base, real);
    const parent = path.dirname(current);
    // Reaching the file system's root without finding anything real means the root itself is gone.
    if (parent === current) return false;
    current = parent;
  }
}
