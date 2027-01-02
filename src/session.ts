import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { oneLine } from "./text.js";
import { isSurfaceEvent } from "./harness-contracts.js";
import type { SubagentOverride, SubagentSetting } from "./subagents.js";
import type { PermissionRule } from "./permission-rules.js";
import type { TeamLink } from "./team.js";
import type { ChatMessage, ToolCall } from "./types.js";
import type { TodoItem } from "./tools/steps.js";
import { SETTING_KEYS, SETTINGS_SCHEMA, isProjectSettingKey, validateSettingValue } from "./settings-schema.js";
import { resolveNexonHome } from "./profile.js";
import { withFileLock } from "./file-lock.js";
import {
  readVersionedJson, writeVersionedJson, type StorageReadResult, type StorageSchema,
} from "./storage-format.js";

/**
 * Where Nexon keeps sessions and settings: `NEXON_HOME`, normally `~/.nexon`, or the isolated
 * folder of the active `NEXON_PROFILE` (`<base>/profiles/<name>`). An invalid profile throws:
 * callers must never fall back to the default state folder.
 */
export function nexonHome(): string {
  return resolveNexonHome();
}

export interface ForkBoundary {
  /** The parent session this branch was cut from. */
  source: string;
  /** 1-based user message ordinal the branch stops before; null for the whole inherited prefix. */
  before_user_message: number | null;
  /** Complete journal lines inherited from the parent, excluding its later live work. */
  journal_lines: number;
  /** Exact byte length of the inherited journal prefix. */
  journal_bytes: number;
  /** SHA-256 of the inherited journal prefix, so the boundary can be verified later. */
  journal_sha256: string;
  /** Chat messages inherited by the branch. */
  messages: number;
  /** When the stable parent prefix was captured (milliseconds since the epoch). */
  captured_at: number;
}

export interface SessionRecord {
  id: string;
  title: string;
  /** True once the person named the session themselves; automatic naming never overwrites it. */
  titleLocked?: boolean;
  /** True once the model has named the session; a later turn does not ask it again. */
  titleNamed?: boolean;
  /** Naming calls made so far, so a failed one is retried on a later turn but not forever. */
  titleAttempts?: number;
  cwd: string;
  /** The project this session is listed under, or null for "No project". */
  project: string | null;
  /**
   * `assistant` marks the one long-lived session that belongs to no project. `side` marks a hidden
   * branch opened beside a running conversation; it is filtered out of every surface the service
   * lists. A record without it is an ordinary conversation.
   */
  kind?: "assistant" | "side";
  /** The conversation a `side` branch was opened beside. */
  side_of?: string;
  /** The coordinator task this conversation runs, when the assistant dispatched it. */
  task_id?: string;
  /**
   * The exact inherited prefix of a conversation this session was branched from: where the
   * branch was cut, how much journal and how many messages it inherited, and a digest of that
   * prefix. Anything the parent records after this boundary is its live work, never this
   * conversation's history.
   */
  fork_boundary?: ForkBoundary;
  /**
   * What the injected state of this conversation already carried (the memory entries and the team
   * block the model read). Null means the next turn sends everything. Cleared whenever the history
   * it was delivered into is rewritten.
   */
  injection_baseline?: { memory: string[]; team: string | null } | null;
  /** Milliseconds since the epoch. */
  created: number;
  updated: number;
  /** How many messages the person sent. */
  asked: number;
  /** Model calls so far. */
  turns: number;
  pinned: boolean;
  archived: boolean;
  model?: string;
  /**
   * The provider profile this conversation was switched to. Absent means it follows the saved
   * settings, so a conversation opened before this field existed keeps its old behaviour.
   */
  provider_id?: string;
  /** plan | confirm | autonomous | full */
  mode?: string;
  /** A mode asked for while the folder was untrusted; applied once the person trusts it. */
  requested_mode?: string;
  /**
   * A step list the person changed from the page (marked complete or dismissed). Absent follows
   * the model's `update_steps` plan; a stored empty list hides it until the model updates again.
   */
  todos?: TodoItem[];
  /**
   * The effort this conversation last used when it is carried into a fork. A session's own pick
   * lives in memory; this field records it only where a new session must start with the same one.
   */
  reasoning_effort?: string;
  /** Historical field: nothing reads it any more, authorization reads `trusted.json`. */
  trusted?: boolean;
  /**
   * The global SSH connection this conversation's bash runs through, by id (see
   * `ssh-connections.ts`). Absent means this computer; a connection that no longer exists is
   * read as this computer too, never as a dangling host.
   */
  ssh_connection_id?: string;
  /** Folder override on the default SSH connection; absent uses the connection's own folder. */
  ssh_cwd?: string;
  /** Additional SSH connections bound to this session besides the default. */
  ssh_extra_connections?: Array<{ connection_id: string; cwd?: string }>;
  /** Extra writable directories this session may use besides its cwd (absolute paths). */
  extra_dirs?: string[];
  /** True for a session started in a managed git worktree; its cwd is that worktree. */
  worktree?: boolean;
  /** The branch the managed worktree was created on, when one was. */
  worktree_branch?: string;
  /** The remote pull request this worktree was checked out for, as `<platform>:<repo>#<number>`. */
  worktree_pr?: string;
  /**
   * The minimal team link: which team this session belongs to and its role in it. Runtime queue
   * and status live in `teams.json`; this field is what the sidebar, prompt and restart look at.
   */
  team?: TeamLink;
  /**
   * Tool names loaded through `tool_search` in this conversation. Kept in the session record so a
   * restart or fork offers them again without asking the model to load them twice.
   */
  loaded_tools?: string[];
  /**
   * The frozen skill catalog window state (`skill-catalog-window.ts`). Persisted so a restart
   * keeps the same catalog bytes and deviation/reminder state.
   */
  skill_catalog_window?: unknown;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** Single folder name under `<home>/trash` — never a path, never `..`, never a hidden dotfile. */
const TRASH_ENTRY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

function validTrashEntryName(name: string): boolean {
  return typeof name === "string" && TRASH_ENTRY.test(name) && !name.includes("..") && path.basename(name) === name;
}

/** Sum regular file bytes inside a folder without ever following symbolic links or junctions. */
function directoryBytesNoLinks(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) total += directoryBytesNoLinks(full);
      else if (st.isFile()) total += st.size;
    } catch {
      // Entry vanished while measuring; skip.
    }
  }
  return total;
}

