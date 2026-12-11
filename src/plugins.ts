/**
 * Plugins package four existing extension points — MCP servers, skills, commands and hooks —
 * under one folder carrying a `plugin.json` manifest. This module owns the on-disk side only:
 * manifest validation, listing, preview / install, enable / disable / remove and the state file.
 * Merge into the MCP, skill, command and hook loaders happens in the callers, from
 * `pluginContributions`.
 *
 * Two boundaries shape the code below:
 * - A project folder's plugins arrive with the repository, so they are listed but blocked until
 *   the folder is trusted, and an untrusted one never shadows a user plugin of the same name.
 * - A plugin contributes files, so every path it names is resolved against its own folder and
 *   must stay inside it, with links followed (the rule is `insideRoot` in `boundary.ts`).
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { insideRoot } from "./boundary.js";
import { withFileLock } from "./session.js";
import { atomicWriteJson, restrictFileToCurrentUser } from "./providers/store.js";

export type PluginScope = "user" | "project";

export interface PluginManifest {
  name: string;
  version: string;
  description?: string;
  /**
   * The host surfaces this plugin uses. Absent means it is offered every surface the host has;
   * a name this host does not provide blocks the plugin, and the reason names the missing one.
   */
  capabilities?: string[];
  /** Each value is one server config, the same shape as an entry of `mcp.json`'s `mcpServers`. */
  mcpServers?: Record<string, unknown>;
  /** Folders holding skills / commands, and hook files; relative to the plugin root. */
  skills?: string[];
  commands?: string[];
  hooks?: string[];
}

export interface Plugin {
  name: string;
  version: string;
  description?: string;
  /** Absolute path of the plugin folder. */
  dir: string;
  scope: PluginScope;
  enabled: boolean;
  /** Where a user plugin was installed from; "" for a project plugin. */
  source: string;
  /** Why it contributes nothing although it is on disk. */
  blocked?: string;
  manifest: PluginManifest;
}

export interface PluginLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxManifestBytes: number;
}

export interface PluginOptions {
  cwd?: string;
  home?: string;
  /** A project folder's plugins are listed but blocked until the folder is trusted. */
  trusted?: boolean;
  /** How a git source is fetched into a folder. Default: `git clone --depth 1 -- <url> <dir>` through execFile (argument array, no shell). */
  clone?: (url: string, dir: string) => Promise<void>;
  /** Overrides for the exported PLUGIN_LIMITS, for tests. */
  limits?: Partial<PluginLimits>;
  /**
   * What the preview showed, for an install: the source must still hold exactly those bytes. A
   * source that changed between the two steps is refused, so what is installed is what was read.
   */
  expectDigest?: string;
}

export class PluginError extends Error {
  readonly status: 400 | 403 | 404 | 409;

  constructor(status: 400 | 403 | 404 | 409, message: string) {
    super(message);
    this.name = "PluginError";
    this.status = status;
  }
}

export const PLUGIN_LIMITS: PluginLimits = Object.freeze({
  maxFiles: 5_000,
  maxFileBytes: 5 * 1024 * 1024,
  maxTotalBytes: 50 * 1024 * 1024,
  maxManifestBytes: 1 * 1024 * 1024,
});

/** A preview is a decision aid, not a file browser: beyond this the list is cut, not rejected. */
const PREVIEW_FILE_LIMIT = 2_000;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_VERSION_CHARS = 64;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_PATH_ENTRIES = 32;
const MAX_PATH_CHARS = 200;
/** A declared surface list is bounded like the path lists; unknown names are kept so they can be reported. */
const MAX_CAPABILITIES = 16;
const MAX_CAPABILITY_CHARS = 64;

/**
 * The surfaces this host provides. A plugin names the ones it uses; the host only offers those,
 * and a name outside this list is a blocked plugin with the name in the reason rather than a
 * silent no-op.
 */
export const PLUGIN_CAPABILITIES = ["mcp", "skills", "commands", "hooks"] as const;
export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];
const STATE_MODE = 0o600;
const CLONE_TIMEOUT_MS = 120_000;
/** Kept next to the plugin command so every refusal says the same thing. */
const SOURCE_REASON = "install source must be an existing local folder or an https:// git URL";
const UNTRUSTED_REASON = "the project folder is not trusted; its plugins are not loaded";

interface PluginStateEntry {
  enabled: boolean;
  source: string;
}

type PluginState = Record<string, PluginStateEntry>;

