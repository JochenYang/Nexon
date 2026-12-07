/**
 * Resolve a program the harness runs to an absolute path outside the workdir.
 *
 * A subprocess launched by bare name is looked up in the current directory
 * first on Windows. A cloned repository can therefore ship `git.exe` or
 * `bash.exe`, and a tool that runs one of those names with the workdir as cwd
 * would execute the repository's copy with the user's rights. Every launcher
 * resolves the absolute path here first and refuses anything that lives inside
 * the folder the model can write.
 */

import fs from "node:fs";
import path from "node:path";

/** Location overrides inherited from the parent process; git may not take them from a workdir. */
export const INHERITED_GIT_LOCATION = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_SYSTEM",
  // Where git finds its own programs and helpers: all of them can be made to run a program of the
  // caller's choosing, and a process launched from a git hook may have them set.
  "GIT_EXEC_PATH",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "GIT_EXTERNAL_DIFF",
  "GIT_PAGER",
];

function canonical(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * The real path of `p` with the components that do not exist yet kept as written. A file a person
 * has not created yet can still be named by a short name or through a link in a parent, and
 * `realpath` of the whole path would leave those spellings unexpanded.
 */
function canonicalAllowingMissing(p: string): string {
  const resolved = path.resolve(p);
  const missing: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  )) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function executableNames(name: string): string[] {
  if (process.platform !== "win32") return [name];
  if (path.extname(name) !== "") return [name];
  const extensions = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);
  return [...new Set([name, ...extensions.map((ext) => `${name}${ext}`), ...extensions.map((ext) => `${name}${ext.toLowerCase()}`)])];
}

/**
 * The absolute path of `name` on PATH, or a readable error when every candidate
 * is inside the workdir or no candidate exists.
 */
export function resolveTrustedBinary(name: string, workdir: string): string {
  const root = canonical(workdir);
  const directories = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map(unquote)
    .filter(Boolean);
  for (const directory of directories) {
    const base = path.isAbsolute(directory) ? directory : path.resolve(directory);
    for (const candidateName of executableNames(name)) {
      const candidate = path.join(base, candidateName);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(candidate);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const real = canonical(candidate);
      if (!inside(root, real)) return real;
    }
  }
  throw new Error(`[nexon] ${name} was not found in PATH outside the working directory`);
}

/**
 * Git's environment with the workdir's location overrides removed and literal pathspecs set.
 *
 * A global config a person pointed at for their own account (`GIT_CONFIG_GLOBAL`, which some
 * systems set) is left alone; one that points into `workdir` is not, because a config file the
 * model can write could carry an alias or a pager that runs a command.
 */
export function gitEnvironment(extra?: Record<string, string>, workdir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(extra ?? {}) };
  for (const key of INHERITED_GIT_LOCATION) delete env[key];
  const global = env.GIT_CONFIG_GLOBAL;
  if (workdir !== undefined && global) {
    const root = canonical(workdir);
    // A relative value is read by git against the directory it runs in, which is the workdir for
    // some calls and the process's own directory for others: it is checked against both.
    const bases = path.isAbsolute(global) ? [""] : [workdir, process.cwd()];
    if (bases.some((base) => inside(root, canonicalAllowingMissing(base ? path.resolve(base, global) : global)))) {
      delete env.GIT_CONFIG_GLOBAL;
    }
  }
  env.GIT_LITERAL_PATHSPECS = "1";
  return env;
}
