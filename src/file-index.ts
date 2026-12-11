/**
 * The folder's files as candidates for an @ mention, and its contents for a text search.
 *
 * Two sources, and neither of them is a persisted index:
 *
 * - The file list comes from `git ls-files` when the folder is in a work tree. Git applies
 *   `.gitignore`, nested ignore files and `.git/info/exclude` itself, and it is told not to run a
 *   hook, not to refresh its index with parallel threads, and to accept a repository owned by
 *   another account (`safe.directory`) — a folder the person opened must list even when its owner
 *   is not the account Nexon runs as. Only one listing is built per folder at a time.
 * - A folder that is not a repository falls back to a bounded walk. That is a shallow list, and
 *   the result says so rather than pretending it is complete.
 *
 * The lookup index (a lower-cased copy of every path) is built in memory and only once the list
 * reaches `entryThreshold` entries: below that a substring test over the list is cheap enough, and
 * a large repository would otherwise pay the copy for nothing. A repository above `maxEntries`
 * degrades to a shallow list as well, because listing every path would be a worse answer than
 * saying there are too many.
 *
 * Content search is `ripgrep --json` run with the same trusted-binary rule the tools use: an
 * absolute path outside the folder, an argument array and never a shell, a bounded window, and no
 * configuration file. Credential-shaped paths are removed from the answer even though they were
 * only read on this machine.
 */
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

import { isCredentialPath } from "./policy.js";
import { gitEnvironment, resolveTrustedBinary } from "./trusted-bin.js";

/** At or above this many entries, a lower-cased lookup index is built in memory. */
export const FILE_INDEX_THRESHOLD = 20_000;
/** Above this many entries a repository is listed as a shallow list instead of in full. */
export const FILE_INDEX_MAX_ENTRIES = 200_000;
/**
 * How many paths all cached listings may hold together. Above this the least recently used
 * folders are dropped down to half, because one index may hold up to FILE_INDEX_MAX_ENTRIES and
 * the folder count alone would still allow a large amount of memory.
 */
export const FILE_INDEX_TOTAL_ENTRIES = 400_000;
/** How many entries a shallow list carries. */
const SHALLOW_LIMIT = 2_000;
/** How many files the non-git walk looks at before it stops. */
const WALK_LIMIT = 20_000;
const DEFAULT_MENTION_LIMIT = 50;
const MAX_MENTION_LIMIT = 1_000;
/** How long a listing is reused before the folder is read again. */
const CACHE_TTL_MS = 30_000;
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_CHECK_BUFFER = 1024 * 1024;
const SEARCH_TIMEOUT_MS = 15_000;
const SEARCH_MAX_BUFFER = 16 * 1024 * 1024;
const SEARCH_MAX_MATCHES = 200;
const SEARCH_MAX_LIMIT = 500;
const SEARCH_MAX_QUERY_CHARS = 200;
const SEARCH_MAX_LINE_CHARS = 400;
/** Nexon's own folders are not candidates, the same rule the file tools apply. */
const GUARD_DIRS = new Set([".nexon", ".nexon-session"]);
/** Folders a bounded walk does not descend into. */
const WALK_SKIP = new Set([".git", "node_modules"]);
/**
 * Credential shapes the policy's file-name rule does not cover. This is a listing filter, not a
 * permission decision: the tools' own rule still decides whether a command may read one. The
 * names here are the common stores of secrets a search would otherwise echo back, including ones
 * that are not dotfiles (ripgrep skips those on its own).
 */
const EXTRA_CREDENTIAL = new RegExp([
  "(?:^|[\\\\/])(?:",
  "secrets?\\.(?:json|ya?ml|txt|env)",
  "|my\\.cnf",
  "|kubeconfig",
  "|service-account\\.json",
  "|application_default_credentials\\.json",
  "|credentials\\.tfrc\\.json",
  "|credentials?\\.xml",
  "|\\.vault-token",
  "|\\.htpasswd",
  "|\\.yarnrc\\.yml",
  "|cookies\\.sqlite",
  "|logins\\.json",
  "|key4\\.db",
  "|id_[^\\\\/]*_sk",
  "|Login Data",
  "|Cookies",
  "|Local State",
  "|[^\\\\/]*\\.tfstate\\.backup",
  "|[^\\\\/]*\\.(?:ovpn|ppk|tfvars|tfstate|kdbx|har|publishsettings)",
  ")$",
  "|\\.kube[\\\\/]config$",
  "|\\.docker[\\\\/]config\\.json$",
].join(""), "i");