interface FetchedSource {
  /** Folder holding `plugin.json`; the source itself for a local folder. */
  root: string;
  /** True when a git clone produced the folder, whose `.git` metadata is not plugin content. */
  cloned: boolean;
  /** Removes the temporary clone; a no-op for a local folder read in place. */
  dispose: () => void;
}

function nexonHome(opts?: PluginOptions): string {
  return opts?.home ?? process.env.NEXON_HOME ?? path.join(os.homedir(), ".nexon");
}

function limitsOf(opts?: PluginOptions): PluginLimits {
  return { ...PLUGIN_LIMITS, ...opts?.limits };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function pluginsPath(home: string): string {
  return path.join(home, "plugins.json");
}

/* -------------------------------------------------------------------------- */
/* manifest validation                                                         */
/* -------------------------------------------------------------------------- */

function manifestError(field: string, problem: string): PluginError {
  return new PluginError(400, `plugin.json: ${JSON.stringify(field)} ${problem}`);
}

/** A manifest path is only ever joined to the plugin folder, never treated as a location of its own. */
function isRelativeInside(value: string): boolean {
  if (value.includes("\0")) return false;
  if (value.startsWith("/") || value.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  if (path.isAbsolute(value)) return false;
  return !value.split(/[\\/]+/).some((segment) => segment === "..");
}

function manifestPaths(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw manifestError(field, "must be an array of relative paths");
  if (raw.length > MAX_PATH_ENTRIES) {
    throw manifestError(field, `must have at most ${MAX_PATH_ENTRIES} entries`);
  }
  return raw.map((value, index) => {
    const fieldPath = `${field}[${index}]`;
    if (typeof value !== "string") throw manifestError(fieldPath, "must be a string");
    if (value.length === 0) throw manifestError(fieldPath, "must not be empty");
    if (value.length > MAX_PATH_CHARS) {
      throw manifestError(fieldPath, `must be at most ${MAX_PATH_CHARS} characters`);
    }
    if (!isRelativeInside(value)) {
      throw manifestError(fieldPath, "must be a relative path inside the plugin");
    }
    return value;
  });
}

function validateManifest(raw: unknown): PluginManifest {
  if (!isRecord(raw)) throw new PluginError(400, "plugin.json: must be a JSON object");

  const name = raw.name;
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    throw manifestError("name", `must match ${String(NAME_RE)}`);
  }
  const version = raw.version;
  if (
    typeof version !== "string" ||
    version.length === 0 ||
    version.length > MAX_VERSION_CHARS
  ) {
    throw manifestError("version", `must be a non-empty string of at most ${MAX_VERSION_CHARS} characters`);
  }
  const manifest: PluginManifest = { name, version };

  if (raw.description !== undefined) {
    if (typeof raw.description !== "string" || raw.description.length > MAX_DESCRIPTION_CHARS) {
      throw manifestError("description", `must be a string of at most ${MAX_DESCRIPTION_CHARS} characters`);
    }
    manifest.description = raw.description;
  }

  if (raw.mcpServers !== undefined) {
    if (!isRecord(raw.mcpServers)) throw manifestError("mcpServers", "must be an object");
    // Deeper validation (command/url/type) belongs to the MCP parser; here a value that is not a
    // plain object would reach that parser as an invalid entry, so it is refused at the source.
    for (const [server, config] of Object.entries(raw.mcpServers)) {
      if (!isRecord(config)) throw manifestError(`mcpServers.${server}`, "must be an object");
    }
    manifest.mcpServers = raw.mcpServers;
  }

  // Shape only: a name this host does not know is not a malformed manifest, it is a plugin asking
  // for a surface the host lacks. That is decided at list / install time so the reason can name it.
  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities)) {
      throw manifestError("capabilities", "must be an array of capability names");
    }
    if (raw.capabilities.length > MAX_CAPABILITIES) {
      throw manifestError("capabilities", `must have at most ${MAX_CAPABILITIES} entries`);
    }
    const declared: string[] = [];
    raw.capabilities.forEach((value, index) => {
      const field = `capabilities[${index}]`;
      if (typeof value !== "string" || value.length === 0 || value.length > MAX_CAPABILITY_CHARS) {
        throw manifestError(field, `must be a non-empty string of at most ${MAX_CAPABILITY_CHARS} characters`);
      }
      if (!declared.includes(value)) declared.push(value);
    });
    manifest.capabilities = declared;
  }

  const skills = manifestPaths(raw.skills, "skills");
  if (skills !== undefined) manifest.skills = skills;
  const commands = manifestPaths(raw.commands, "commands");
  if (commands !== undefined) manifest.commands = commands;
  const hooks = manifestPaths(raw.hooks, "hooks");
  if (hooks !== undefined) manifest.hooks = hooks;

  return manifest;
}