/** Windows compares paths case-insensitively; folding elsewhere would merge distinct folders. */
function fold(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/**
 * Windows long-path prefixes name the same folder as the plain path; strip them before comparing.
 * A volume-GUID path (`\\?\Volume{...}\...`) is left alone: stripping its prefix would leave a
 * relative name, and it would no longer be absolute.
 */
function stripWinPrefix(value: string): string {
  if (process.platform !== "win32") return value;
  if (value.startsWith("\\\\?\\UNC\\")) return "\\\\" + value.slice(8);
  if (value.startsWith("\\\\?\\") && /^[A-Za-z]:[\\/]/.test(value.slice(4))) return value.slice(4);
  return value;
}

/**
 * Why a path may not be used as a working directory, or null when it may. This check runs before
 * any file system call: resolving a UNC name, a `\\.\` device name or a volume-GUID path through
 * `realpathSync.native` can block the whole process for minutes, so such a path must be refused
 * while it is still only a string. A last part ending in a dot or a space is refused too, because
 * Windows silently trims it, which would let two spellings name the same folder.
 */
export function unsafeWorkdirReason(value: string): string | null {
  if (process.platform !== "win32") return null;
  // UNC (`\\server\share`), `\\?\`, `\\.\` and `\\?\Volume{...}` all begin with two separators.
  if (/^[\\/]{2}/.test(value)) return "a network, device or volume path";
  const last = path.win32.basename(value);
  if (last.endsWith(".") || last.endsWith(" ")) return "a last part ending with a dot or a space";
  return null;
}

/**
 * Whether resolving this path with the OS can block: a remote UNC share, a device path, or a
 * volume-GUID path. The long-path form of an ordinary local drive (`\\?\C:\...`) is excluded: it
 * names the same folder as `C:\...` and resolves promptly, which is why existing trust records
 * stored under that spelling must keep matching.
 */
export function isUnresolvableWorkdirPath(value: string): boolean {
  if (process.platform !== "win32") return false;
  if (/^[\\/]{2}\.[\\/]/.test(value)) return true;
  if (/^[\\/]{2}\?[\\/]/.test(value)) {
    if (/^UNC[\\/]/i.test(value.slice(4))) return true;
    return !/^[A-Za-z]:[\\/]/.test(value.slice(4));
  }
  return /^[\\/]{2}/.test(value);
}

/** The path shown back in a refusal is bounded: a request cannot fill the error with a huge string. */
function echoPath(value: unknown): string {
  let raw: string;
  if (typeof value === "string") raw = value;
  else {
    try {
      raw = JSON.stringify(value) ?? String(value);
    } catch {
      raw = String(value);
    }
  }
  const line = oneLine(raw);
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

export type WorkdirPathCheck = { ok: true; cwd: string } | { ok: false; error: string };

/**
 * Validate a working directory named by an outside caller (the page, the CLI, a schedule) without
 * touching the file system. A present value must be a non-empty absolute path; on Windows it must
 * not be a path the OS resolves in a way that blocks. The accepted value is returned resolved, so
 * the record keeps an absolute path instead of whatever spelling the caller sent.
 */
export function checkWorkdirPath(value: unknown): WorkdirPathCheck {
  if (typeof value !== "string") {
    return { ok: false, error: "The working directory must be a path string." };
  }
  if (value.trim() === "") {
    return { ok: false, error: "The working directory must not be empty." };
  }
  if (!path.isAbsolute(value)) {
    return { ok: false, error: `The working directory "${echoPath(value)}" must be an absolute path.` };
  }
  const unsafe = unsafeWorkdirReason(value);
  if (unsafe !== null) {
    return { ok: false, error: `The working directory "${echoPath(value)}" is ${unsafe}, which Nexon does not accept.` };
  }
  return { ok: true, cwd: path.resolve(value) };
}

/**
 * Resolve a path to what it really names, following junctions and symbolic links. A folder that was
 * trusted and is later replaced by a link to somewhere else must stop being trusted, so trust is
 * stored and compared by this value rather than by the path string the person typed.
 *
 * `realpathSync.native` is used because it asks the OS for the final long name: on Windows that
 * expands an 8.3 short name (`PROGRA~1`) and a `\\?\` prefix to the same identity as the path the
 * person typed. A path that does not exist yet is resolved through its nearest existing ancestor,
 * so a folder can be trusted before it is created (the first session in a new project). Every other
 * failure is propagated: a path this function cannot resolve is never treated as trusted.
 *
 * The prefix is stripped only from the result: `\\?\Volume{...}` has to be resolved while it is
 * still absolute, because stripping it first would turn it into a relative name.
 */
export function canonicalPath(value: string): string {
  const absolute = path.resolve(value);
  let current = absolute;
  const tail: string[] = [];
  while (true) {
    try {
      const real = fs.realpathSync.native
        ? fs.realpathSync.native(current)
        : fs.realpathSync(current);
      return stripWinPrefix(path.join(real, ...tail));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = path.dirname(current);
      if (parent === current) return stripWinPrefix(absolute);
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * A fingerprint of what a folder (or a named set of files) currently contains. Approvals are
 * remembered against one, so a grant stops covering a changed target; the person is asked again.
 *
 * Boundaries of what counts as a substantive change:
 *  - A workspace-level fingerprint is metadata only: relative name, size and mtime. It must stay
 *    cheap, because it is taken on the approval path of a whole folder. A same-size rewrite is seen
 *    through its mtime; a timestamp-only touch can therefore invalidate a folder-level grant, which
 *    errs on the side of asking again.
 *  - A paths-level fingerprint hashes the contents of small files (up to
 *    `FINGERPRINT_HASH_MAX_BYTES`), so a same-size rewrite is a change and a mere touch is not.
 *    Larger files are recorded by size and mtime in both scopes.
 *  - The walk follows only ordinary files and folders, not the targets of symbolic links: a link is
 *    recorded by its own name and target text, so swapping what it points at is a change.
 *  - `.git` and `node_modules` are always left out: they churn on their own and are not what a
 *    permission was about. Callers exclude their own session/log folders the same way.
 *  - At most `budget` entries (default `FINGERPRINT_BUDGET`) are visited, and at most
 *    `FINGERPRINT_HASH_BYTES_BUDGET` bytes are read for hashing. When either cap is reached the walk
 *    could no longer see its whole target, so the result is `null`: a caller must not treat an
 *    incomplete fingerprint as a valid one. `null` means "cannot prove unchanged", not "no content".
 *  - Reading a file changes nothing, so a read never invalidates a grant.
 */
const FINGERPRINT_BUDGET = 10_000;
const FINGERPRINT_HASH_MAX_BYTES = 256 * 1024;
const FINGERPRINT_HASH_BYTES_BUDGET = 8 * 1024 * 1024;

/** Folder names the fingerprint never descends into. */
const FINGERPRINT_SKIP_DIRS = new Set([".git", "node_modules"]);

/** What a fingerprint covers: the whole folder, or only the paths an operation names. */
export type FingerprintScope = { kind: "workspace" } | { kind: "paths"; paths: string[] };

export interface FingerprintOptions {
  /** Absolute paths (files or folders) whose contents are left out; their descendants are too. */
  exclude?: string[];
  /** Most entries visited before the walk stops. */
  budget?: number;
}

function isExcludedPath(absolute: string, excluded: Set<string>): boolean {
  const folded = fold(path.resolve(absolute));
  for (const entry of excluded) {
    if (folded === entry || folded.startsWith(entry + path.sep)) return true;
  }
  return false;
}

/**
 * SHA-256 over a sorted list of `<relative path>|kind|<details>` rows, or `null` when the walk hit
 * a cap and cannot vouch for the whole target. The details carry the size and content hash of a
 * small file in a paths scope, the size and mtime otherwise, the text of a link, or the fact that
 * a named path is missing. Sorting makes the result independent of walk order.
 */
export function contentFingerprint(
  cwd: string,
  scope: FingerprintScope = { kind: "workspace" },
  opts: FingerprintOptions = {},
): string | null {
  const root = path.resolve(cwd);
  const excluded = new Set((opts.exclude ?? []).map((entry) => fold(path.resolve(root, entry))));
  const budget = opts.budget !== undefined && Number.isFinite(opts.budget) && opts.budget > 0
    ? Math.floor(opts.budget)
    : FINGERPRINT_BUDGET;
  // Only a narrow rule (a file the operation names) justifies reading contents. A whole-folder
  // fingerprint runs on the approval path of every request and stays metadata-only.
  const hashContents = scope.kind === "paths";
  const parts: string[] = [];
  const stack: Array<{ absolute: string; rel: string }> = [];
  if (scope.kind === "workspace") {
    stack.push({ absolute: root, rel: "." });
  } else {
    for (const target of scope.paths) {
      const absolute = path.resolve(root, target);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      stack.push({ absolute, rel: relative || "." });
    }
  }

  let visited = 0;
  let hashedBytes = 0;
  let incomplete = false;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (isExcludedPath(current.absolute, excluded)) {
      parts.push(`${current.rel}|excluded`);
      continue;
    }
    if (visited >= budget) {
      incomplete = true;
      break;
    }
    visited += 1;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current.absolute);
    } catch {
      parts.push(`${current.rel}|missing`);
      continue;
    }
    if (stat.isSymbolicLink()) {
      let link = "?";
      try {
        link = fs.readlinkSync(current.absolute);
      } catch {
        // The link text cannot be read; the entry is still distinct from a missing path.
      }
      parts.push(`${current.rel}|link|${link}`);
      continue;
    }
    if (stat.isDirectory()) {
      parts.push(`${current.rel}|dir|${stat.mtimeMs}`);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current.absolute, { withFileTypes: true });
      } catch {
        parts.push(`${current.rel}|unreadable`);
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (FINGERPRINT_SKIP_DIRS.has(entry.name)) continue;
        const absolute = path.join(current.absolute, entry.name);
        const rel = current.rel === "." ? entry.name : `${current.rel}/${entry.name}`;
        stack.push({ absolute, rel });
      }
      continue;
    }
    if (stat.isFile()) {
      if (hashContents && stat.size <= FINGERPRINT_HASH_MAX_BYTES) {
        if (hashedBytes + stat.size > FINGERPRINT_HASH_BYTES_BUDGET) {
          // A file that should have been hashed was not: the whole result is not trustworthy.
          incomplete = true;
          parts.push(`${current.rel}|file|${stat.size}|${stat.mtimeMs}`);
          continue;
        }
        hashedBytes += stat.size;
        let hash = "unreadable";
        try {
          hash = crypto.createHash("sha256").update(fs.readFileSync(current.absolute)).digest("hex");
        } catch {
          // An unreadable file still changes its fingerprint if it later becomes readable.
        }
        parts.push(`${current.rel}|file|${stat.size}|${hash}`);
      } else {
        parts.push(`${current.rel}|file|${stat.size}|${stat.mtimeMs}`);
      }
      continue;
    }
    parts.push(`${current.rel}|other|${stat.size}|${stat.mtimeMs}`);
  }
  if (incomplete) return null;
  parts.sort();
  return crypto.createHash("sha256").update(parts.join("\n"), "utf8").digest("hex");
}