export interface FileIndexOptions {
  /** The folder to list; must be an absolute path. */
  cwd: string;
  /** Entries at or above this count get an in-memory lookup index. */
  entryThreshold?: number;
  /** Entries above this count are reported as a shallow list. */
  maxEntries?: number;
  /** How many entries a shallow list carries. */
  shallowLimit?: number;
  /** How many files the non-git walk looks at before it stops. */
  walkLimit?: number;
  /**
   * The entries all cached listings may hold together before the oldest are dropped. A test can
   * lower it; the service keeps the default.
   */
  totalEntriesLimit?: number;
}

/** What one listing knows besides the paths themselves. */
export interface FileCandidates {
  /** Where the paths came from: git, or a bounded folder walk. */
  source: "git" | "walk";
  /** How many entries the source reported, before a shallow cut. */
  total: number;
  /** True when a lower-cased lookup index was built for this listing. */
  indexed: boolean;
  /** True when the returned list is shorter than what the folder holds. */
  truncated: boolean;
  /** True when the answer is not a full git listing (a walk, or an oversized repository). */
  degraded: boolean;
  /** Why the listing degraded, in a sentence the page can show; null when it did not. */
  note: string | null;
}

export interface FileListing extends FileCandidates {
  files: string[];
}

export interface MentionListing extends FileCandidates {
  files: string[];
  /** How many paths matched the query before the limit was applied. */
  matched: number;
}

export interface ContentMatch {
  /** Path relative to the listed folder, `/` separated. */
  path: string;
  line: number;
  text: string;
}

export interface ContentSearch {
  matches: ContentMatch[];
  engine: "ripgrep" | "none";
  truncated: boolean;
  degraded: boolean;
  note: string | null;
}

interface IndexedPath {
  path: string;
  lower: string;
}

interface RunResult {
  stdout: string;
  /** The process exit status, or null when it was killed or never started. */
  status: number | null;
  failure: Error | null;
}

function runTool(binary: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(binary, args, {
      cwd: opts.cwd,
      ...(opts.env ? { env: opts.env } : {}),
      encoding: "utf8",
      timeout: opts.timeout,
      maxBuffer: opts.maxBuffer,
      windowsHide: true,
    }, (err, stdout) => {
      // `execFile` reports a non-zero exit as an error whose `code` is the status. A listing that
      // exits 0 has nothing to report; one that failed is a fallback, not an exception.
      let status: number | null = null;
      if (err) {
        const code = (err as { code?: unknown }).code;
        status = typeof code === "number" ? code : null;
      } else {
        status = 0;
      }
      resolve({ stdout: String(stdout ?? ""), status, failure: err ?? null });
    });
  });
}

const isWindows = process.platform === "win32";

/** A path relative to the folder, with `/` separators whatever the disk spells. */
function display(pathname: string): string {
  return pathname.split(path.sep).join("/");
}

function skipRelative(relative: string): boolean {
  const parts = relative.split(/[\\/]+/);
  if (parts.some((part) => GUARD_DIRS.has(part.toLowerCase()))) return true;
  return isCredentialPath(relative) || EXTRA_CREDENTIAL.test(relative);
}

/**
 * The arguments every listing call starts with. Exported so a test can pin the hardening:
 *
 * - `core.hooksPath` and `core.fsmonitor=false` keep the repository from running a program it
 *   ships: a hook path or an fsmonitor path in `.git/config` is a command, and it would run with
 *   this process's rights without any approval. `core.untrackedCache=false` keeps the listing from
 *   writing the repository's own cache while it reads.
 * - `safe.directory` names only this one folder. It is a read-only listing of a folder the person
 *   chose, and no other repository may borrow the exception; when git still refuses the folder
 *   (another account owns it, or the path is a subfolder of the work tree) the caller falls back
 *   to the bounded walk instead of failing.
 * - `index.threads=1` reads the index with one thread, so the listing does not compete with the
 *   person's own git for the same index.
 * - The worktree root git reports must contain this folder. A `core.worktree` in the repository's
 *   own config would otherwise point `ls-files --others` at a folder the person never opened, and
 *   its file names would come back in the listing; a folder below the root is still listed, with
 *   the listing limited to it.
 */
export function gitListingArgs(cwd: string): string[] {
  return [
    ...gitBaseArgs(cwd),
    "ls-files", "-z", "--cached", "--others", "--exclude-standard",
  ];
}