function readManifestFile(dir: string, limits: PluginLimits): PluginManifest {
  const file = path.join(dir, "plugin.json");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new PluginError(400, "plugin.json: missing from the plugin folder");
    }
    throw new PluginError(400, `plugin.json: cannot read: ${errorMessage(err)}`);
  }
  // lstat, not stat: a manifest that is a link to a file elsewhere is not the plugin's manifest.
  if (!stat.isFile()) throw new PluginError(400, "plugin.json: not a regular file");
  if (stat.size > limits.maxManifestBytes) {
    throw new PluginError(400, `plugin.json: manifest is larger than ${limits.maxManifestBytes} bytes`);
  }
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new PluginError(400, `plugin.json: cannot read: ${errorMessage(err)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new PluginError(400, `plugin.json: invalid JSON: ${errorMessage(err)}`);
  }
  return validateManifest(raw);
}

export function readPluginManifest(dir: string): PluginManifest {
  return readManifestFile(dir, PLUGIN_LIMITS);
}

/** The surfaces a plugin asks for: its own list, or every surface this host has. */
export function declaredCapabilities(manifest: PluginManifest): string[] {
  return manifest.capabilities ?? [...PLUGIN_CAPABILITIES];
}

/** The declared surfaces this host does not provide, in manifest order. */
export function unsupportedCapabilities(manifest: PluginManifest): string[] {
  const known = new Set<string>(PLUGIN_CAPABILITIES);
  return declaredCapabilities(manifest).filter((name) => !known.has(name));
}

/** The sentence a refused plugin carries; null when every declared surface is provided. */
function capabilityRefusal(manifest: PluginManifest): string | null {
  const missing = unsupportedCapabilities(manifest);
  if (!missing.length) return null;
  const named = missing.map((name) => JSON.stringify(name)).join(", ");
  return `plugin.json: this host does not provide ${named}`;
}

/* -------------------------------------------------------------------------- */
/* state file                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * A state file that does not parse or is not an object is an error, not "no plugins enabled":
 * silently resetting it would drop every enable flag the person set. The message names the file
 * so the problem is visible in the settings page.
 */
function readStateFile(file: string): PluginState {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new PluginError(400, `${file}: cannot read plugin state: ${errorMessage(err)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new PluginError(400, `${file}: invalid JSON: ${errorMessage(err)}`);
  }
  if (!isRecord(raw)) throw new PluginError(400, `${file}: plugin state must be a JSON object`);
  const state: PluginState = {};
  for (const [name, value] of Object.entries(raw)) {
    // Entries written by a newer version may carry more fields; only these two are authoritative.
    if (!isRecord(value)) continue;
    state[name] = {
      enabled: value.enabled !== false,
      source: typeof value.source === "string" ? value.source : "",
    };
  }
  return state;
}

function writeStateFile(file: string, state: PluginState): void {
  // The temporary file is closed to other accounts before anything is written into it, as the
  // other configuration files are: the state carries the sources plugins were installed from.
  atomicWriteJson(file, state, STATE_MODE, { secureWindows: true });
  restrictFileToCurrentUser(file, STATE_MODE);
}

/** Read-modify-write under the cross-process lock, so two settings actions cannot drop each other. */
function updateState(home: string, mutate: (state: PluginState) => void): void {
  const file = pluginsPath(home);
  withFileLock(file, () => {
    const state = readStateFile(file);
    mutate(state);
    writeStateFile(file, state);
  });
}

/* -------------------------------------------------------------------------- */
/* listing                                                                     */
/* -------------------------------------------------------------------------- */

/** A plugin folder is identified by its directory name, the same name enable / remove act on. */
function pluginFolder(root: string, name: string): string | null {
  if (name === "" || name === "." || name === "..") return null;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return null;
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, name);
  return path.dirname(target) === resolvedRoot ? target : null;
}