/** A unique temp name per writer: two processes writing the same file must not share a path. */
function tempPathFor(file: string): string {
  return `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
}

/** Fsync an existing file so bytes already written are on stable storage. */
export function fsyncFile(file: string): void {
  const fd = fs.openSync(file, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Fsync a directory's entries where the platform supports it; Windows has no directory fsync. */
function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number;
  try {
    fd = fs.openSync(dir, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Atomic text write: a unique temp file created with `wx`, fsynced, renamed, then the folder synced. */
export function atomicWriteText(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = tempPathFor(file);
  try {
    const fd = fs.openSync(tmp, "wx");
    try {
      fs.writeFileSync(fd, text, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // The temp file was never created or already renamed.
    }
    throw err;
  }
}

/** Atomic JSON write: a unique temp file created with `wx`, fsynced, then renamed over the target. */
export function atomicWriteJson(file: string, value: unknown): void {
  atomicWriteText(file, JSON.stringify(value, null, 1) + "\n");
}

/**
 * Append text to a file and fsync it. When `ensureLineStart` is set and the file does not end on
 * a newline, a newline is written first so bytes already recorded are never glued to or lost.
 */
function appendTextDurable(file: string, text: string, ensureLineStart: boolean): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const existed = fs.existsSync(file);
  let prefix = "";
  if (ensureLineStart && existed) {
    const size = fs.statSync(file).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      const readFd = fs.openSync(file, "r");
      try {
        fs.readSync(readFd, last, 0, 1, size - 1);
      } finally {
        fs.closeSync(readFd);
      }
      if (last[0] !== 0x0a) prefix = "\n";
    }
  }
  const fd = fs.openSync(file, "a");
  try {
    fs.writeFileSync(fd, prefix + text, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (!existed) syncDirectory(path.dirname(file));
}

/** Append one complete JSONL record and fsync it; a torn prior tail is preserved on a new line. */
export function appendDurableLine(file: string, line: string): void {
  if (line.includes("\n") || line.includes("\r")) {
    throw new Error("A journal record must be one line.");
  }
  appendTextDurable(file, `${line}\n`, true);
}

/** Make every known session artifact durable and fsync its containing folders. */
export function flushSession(dir: string): void {
  for (const file of [
    path.join(dir, "info.json"),
    path.join(dir, "transcript.json"),
    path.join(dir, "log", "journal.jsonl"),
  ]) {
    try {
      fsyncFile(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  for (const folder of [path.join(dir, "log"), dir]) {
    try {
      if (fs.statSync(folder).isDirectory()) syncDirectory(folder);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

interface JournalEntry {
  /** Zero-based physical line in journal.jsonl. */
  line: number;
  event: Record<string, unknown>;
}

function isJournalEvent(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && typeof (value as { type?: unknown }).type === "string";
}

interface JournalTailState {
  entries: JournalEntry[];
  /** The trailing content is not a complete JSON event (a torn write). */
  partialTail: boolean;
  raw: string;
  file: string;
  exists: boolean;
}

function parseJournalTail(dir: string): JournalTailState {
  const file = path.join(dir, "log", "journal.jsonl");
  let raw = "";
  let exists = true;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    exists = false;
  }
  const chunks = raw.split("\n");
  let lastNonEmpty = -1;
  for (let line = 0; line < chunks.length; line += 1) {
    if (chunks[line].trim()) lastNonEmpty = line;
  }
  const entries: JournalEntry[] = [];
  let partialTail = false;
  for (let line = 0; line < chunks.length; line += 1) {
    const chunk = chunks[line];
    if (!chunk.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(chunk);
    } catch {
      if (line === lastNonEmpty) partialTail = true;
      continue;
    }
    if (isJournalEvent(parsed)) entries.push({ line, event: parsed });
  }
  return { entries, partialTail, raw, file, exists };
}

export interface JournalTailRepair {
  file: string;
  /** True when synthetic closing records or a line terminator were appended. */
  repaired: boolean;
  /** True when the journal ended in an incomplete JSON event. */
  partialTail: boolean;
  /** How many synthetic events this call appended. */
  appended: number;
  /** Repair candidates omitted to keep the synthetic tail bounded. */
  omitted: number;
}

/** Constant bound on synthetic records one repair may append. */
const MAX_TAIL_REPAIR_EVENTS = 8;

/**
 * Close a journal a crash left unfinished without changing or truncating bytes already written.
 * A torn trailing line is kept verbatim, then closed with a bounded synthetic tail: pending
 * approval/ask results, a failed result for a dangling tool start, a missing `turn_end`, and a
 * `finish` seal. A complete journal is left byte-identical; running it twice changes nothing.
 */
export function repairJournalTail(dir: string, now = Date.now()): JournalTailRepair {
  const tail = parseJournalTail(dir);
  if (!tail.exists && tail.raw === "") {
    return { file: tail.file, repaired: false, partialTail: false, appended: 0, omitted: 0 };
  }
  const pendingApprovals = new Map<string, true>();
  const pendingAsks = new Map<string, true>();
  const pendingTools = new Map<string, { name: string; args: Record<string, unknown> }>();
  let turnOpen = false;
  let toolSequence = 0;
  const closeRegion = (): void => {
    turnOpen = false;
    pendingApprovals.clear();
    pendingAsks.clear();
    pendingTools.clear();
  };
  for (const { event } of tail.entries) {
    const type = String(event.type);
    if (type === "turn_end" || type === "finish") {
      closeRegion();
    } else if (type === "user") {
      turnOpen = true;
    } else if (type === "approval_request" && typeof event.id === "string") {
      pendingApprovals.set(event.id, true);
      turnOpen = true;
    } else if (type === "approval_result" && typeof event.id === "string") {
      pendingApprovals.delete(event.id);
    } else if (type === "ask_request" && typeof event.id === "string") {
      pendingAsks.set(event.id, true);
      turnOpen = true;
    } else if (type === "ask_result" && typeof event.id === "string") {
      pendingAsks.delete(event.id);
    } else if (type === "tool_start") {
      turnOpen = true;
      toolSequence += 1;
      const name = typeof event.name === "string" && event.name ? event.name : "tool";
      const args = event.args && typeof event.args === "object" && !Array.isArray(event.args)
        ? event.args as Record<string, unknown>
        : {};
      const key = typeof event.callId === "string" ? `call:${event.callId}` : `line:${toolSequence}`;
      pendingTools.set(key, { name, args });
    } else if (type === "tool" || type === "tool_end") {
      if (typeof event.callId === "string" && pendingTools.delete(`call:${event.callId}`)) continue;
      if (pendingTools.size === 1) pendingTools.clear();
    }
  }
  const approvalIds = [...pendingApprovals.keys()];
  const askIds = [...pendingAsks.keys()];
  const toolRuns = [...pendingTools.values()];
  const needsClosing = approvalIds.length > 0 || askIds.length > 0 || toolRuns.length > 0 || turnOpen;
  if (!tail.partialTail && !needsClosing) {
    return { file: tail.file, repaired: false, partialTail: false, appended: 0, omitted: 0 };
  }
  const at = Math.floor(now / 1000);
  const desired: Array<Record<string, unknown>> = [];
  // Reserve the last slots for the turn closer and the finish seal so the bounded tail still
  // closes the region even when many requests were left unanswered.
  const reserved = turnOpen ? 2 : 1;
  const pendingBudget = Math.max(0, MAX_TAIL_REPAIR_EVENTS - reserved);
  let pendingCandidates = 0;
  const addPending = (event: Record<string, unknown>): void => {
    pendingCandidates += 1;
    if (desired.length < pendingBudget) desired.push(event);
  };
  for (const id of approvalIds) {
    addPending({ type: "approval_result", id, allow: false, synthetic: true, at });
  }
  for (const id of askIds) {
    addPending({ type: "ask_result", id, answers: [], cancelled: true, synthetic: true, at });
  }
  for (const run of toolRuns) {
    addPending({
      type: "tool", name: run.name, args: run.args, done: true, ok: false, status: "interrupted",
      output: "[nexon] tool did not return before the session stopped; its outcome is unknown.",
      synthetic: true, at,
    });
  }
  const omitted = Math.max(0, pendingCandidates - desired.length);
  if (turnOpen) {
    desired.push({
      type: "turn_end", status: "interrupted", stop_reason: "cancelled", summary: "",
      synthetic: true, reason: "crash-repair", at,
    });
  }
  desired.push({
    type: "finish", status: "error", stop_reason: "error", reason: "crash-repair",
    synthetic: true, at,
  });
  const prefix = tail.raw.length > 0 && !tail.raw.endsWith("\n") ? "\n" : "";
  appendTextDurable(tail.file, `${prefix}${desired.map((event) => JSON.stringify(event)).join("\n")}\n`, false);
  return {
    file: tail.file,
    repaired: true,
    partialTail: tail.partialTail,
    appended: desired.length,
    omitted,
  };
}

export interface RequestSnapshotOptions {
  /** System prompt to place first; the journal itself does not carry one. */
  system?: string;
}

function appendSnapshotEvent(out: ChatMessage[], event: Record<string, unknown>, line: number): void {
  const type = String(event.type);
  if (!isSurfaceEvent(type)) return;
  if (type === "system" || type === "user" || type === "assistant") {
    const text = typeof event.text === "string"
      ? event.text
      : typeof event.content === "string" ? event.content : null;
    if (text === null) return;
    if (type === "assistant" && text === "") return;
    const role = type === "system" ? "system" : type === "user" ? "user" : "assistant";
    out.push({ role, content: text, ...(role === "user" ? { line } : {}) });
    return;
  }
  if (type === "tool") {
    const name = typeof event.name === "string" && event.name ? event.name : "tool";
    const callId = typeof event.callId === "string" && event.callId ? event.callId : `journal-tool-${line}`;
    const args = event.args && typeof event.args === "object" && !Array.isArray(event.args)
      ? event.args as ToolCall["arguments"]
      : {};
    const output = typeof event.output === "string"
      ? event.output
      : event.output == null ? "" : String(event.output);
    out.push({ role: "assistant", content: null, tool_calls: [{ id: callId, name, arguments: args }] });
    out.push({ role: "tool", tool_call_id: callId, content: output });
    return;
  }
  if (type === "tool_call") {
    const name = typeof event.name === "string" && event.name ? event.name : "tool";
    const callId = typeof event.callId === "string"
      ? event.callId
      : typeof event.id === "string" ? event.id : `journal-call-${line}`;
    const rawArgs = event.arguments ?? event.args;
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? rawArgs as ToolCall["arguments"]
      : {};
    out.push({
      role: "assistant",
      content: typeof event.text === "string" ? event.text : null,
      tool_calls: [{ id: callId, name, arguments: args }],
    });
    return;
  }
  if (type === "tool_result") {
    const callId = typeof event.callId === "string"
      ? event.callId
      : typeof event.tool_call_id === "string" ? event.tool_call_id
        : typeof event.id === "string" ? event.id : `journal-call-${line}`;
    const content = typeof event.output === "string"
      ? event.output
      : typeof event.text === "string" ? event.text
        : typeof event.content === "string" ? event.content : "";
    out.push({ role: "tool", tool_call_id: callId, content });
  }
}

/** Project already-parsed journal events into the messages a model request would carry. */
export function requestSnapshotFromEvents(events: unknown[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  events.forEach((event, index) => {
    if (isJournalEvent(event)) appendSnapshotEvent(out, event, index);
  });
  return out;
}

/**
 * Rebuild the request snapshot (the model-visible conversation) from journal.jsonl. Only surface
 * events that form messages are projected; log-only events and torn trailing lines are ignored.
 * The journal does not record the system prompt, so a caller that needs one passes `system`.
 */
export function requestSnapshotFromJournal(dir: string, options: RequestSnapshotOptions = {}): ChatMessage[] {
  const tail = parseJournalTail(dir);
  const out: ChatMessage[] = [];
  for (const { event, line } of tail.entries) appendSnapshotEvent(out, event, line);
  if (options.system !== undefined) {
    if (out[0]?.role === "system") out[0] = { role: "system", content: options.system };
    else out.unshift({ role: "system", content: options.system });
  }
  return out;
}

export { withFileLock };

/** Folders the person has trusted. A session anywhere else starts untrusted and runs no commands. */
export function trustedFile(home = nexonHome()): string {
  return path.join(home, "trusted.json");
}

export function trustedFolders(home = nexonHome()): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(trustedFile(home), "utf8"));
    // An entry that is not an absolute path would resolve against whatever the process happens to be
    // started in, which would trust a folder the person never named.
    return Array.isArray(raw)
      ? raw.filter((row): row is string => typeof row === "string" && path.isAbsolute(row))
      : [];
  } catch {
    return [];
  }
}

/**
 * A folder quarantined after an unattended run found its `.nexon/` changed. It stays refused until
 * the person trusts it again, so the tampered tree cannot become the next run's baseline.
 */
export interface QuarantineEntry {
  path: string;
  reason: string;
  at: number;
}

export function quarantineFile(home = nexonHome()): string {
  return path.join(home, "quarantine.json");
}

interface QuarantineTable {
  rows: QuarantineEntry[];
  /** The file exists but could not be read or parsed: it cannot be treated as an empty table. */
  broken: boolean;
}

function readQuarantine(home: string): QuarantineTable {
  let text: string;
  try {
    text = fs.readFileSync(quarantineFile(home), "utf8");
  } catch (err) {
    // A missing file is an empty table; any other failure (permissions, a directory) is not.
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { rows: [], broken: false }
      : { rows: [], broken: true };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { rows: [], broken: true };
  }
  if (!Array.isArray(raw)) return { rows: [], broken: true };
  return {
    rows: raw.filter((row): row is QuarantineEntry => (
      Boolean(row) && typeof row === "object"
      && typeof (row as QuarantineEntry).path === "string"
      && path.isAbsolute((row as QuarantineEntry).path)
      && typeof (row as QuarantineEntry).reason === "string"
      && typeof (row as QuarantineEntry).at === "number"
    )),
    broken: false,
  };
}

export function quarantinedFolders(home = nexonHome()): QuarantineEntry[] {
  return readQuarantine(home).rows;
}

/**
 * A quarantine table that exists but cannot be read is treated as "this folder is quarantined":
 * treating it as empty would let a tampered folder run again after its record was corrupted.
 */
export function isQuarantined(cwd: string, home = nexonHome()): boolean {
  const table = readQuarantine(home);
  if (table.broken) return true;
  // A path the service refuses to resolve cannot be matched against the table without blocking.
  if (isUnresolvableWorkdirPath(cwd)) return false;
  let target: string;
  let literal: string;
  try {
    target = fold(canonicalPath(cwd));
    literal = fold(path.resolve(cwd));
  } catch {
    return false;
  }
  // The same two spellings `clearQuarantine` removes, so what marks the folder is what trusting lifts:
  // the resolved path `quarantineFolder` stores, and the path as typed (another writer, or an older
  // build; a folder opened by an 8.3 short name resolves to a different string).
  return table.rows.some((row) => fold(row.path) === target || fold(path.resolve(row.path)) === literal);
}

/** Refuse this folder on every future unattended run until the person trusts it again. */
export function quarantineFolder(cwd: string, home = nexonHome(), reason: string): void {
  const target = canonicalPath(cwd);
  withFileLock(quarantineFile(home), () => {
    const rows = quarantinedFolders(home).filter((row) => fold(row.path) !== fold(target));
    rows.push({ path: target, reason: String(reason ?? "").slice(0, 500), at: Date.now() });
    atomicWriteJson(quarantineFile(home), rows);
  });
}

export function clearQuarantine(cwd: string, home = nexonHome()): void {
  const file = quarantineFile(home);
  withFileLock(file, () => {
    const table = readQuarantine(home);
    if (table.broken) {
      // The person is trusting this folder again: move the unreadable table aside instead of locking
      // every folder out forever. The file is kept for inspection; if it cannot be moved (for
      // example it is a directory), deleting it is the only way out.
      const backup = `${file}.broken-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
      try {
        fs.renameSync(file, backup);
      } catch {
        fs.rmSync(file, { force: true });
      }
      return;
    }
    const rows = table.rows;
    let target: string;
    let literal: string;
    try {
      target = fold(canonicalPath(cwd));
      literal = fold(path.resolve(cwd));
    } catch {
      return;
    }
    // A row is dropped when it names this folder, whether it stored the resolved path or (from an
    // older build) the path as typed.
    const kept = rows.filter((row) => fold(row.path) !== target && fold(path.resolve(row.path)) !== literal);
    if (kept.length !== rows.length) atomicWriteJson(file, kept);
  });
}