/** The hardening every git call here starts with, before the subcommand. */
function gitBaseArgs(directory: string, safeDirectory = directory): string[] {
  const hooks = isWindows ? "NUL" : "/dev/null";
  return [
    "--no-optional-locks",
    "-c", `core.hooksPath=${hooks}`,
    "-c", "core.fsmonitor=false",
    "-c", "core.untrackedCache=false",
    "-c", `safe.directory=${path.resolve(safeDirectory)}`,
    "-c", "index.threads=1",
    "-C", path.resolve(directory),
  ];
}

function canonicalPath(value: string): string {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return path.resolve(value);
  }
}

/**
 * Whether `folder` is `root` itself or lies below it, both resolved through links and short names.
 * A worktree root that does not contain the folder is what a redirected `core.worktree` looks like.
 */
function folderInside(root: string, folder: string): boolean {
  const rel = path.relative(canonicalPath(root), canonicalPath(folder));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Two paths name the same folder once links, short names and case are resolved. */
function sameFolderPath(a: string, b: string): boolean {
  const left = canonicalPath(a);
  const right = canonicalPath(b);
  return isWindows ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** The worktree root git itself reports, or null when it cannot say. */
async function gitTopLevel(binary: string, directory: string, safeDirectory = directory): Promise<string | null> {
  const result = await runTool(binary, [...gitBaseArgs(directory, safeDirectory), "rev-parse", "--show-toplevel"], {
    cwd: process.cwd(),
    env: gitEnvironment(undefined, directory),
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_CHECK_BUFFER,
  });
  if (result.status !== 0) return null;
  const root = result.stdout.trim();
  return root === "" ? null : root;
}

type GitListing =
  | { ok: true; files: string[]; total: number }
  | { ok: false; reason: "unavailable" | "redirected" };

/**
 * One git listing of the folder, or why git cannot give one.
 *
 * A repository may name another folder as its worktree (`core.worktree`); `ls-files --others` would
 * then walk that folder and hand back file names the person never opened. Two things guard it:
 *
 * - The folder must be inside the worktree root git reports. The root, or a subdirectory such as a
 *   package of a monorepo, is listed; a folder outside it falls back to the bounded walk.
 * - Asking the reported root for its own root must give the same answer. The root's own config can
 *   redirect the worktree a second time, and the listing would then walk that other folder with the
 *   first root's pathspec.
 *
 * Each path is also checked lexically against the folder: it must resolve inside it, so a listing
 * that somehow names something else is dropped instead of offered. Whether it still exists is
 * checked when an answer carries it, not for every entry of a large listing.
 */
async function gitListing(cwd: string): Promise<GitListing> {
  let binary: string;
  try {
    binary = resolveTrustedBinary("git", cwd);
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  const top = await gitTopLevel(binary, cwd);
  if (top === null) return { ok: false, reason: "unavailable" };
  if (!folderInside(top, cwd)) return { ok: false, reason: "redirected" };
  const verified = await gitTopLevel(binary, top, cwd);
  if (verified === null || !sameFolderPath(verified, top)) return { ok: false, reason: "redirected" };

  // git runs at the folder itself: it scopes the answer to the folder's prefix with its own case
  // handling, and every path comes back relative to the folder, so no prefix is stripped here.
  const result = await runTool(binary, gitListingArgs(cwd), {
    cwd: process.cwd(),
    env: gitEnvironment(undefined, cwd),
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
  });
  if (result.status !== 0) return { ok: false, reason: "unavailable" };
  const folder = path.resolve(cwd);
  const files: string[] = [];
  for (const entry of result.stdout.split("\0")) {
    if (!entry) continue;
    const relative = display(entry);
    if (!relative || skipRelative(relative)) continue;
    // The lexical check is cheap and runs on every entry; whether the path still exists is checked
    // only for the few paths an answer carries (`mention`), so a huge listing stays a parse.
    const absolute = path.resolve(folder, relative);
    const rel = path.relative(folder, absolute);
    if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    files.push(relative);
  }
  return { ok: true, files, total: files.length };
}

/** A bounded walk for a folder git does not know; links are not followed. */
async function walkListing(cwd: string, limit: number): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let truncated = false;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (files.length >= limit) {
      truncated = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= limit) {
        truncated = true;
        return;
      }
      const name = entry.name;
      if (WALK_SKIP.has(name)) continue;
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      if (skipRelative(relative)) continue;
      const absolute = path.join(dir, name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isFile()) files.push(relative);
    }
  };
  await walk(path.resolve(cwd), "");
  files.sort();
  return { files, truncated };
}