function isRealDirectory(target: string): boolean {
  try {
    // lstat: a link to a directory is not itself a plugin folder this module may manage.
    return fs.lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

function listedPlugin(
  dir: string,
  name: string,
  scope: PluginScope,
  state: PluginState,
  limits: PluginLimits,
): Plugin {
  const entry = scope === "user" ? state[name] : undefined;
  const source = entry?.source ?? "";
  const enabled = scope === "user" ? entry?.enabled !== false : true;
  try {
    const manifest = readManifestFile(dir, limits);
    const base = {
      name,
      version: manifest.version,
      ...(manifest.description !== undefined ? { description: manifest.description } : {}),
      dir: path.resolve(dir),
      scope,
      source,
    };
    // A plugin that asks for a surface this host does not have contributes nothing, and says so
    // by name: quietly offering the rest would run part of a contract nobody agreed to.
    const refusal = capabilityRefusal(manifest);
    if (refusal !== null) {
      return { ...base, enabled: false, blocked: refusal, manifest };
    }
    return { ...base, enabled, manifest };
  } catch (err) {
    if (!(err instanceof PluginError)) throw err;
    // One broken plugin must not hide the others, so the failure becomes an entry of its own.
    return {
      name,
      version: "",
      dir: path.resolve(dir),
      scope,
      enabled: false,
      source,
      blocked: err.message,
      manifest: { name, version: "" },
    };
  }
}

function listScope(
  pluginsDir: string,
  scope: PluginScope,
  state: PluginState,
  limits: PluginLimits,
): Plugin[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new PluginError(400, `${pluginsDir}: cannot list plugins: ${errorMessage(err)}`);
  }
  const found: Plugin[] = [];
  for (const entry of entries) {
    // Non-directories (a stray file, a symlink) are not plugin folders to list or manage.
    if (!entry.isDirectory()) continue;
    // A staging folder is an install in progress, not a plugin: it has no manifest yet, and
    // listing it would show a broken row for something that is renamed into place a moment later.
    if (entry.name.startsWith(".staging-")) continue;
    found.push(listedPlugin(path.join(pluginsDir, entry.name), entry.name, scope, state, limits));
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  return found;
}

export function listPlugins(opts?: PluginOptions): Plugin[] {
  const home = nexonHome(opts);
  const cwd = path.resolve(opts?.cwd ?? process.cwd());
  const limits = limitsOf(opts);
  const state = readStateFile(pluginsPath(home));
  const user = listScope(path.join(home, "plugins"), "user", state, limits);
  const project = listScope(path.join(cwd, ".nexon", "plugins"), "project", {}, limits);

  const trusted = opts?.trusted === true;
  const userNames = new Set(user.map((plugin) => plugin.name));
  const visibleProject: Plugin[] = [];
  for (const plugin of project) {
    // An untrusted folder contributes nothing, including a plugin that shares a user plugin's
    // name: showing it would shadow the user's own entry with a folder nobody vouched for.
    if (!trusted && userNames.has(plugin.name)) continue;
    visibleProject.push(trusted ? plugin : { ...plugin, enabled: false, blocked: UNTRUSTED_REASON });
  }
  return [...user, ...visibleProject];
}

/** Listing for the four loaders: a broken plugin store must not take the user's own config down. */
export function listPluginsSafe(opts?: PluginOptions): Plugin[] {
  try {
    return listPlugins(opts);
  } catch {
    return [];
  }
}

/* -------------------------------------------------------------------------- */
/* sources, file trees and install                                             */
/* -------------------------------------------------------------------------- */

function httpsSource(source: string): URL | null {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname === "") return null;
  return url;
}

/**
 * A URL shown in an error or stored as a source never carries credentials: not in the userinfo,
 * and not in the query string or fragment either, where a signed link or a token keeps them.
 */
function withoutCredentials(url: URL): string {
  const copy = new URL(url.toString());
  copy.username = "";
  copy.password = "";
  copy.search = "";
  copy.hash = "";
  return copy.toString();
}

type LocalSource =
  | { kind: "directory"; path: string }
  | { kind: "not-a-directory" }
  | { kind: "missing" };

function localSource(source: string): LocalSource {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(source);
  } catch {
    return { kind: "missing" };
  }
  return stat.isDirectory() ? { kind: "directory", path: path.resolve(source) } : { kind: "not-a-directory" };
}

const execFileAsync = promisify(execFile);