/**
 * Nexon's own scratch folders: a conversation that belongs to no project runs in one of these.
 * There is nothing of the person's in there, so commands may run without a trust prompt — which is
 * why a new conversation never asks for one. What is in the folder is still not the person's
 * configuration: project-level hooks, MCP servers and memory there stay untrusted, or the model
 * could install its own and have them run.
 *
 * The comparison is by the real folder on both sides, so a junction under `workspaces` that names
 * somewhere else is not a scratch folder. It also has to be under `workspaces` as typed: a link
 * outside the tree that resolves into it is another folder, and commands there need trust. A path
 * whose links cannot be resolved is never scratch (fail-closed). The root itself is not a scratch
 * folder either: it holds every conversation's own one, and a run there would see them all.
 */
export function isScratch(cwd: string, home = nexonHome()): boolean {
  if (isUnresolvableWorkdirPath(cwd) || isUnresolvableWorkdirPath(home)) return false;
  const fold = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  const under = (parent: string, child: string): boolean => {
    const rel = path.relative(parent, child);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  try {
    const root = fold(canonicalPath(path.resolve(home, "workspaces")));
    const target = fold(canonicalPath(cwd));
    if (!under(root, target)) return false;
    return under(fold(path.resolve(home, "workspaces")), fold(path.resolve(cwd)));
  } catch {
    return false;
  }
}

/** Whether the person has trusted this folder: its project-level configuration counts as theirs. */
export function isTrusted(cwd: string, home = nexonHome()): boolean {
  // An unreadable quarantine table cannot prove the folder clean, so it is not trusted.
  if (readQuarantine(home).broken) return false;
  // A path the service refuses to resolve is never trusted, and asking would block.
  if (isUnresolvableWorkdirPath(cwd)) return false;
  let target: string;
  try {
    target = fold(canonicalPath(cwd));
  } catch {
    // A path whose links cannot be resolved is never trusted.
    return false;
  }
  if (isQuarantined(cwd, home)) return false;
  // Compare the stored resolved path with the current resolved path. Re-resolving the stored row
  // would follow a junction that now sits at the trusted path, which is exactly what must not count.
  return trustedFolders(home).some((row) => fold(row) === target);
}

/** Trust a folder; also lifts a quarantine left by a tampered unattended run. */
export function trustFolder(cwd: string, home = nexonHome()): string[] {
  const target = canonicalPath(cwd);
  // Trust is written first and the quarantine lifted only once it is on disk. The other order
  // removes the folder's quarantine row and, should the trust write then fail, leaves a folder that
  // is no longer isolated while the person who clicked has gained nothing — or that is still
  // listed from an earlier revocation that could not be written. When the lift fails instead, the
  // folder stays isolated and `isTrusted` keeps refusing it: safe, and the click can be repeated.
  const rows = withFileLock(trustedFile(home), () => {
    const kept: string[] = [];
    for (const row of trustedFolders(home)) {
      if (fold(row) === fold(target)) continue;
      if (!kept.some((existing) => fold(existing) === fold(row))) kept.push(row);
    }
    kept.push(target);
    atomicWriteJson(trustedFile(home), kept);
    return kept;
  });
  // An unreadable table isolates every folder; it is replaced here too, after the trust entry exists.
  clearQuarantine(cwd, home);
  return rows;
}

/**
 * Withdraw trust, for example after an unattended run found the folder's `.nexon/` changed.
 *
 * A path whose links cannot be resolved still has to be dropped: the person trusted the string
 * they named, so the literal comparison below must run even when `canonicalPath` fails.
 */
export function untrustFolder(cwd: string, home = nexonHome()): string[] {
  let target: string | null = null;
  try {
    target = fold(canonicalPath(cwd));
  } catch {
    // Fall through to the literal comparison; the write below must still happen.
  }
  const literal = fold(path.resolve(cwd));
  return withFileLock(trustedFile(home), () => {
    // Also drop a row that names the path as typed: a folder replaced by a junction resolves
    // elsewhere, but the trust entry for the path itself must still go.
    const rows = trustedFolders(home).filter((row) => {
      if (target !== null && fold(row) === target) return false;
      let resolvedRow: string;
      try {
        resolvedRow = fold(path.resolve(row));
      } catch {
        resolvedRow = fold(row);
      }
      return resolvedRow !== literal;
    });
    atomicWriteJson(trustedFile(home), rows);
    return rows;
  });
}

export interface TamperRecord {
  /** The quarantine row was written, so `isTrusted` refuses the folder on the next run. */
  quarantined: boolean;
  /** The trust entry is gone (or the whole trust list was cleared as a fallback). */
  trustCleared: boolean;
  /** Set when neither record could be persisted; the caller must tell the person what to remove. */
  failure: string | null;
}

/**
 * Record a tamper. The two writes are independent on purpose: a read-only or full disk that makes
 * one fail must not skip the other, and the quarantine goes first because `isTrusted` consults it
 * before `trusted.json`. When a write fails, the whole trust list is removed (an unlink usually
 * still works when a rewrite cannot), so a tampered folder never stays trusted.
 */
export function recordTamper(cwd: string, home = nexonHome(), reason: string): TamperRecord {
  const errors: string[] = [];
  let quarantined = false;
  let trustCleared = false;

  try {
    quarantineFolder(cwd, home, reason);
    quarantined = true;
  } catch (err) {
    errors.push(`quarantine: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    untrustFolder(cwd, home);
    trustCleared = true;
  } catch (err) {
    errors.push(`trust: ${err instanceof Error ? err.message : String(err)}`);
  }

  let fallbackLockFailed = false;
  if (!trustCleared) {
    // A rewrite can fail where a delete succeeds (ENOSPC, a read-only attribute); clearing every
    // trust entry is the fail-closed fallback. It runs under the SAME lock `untrustFolder` uses:
    // deleting outside it would let a writer that already read the old list rename the list back
    // after the delete, silently restoring trust. Worst case this waits for two locks of 5 s each
    // (the failed untrust and this fallback) before reporting failure. It runs only when the trust
    // write failed: a folder whose trust was withdrawn is already refused, and the other folders'
    // trust entries must not be lost because the quarantine row alone could not be written. The
    // opposite case keeps clearing the whole list on purpose: when the quarantine row was written
    // but the trust write failed, that row must not be the only thing left standing between the
    // tampered folder and a later run.
    try {
      let removeError: unknown = null;
      withFileLock(trustedFile(home), () => {
        try {
          fs.rmSync(trustedFile(home), { force: true });
        } catch (err) {
          // Kept separate so a failed delete is not mistaken for a lock failure.
          removeError = err;
        }
      });
      if (removeError === null) trustCleared = true;
      else errors.push(`remove: ${removeError instanceof Error ? removeError.message : String(removeError)}`);
    } catch (err) {
      fallbackLockFailed = true;
      errors.push(`remove lock: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // If the fallback could not even take the lock, the trust list may still be restored by the
  // writer holding it; that must be reported even when the quarantine row was written.
  if (!fallbackLockFailed && (quarantined || trustCleared)) {
    return { quarantined, trustCleared, failure: null };
  }
  return {
    quarantined,
    trustCleared,
    failure: `the tamper record could not be written (${errors.join("; ")})`,
  };
}

/**
 * Whether two spellings name the same folder: both resolved and case-folded, or both resolved the
 * same way when the links cannot be followed. The desktop uses this to find the session a scheduled
 * tamper belongs to, so a `\\?\` prefix, an 8.3 short name or a different case still matches.
 */
export function sameFolder(a: string, b: string): boolean {
  try {
    return fold(canonicalPath(a)) === fold(canonicalPath(b));
  } catch {
    return fold(path.resolve(a)) === fold(path.resolve(b));
  }
}

function isStorageRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Version and migration contract for `<home>/sessions/<id>/info.json`. Version 0 is the
 * unversioned record every older build wrote; the 0 -> 1 migration only stamps the metadata that
 * the storage layer attaches on rewrite, so existing fields survive unchanged.
 */
const SESSION_RECORD_STORAGE: StorageSchema<SessionRecord> = {
  name: "session record",
  currentVersion: 1,
  container: "inline",
  legacyVersion: 0,
  migrations: [{
    from: 0,
    to: 1,
    description: "add schema version metadata to session records",
    migrate: (data) => (isStorageRecord(data) ? { ...data } : data),
  }],
  validate: (data): data is SessionRecord => isStorageRecord(data),
  invalidMessage: "info.json does not hold an object",
};

export interface SessionStorageIssue {
  id: string;
  file: string;
  status: "corrupt" | "unsupported" | "unreadable";
  /** A corrupt, newer-version or unreadable record is kept untouched and never overwritten. */
  readOnly: true;
  backupPath: string | null;
  error: string;
}

/**
 * Sessions on disk: one folder each under `<home>/sessions/<id>/`, with an
 * `info.json` beside the transcript and the log. The same folder is what the
 * terminal's `--session` uses, so a session started here continues there.
 *
 * Reads go through the versioned storage helper: legacy records are migrated once (with a
 * `.v0.bak` copy left beside them), and a corrupt/unreadable/newer record leaves the original
 * untouched, surfaces its read-only recovery with the backup path via `storageDiagnostics()`,
 * and is never overwritten by `patch`/`remove`.
 */
export class SessionStore {
  readonly home: string;
  readonly sessionsDir: string;
  private readonly storageIssues = new Map<string, SessionStorageIssue>();
  /** In-memory progress overlay waiting to be coalesced onto disk (turns/asked only). */
  private readonly progressPending = new Map<string, { changes: Partial<SessionRecord>; timer: ReturnType<typeof setTimeout> }>();

  constructor(home = nexonHome()) {
    this.home = home;
    this.sessionsDir = path.join(home, "sessions");
  }

  /** Records observed in read-only recovery, newest state per session id. */
  storageDiagnostics(): SessionStorageIssue[] {
    return [...this.storageIssues.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  dir(id: string): string {
    if (!ID.test(id)) throw new Error("Invalid session id.");
    return path.join(this.sessionsDir, id);
  }

  private infoPath(id: string): string {
    return path.join(this.dir(id), "info.json");
  }

  private recordReadIssue(id: string, file: string, result: StorageReadResult<SessionRecord>): void {
    if (result.status === "corrupt" || result.status === "unsupported" || result.status === "unreadable") {
      this.storageIssues.set(id, {
        id,
        file,
        status: result.status,
        readOnly: true,
        backupPath: result.backupPath,
        error: result.error ?? `${path.basename(file)} could not be read`,
      });
    } else {
      this.storageIssues.delete(id);
    }
  }

  private readRecord(id: string): SessionRecord | null {
    const file = this.infoPath(id);
    const result = readVersionedJson(file, SESSION_RECORD_STORAGE);
    this.recordReadIssue(id, file, result);
    if (result.status !== "ok" || result.data === null) return null;
    return result.data;
  }

  create(cwd: string, project: string | null = cwd, extra: { kind?: "assistant" | "side"; title?: string; titleLocked?: boolean } = {}): SessionRecord {
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const now = Date.now();
    const record: SessionRecord = {
      id, title: extra.title ?? "", cwd, project, created: now, updated: now, asked: 0, turns: 0,
      pinned: false, archived: false, trusted: isTrusted(cwd, this.home),
      ...(extra.kind ? { kind: extra.kind } : {}),
      // A name that is part of the record rather than a guess: nothing may rename it later.
      ...(extra.titleLocked ? { titleLocked: true } : {}),
    };
    const dir = this.dir(id);
    fs.mkdirSync(path.join(dir, "log", "outputs"), { recursive: true, mode: 0o700 });
    writeVersionedJson(this.infoPath(id), SESSION_RECORD_STORAGE, record);
    return record;
  }

  get(id: string): SessionRecord | null {
    if (!ID.test(id)) return null;
    const record = this.readRecord(id);
    if (!record) return null;
    const pending = this.progressPending.get(id);
    return pending ? { ...record, ...pending.changes } : record;
  }

  /** Every session, newest first. A folder without a readable info.json is skipped. */
  list(): SessionRecord[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.sessionsDir);
    } catch {
      return [];
    }
    const rows: SessionRecord[] = [];
    for (const name of names) {
      const row = this.get(name);
      if (row && row.id === name) rows.push(row);
    }
    return rows.sort((a, b) => b.updated - a.updated);
  }

  /**
   * Coalesce high-frequency counter patches (`turns` / `asked`) into a single write per ~1s window
   * instead of running a file lock + two fsyncs on every model round. Reads through `get()` see the
   * latest values immediately; any structural `patch()` or `flushProgressPatches()` writes them first.
   */
  patchProgress(id: string, changes: { turns?: number; asked?: number }): void {
    if (!ID.test(id)) return;
    const existingEntry = this.progressPending.get(id);
    const merged: Partial<SessionRecord> = { ...(existingEntry?.changes ?? {}) };
    if (typeof changes.turns === "number") merged.turns = changes.turns;
    if (typeof changes.asked === "number") merged.asked = changes.asked;
    // Fixed trailing cadence: do not push the timer back on every round while a turn runs every 1s.
    if (existingEntry) {
      existingEntry.changes = merged;
      return;
    }
    const timer = setTimeout(() => {
      this.flushProgressInternal(id, true);
    }, 1000);
    timer.unref?.();
    this.progressPending.set(id, { changes: merged, timer });
  }

  flushProgressPatches(id?: string): void {
    this.flushProgressInternal(id, false);
  }

  private flushProgressInternal(id: string | undefined, rescheduleOnError: boolean): void {
    const ids = id === undefined ? [...this.progressPending.keys()] : (this.progressPending.has(id) ? [id] : []);
    for (const sessionId of ids) {
      const pending = this.progressPending.get(sessionId);
      if (!pending) continue;
      clearTimeout(pending.timer);
      try {
        this.writeRecordNow(sessionId, pending.changes);
        if (this.progressPending.get(sessionId) === pending) this.progressPending.delete(sessionId);
      } catch (err) {
        // Never throw out of a timer callback (an uncaughtException would kill the service process).
        // Keep the pending entry so reads stay fresh and a retry timer tries again later.
        process.stderr.write(`[nexon] deferred session counter write failed (${sessionId}): ${err instanceof Error ? err.message : String(err)}\n`);
        if (this.progressPending.get(sessionId) === pending) {
          const delay = rescheduleOnError ? 2000 : 5000;
          const timer = setTimeout(() => this.flushProgressInternal(sessionId, true), delay);
          timer.unref?.();
          this.progressPending.set(sessionId, { changes: pending.changes, timer });
        }
      }
    }
  }

  patch(id: string, changes: Partial<SessionRecord>): SessionRecord | null {
    if (!ID.test(id)) return null;
    const file = this.infoPath(id);
    if (!fs.existsSync(file)) return null;
    const pending = this.progressPending.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      changes = { ...pending.changes, ...changes };
    }
    // Remove pending only after a successful write; if writeRecordNow throws, restore timer on pending.
    try {
      const written = this.writeRecordNow(id, changes);
      if (written && pending && this.progressPending.get(id) === pending) this.progressPending.delete(id);
      return written;
    } catch (err) {
      if (pending && this.progressPending.get(id) === pending) this.armProgressTimer(id, pending.changes, 2000);
      throw err;
    }
  }

  private armProgressTimer(id: string, changes: Partial<SessionRecord>, delayMs: number): void {
    const timer = setTimeout(() => this.flushProgressInternal(id, true), delayMs);
    timer.unref?.();
    this.progressPending.set(id, { changes, timer });
  }

  private writeRecordNow(id: string, changes: Partial<SessionRecord>): SessionRecord | null {
    const file = this.infoPath(id);
    if (!fs.existsSync(file)) return null;
    // The read belongs inside the lock: two processes patching one session would otherwise both
    // read the old record and the later write would drop the other's change.
    return withFileLock(file, () => {
      const current = this.readRecord(id);
      if (!current) return null;
      const next: SessionRecord = { ...current, ...changes, id: current.id, updated: Date.now() };
      // A fork inherits the loaded tool set and the frozen skill catalog window of its source.
      // The fork writer passes only its boundary; copying the session-owned state here keeps a
      // branch from advertising a different tool/catalog surface than the prefix it inherited.
      const source = changes.fork_boundary?.source;
      if (source && source !== current.id) {
        const parent = this.get(source);
        if (parent) {
          if (changes.loaded_tools === undefined && Array.isArray(parent.loaded_tools)) {
            const inherited = normalizeLoadedTools(parent.loaded_tools);
            if (inherited.length > 0) next.loaded_tools = inherited;
          }
          if (changes.skill_catalog_window === undefined && parent.skill_catalog_window !== undefined) {
            next.skill_catalog_window = parent.skill_catalog_window;
          }
        }
      }
      writeVersionedJson(file, SESSION_RECORD_STORAGE, next);
      return next;
    });
  }

  /** Move a session to `<home>/trash/`; its files are kept, nothing is erased. */
  remove(id: string): boolean {
    const pending = this.progressPending.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      this.progressPending.delete(id);
    }
    if (!this.get(id)) return false;
    const trash = path.join(this.home, "trash");
    fs.mkdirSync(trash, { recursive: true, mode: 0o700 });
    const target = path.join(trash, `${id}-${Date.now().toString(36)}`);
    fs.renameSync(this.dir(id), target);
    syncDirectory(this.sessionsDir);
    syncDirectory(trash);
    return true;
  }

  /** List deleted session folders under `<home>/trash`, newest trashed first. Never follows links. */
  listTrash(): Array<{ entryName: string; id: string; title: string; project: string; updated: number; trashedAt: number; bytes: number }> {
    const trashDir = path.join(this.home, "trash");
    let names: string[] = [];
    try {
      names = fs.readdirSync(trashDir);
    } catch {
      return [];
    }
    const rows: Array<{ entryName: string; id: string; title: string; project: string; updated: number; trashedAt: number; bytes: number }> = [];
    for (const entryName of names) {
      if (!validTrashEntryName(entryName)) continue;
      const dir = path.join(trashDir, entryName);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(dir);
      } catch {
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const record = readVersionedJson(path.join(dir, "info.json"), SESSION_RECORD_STORAGE);
      const info = record.status === "ok" ? record.data : null;
      const id = info && ID.test(info.id) ? info.id : entryName.replace(/-[a-z0-9]{7,12}$/i, "");
      rows.push({
        entryName,
        id,
        title: info?.title ?? "",
        project: info?.project ?? info?.cwd ?? "",
        updated: info?.updated ?? stat.mtimeMs,
        trashedAt: Math.floor(stat.mtimeMs),
        bytes: directoryBytesNoLinks(dir),
      });
    }
    rows.sort((a, b) => b.trashedAt - a.trashedAt);
    return rows;
  }

  /**
   * Move one trashed session folder back into `sessions/`. Never overwrites an existing session:
   * on id collision the restored copy gets a fresh suffix id and its `info.json` id is updated.
   */
  restoreFromTrash(entryName: string): { ok: true; id: string } | { ok: false; error: string } {
    if (!validTrashEntryName(entryName)) return { ok: false, error: "Invalid trash entry name." };
    const trashDir = path.join(this.home, "trash");
    const source = path.join(trashDir, entryName);
    try {
      const st = fs.lstatSync(source);
      if (!st.isDirectory() || st.isSymbolicLink()) return { ok: false, error: "Trash entry is not a regular folder." };
    } catch {
      return { ok: false, error: "Trash entry not found." };
    }
    const record = readVersionedJson(path.join(source, "info.json"), SESSION_RECORD_STORAGE);
    const recordedId = record.status === "ok" && record.data && ID.test(record.data.id) ? record.data.id : "";
    const baseId = recordedId || entryName.replace(/-[a-z0-9]{7,12}$/i, "");
    let targetId = ID.test(baseId) ? baseId : `restored-${Date.now().toString(36)}`;
    if (fs.existsSync(this.dir(targetId))) {
      targetId = `${targetId.slice(0, 90)}-${crypto.randomBytes(3).toString("hex")}`;
    }
    const target = this.dir(targetId);
    try {
      fs.renameSync(source, target);
      const infoFile = path.join(target, "info.json");
      const read = readVersionedJson(infoFile, SESSION_RECORD_STORAGE);
      if (read.status === "ok" && read.data && read.data.id !== targetId) {
        writeVersionedJson(infoFile, SESSION_RECORD_STORAGE, { ...read.data, id: targetId });
      }
      syncDirectory(trashDir);
      syncDirectory(this.sessionsDir);
      this.invalidateCacheFor(targetId);
      return { ok: true, id: targetId };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Permanently delete one trash entry (`entryName` given) or every regular trash folder.
   * Symbolic links are unlinked only (never traversed); invalid names are refused outright.
   */
  purgeTrash(entryName?: string): { ok: boolean; removed: number; bytes: number; error?: string } {
    const trashDir = path.join(this.home, "trash");
    if (entryName !== undefined && !validTrashEntryName(entryName)) {
      return { ok: false, removed: 0, bytes: 0, error: "Invalid trash entry name." };
    }
    let names: string[] = [];
    if (entryName !== undefined) {
      names = [entryName];
    } else {
      try { names = fs.readdirSync(trashDir); } catch { return { ok: true, removed: 0, bytes: 0 }; }
    }
    let removed = 0;
    let bytes = 0;
    const errors: string[] = [];
    for (const name of names) {
      if (!validTrashEntryName(name)) {
        errors.push(`Refusing unsafe trash name: ${name.slice(0, 40)}`);
        continue;
      }
      const target = path.join(trashDir, name);
      try {
        const st = fs.lstatSync(target);
        if (st.isDirectory() && !st.isSymbolicLink()) bytes += directoryBytesNoLinks(target);
        // On Windows a junction must be removed with rmdir/unlink semantics before rmSync recurses:
        if (st.isSymbolicLink()) fs.unlinkSync(target);
        else fs.rmSync(target, { recursive: true, force: false });
        removed += 1;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") continue;
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    syncDirectory(trashDir);
    if (errors.length > 0) return { ok: false, removed, bytes, error: errors[0] };
    return { ok: true, removed, bytes };
  }

  private invalidateCacheFor(_id: string): void {
    // SessionStore keeps no record cache (get() always reads info.json under lock); method kept as hook point.
  }

  /**
   * Explicit durability barrier: fsync this session's record, transcript and journal, or every
   * session when no id is given, and sync the folders that hold them. All writes in this store
   * are synchronous, so when this returns the bytes already written are on stable storage.
   */
  flush(id?: string): void {
    this.flushProgressPatches(id);
    if (id !== undefined) {
      flushSession(this.dir(id));
      return;
    }
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.sessionsDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    for (const name of names) {
      if (!ID.test(name)) continue;
      const dir = path.join(this.sessionsDir, name);
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      flushSession(dir);
    }
    syncDirectory(this.sessionsDir);
  }

  /** Alias of {@link flush}; a named barrier for callers that wait for writes to settle. */
  barrier(id?: string): void {
    this.flush(id);
  }

  /** Rebuild the model-visible request snapshot from this session's journal. */
  requestSnapshot(id: string, options: RequestSnapshotOptions = {}): ChatMessage[] {
    return requestSnapshotFromJournal(this.dir(id), options);
  }

  /** Close a crashed session's unfinished journal tail without truncating written bytes. */
  repairJournalTail(id: string, now = Date.now()): JournalTailRepair {
    return repairJournalTail(this.dir(id), now);
  }
}

/** The settings the page shows. Kept in `<home>/settings.json`; unknown keys are ignored. */
export interface Settings {
  notify?: string | null;
  /** Whether background task completion turns show a desktop notice. */
  notify_tasks?: boolean | null;
  /** Whether desktop notices play a chime. */
  notify_sound?: boolean | null;
  web_theme?: string | null;
  progress_updates?: boolean | null;
  next_question?: boolean | null;
  /** Predict the person's next prompt in the composer; off by default. */
  prompt_prediction?: boolean | null;
  /** Master switch for the computer tool; absent or true means offered. */
  computer_enabled?: boolean | null;
  /** Master switch for the built-in browser tool; absent or true means offered when attached. */
  browser_enabled?: boolean | null;
  /** Which browser the browser tool controls by default: builtin, chrome, edge or auto. */
  browser_backend?: string | null;
  /** The model that reviews the conversation: a model of a provider profile, or none. */
  review_model?: string | null;
  /** The provider profile the reviewer runs on; absent means the default profile. */
  review_provider?: string | null;
  /** off | on_demand | auto. Absent or off means no review. */
  review_mode?: string | null;
  /** Advisor milestones when absent, final only at zero, otherwise a tool round interval. */
  review_every_steps?: number | null;
  /**
   * Proactive advisor: run the automatic review flow (periodic + before the final reply) in the
   * structured six-hit shape. Off by default; distances use `review_every_steps`.
   */
  proactive_advisor?: boolean | null;
  /** Whether approval questions are first judged by the reviewer model; absent means off. */
  auto_review_approvals?: boolean | null;
  /**
   * The reviewer's own reasoning level, apart from the working model's `reasoning_effort`. Absent
   * means low; "" leaves the level to the reviewer's model.
   */
  review_effort?: string | null;
  /** Whether a review attaches recent screenshots, when the reviewer's model reads images; off unless turned on. */
  review_images?: boolean | null;
  /** Hard deadline for one review, in seconds. */
  review_timeout_s?: number | null;
  /** Cumulative wait for final advisor checks during one turn. */
  review_final_wait_s?: number | null;
  /** Whether post-turn memory writes go to the append-only working-state ledger; off by default. */
  working_ledger?: boolean | null;
  /** Whether a question may be asked beside a running conversation (a side branch); off by default. */
  side_questions?: boolean | null;
  /** Optional npm registry mirror for user-level stdio MCP servers ("" | "npmmirror"). */
  mcp_npm_registry?: string | null;
  model?: string | null;
  /** Default provider profile id, as listed by `GET /api/providers`. */
  provider?: string | null;
  /**
   * Model a delegated sub-agent runs on, so a job handed to a fresh context can use a cheaper
   * model while the main session keeps its own. Absent means the sub-agent runs on what a new
   * conversation would start with — the default profile and its own default model — not on the
   * open conversation's current pick.
   */
  worker_model?: string | null;
  /** Provider profile id for a delegated sub-agent; absent means the default profile. */
  worker_provider?: string | null;
  /**
   * Reasoning effort for a delegated sub-agent. Absent means the same effort a new session would
   * start with. It is the built-in `general-purpose` sub-agent's effort, and the fallback for an
   * installed sub-agent that names none of its own.
   */
  worker_effort?: string | null;
  /**
   * Named sub-agents the person installed. A model names one with `--subagent NAME`; that run gets
   * the entry's model, provider, effort, tools and instructions. Written only through the
   * service, which validates the whole list first.
   */
  subagents?: SubagentSetting[] | null;
  /** Where a built-in sub-agent sends to instead of the default; only model, provider and effort. */
  subagent_overrides?: Record<string, SubagentOverride> | null;
  /**
   * Whether the main model may dispatch sub-agents on its own: auto | on_request | off. Absent
   * means no preference and resolves to auto; read through `resolveDispatchMode`.
   */
  subagent_dispatch_mode?: string | null;
  /** Sub-agent collaboration budget across one conversation: 0 or absent means no limit. */
  subagent_budget_requests?: number | null;
  subagent_budget_tokens?: number | null;
  /** `system` or a BCP 47 tag the page knows. */
  language?: string | null;
  /** minimal | low | medium | high; absent means the request carries no reasoning parameter. */
  reasoning_effort?: string | null;
  /** plan | confirm | autonomous | full: the permission mode a scheduled run gets. Absent means autonomous. */
  scheduled_mode?: string | null;
  /** plan | confirm | autonomous | full: the permission mode a new conversation starts in. Absent means confirm. */
  default_mode?: string | null;
  /** Id of the shell a new terminal tab starts (one of `listShells()`); absent means the first one found. */
  terminal_shell?: string | null;
  /** Whether Nexon's own coloured prompt is shown; absent or true means shown. */
  terminal_prompt?: boolean | null;
  /** Session-wide token budget (input + output) in tokens; absent or null means unlimited. */
  token_budget?: number | null;
  /** Fold the conversation early when usage nears the model's window; absent or true means on. */
  auto_compact?: boolean | null;
  /** Stop a reply that repeats itself in a loop; absent or true means on (off disables watching and cutting). */
  loop_guard?: boolean | null;
  /** Use the native search engine behind grep and find when available; absent or true means on. */
  native_search?: boolean | null;
  /** Refuse to overwrite a file the session has not read or that changed since; absent or true means on. */
  read_before_write?: boolean | null;
  /** Keep the tool definitions and catalog frozen between compactions; absent or true means on. */
  tool_window_freeze?: boolean | null;
  /** Which tools are declared to the model: standard direct calls, or code_only with operational tools inside `code`. */
  tool_surface?: "standard" | "code_only" | null;
  /** How Nexon works with the person: office or code. */
  work_mode?: "office" | "code" | null;
  /** Onboarding revision the person has finished or skipped. */
  work_mode_onboarding_version?: string | null;
  /** Model that writes compaction summaries; absent or empty means follow the session model. */
  compact_model?: string | null;
  /** Positive byte limit for one inline tool result; 0 means each tool's own default. */
  tool_inline_limit?: number | null;
  /** Fold old oversized tool results once context grows by a step, preserving recent turns; absent or true means on. */
  tool_result_fold?: boolean | null;
  /** Automatically purge trash folders older than trash_retention_days; absent or false means manual only. */
  trash_auto_clean?: boolean | null;
  /** Days a trashed conversation is kept before auto-clean removes it; 1–365, default 30. */
  trash_retention_days?: number | null;
  /** Largest single inline image in bytes; absent uses the default (20 MB). */
  media_max_image_bytes?: number | null;
  /** Most images one request may carry; absent uses the default (12). */
  media_max_images_per_request?: number | null;
  /** Serialized request body byte limit; absent uses the default (32 MB). */
  media_max_request_body_bytes?: number | null;
  /** Optional percentage (e.g. 80, 85, 90, 95) of the context window that triggers auto-compaction; null uses the 85% default. */
  auto_compact_threshold?: number | null;
  /** Absolute path of the local application chosen as the custom file opener; empty means none. */
  file_opener_custom_app?: string | null;
  /** Optional explicit per-call retry count (0..999) across model wires; null means protocol defaults. */
  model_max_retries?: number | null;
  model_retry_budget_s?: number | null;
  /**
   * URL of the JSON search endpoint for the built-in `websearch` tool. It stands in for
   * `NEXON_SEARCH_URL` when that is unset; the key lives in the credential store, never here.
   */
  search_url?: string | null;
  /**
   * Whether the built-in web search is offered to models. Absent or true means on; false removes
   * `websearch` from the model-visible tool list rather than failing the call later.
   */
  websearch_enabled?: boolean | null;
  /** Whether the code index is on; absent or false means off (the three code_index_* tools are not offered). */
  code_index_enabled?: boolean | null;
  /** Whether an authorised project is indexed in the background when a session opens; absent or true means on. */
  code_index_auto_index?: boolean | null;
  /** Supported-language file count below which a project is not auto-indexed; default 30. */
  code_index_min_files?: number | null;
  /** Project file count above which a project is not auto-indexed; default 30000. */
  code_index_max_files?: number | null;
  /** Indexes unused for more days than this are removed by cleanup; 0 keeps them; default 90. */
  code_index_max_idle_days?: number | null;
  /** Total size limit of all indexes in MB, oldest removed first; 0 is no limit. */
  code_index_max_total_mb?: number | null;
  /**
   * Tool names the model must not be offered or run: a built-in name, or an MCP tool's
   * `mcp__<server>__<tool>`. Persisted so one choice survives a restart.
   */
  disabled_tools?: string[] | null;
  /**
   * Names of `default_false` skills the person turned on. Absent or empty means none: those
   * skills stay out of the system prompt, while `always` skills are listed as before. A name here
   * for a skill that is not installed is harmless and is kept for when it is.
   */
  enabled_skills?: string[] | null;
  /** Whether the page shows the model's reasoning text. The kernel never reads it. */
  show_thinking?: boolean | null;
  /** What Enter does while a turn is running: steer it, or queue the message for after it. The kernel never reads it. */
  send_while_running?: "steer" | "queue" | null;
  /** What clicking the desktop window close button does: ask, minimize to tray, or quit. The kernel never reads it. */
  close_action?: "ask" | "minimize" | "quit" | null;
  /** The page's text scale: one step smaller or larger than the design's own. The kernel never reads it. */
  font_scale?: "small" | "default" | "large" | null;
  /** Window-menu accelerators by action, saved by the shortcuts page. The kernel never reads it. */
  keybindings?: Record<string, string> | null;
  /** Sidebar project/category folds, saved in NEXON_HOME because localStorage follows the changing service port. */
  sidebar_fold?: {
    collapsed?: string[];
    categories?: { projects?: boolean; tasks?: boolean; dispatched?: boolean };
  } | null;
  /** Top-navigation order and hidden destinations, stored like the fold: global UI state the kernel never reads. */
  sidebar_layout?: { order?: string[]; hidden?: string[] } | null;
  /**
   * Remote code review state owned by the service: per-platform account display names and added
   * repositories, plus `platform:repo#number` → session id bindings. Tokens never live here.
   */
  code_review?: {
    connections?: { [platform: string]: { account?: string; repos?: string[] } };
    chats?: Record<string, string>;
    /** Independent worktree bindings for pull requests and issues, keyed by target. */
    worktrees?: Record<string, { sessionId: string; projectCwd: string; branch: string; headSha?: string }>;
    /** Authored pull request keys (`platform:repo#number`) kept reachable without an added repo. */
    authored?: string[];
  } | null;
  /** The project folder the new-task page starts in; null when the person chose a temporary workspace. */
  recent_project?: string | null;
  /** Which update feed to follow: the stable directory or the beta one. The kernel never reads it. */
  update_channel?: "stable" | "beta" | null;
  /** The update feed's base address, override for a mirror. Empty means the packaged feed. */
  update_url?: string | null;
  /**
   * The person's own permission rules, on top of the modes. Validated by the service before it is
   * written; read on every tool call, so a long list costs the gate, not the request.
   */
  permission_rules?: PermissionRule[] | null;
  /** Per-tool permission policy: auto, always_ask or always_allow; absent means auto. */
  tool_policies?: Record<string, "auto" | "always_ask" | "always_allow"> | null;
  /** Whether developer tools shortcuts and panel entry are enabled in packaged builds. */
  developer_mode?: boolean | null;
  /** Built-in colour palette: warm (default), frost, moss or dusk; light/dark stays in web_theme. */
  theme_preset?: string | null;
  /** Conversation width: narrow, standard (default) or wide. */
  message_width?: string | null;
  /** Reply line spacing: compact, default or relaxed. */
  message_line_height?: string | null;
  /** Code face: system (default), cascadia, jetbrains or fira. */
  code_font?: string | null;
  /** Code size: small, default or large. */
  code_font_size?: string | null;
  /** Terminal face: jetbrains (default), cascadia, system, or code (follow the code face). */
  terminal_font?: string | null;
  /** Motion preference: system (default), always or off. */
  reduce_motion?: string | null;
  /** Interface density: compact, comfortable (default) or spacious. */
  density?: string | null;
}

const SETTINGS_KEYS = new Set(SETTING_KEYS);

/** Version/migration contract for `<home>/settings.json`; legacy v0 files are plain objects. */
const SETTINGS_STORAGE: StorageSchema<Settings> = {
  name: "settings",
  currentVersion: 1,
  container: "inline",
  legacyVersion: 0,
  migrations: [{
    from: 0,
    to: 1,
    description: "add schema version metadata to settings",
    migrate: (data) => (isStorageRecord(data) ? { ...data } : data),
  }],
  validate: (data): data is Settings => isStorageRecord(data),
  invalidMessage: "settings.json does not hold an object",
};

function settingsFromStorage(raw: Record<string, unknown>): Settings {
  const out: Settings = {};
  for (const [k, v] of Object.entries(raw)) {
    if (SETTINGS_KEYS.has(k)) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

export function settingsPath(home = nexonHome()): string {
  return path.join(home, "settings.json");
}

export function loadSettings(home = nexonHome()): Settings {
  const result = readVersionedJson(settingsPath(home), SETTINGS_STORAGE);
  if (result.status !== "ok" || result.data === null) return {};
  return settingsFromStorage(result.data as unknown as Record<string, unknown>);
}

/** The tool names the person switched off, ignoring a hand-edited value of the wrong shape. */
export function disabledTools(home = nexonHome()): string[] {
  const value = loadSettings(home).disabled_tools;
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** Valid model-facing tool names: built-in identifiers and `mcp__<server>__<tool>`. */
const LOADED_TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/;
const LOADED_TOOL_LIMIT = 256;

/** Sanitises a persisted loaded-tool list: strings, valid names, unique, bounded. */
export function normalizeLoadedTools(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    if (!LOADED_TOOL_NAME.test(name) || out.includes(name)) continue;
    out.push(name);
    if (out.length >= LOADED_TOOL_LIMIT) break;
  }
  return out;
}

/**
 * Reads the loaded tool set for a session folder: the session record when it carries one, else
 * the small sidecar an Agent-only run writes. Missing or corrupt files mean no loaded tools.
 */
export function readLoadedToolsMetadata(sessionDir: string): string[] {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(sessionDir, "info.json"), "utf8")) as { loaded_tools?: unknown };
    if (info && typeof info === "object" && Array.isArray(info.loaded_tools)) {
      return normalizeLoadedTools(info.loaded_tools);
    }
  } catch {
    // No session record (an Agent-only session) or an unreadable one: try the sidecar.
  }
  try {
    const sidecar = JSON.parse(fs.readFileSync(path.join(sessionDir, "loaded-tools.json"), "utf8")) as { loaded_tools?: unknown };
    return normalizeLoadedTools(sidecar?.loaded_tools);
  } catch {
    return [];
  }
}

/**
 * Persists the loaded tool set beside the transcript. The sidecar keeps Agent-only sessions
 * restartable; when a session record exists its `loaded_tools` field is updated under the same
 * lock the store uses, so the controller and a direct Agent run never disagree.
 */
export function writeLoadedToolsMetadata(sessionDir: string, tools: readonly string[]): void {
  const names = normalizeLoadedTools(tools);
  const infoFile = path.join(sessionDir, "info.json");
  try {
    if (fs.existsSync(infoFile)) {
      withFileLock(infoFile, () => {
        const result = readVersionedJson(infoFile, SESSION_RECORD_STORAGE, { backupCorrupt: false });
        if (result.status !== "ok" || result.data === null || typeof result.data.id !== "string") return;
        const record: Record<string, unknown> = { ...(result.data as unknown as Record<string, unknown>) };
        if (names.length > 0) record.loaded_tools = names;
        else delete record.loaded_tools;
        writeVersionedJson(infoFile, SESSION_RECORD_STORAGE, record as unknown as SessionRecord);
      });
    }
  } catch {
    // The controller's patch remains authoritative; the sidecar below still records the set.
  }
  const sidecar = path.join(sessionDir, "loaded-tools.json");
  try {
    if (names.length > 0) atomicWriteJson(sidecar, { loaded_tools: names });
    else if (fs.existsSync(sidecar)) fs.rmSync(sidecar, { force: true });
  } catch {
    // A failed sidecar write only costs a direct Agent restart its loaded set.
  }
}

/** The `default_false` skills the person turned on, ignoring a hand-edited value of the wrong shape. */
export function enabledSkills(home = nexonHome()): string[] {
  const value = loadSettings(home).enabled_skills;
  return Array.isArray(value)
    ? value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "")
    : [];
}

/**
 * Whether `settings.json` can be read at all. `loadSettings` answers an empty object for a file it
 * cannot read, which is the right default for a setting; a safety rule that lives in the same file
 * must be able to tell "no key" from "the file is broken", so this reports the difference.
 */
export function settingsFileProblem(home = nexonHome()): string | null {
  const file = settingsPath(home);
  const result = readVersionedJson(file, SETTINGS_STORAGE);
  if (result.status === "ok" || result.status === "missing") return null;
  if (result.status === "unreadable") {
    return `settings.json could not be read (${result.code ?? "error"})`;
  }
  return result.error ?? "settings.json could not be read";
}

/** The dispatch modes a person may store; any other stored value fails closed to `off`. */
export const SUBAGENT_DISPATCH_MODES = ["auto", "on_request", "off"] as const;
export type SubagentDispatchMode = (typeof SUBAGENT_DISPATCH_MODES)[number];

export interface ResolvedDispatchMode {
  mode: SubagentDispatchMode;
  /** True only when the person stored an explicit legal value. */
  configured: boolean;
  /** Why an unusable stored value or file could not be honored; null when there is none. */
  diagnostic: string | null;
}

/** One bounded line of an unusable stored value, for the diagnostic shown back to the person. */
function echoSettingValue(value: unknown): string {
  const raw = typeof value === "string" ? JSON.stringify(value) : String(value);
  const line = oneLine(raw);
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

/**
 * The dispatch mode that takes effect for a new run, read from `<home>/settings.json`.
 *
 * A missing key is "no preference" and resolves to `auto`. An explicit legal value is kept. An
 * illegal value, and a settings file that cannot be read at all, both resolve to `off` with a
 * diagnostic: a damaged file must not be mistaken for "unconfigured" and silently grant
 * autonomous delegation.
 */
export function resolveDispatchMode(home = nexonHome()): ResolvedDispatchMode {
  const problem = settingsFileProblem(home);
  if (problem !== null) {
    return { mode: "off", configured: false, diagnostic: problem };
  }
  const raw = loadSettings(home).subagent_dispatch_mode;
  if (raw === undefined || raw === null) {
    return { mode: "auto", configured: false, diagnostic: null };
  }
  if (typeof raw === "string" && (SUBAGENT_DISPATCH_MODES as readonly string[]).includes(raw)) {
    return { mode: raw as SubagentDispatchMode, configured: true, diagnostic: null };
  }
  return {
    mode: "off",
    configured: false,
    diagnostic: `subagent_dispatch_mode is ${echoSettingValue(raw)}; expected auto, on_request or off. Autonomous dispatch is off until it is fixed.`,
  };
}

export function saveSettings(changes: Record<string, unknown>, home = nexonHome()): Settings {
  if (Object.prototype.hasOwnProperty.call(changes, "subagent_dispatch_mode")) {
    const key = path.resolve(home);
    dispatchEpochs.set(key, (dispatchEpochs.get(key) ?? 0) + 1);
  }
  const file = settingsPath(home);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  return withFileLock(file, () => {
    const read = readVersionedJson(file, SETTINGS_STORAGE);
    if (read.status === "corrupt" || read.status === "unsupported" || read.status === "unreadable") {
      // A damaged or newer-version file is in read-only recovery: keep its bytes and backup path
      // for the person instead of replacing it with a partial settings object.
      throw new Error(`${read.error ?? "settings.json could not be read"}; refusing to overwrite settings.json`);
    }
    const current = read.status === "ok" && read.data !== null
      ? settingsFromStorage(read.data as unknown as Record<string, unknown>)
      : {};
    const next: Record<string, unknown> = { ...current };
    for (const [k, v] of Object.entries(changes)) {
      if (!SETTINGS_KEYS.has(k)) continue;
      if (v === null || v === undefined) delete next[k];
      else next[k] = v;
    }
    // Prompt prediction and next-question both ask the model what comes next and never run
    // together. A settings write is the single place the rule holds, whatever client made it.
    if (next.prompt_prediction === true && next.next_question === true) {
      if (changes.prompt_prediction === true) delete next.next_question;
      else delete next.prompt_prediction;
    }
    writeVersionedJson(file, SETTINGS_STORAGE, next as unknown as Settings);
    return next as Settings;
  });
}

/** Monotonic epoch bumped whenever the dispatch mode setting is written (even off then back on). */
const dispatchEpochs = new Map<string, number>();

/** The dispatch admission epoch for a home: a queued request from an older epoch is stale. */
export function dispatchAdmissionEpoch(home = nexonHome()): number {
  return dispatchEpochs.get(path.resolve(home)) ?? 0;
}

/** Path of the per-folder settings file; only read in a trusted folder. */
export function projectSettingsPath(cwd: string): string {
  return path.join(cwd, ".nexon", "settings.json");
}

const PROJECT_SETTINGS_MAX_BYTES = 256 * 1024;

/** Reject symlinks, non-regular files, oversized files and paths resolving outside `<cwd>/.nexon`. */
function projectSettingsFileProblem(cwd: string): { ok: true; file: string } | { ok: false; missing?: boolean; error?: string; file: string } {
  const file = projectSettingsPath(cwd);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, missing: true, file };
    return { ok: false, error: `cannot inspect the folder settings file (${(err as NodeJS.ErrnoException).code ?? "error"})`, file };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, error: "the folder settings file is not a regular file", file };
  }
  if (stat.size > PROJECT_SETTINGS_MAX_BYTES) {
    return { ok: false, error: `the folder settings file is too large (${stat.size} bytes)`, file };
  }
  try {
    const realFile = fs.realpathSync.native(file);
    const realCwd = fs.realpathSync.native(cwd);
    const root = path.join(realCwd, ".nexon");
    const relative = path.relative(root, realFile);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      return { ok: false, error: "the folder settings file resolves outside the folder's .nexon directory", file };
    }
  } catch (err) {
    return { ok: false, error: `the folder settings file path cannot be resolved (${err instanceof Error ? err.message : String(err)})`, file };
  }
  return { ok: true, file };
}