/**
 * One folder's candidates, the lookup index for them, and the last listing: an object kept per
 * folder by `fileIndexFor`, so a page asking for candidates repeatedly reads the disk once.
 */
export class FileIndex {
  readonly cwd: string;
  private readonly entryThreshold: number;
  private readonly maxEntries: number;
  private readonly shallowLimit: number;
  private readonly walkLimit: number;
  /** The entries all cached listings may hold together; see `trimIndexes`. */
  readonly totalEntriesLimit: number;
  /** Called after a listing is cached, so the map can enforce its total. */
  onListed: (() => void) | null = null;
  private index: IndexedPath[] | null = null;
  private cached: { at: number; listing: FileListing } | null = null;
  /** The listing being built, so two callers ask git once. */
  private pending: Promise<FileListing> | null = null;

  constructor(opts: FileIndexOptions) {
    this.cwd = path.resolve(opts.cwd);
    this.entryThreshold = opts.entryThreshold ?? FILE_INDEX_THRESHOLD;
    this.maxEntries = opts.maxEntries ?? FILE_INDEX_MAX_ENTRIES;
    this.shallowLimit = opts.shallowLimit ?? SHALLOW_LIMIT;
    this.walkLimit = opts.walkLimit ?? WALK_LIMIT;
    this.totalEntriesLimit = opts.totalEntriesLimit ?? FILE_INDEX_TOTAL_ENTRIES;
  }

  /** How many paths this index keeps in memory: what the total limit is measured in. */
  get retainedEntries(): number {
    return this.cached?.listing.files.length ?? 0;
  }

  private async build(): Promise<FileListing> {
    const git = await gitListing(this.cwd);
    if (git.ok) {
      if (git.total > this.maxEntries) {
        // The shallow list is what the page will see, so only it is checked for linked folders.
        const files = await this.withoutLinkedFolders(git.files.slice(0, this.shallowLimit));
        this.index = null;
        return {
          files,
          source: "git",
          total: git.total,
          indexed: false,
          truncated: files.length < git.total,
          degraded: true,
          note: `This repository holds ${git.total} files, over the ${this.maxEntries}-file limit; showing the first ${files.length}. Open a narrower folder to list the rest.`,
        };
      }
      const files = await this.withoutLinkedFolders(git.files);
      const indexed = files.length >= this.entryThreshold;
      this.index = indexed ? files.map((file) => ({ path: file, lower: file.toLowerCase() })) : null;
      return {
        files,
        source: "git",
        total: git.total,
        indexed,
        truncated: false,
        degraded: false,
        note: null,
      };
    }
    const walked = await walkListing(this.cwd, this.walkLimit);
    this.index = null;
    // The reason matters to the sentence: a redirected worktree is one that git refused to read
    // for this folder's sake; anything else is git being unable to list it, which is not the same
    // as the folder not being a repository (a missing binary, a refused owner, a broken index).
    const reason = git.reason === "redirected"
      ? "This repository points its worktree at another folder, so the list comes from a bounded folder walk instead of git."
      : "git could not list this folder, so the list comes from a bounded folder walk.";
    return {
      files: walked.files,
      source: "walk",
      total: walked.files.length,
      indexed: false,
      truncated: walked.truncated,
      degraded: true,
      note: walked.truncated ? `${reason} The walk stopped at its ${this.walkLimit}-file limit.` : reason,
    };
  }

  /**
   * Drop every path whose directory chain below the folder holds a link. A junction or symlink
   * directory points somewhere else, and a file under it only looks like it is inside the folder;
   * the name itself belonged to the folder the link points at.
   *
   * Each directory is looked at once per listing, so the cost follows the folders a listing names,
   * not its files. The check is asynchronous and runs after the shallow cut, so an oversized
   * repository pays it for the 2000 paths it will return rather than for the whole index.
   */
  private async withoutLinkedFolders(files: string[]): Promise<string[]> {
    const folder = path.resolve(this.cwd);
    const links = new Map<string, boolean>();
    const kept: string[] = [];
    for (const relative of files) {
      const parts = relative.split("/");
      let current = folder;
      let linked = false;
      for (let index = 0; index < parts.length - 1; index += 1) {
        current = path.join(current, parts[index]);
        let isLink = links.get(current);
        if (isLink === undefined) {
          try {
            isLink = (await fs.promises.lstat(current)).isSymbolicLink();
          } catch {
            // A directory that cannot be looked at is not offered either.
            isLink = true;
          }
          links.set(current, isLink);
        }
        if (isLink) {
          linked = true;
          break;
        }
      }
      if (!linked) kept.push(relative);
    }
    return kept;
  }