async function gitClone(url: string, dir: string): Promise<void> {
  // An argument array, never a shell: the URL is data.
  await execFileAsync("git", ["clone", "--depth", "1", "--", url, dir], {
    windowsHide: true,
    timeout: CLONE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
}

async function fetchSource(source: string, opts?: PluginOptions): Promise<FetchedSource> {
  const trimmed = source.trim();
  const local = trimmed === "" ? { kind: "missing" as const } : localSource(trimmed);
  if (local.kind === "directory") return { root: local.path, cloned: false, dispose: () => {} };
  if (local.kind === "not-a-directory") throw new PluginError(403, SOURCE_REASON);

  const url = httpsSource(trimmed);
  if (!url) throw new PluginError(403, SOURCE_REASON);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-plugin-"));
  const dispose = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A leftover temp folder is not worth masking the reason the fetch failed.
    }
  };
  try {
    await (opts?.clone ?? gitClone)(url.href, dir);
    return { root: dir, cloned: true, dispose };
  } catch (err) {
    dispose();
    throw new PluginError(400, `could not fetch ${withoutCredentials(url)}: ${errorMessage(err)}`);
  }
}

/**
 * Validates a source tree and returns its files as sorted, `/`-separated relative paths.
 * Links are refused rather than followed: an install copies contents into another folder, and a
 * link would carry whatever it points at into the plugin. `.git` belongs to a clone, not to the
 * plugin, so it is skipped for a cloned source.
 */
function sourceFiles(root: string, limits: PluginLimits, cloned: boolean): string[] {
  const files: string[] = [];
  let count = 0;
  let total = 0;

  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw new PluginError(400, `cannot read source folder ${rel === "" ? "." : rel}: ${errorMessage(err)}`);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (cloned && entry.name === ".git") continue;
      const absolute = path.join(dir, entry.name);
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absolute);
      } catch (err) {
        throw new PluginError(400, `cannot read source entry ${child}: ${errorMessage(err)}`);
      }
      if (stat.isSymbolicLink()) {
        throw new PluginError(400, `source contains a symlink or junction: ${child}`);
      }
      if (stat.isDirectory()) {
        walk(absolute, child);
        continue;
      }
      if (!stat.isFile()) {
        throw new PluginError(400, `source contains an entry that is not a regular file or directory: ${child}`);
      }
      count += 1;
      if (count > limits.maxFiles) {
        throw new PluginError(400, `source has more than ${limits.maxFiles} files`);
      }
      if (stat.size > limits.maxFileBytes) {
        throw new PluginError(400, `file is larger than ${limits.maxFileBytes} bytes: ${child}`);
      }
      total += stat.size;
      if (total > limits.maxTotalBytes) {
        throw new PluginError(400, `source is larger than ${limits.maxTotalBytes} bytes in total`);
      }
      files.push(child);
    }
  };

  walk(root, "");
  files.sort();
  return files;
}

/** Only files are copied; an empty folder carries no extension point, so it is not recreated. */
function copySourceFiles(sourceRoot: string, destRoot: string, files: string[]): void {
  for (const rel of files) {
    const parts = rel.split("/");
    const from = path.join(sourceRoot, ...parts);
    const to = path.join(destRoot, ...parts);
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    fs.copyFileSync(from, to);
  }
}

/**
 * A fingerprint of exactly the bytes an install would copy: each file's relative path and its
 * contents, in the order the walker produced. Preview and install each compute it over the source
 * they fetched, so an install that follows a preview can refuse a source that changed in between
 * — a remote branch that moved, or a local folder someone edited while the preview was open.
 */
function sourceDigest(root: string, files: string[]): string {
  const hash = createHash("sha256");
  for (const rel of files) {
    let content: Buffer;
    try {
      content = fs.readFileSync(path.join(root, ...rel.split("/")));
    } catch (err) {
      throw new PluginError(400, `cannot read source file ${rel}: ${errorMessage(err)}`);
    }
    // The length-prefixed name keeps two different file layouts from hashing the same.
    hash.update(`${rel.length}:${rel}\u0000${content.length}:`);
    hash.update(content);
  }
  return hash.digest("hex");
}

function removeQuietly(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Best effort: the caller's original failure is the one worth reporting.
  }
}