function readProjectSettingsFile(cwd: string):
  | { state: "missing"; file: string }
  | { state: "ok"; file: string; raw: unknown }
  | { state: "error"; file: string; error: string } {
  const checked = projectSettingsFileProblem(cwd);
  if (!checked.ok) {
    if (checked.missing) return { state: "missing", file: checked.file };
    return { state: "error", file: checked.file, error: checked.error ?? "unreadable" };
  }
  let text: string;
  try {
    text = fs.readFileSync(checked.file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      state: "error",
      file: checked.file,
      error: code ?? (err instanceof Error ? err.message : String(err)),
    };
  }
  try {
    return { state: "ok", file: checked.file, raw: JSON.parse(text) };
  } catch (err) {
    return {
      state: "error",
      file: checked.file,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Remove one key from a trusted folder's `.nexon/settings.json`, restoring inheritance from the
 * user setting or the default. A corrupt file is left untouched (read-only recovery): the person
 * sees the diagnostic and fixes the file rather than losing its other keys.
 */
export function clearProjectSettingOverride(
  cwd: string,
  home: string,
  key: string,
): { ok: true; removed: boolean; path: string } | { ok: false; error: string } {
  if (!isProjectSettingKey(key)) return { ok: false, error: `${key} is not a setting a folder may override.` };
  if (!isTrusted(cwd, home)) return { ok: false, error: "The folder is not trusted, so its settings are not edited here." };
  const file = projectSettingsPath(cwd);
  const initial = readProjectSettingsFile(cwd);
  if (initial.state === "missing") return { ok: true, removed: false, path: file };
  if (initial.state === "error") {
    return { ok: false, error: `The folder settings file could not be edited: ${initial.error}` };
  }
  try {
    return withFileLock(file, () => {
      const read = readProjectSettingsFile(cwd);
      if (read.state === "missing") return { ok: true as const, removed: false, path: file };
      if (read.state === "error") return { ok: false as const, error: `The folder settings file could not be read: ${read.error}` };
      const parsed = read.raw;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false as const, error: "The folder settings file does not hold an object; it was left untouched." };
      }
      const record = parsed as Record<string, unknown>;
      if (!(key in record)) return { ok: true as const, removed: false, path: file };
      delete record[key];
      if (Object.keys(record).length === 0) fs.rmSync(file, { force: true });
      else atomicWriteJson(file, record);
      return { ok: true as const, removed: true, path: file };
    });
  } catch (err) {
    return { ok: false, error: `The folder settings file could not be edited: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Apply a project array entry list to the inherited value: `+name` adds, `-name` removes. */
function applyIncrementalArray(base: readonly string[], entries: readonly string[]): string[] {
  const plain = entries.filter((entry) => !entry.startsWith("+") && !entry.startsWith("-"));
  const out = plain.length > 0 ? [...plain] : [...base];
  for (const entry of entries) {
    if (entry.startsWith("+")) {
      const name = entry.slice(1);
      if (name && !out.includes(name)) out.push(name);
    } else if (entry.startsWith("-")) {
      const name = entry.slice(1);
      const at = out.indexOf(name);
      if (at >= 0) out.splice(at, 1);
    }
  }
  return out;
}

export interface ProjectSettingsResult {
  /** Valid values the project file supplied, merged over the user values for this folder. */
  values: Settings;
  /** Keys this project overrode (or incrementally changed). */
  sources: Record<string, "user" | "project" | "default">;
  diagnostics: string[];
  path: string;
}

/**
 * Read the folder's `.nexon/settings.json` and merge the keys it may override over the user's
 * settings. Only a trusted folder is read; an untrusted or missing file contributes nothing and
 * is not reported as an error. Invalid entries are ignored with a diagnostic rather than failing
 * the whole page.
 */
export function loadEffectiveSettings(cwd: string, home = nexonHome()): ProjectSettingsResult {
  const user = loadSettings(home);
  const values: Settings = { ...user };
  const sources: Record<string, "user" | "project" | "default"> = {};
  for (const key of Object.keys(user)) sources[key] = "user";
  const diagnostics: string[] = [];
  const file = cwd ? projectSettingsPath(cwd) : "";
  let raw: unknown = null;
  let trusted = false;
  if (file) {
    try {
      trusted = isTrusted(cwd, home);
    } catch {
      trusted = false;
    }
  }
  if (file && trusted) {
    const read = readProjectSettingsFile(cwd);
    if (read.state === "ok") raw = read.raw;
    else if (read.state === "error") diagnostics.push(`The folder settings file could not be read: ${read.error}`);
  } else if (file) {
    try {
      if (fs.existsSync(file)) diagnostics.push("Folder settings were ignored because the folder is not trusted.");
    } catch {
      // A path that cannot be checked contributes nothing.
    }
  }
  if (raw !== null) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      diagnostics.push("The folder settings file does not hold an object.");
    } else {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!SETTINGS_KEYS.has(key)) {
          diagnostics.push(`${key} is not a setting.`);
          continue;
        }
        if (!isProjectSettingKey(key)) {
          diagnostics.push(`${key} cannot be overridden by a folder.`);
          continue;
        }
        const field = SETTINGS_SCHEMA[key];
        if (value === null || value === undefined) {
          delete (values as Record<string, unknown>)[key];
          sources[key] = "project";
          continue;
        }
        if (field?.kind === "array") {
          if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
            diagnostics.push(`${key} must be an array of strings.`);
            continue;
          }
          const base = Array.isArray((user as Record<string, unknown>)[key])
            ? ((user as Record<string, unknown>)[key] as unknown[]).filter((entry): entry is string => typeof entry === "string")
            : [];
          if (field.incremental) {
            const entries = value.map((entry) => String(entry).trim()).filter(Boolean);
            const cleaned = entries.map((entry) => (entry.startsWith("+") || entry.startsWith("-") ? entry.slice(1).trim() : entry));
            if (cleaned.some((entry) => entry === "")) {
              diagnostics.push(`${key} has an empty entry.`);
              continue;
            }
            (values as Record<string, unknown>)[key] = applyIncrementalArray(base, entries);
          } else {
            (values as Record<string, unknown>)[key] = value;
          }
          sources[key] = "project";
          continue;
        }
        const reason = validateSettingValue(key, value);
        if (reason) {
          diagnostics.push(reason);
          continue;
        }
        (values as Record<string, unknown>)[key] = value;
        sources[key] = "project";
      }
    }
  }
  return { values, sources, diagnostics, path: file };
}