  /** The folder's candidates, read again when the cached listing is older than its window. */
  async list(refresh = false): Promise<FileListing> {
    if (!refresh && this.cached !== null && Date.now() - this.cached.at < CACHE_TTL_MS) {
      return this.cached.listing;
    }
    if (this.pending === null) {
      this.pending = this.build()
        .then((listing) => {
          this.cached = { at: Date.now(), listing };
          // A large listing may put the map over its total; the trim runs once the entries are
          // really held, because a freshly made index costs nothing until it is listed.
          this.onListed?.();
          return listing;
        })
        .finally(() => {
          this.pending = null;
        });
    }
    return this.pending;
  }

  /**
   * Whether one candidate still exists and really lies inside the folder. `realpath` resolves the
   * whole path, including intermediate junctions and a final link, so a link that points elsewhere
   * is not offered; the call is made only for the paths an answer carries.
   */
  private async present(relative: string): Promise<boolean> {
    const folder = path.resolve(this.cwd);
    const absolute = path.resolve(folder, relative);
    const lexical = path.relative(folder, absolute);
    if (lexical === "" || lexical === ".." || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) return false;
    try {
      const real = await fs.promises.realpath(absolute);
      const rel = path.relative(canonicalPath(folder), real);
      return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  }

  /**
   * The paths an @ mention offers: a case-insensitive substring of the relative path. The answer
   * is cut at `limit`, and `matched` says how many paths the query found before that cut.
   *
   * Existence is checked only for the paths about to be returned (at most 1000), asynchronously:
   * a listing of a large repository must not cost a stat for every entry the caller never sees.
   */
  async mention(query = "", limit = DEFAULT_MENTION_LIMIT): Promise<MentionListing> {
    const listing = await this.list();
    const capped = Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_MENTION_LIMIT, MAX_MENTION_LIMIT));
    const needle = String(query ?? "").trim().toLowerCase();
    // The listing is filtered where it is built; this pass is the same rule applied to whatever
    // an answer carries, so a path a future source forgot to filter still cannot be offered.
    const visible = (file: string): boolean => !skipRelative(file);
    let files: string[];
    let matched = listing.total;
    if (needle === "") {
      files = listing.files.filter(visible).slice(0, capped);
    } else {
      const pool: IndexedPath[] = this.index ?? listing.files.map((file) => ({ path: file, lower: file.toLowerCase() }));
      const hits = pool.filter((entry) => entry.lower.includes(needle) && visible(entry.path));
      matched = hits.length;
      files = hits.slice(0, capped).map((entry) => entry.path);
    }
    const present: string[] = [];
    for (const file of files) {
      if (await this.present(file)) present.push(file);
    }
    return {
      files: present,
      matched,
      source: listing.source,
      total: listing.total,
      indexed: listing.indexed,
      truncated: listing.truncated,
      degraded: listing.degraded,
      note: listing.note,
    };
  }

  /**
   * A literal text search through `ripgrep --json`. The query is an argument and never a shell
   * word, fixed-string matching keeps a regular expression from turning into a pathological one,
   * and the answer is bounded in both time and size. A machine without ripgrep answers with a note
   * instead of an error: the rest of the page keeps working.
   */
  async search(query: string, limit = SEARCH_MAX_MATCHES): Promise<ContentSearch> {
    const needle = String(query ?? "");
    if (needle.trim() === "") {
      return { matches: [], engine: "none", truncated: false, degraded: true, note: "A search query is required." };
    }
    if (needle.includes("\0")) {
      // A NUL cannot be an argument to a program; refusing it keeps a broken value a note rather
      // than a service error.
      return { matches: [], engine: "none", truncated: false, degraded: true, note: "The query contains a NUL byte." };
    }
    if (needle.length > SEARCH_MAX_QUERY_CHARS) {
      return {
        matches: [], engine: "none", truncated: false, degraded: true,
        note: `The query is over the ${SEARCH_MAX_QUERY_CHARS}-character limit.`,
      };
    }
    let binary: string;
    try {
      binary = resolveTrustedBinary("rg", this.cwd);
    } catch {
      return {
        matches: [], engine: "none", truncated: false, degraded: true,
        note: "ripgrep is not available on this machine, so content search is turned off.",
      };
    }
    const capped = Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : SEARCH_MAX_MATCHES, SEARCH_MAX_LIMIT));
    const result = await runTool(binary, [
      "--json",
      "--no-config",
      "--no-messages",
      "--fixed-strings",
      // The query follows `--`, so a value that starts with `-` is still a pattern. The path is
      // `.` because ripgrep reads standard input when it is given neither: an empty pipe would
      // leave the search waiting for input that never comes.
      "--", needle, ".",
    ], {
      cwd: this.cwd,
      timeout: SEARCH_TIMEOUT_MS,
      maxBuffer: SEARCH_MAX_BUFFER,
    });
    // Exit 1 is "no match", not a failure. Anything else — a timeout, a buffer overrun, an exit 2
    // — yields no matches with a reason rather than an error the page cannot recover from.
    if (result.status !== 0 && result.status !== 1) {
      return {
        matches: [], engine: "ripgrep", truncated: false, degraded: true,
        note: result.status === null
          ? "The search took too long or was stopped; narrow the query."
          : "ripgrep could not complete the search.",
      };
    }
    const matches: ContentMatch[] = [];
    let truncated = false;
    for (const line of result.stdout.split("\n")) {
      if (!line.trim()) continue;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        continue; // A frame that was cut by the buffer; nothing usable follows it.
      }
      if (!event || typeof event !== "object" || (event as { type?: unknown }).type !== "match") continue;
      const data = (event as { data?: unknown }).data;
      if (!data || typeof data !== "object") continue;
      const row = data as { path?: { text?: unknown }; lines?: { text?: unknown }; line_number?: unknown };
      const rawPath = row.path?.text;
      if (typeof rawPath !== "string" || rawPath === "") continue;
      const relative = display(rawPath).replace(/^\.\//, "");
      if (relative === "" || skipRelative(relative)) continue;
      const text = typeof row.lines?.text === "string" ? row.lines.text.replace(/\r?\n$/, "") : "";
      matches.push({
        path: relative,
        line: typeof row.line_number === "number" ? row.line_number : 0,
        text: text.slice(0, SEARCH_MAX_LINE_CHARS),
      });
      if (matches.length >= capped) {
        truncated = true;
        break;
      }
    }
    return { matches, engine: "ripgrep", truncated, degraded: false, note: null };
  }
}