export async function previewPlugin(
  source: string,
  opts?: PluginOptions,
): Promise<{
  manifest: PluginManifest;
  files: string[];
  contributes: PluginContributes;
  digest: string;
}> {
  const limits = limitsOf(opts);
  const fetched = await fetchSource(source, opts);
  try {
    const manifest = readManifestFile(fetched.root, limits);
    const refusal = capabilityRefusal(manifest);
    if (refusal !== null) throw new PluginError(400, refusal);
    const files = sourceFiles(fetched.root, limits, fetched.cloned);
    return {
      manifest,
      files: files.slice(0, PREVIEW_FILE_LIMIT),
      contributes: resolvedContributes(fetched.root, manifest),
      digest: sourceDigest(fetched.root, files),
    };
  } finally {
    fetched.dispose();
  }
}

/** What one plugin brings, as the names of the parts that would really load from its folder. */
export interface PluginContributes {
  mcpServers: string[];
  skills: string[];
  commands: string[];
  hooks: string[];
}

/**
 * The manifest's paths that resolve in a plugin's folder, by the same rule `pluginContributions`
 * applies to an installed plugin: a skills or commands entry is a folder, a hooks entry a file,
 * and one that is missing or of the other kind contributes nothing. Counting the manifest alone
 * would let a preview promise parts the installed row then shows as absent.
 */
function resolvedContributes(root: string, manifest: PluginManifest): PluginContributes {
  // The declared list is the callable surface: a manifest that names only some of the parts it
  // carries still hands over only those, so the preview promises exactly what the host would load.
  const declared = new Set(declaredCapabilities(manifest));
  return {
    mcpServers: declared.has("mcp") ? Object.keys(manifest.mcpServers ?? {}) : [],
    skills: declared.has("skills")
      ? (manifest.skills ?? []).filter((rel) => existingTarget(root, rel, "directory") !== null)
      : [],
    commands: declared.has("commands")
      ? (manifest.commands ?? []).filter((rel) => existingTarget(root, rel, "directory") !== null)
      : [],
    hooks: declared.has("hooks")
      ? (manifest.hooks ?? []).filter((rel) => existingTarget(root, rel, "file") !== null)
      : [],
  };
}

export async function installPlugin(source: string, opts?: PluginOptions): Promise<{ name: string }> {
  const home = nexonHome(opts);
  const limits = limitsOf(opts);
  const fetched = await fetchSource(source, opts);
  try {
    const manifest = readManifestFile(fetched.root, limits);
    const refusal = capabilityRefusal(manifest);
    if (refusal !== null) throw new PluginError(400, refusal);
    const files = sourceFiles(fetched.root, limits, fetched.cloned);
    // A preview is what the person decided on; installing something else would make the decision
    // meaningless. Only checked when the caller carried a digest, so a direct install still works.
    if (opts?.expectDigest !== undefined && sourceDigest(fetched.root, files) !== opts.expectDigest) {
      throw new PluginError(
        409,
        "the source changed since it was previewed; preview it again to see what would be installed",
      );
    }

    const pluginsDir = path.join(home, "plugins");
    const target = path.join(pluginsDir, manifest.name);
    if (fs.existsSync(target)) {
      throw new PluginError(409, `${manifest.name}: a plugin with this name is already installed`);
    }
    fs.mkdirSync(pluginsDir, { recursive: true, mode: 0o700 });

    // The plugin is built next to its final home and renamed into place, so a failed copy never
    // leaves a half-installed folder behind and a reader never sees one either.
    const staging = fs.mkdtempSync(path.join(pluginsDir, ".staging-"));
    let placed = false;
    try {
      copySourceFiles(fetched.root, staging, files);
      withFileLock(pluginsPath(home), () => {
        // Checked again under the lock: another process may have installed the same name meanwhile.
        if (fs.existsSync(target)) {
          throw new PluginError(409, `${manifest.name}: a plugin with this name is already installed`);
        }
        fs.renameSync(staging, target);
        placed = true;
        const stateFile = pluginsPath(home);
        const state = readStateFile(stateFile);
        const recorded = fetched.cloned ? withoutCredentials(new URL(source.trim())) : source.trim();
        // Installed and off: its hooks and MCP servers run on this machine only once the person
        // has looked at what the preview showed and turned it on.
        state[manifest.name] = { enabled: false, source: recorded };
        writeStateFile(stateFile, state);
      });
    } catch (err) {
      removeQuietly(staging);
      // If the folder was already renamed into place, undo it too: an install either finishes or
      // leaves nothing, including when writing the state file fails.
      if (placed) removeQuietly(target);
      throw err;
    }
    return { name: manifest.name };
  } finally {
    fetched.dispose();
  }
}

/* -------------------------------------------------------------------------- */
/* enable / disable / remove                                                   */
/* -------------------------------------------------------------------------- */

