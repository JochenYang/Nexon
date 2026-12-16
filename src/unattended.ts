import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { AgentHooks } from "./agent.js";
import { runHooks, type HookSpec } from "./hooks.js";
import { canonicalPath, isQuarantined, isScratch, isTrusted, isUnresolvableWorkdirPath, trustFolder } from "./session.js";
import { insideRoot } from "./boundary.js";
import { oneLine } from "./text.js";

/**
 * The guard an unattended run carries.
 *
 * A scheduled or one-off run has nobody at the screen to approve a command, so it runs under a
 * permission mode and cannot edit its own guard. Refusing a command whose text mentions `.nexon`
 * is not enough: `find . -name hooks.json -delete` or `git clean -fdx` never names the folder.
 * This module therefore records the project's `.nexon/` contents before the run starts and checks
 * them again before every hook invocation; any add, remove or content change stops the whole run.
 *
 * The pin is deliberately fail-closed: a tree containing a symbolic link (or a `.nexon` that is a
 * link) is refused, and so is anything that exceeds the size limits or cannot be read, because a
 * guard this module cannot inspect is a guard an attacker could have replaced.
 */

const MAX_ENTRIES = 2_000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

/**
 * The word in a command that names something inside Nexon's own home once its links are followed,
 * or null when none does.
 *
 * The permission policy reads the words of a command, not the folders they name, so a junction
 * inside the working folder that points at the home passes it — and an unattended run that can
 * write `trusted.json`, `settings.json` or `hooks.json` there has rewritten its own guard. A
 * working folder that is itself inside the home (a scratch workspace) keeps its own files: only
 * what lies in the home outside the folder counts.
 */