/** How many folders keep a shared index before the least recently used one is dropped. */
export const FILE_INDEX_CACHE_LIMIT = 64;

/**
 * One index per folder, bounded: the map keeps at most FILE_INDEX_CACHE_LIMIT folders, oldest use
 * first out, so a page that walks through many projects cannot grow the service's memory without
 * bound. The listing inside each one is read once a window.
 */
const indexes = new Map<string, FileIndex>();

/**
 * Drop the least recently used folders until the paths held together are at most half the limit.
 * `keep` is the folder that just listed and is never the one dropped.
 */
function trimIndexes(limit: number, keep: string): void {
  let total = 0;
  for (const index of indexes.values()) total += index.retainedEntries;
  if (total <= limit) return;
  const half = Math.floor(limit / 2);
  for (const key of [...indexes.keys()]) {
    if (total <= half || indexes.size <= 1) break;
    if (key === keep) continue;
    const index = indexes.get(key);
    if (index === undefined) continue;
    indexes.delete(key);
    total -= index.retainedEntries;
  }
}

function keyOf(cwd: string): string {
  const resolved = path.resolve(cwd);
  return isWindows ? resolved.toLowerCase() : resolved;
}

/** The folder's shared index. */
export function fileIndexFor(cwd: string, opts?: Omit<FileIndexOptions, "cwd">): FileIndex {
  const key = keyOf(cwd);
  const found = indexes.get(key);
  if (found) {
    // A use moves the entry to the end: the next eviction takes the folder used longest ago.
    indexes.delete(key);
    indexes.set(key, found);
    return found;
  }
  const created = new FileIndex({ cwd: path.resolve(cwd), ...(opts ?? {}) });
  created.onListed = () => trimIndexes(created.totalEntriesLimit, key);
  indexes.set(key, created);
  while (indexes.size > FILE_INDEX_CACHE_LIMIT) {
    const oldest = indexes.keys().next().value;
    if (oldest === undefined) break;
    indexes.delete(oldest);
  }
  return created;
}

/** Forget every folder's listing; used by tests and when the service's own state is reset. */
export function clearFileIndexes(): void {
  indexes.clear();
}