interface PluginTargets {
  home: string;
  userRoot: string;
  projectRoot: string;
}

function targetsOf(opts?: PluginOptions): PluginTargets {
  const home = nexonHome(opts);
  const cwd = path.resolve(opts?.cwd ?? process.cwd());
  return {
    home,
    userRoot: path.join(home, "plugins"),
    projectRoot: path.join(cwd, ".nexon", "plugins"),
  };
}

function missingPluginError(targets: PluginTargets, name: string): PluginError {
  const projectDir = pluginFolder(targets.projectRoot, name);
  if (projectDir !== null && isRealDirectory(projectDir)) {
    return new PluginError(
      409,
      `${name}: a project plugin is read-only; it follows the folder's trust state`,
    );
  }
  return new PluginError(404, `${name}: no such user plugin`);
}

export function setPluginEnabled(name: string, enabled: boolean, opts?: PluginOptions): void {
  const targets = targetsOf(opts);
  const userDir = pluginFolder(targets.userRoot, name);
  if (userDir === null || !isRealDirectory(userDir)) throw missingPluginError(targets, name);

  updateState(targets.home, (state) => {
    const previous = state[name];
    state[name] = { enabled, source: previous?.source ?? "" };
  });
}

export function removePlugin(name: string, opts?: PluginOptions): void {
  const targets = targetsOf(opts);
  const userDir = pluginFolder(targets.userRoot, name);
  if (userDir === null || !isRealDirectory(userDir)) throw missingPluginError(targets, name);
  // A link at the folder's own path already fails the lstat above; this also covers a plugin
  // folder that was swapped for a link between the two checks, so `rm -r` can never climb out.
  if (!insideRoot(targets.userRoot, name)) {
    throw new PluginError(400, `refusing to remove ${name}: it resolves outside ${targets.userRoot}`);
  }
  // Read the state once before deleting anything: a corrupt file must fail here, not after the
  // folder is already gone.
  readStateFile(pluginsPath(targets.home));

  fs.rmSync(userDir, { recursive: true, force: true, maxRetries: 3 });
  updateState(targets.home, (state) => {
    delete state[name];
  });
}

/* -------------------------------------------------------------------------- */
/* contributions                                                               */
/* -------------------------------------------------------------------------- */

/** A manifest target that exists and, once links are followed, still lies inside the plugin. */
function existingTarget(dir: string, rel: string, kind: "file" | "directory"): string | null {
  if (!insideRoot(dir, rel)) return null;
  const target = path.resolve(dir, rel);
  try {
    const stat = fs.statSync(target);
    if (kind === "file" ? stat.isFile() : stat.isDirectory()) return target;
  } catch {
    // Missing targets contribute nothing; they are not an error at list time.
  }
  return null;
}

export function pluginContributions(plugins: Plugin[]): {
  mcpServers: { name: string; config: unknown; plugin: string }[];
  skillRoots: string[];
  commandRoots: string[];
  hookFiles: string[];
} {
  const active = plugins
    .filter((plugin) => plugin.enabled && plugin.blocked === undefined)
    .sort((a, b) => a.name.localeCompare(b.name));

  const mcpServers: { name: string; config: unknown; plugin: string }[] = [];
  const skillRoots: string[] = [];
  const commandRoots: string[] = [];
  const hookFiles: string[] = [];

  for (const plugin of active) {
    const declared = new Set(declaredCapabilities(plugin.manifest));
    if (declared.has("mcp")) {
      for (const [name, config] of Object.entries(plugin.manifest.mcpServers ?? {})) {
        mcpServers.push({ name, config, plugin: plugin.name });
      }
    }
    if (declared.has("skills")) {
      for (const rel of plugin.manifest.skills ?? []) {
        const target = existingTarget(plugin.dir, rel, "directory");
        if (target !== null) skillRoots.push(target);
      }
    }
    if (declared.has("commands")) {
      for (const rel of plugin.manifest.commands ?? []) {
        const target = existingTarget(plugin.dir, rel, "directory");
        if (target !== null) commandRoots.push(target);
      }
    }
    if (declared.has("hooks")) {
      for (const rel of plugin.manifest.hooks ?? []) {
        const target = existingTarget(plugin.dir, rel, "file");
        if (target !== null) hookFiles.push(target);
      }
    }
  }

  return { mcpServers, skillRoots, commandRoots, hookFiles };
}