export function wordReachingHome(command: string, cwd: string, home: string): string | null {
  for (const word of command.split(/[\s;|&<>()"']+/)) {
    if (!word) continue;
    let target = word;
    const at = word.indexOf("=");
    if (at > 0) {
      target = word.slice(at + 1); // NAME=value, --flag=value
    } else {
      const attached = /^-[A-Za-z]+(.+)$/.exec(word);
      if (attached && /[\\/]/.test(attached[1])) target = attached[1]; // -ofile/path
    }
    // A word this cannot resolve is the policy's own business: it refuses `~`, `$` and backticks.
    if (!target || /[$`~]/.test(target)) continue;
    const glob = target.search(/[*?[]/);
    if (glob >= 0) target = target.slice(0, glob); // the folder a glob walks
    target = target.replace(/[\\/]+$/, "");
    if (!target) continue;
    const resolved = path.resolve(cwd, target);
    if (insideRoot(home, resolved) && !insideRoot(cwd, resolved)) return word;
  }
  return null;
}

export interface NexonDirEntry {
  type: "file" | "dir";
  size: number;
  /** Diagnostics only: a benign `touch` must not look like tampering. */
  mtimeMs: number;
  /** SHA-256 of a file's bytes; empty for a directory. */
  sha256: string;
}

export interface NexonDirPin {
  /** Absolute path of the project's `.nexon` folder. */
  root: string;
  /** True when the folder did not exist when the run started. */
  absent: boolean;
  /**
   * Contents keyed by relative path with `/` separators. Windows compares paths
   * case-insensitively, the same rule `isScratch` and `isTrusted` use.
   */
  entries: Record<string, NexonDirEntry>;
}

interface Scan {
  absent: boolean;
  entries: Record<string, NexonDirEntry>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Windows compares paths case-insensitively; folding elsewhere would merge distinct folders. */
function fold(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function relativeKey(root: string, full: string): string {
  // Keep the name as stored: folding it here would merge `A.json` and `a.json` into one entry, so
  // the pin would silently cover only one of them. A case-only rename then reads as a change.
  return path.relative(root, full).split(path.sep).join("/");
}

/** `O_NOFOLLOW` is POSIX-only; on Windows the inode/size check below stands in for it. */
const O_NOFOLLOW = (fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

/**
 * Read one pinned file through a descriptor that cannot be swapped for a link or a device between
 * the `lstat` and the read: `O_NOFOLLOW` refuses a link on POSIX, `fstat` confirms the descriptor is
 * the same regular file `lstat` saw, and the read is bounded by that size. A plain `readFileSync`
 * by path could follow a last-moment `/dev/zero` and exhaust memory.
 */
function readPinnedFile(
  full: string,
  rel: string,
  expected: fs.Stats,
): { bytes: Buffer; size: number } {
  let fd: number;
  try {
    fd = fs.openSync(full, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error(`the project's .nexon/ contains a symbolic link at "${rel}"; refusing to run`);
    }
    throw new Error(`cannot read "${rel}" in the project's .nexon/: ${errorMessage(err)}`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`the project's .nexon/ contains an unsupported entry at "${rel}"; refusing to run`);
    }
    const sameFile = stat.ino === 0 || expected.ino === 0
      || (stat.dev === expected.dev && stat.ino === expected.ino);
    if (!sameFile || stat.size !== expected.size) {
      throw new Error(`"${rel}" in the project's .nexon/ changed while it was being read; refusing to run`);
    }
    if (stat.size > MAX_FILE_BYTES) {
      throw new Error(`"${rel}" in the project's .nexon/ is larger than ${MAX_FILE_BYTES} bytes; refusing to run`);
    }
    const size = stat.size;
    // One byte of headroom detects a file that grew after `fstat`; a shrink is caught by the offset.
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset <= size) {
      const read = fs.readSync(fd, buffer, offset, size + 1 - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== size) {
      throw new Error(`"${rel}" in the project's .nexon/ changed while it was being read; refusing to run`);
    }
    return { bytes: buffer.subarray(0, size), size };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Walk the tree with `lstat` only: a link is never followed, so its target (which lives outside the
 * pinned tree) cannot change under the pin. Every failure is an error, never a silently empty tree.
 */
function scanNexonDir(root: string): Scan {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { absent: true, entries: {} };
    throw new Error(`cannot inspect the project's .nexon/: ${errorMessage(err)}`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error("the project's .nexon/ is a symbolic link; refusing to run");
  }
  if (!rootStat.isDirectory()) {
    throw new Error("the project's .nexon/ is not a directory; refusing to run");
  }

  const entries: Record<string, NexonDirEntry> = {};
  const foldedKeys = new Set<string>();
  let totalBytes = 0;
  let count = 0;

  const walk = (dir: string, prefix: string): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      throw new Error(`cannot list "${prefix || "."}" in the project's .nexon/: ${errorMessage(err)}`);
    }
    names.sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      count += 1;
      if (count > MAX_ENTRIES) {
        throw new Error(`the project's .nexon/ has more than ${MAX_ENTRIES} entries; refusing to run`);
      }
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch (err) {
        throw new Error(`cannot inspect "${rel}" in the project's .nexon/: ${errorMessage(err)}`);
      }
      if (stat.isSymbolicLink()) {
        throw new Error(`the project's .nexon/ contains a symbolic link at "${rel}"; refusing to run`);
      }
      const key = relativeKey(root, full);
      const folded = fold(key);
      if (foldedKeys.has(folded)) {
        throw new Error(
          `the project's .nexon/ contains two entries that differ only in case ("${key}"); refusing to run`,
        );
      }
      foldedKeys.add(folded);
      if (stat.isDirectory()) {
        entries[key] = { type: "dir", size: 0, mtimeMs: stat.mtimeMs, sha256: "" };
        walk(full, rel);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(`the project's .nexon/ contains an unsupported entry at "${rel}"; refusing to run`);
      }
      if (stat.size > MAX_FILE_BYTES) {
        throw new Error(`"${rel}" in the project's .nexon/ is larger than ${MAX_FILE_BYTES} bytes; refusing to run`);
      }
      totalBytes += stat.size;
      if (totalBytes > MAX_TOTAL_BYTES) {
        throw new Error(`the project's .nexon/ is larger than ${MAX_TOTAL_BYTES} bytes; refusing to run`);
      }
      // `readPinnedFile` re-checks that the size did not change, so the bytes are counted once here.
      const read = readPinnedFile(full, rel, stat);
      entries[key] = {
        type: "file",
        size: read.size,
        mtimeMs: stat.mtimeMs,
        sha256: crypto.createHash("sha256").update(read.bytes).digest("hex"),
      };
    }
  };

  walk(root, "");
  return { absent: false, entries };
}

/** Record the project's `.nexon/` before an unattended run. Throws when the tree cannot be pinned. */
export function pinNexonDir(cwd: string): NexonDirPin {
  const root = path.join(path.resolve(cwd), ".nexon");
  const scan = scanNexonDir(root);
  return { root, absent: scan.absent, entries: scan.entries };
}

/** Re-check a pin. Equality is type + size + sha256; mtime is diagnostics only. */
export function verifyNexonDir(
  cwd: string,
  pin: NexonDirPin,
): { ok: true } | { ok: false; reason: string } {
  const root = path.join(path.resolve(cwd), ".nexon");
  // A pin taken for another folder proves nothing about this one, even if the caller mixed the two up.
  if (fold(root) !== fold(pin.root)) {
    return { ok: false, reason: `the pin belongs to "${pin.root}", not "${root}"` };
  }
  let current: Scan;
  try {
    current = scanNexonDir(root);
  } catch (err) {
    return { ok: false, reason: errorMessage(err) };
  }
  if (pin.absent) {
    return current.absent
      ? { ok: true }
      : { ok: false, reason: "the project's .nexon/ folder appeared during the run" };
  }
  if (current.absent) {
    return { ok: false, reason: "the project's .nexon/ folder disappeared during the run" };
  }
  const keys = new Set([...Object.keys(pin.entries), ...Object.keys(current.entries)]);
  for (const key of [...keys].sort()) {
    const before = pin.entries[key];
    const after = current.entries[key];
    const label = `.nexon/${key}`;
    if (!before) return { ok: false, reason: `added "${label}"` };
    if (!after) return { ok: false, reason: `removed "${label}"` };
    if (before.type !== after.type || before.size !== after.size || before.sha256 !== after.sha256) {
      return { ok: false, reason: `changed "${label}"` };
    }
  }
  return { ok: true };
}

function pathContains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Whether the path as typed puts `child` inside `parent`, ignoring links. */
function literalContains(parent: string, child: string): boolean {
  return pathContains(path.resolve(parent), path.resolve(child));
}

/**
 * Whether the working directory contains NEXON_HOME. The string comparison runs too: a junction
 * inside the working directory can resolve to the home folder while the configured home path still
 * sits under the working directory, and resolving alone would miss that.
 */
export function workdirContainsHome(home: string, cwd: string): boolean {
  if (literalContains(cwd, home)) return true;
  let h: string;
  let c: string;
  try {
    h = canonicalPath(home);
    c = canonicalPath(cwd);
  } catch {
    // A folder whose links cannot be resolved cannot be proven separate.
    return true;
  }
  return pathContains(c, h);
}

/**
 * Whether one of the two folders contains the other. A run whose workdir overlaps NEXON_HOME lets
 * the model rewrite `trusted.json`, `quarantine.json`, `settings.json` and `hooks.json` directly,
 * so the gate it is supposed to obey.
 */
export function homeInsideWorkdir(home: string, cwd: string): boolean {
  // Compare both the paths as typed and their resolved identities: a junction inside the workdir
  // can point at the home folder without either resolved path containing the other.
  if (literalContains(home, cwd) || literalContains(cwd, home)) return true;
  let h: string;
  let c: string;
  try {
    h = canonicalPath(home);
    c = canonicalPath(cwd);
  } catch {
    // A folder whose links cannot be resolved cannot be proven separate.
    return true;
  }
  return pathContains(h, c) || pathContains(c, h);
}

/**
 * The overlap rule every entry point shares: the service's create route, the CLI and an open
 * session. A scratch workspace sits inside NEXON_HOME by construction, so only the reverse
 * direction can make it overlap; every other folder is checked in both directions.
 *
 * A path the service refuses to resolve counts as overlapping: it cannot be proven separate, and
 * resolving it (a UNC name, a volume-GUID path) can block the process. The long-path spelling of an
 * ordinary local drive resolves promptly and is compared like any other path.
 */
export function workdirOverlapsHome(home: string, cwd: string): boolean {
  if (isUnresolvableWorkdirPath(cwd) || isUnresolvableWorkdirPath(home)) return true;
  return isScratch(cwd, home) ? workdirContainsHome(home, cwd) : homeInsideWorkdir(home, cwd);
}

/** The reason shown to a person when a folder overlaps NEXON_HOME, truncated like any echoed path. */
export function overlapMessage(home: string, cwd: string): string {
  const short = (value: string): string => {
    const line = oneLine(value);
    return line.length > 200 ? `${line.slice(0, 197)}...` : line;
  };
  return `The folder "${short(cwd)}" overlaps NEXON_HOME ("${short(home)}"), so a model working there `
    + `could rewrite the trust and settings files. Nexon cannot trust or run in this folder: move it `
    + `outside NEXON_HOME, or set NEXON_HOME to a folder outside it.`;
}

export interface UnattendedHooksOptions {  cwd: string;
  home: string;
  /** Frozen when the run started, so a rewritten hooks.json cannot change the guard mid-run. */
  specs: HookSpec[];
  pin: NexonDirPin;
  /** Called once, with a readable reason, the first time the pin fails. */
  onTamper: (reason: string) => void;
}

/**
 * The hooks an unattended run uses: every invocation first verifies the project's `.nexon/`, even
 * when no hook matches. A failed pin blocks a tool call (and skips the hooks) rather than running a
 * guard that may have been replaced.
 */
export function unattendedHooks(opts: UnattendedHooksOptions): AgentHooks {
  const specs = [...opts.specs];
  let tampered: string | null = null;

  const guard = (): { ok: true } | { ok: false; reason: string } => {
    if (tampered !== null) return { ok: false, reason: tampered };
    const verdict = verifyNexonDir(opts.cwd, opts.pin);
    if (verdict.ok) return verdict;
    tampered = verdict.reason;
    opts.onTamper(verdict.reason);
    return verdict;
  };

  return {
    preTool: async (command, tool) => {
      const check = guard();
      if (!check.ok) {
        return { blocked: true, reason: `the project's .nexon/ changed during this run: ${check.reason}` };
      }
      const results = await runHooks("PreToolUse", { tool, input: { command } }, {
        cwd: opts.cwd,
        home: opts.home,
        matcher: tool,
        trusted: true,
        specs,
      });
      const blocked = results.find((row) => row.blocked);
      return { blocked: Boolean(blocked), ...(blocked?.reason ? { reason: blocked.reason } : {}) };
    },
    postTool: async (command, tool, output, ok) => {
      // A failed pin has already stopped the run; the scheduler/CLI gate refuses whatever follows.
      if (!guard().ok) return;
      await runHooks("PostToolUse", { tool, input: { command }, output, ok }, {
        cwd: opts.cwd,
        home: opts.home,
        matcher: tool,
        trusted: true,
        specs,
      });
    },
    preCompact: async (reason) => {
      if (!guard().ok) return;
      await runHooks("PreCompact", { reason }, { cwd: opts.cwd, home: opts.home, trusted: true, specs });
    },
    subagentStop: async (info) => {
      if (!guard().ok) return;
      await runHooks("SubagentStop", info, { cwd: opts.cwd, home: opts.home, trusted: true, specs });
    },
  };
}

export interface UnattendedTrustOptions {
  cwd: string;
  home: string;
  /** The CLI's `--trust`: trust the folder without asking. */
  trust: boolean;
  /** Asked at most once, and only when the caller has a TTY. A `y`/`yes` answer trusts the folder. */
  confirm?: () => Promise<string>;
  /**
   * Runs before a new trust decision is persisted. The CLI pins the project's `.nexon/` here, so a
   * folder whose guard cannot be inspected is never left permanently trusted.
   */
  beforeTrust?: () => void;
}

export type UnattendedTrustResult =
  | { ok: true; trusted: boolean }
  | { ok: false; message: string };

function untrustedMessage(cwd: string): string {
  return `The folder "${path.resolve(cwd)}" is not trusted, so an unattended run will not read its `
    + `configuration or run commands there. Trust it with: nexon --trust "your task" — or trust `
    + `the folder in the desktop app (or the interactive terminal) and try again.`;
}

function quarantinedMessage(cwd: string): string {
  return `The folder "${path.resolve(cwd)}" is quarantined: the project's .nexon/ changed during an `
    + `earlier unattended run, so it will not be used as a baseline again. Review the folder, then `
    + `trust it again with: nexon --trust "your task" — or in the desktop app (or the interactive `
    + `terminal).`;
}

/**
 * The gate a one-off CLI run passes before it constructs an agent. Scratch folders need no trust
 * because there is nothing of the person's in them; any other folder is trusted by `--trust`, by an
 * interactive `y`/`yes`, or by a previous trust decision in `trusted.json`. A folder quarantined by
 * an earlier tamper is refused until one of those trust decisions is made again.
 */
export async function resolveUnattendedTrust(
  opts: UnattendedTrustOptions,
): Promise<UnattendedTrustResult> {
  const quarantined = isQuarantined(opts.cwd, opts.home);
  if (!quarantined && isScratch(opts.cwd, opts.home)) return { ok: true, trusted: false };
  if (!quarantined && isTrusted(opts.cwd, opts.home)) return { ok: true, trusted: true };

  /** Persist a trust decision; a failed pin must not leave the folder trusted. */
  const record = (): { ok: false; message: string } | null => {
    try {
      opts.beforeTrust?.();
      trustFolder(opts.cwd, opts.home);
      return null;
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
  };

  if (opts.trust) {
    const failure = record();
    return failure ?? { ok: true, trusted: true };
  }
  if (opts.confirm) {
    let answer = "";
    try {
      answer = await opts.confirm();
    } catch {
      // A prompt that cannot be read (EOF, closed stdin) is a refusal, not an approval.
      answer = "";
    }
    const normalized = String(answer ?? "").trim().toLowerCase();
    if (normalized === "y" || normalized === "yes") {
      const failure = record();
      return failure ?? { ok: true, trusted: true };
    }
  }
  return { ok: false, message: quarantined ? quarantinedMessage(opts.cwd) : untrustedMessage(opts.cwd) };
}
