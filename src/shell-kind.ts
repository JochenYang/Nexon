/**
 * What the tool's shell is, as a fact rather than a comment.
 *
 * The command policy reads a Windows command's text as paths. `/c/Users/x` is `C:\Users\x` in Git
 * Bash and MSYS2, whose roots mount the drives that way; in Cygwin `/c` is a folder under its own
 * root, and the command's own shell would write somewhere else entirely. A path translated on the
 * wrong shell would let a write the policy calls "inside the folder" land outside it, so the
 * translation is only made when the resolved shell is one that mounts the drives this way.
 *
 * The answer depends on PATH alone, so it is read once per PATH value; the resolver walks the
 * same PATH the bash tool walks, and a shell it refuses to resolve counts as one this policy does
 * not know.
 */

import { resolveTrustedBinary } from "./trusted-bin.js";

const answers = new Map<string, boolean>();

/** Whether the shell this process's PATH resolves for `bash` mounts `C:` at `/c`. */
export function shellMountsDrivesAtSlash(workdir: string): boolean {
  if (process.platform !== "win32") return false;
  if (!workdir) return false;
  const pathValue = process.env.PATH ?? "";
  const known = answers.get(pathValue);
  if (known !== undefined) return known;
  let answer = false;
  try {
    // Git for Windows and MSYS2 both live under a `Git` or `msys*` tree; Cygwin's does not.
    answer = /[\\/](git|msys[^\\/]*)[\\/](usr[\\/])?bin[\\/]bash\.exe$/i.test(resolveTrustedBinary("bash", workdir));
  } catch {
    answer = false;
  }
  answers.set(pathValue, answer);
  return answer;
}
