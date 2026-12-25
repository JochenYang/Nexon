/**
 * Plugins package five existing extension points — MCP servers, skills, commands, hooks and agents —
 * under one folder carrying a `plugin.json` manifest. This module owns the on-disk side only:
 * manifest validation, listing, preview / install, enable / disable / remove and the state file.
 * Merge into the MCP, skill, command, hook and sub-agent loaders happens in the callers, from
 * `pluginContributions`.
 *
 * Two boundaries shape the code below:
 * - A project folder's plugins arrive with the repository, so they are listed but blocked until
 *   the folder is trusted, and an untrusted one never shadows a user plugin of the same name.
 * - A plugin contributes files, so every path it names is resolved against its own folder and
 *   must stay inside it, with links followed (the rule is `insideRoot` in `boundary.ts`).
 */
import { execFile } from "node:child_process";
import { resolveNexonHome } from "./profile.js";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify, isDeepStrictEqual } from "node:util";

import { insideRoot } from "./boundary.js";
import { digestEntries, TreeDigestError } from "./plugin-digest.js";
import { withFileLock } from "./session.js";
import { atomicWriteJson, restrictFileToCurrentUser } from "./providers/store.js";
import {
  readCommunityManifest,
  readSingleSkillManifest,
  type GeneratedFile,
  type TranslatedPlugin,
} from "./plugin-upstream.js";
import { unpackArchive, UnpackError } from "./unpack.js";
import { downloadGuarded } from "./tools/fetch.js";
import { gitEnvironment, resolveTrustedBinary } from "./trusted-bin.js";

export {
  TREE_DIGEST_PREFIX,
  TreeDigestError,
  digestEntries,
  digestTree,
  isTreeDigest,
  normalizeTreePath,
  type TreeDigestEntry,
} from "./plugin-digest.js";

export type PluginScope = "user" | "project";

/**
 * Presentation metadata a plugin may declare under `interface` in its manifest: what the
 * extensions page shows about it and the prompt a person can put into the composer with one click.
 * Every field is optional; unknown keys are ignored so newer manifests keep installing.
 */
export interface PluginInterface {
  displayName?: string;
  shortDescription?: string;
  description?: string;
  category?: string;
  capabilities?: string[];
  defaultPrompt?: string;
  composerIcon?: string;
  logo?: string;
  brandColor?: string;
  developerName?: string;
}

const MAX_INTERFACE_TEXT = 4000;
const MAX_INTERFACE_SHORT = 240;
const MAX_INTERFACE_IMAGE = 1000;
const MAX_INTERFACE_CAPABILITIES = 24;

function interfaceText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) {
    throw manifestError(`interface.${field}`, `must be a non-empty string of at most ${max} characters`);
  }
  return value.trim();
}

function parseInterface(raw: unknown): PluginInterface {
  if (!isRecord(raw)) throw manifestError("interface", "must be an object");
  const out: PluginInterface = {};
  const strings: Array<[keyof PluginInterface, string, number]> = [
    ["displayName", "displayName", MAX_INTERFACE_SHORT],
    ["shortDescription", "shortDescription", MAX_INTERFACE_SHORT],
    ["description", "description", MAX_INTERFACE_TEXT],
    ["category", "category", MAX_INTERFACE_SHORT],
    ["developerName", "developerName", MAX_INTERFACE_SHORT],
    ["defaultPrompt", "defaultPrompt", MAX_INTERFACE_TEXT],
    ["composerIcon", "composerIcon", MAX_INTERFACE_IMAGE],
    ["logo", "logo", MAX_INTERFACE_IMAGE],
  ];
  for (const [key, field, max] of strings) {
    if (raw[field] !== undefined) (out as Record<string, unknown>)[key] = interfaceText(raw[field], field, max);
  }
  if (raw.brandColor !== undefined) {
    if (typeof raw.brandColor !== "string" || !/^#[0-9a-fA-F]{3,8}$/.test(raw.brandColor)) {
      throw manifestError("interface.brandColor", "must be a hex colour such as #3366ff");
    }
    out.brandColor = raw.brandColor;
  }
  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities) || raw.capabilities.length > MAX_INTERFACE_CAPABILITIES) {
      throw manifestError("interface.capabilities", `must be an array of at most ${MAX_INTERFACE_CAPABILITIES} strings`);
    }
    const caps: string[] = [];
    raw.capabilities.forEach((value, index) => {
      if (typeof value !== "string" || value.trim() === "" || value.length > 120) {
        throw manifestError(`interface.capabilities[${index}]`, "must be a non-empty string of at most 120 characters");
      }
      const text = value.trim();
      if (!caps.includes(text)) caps.push(text);
    });
    out.capabilities = caps;
  }
  return out;
}

export const PLUGIN_RUNTIME_PERMISSIONS = [
  "tools:register",
  "events:read",
  "config:read",
] as const;
export type PluginRuntimePermission = (typeof PLUGIN_RUNTIME_PERMISSIONS)[number];

/** Isolated subprocess runtime declaration (`capabilities` includes `"runtime"`). */
export interface PluginRuntimeSpec {
  /** Entry script relative to the plugin root (no `..`, no absolute path, no symlink). */
  entry: string;
  /** Runtime engine; currently only `"node"` is supported. */
  engine?: "node";
  /** Narrow explicit permissions granted to this plugin process. */
  permissions: PluginRuntimePermission[];
  /** Non-secret default config values exposed only within this plugin's namespace. */
  config?: Record<string, string | number | boolean>;
  /** Per-request timeout override in ms (100..60_000). */
  timeoutMs?: number;
}

const MAX_RUNTIME_PERMISSIONS = 16;
const MAX_RUNTIME_CONFIG_ENTRIES = 64;
const MAX_RUNTIME_CONFIG_KEY_CHARS = 64;
const MAX_RUNTIME_CONFIG_STRING_CHARS = 1000;
const MIN_RUNTIME_TIMEOUT_MS = 100;
const MAX_RUNTIME_TIMEOUT_MS = 60_000;
const RUNTIME_SECRET_KEY_RE = /(?:api_?key|secret|token|password|credential|private_?key)/i;
const RUNTIME_CONFIG_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function parseRuntimeSpec(raw: unknown): PluginRuntimeSpec {
  if (!isRecord(raw)) throw manifestError("runtime", "must be an object");
  const entry = raw.entry;
  if (typeof entry !== "string" || entry.length === 0 || entry.length > MAX_PATH_CHARS || !isRelativeInside(entry)) {
    throw manifestError("runtime.entry", "must be a non-empty relative path inside the plugin");
  }
  const spec: PluginRuntimeSpec = { entry, permissions: [] };
  if (raw.engine !== undefined) {
    if (raw.engine !== "node") {
      throw manifestError("runtime.engine", 'must be "node"');
    }
    spec.engine = raw.engine;
  }
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions) || raw.permissions.length > MAX_RUNTIME_PERMISSIONS) {
      throw manifestError("runtime.permissions", `must be an array of at most ${MAX_RUNTIME_PERMISSIONS} permission names`);
    }
    const allowed = new Set<string>(PLUGIN_RUNTIME_PERMISSIONS);
    const seen: PluginRuntimePermission[] = [];
    raw.permissions.forEach((value, index) => {
      const fieldPath = `runtime.permissions[${index}]`;
      if (typeof value !== "string" || !allowed.has(value)) {
        throw manifestError(fieldPath, `must be one of ${PLUGIN_RUNTIME_PERMISSIONS.join(", ")}`);
      }
      const perm = value as PluginRuntimePermission;
      if (!seen.includes(perm)) seen.push(perm);
    });
    spec.permissions = seen;
  }
  if (raw.config !== undefined) {
    if (!isRecord(raw.config)) {
      throw manifestError("runtime.config", "must be an object");
    }
    const entries = Object.entries(raw.config);
    if (entries.length > MAX_RUNTIME_CONFIG_ENTRIES) {
      throw manifestError("runtime.config", `must have at most ${MAX_RUNTIME_CONFIG_ENTRIES} entries`);
    }
    const config: Record<string, string | number | boolean> = {};
    for (const [key, value] of entries) {
      if (key.length > MAX_RUNTIME_CONFIG_KEY_CHARS || !RUNTIME_CONFIG_KEY_RE.test(key)) {
        throw manifestError(`runtime.config.${key}`, "must match a safe config key name");
      }
      if (RUNTIME_SECRET_KEY_RE.test(key)) {
        throw manifestError(`runtime.config.${key}`, "must not store secret-shaped keys in manifest config");
      }
      if (typeof value === "string") {
        if (value.length > MAX_RUNTIME_CONFIG_STRING_CHARS) {
          throw manifestError(`runtime.config.${key}`, `must be at most ${MAX_RUNTIME_CONFIG_STRING_CHARS} characters`);
        }
        config[key] = value;
      } else if (typeof value === "number" && Number.isFinite(value)) {
        config[key] = value;
      } else if (typeof value === "boolean") {
        config[key] = value;
      } else {
        throw manifestError(`runtime.config.${key}`, "must be a string, finite number, or boolean");
      }
    }
    spec.config = config;
  }
  if (raw.timeoutMs !== undefined) {
    if (
      typeof raw.timeoutMs !== "number"
      || !Number.isInteger(raw.timeoutMs)
      || raw.timeoutMs < MIN_RUNTIME_TIMEOUT_MS
      || raw.timeoutMs > MAX_RUNTIME_TIMEOUT_MS
    ) {
      throw manifestError(
        "runtime.timeoutMs",
        `must be an integer between ${MIN_RUNTIME_TIMEOUT_MS} and ${MAX_RUNTIME_TIMEOUT_MS}`,
      );
    }
    spec.timeoutMs = raw.timeoutMs;
  }
  return spec;
}

/** Permissions added when moving from `previous` to `next`, for privilege-escalation checks on upgrade. */
export function runtimePermissionDelta(
  previous: PluginRuntimeSpec | undefined,
  next: PluginRuntimeSpec | undefined,
): PluginRuntimePermission[] {
  if (!next) return [];
  const had = new Set<PluginRuntimePermission>(previous?.permissions ?? []);
  return next.permissions.filter((perm) => !had.has(perm));
}

export interface PluginManifest {
  name: string;
  version: string;
  description?: string;
  /** Presentation metadata (display name, category, default prompt) from `interface`. */
  interface?: PluginInterface;
  /**
   * The host surfaces this plugin uses. Absent means it is offered every surface the host has;
   * a name this host does not provide blocks the plugin, and the reason names the missing one.
   */
  capabilities?: string[];
  /** Each value is one server config, the same shape as an entry of `mcp.json`'s `mcpServers`. */
  mcpServers?: Record<string, unknown>;
  /** Folders holding skills / commands / agents, and hook files; relative to the plugin root. */
  skills?: string[];
  commands?: string[];
  hooks?: string[];
  /** Folders holding sub-agent files (`<name>.md`), relative to the plugin root. */
  agents?: string[];
  /** Optional isolated subprocess runtime declaration. */
  runtime?: PluginRuntimeSpec;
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
  /**
   * Where a git install came from, so an update check can compare the plugin's own folder upstream.
   * The repository root is the path "". Only user plugins installed from git carry it.
   */
  upstream?: PluginUpstream;
  /** The last update check against this plugin's folder. */
  update?: PluginUpdate;
  /** Why it contributes nothing although it is on disk. */
  blocked?: string;
  manifest: PluginManifest;
}

/** The commit and the tree of the plugin's own folder at the last install / update. */
export interface PluginUpstream {
  ref: string;
  tree: string;
  /** The plugin folder inside the repository; "" when the repository root is the plugin. */
  path: string;
}

/**
 * Whether an install's record says it was made from a package. A package has no commit: its
 * revision is its checksum, written twice. A git install never carries the same two values, since
 * a commit is not its own tree.
 */
export function isPackageInstall(upstream: PluginUpstream | undefined): boolean {
  return upstream !== undefined && upstream.ref === upstream.tree && /^[0-9a-f]{64}$/.test(upstream.ref);
}

export interface PluginUpdate {
  state: "available" | "current";
  checkedAt: number;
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
  /** The plugin's folder inside a git repository; absent means the repository root is the plugin. */
  subdirectory?: string;
  /**
   * How a git source is fetched into a folder. Default: a shallow, sparse `git clone` through
   * execFile (argument array, no shell). `checkout: false` fetches the metadata only, for a
   * revision read.
   */
  clone?: (
    url: string,
    dir: string,
    options: { subdirectory?: string; checkout: boolean },
  ) => Promise<void>;
  /**
   * Where a clone stands: the commit and the tree of the plugin's own folder. Null when it cannot
   * be read. A test's may answer at once; the default runs git without holding the service.
   */
  revision?: (
    dir: string,
    subdirectory?: string,
  ) => { ref: string; tree: string } | null | Promise<{ ref: string; tree: string } | null>;
  /** A plugin packaged as a zip: downloaded, checked against its checksum and unpacked before it is read. */
  archive?: { url: string; sha256: string; path: string };
  /**
   * How a package is downloaded. Default: `downloadGuarded` from the fetch module, which follows
   * https only and classifies and pins the address on every hop.
   */
  download?: (url: string) => Promise<Buffer>;
  /**
   * How a package is unpacked into an empty folder. Default: `unpackArchive` in `unpack.ts`, which
   * reads the whole package before it writes and refuses one with an entry that is not a plain
   * file or folder under a writable name.
   */
  extract?: (zipPath: string, dir: string) => Promise<void>;
  /** Overrides for the exported PLUGIN_LIMITS, for tests. */
  limits?: Partial<PluginLimits>;
  /**
   * What the preview showed, for an install: the source must still hold exactly those bytes. A
   * source that changed between the two steps is refused, so what is installed is what was read.
   */
  expectDigest?: string;
  /** The versioned content digest (`sha256-tree-v1:<hex>`) a preview showed. */
  expectContentDigest?: string;
  /**
   * Names the agent files of a source would offer, read while a preview still has the fetched
   * folder. The format of an agent file belongs to the sub-agent module, which reads the plugin
   * store itself; this is how a source that is not installed yet is read the same way.
   */
  agents?: (root: string, manifest: PluginManifest) => { names: string[]; problems: string[] };
  /**
   * Judges a source that was just read, before anything is shown as decided on or written. A
   * caller with a rule of its own about sources passes it once, and the preview, the install and
   * the update all go through it, so none of them can be made to skip the rule. Whatever it throws
   * is the refusal.
   */
  judge?: (source: { manifest: PluginManifest; contributes: PluginContributes }) => void;
  /**
   * Whether an install leaves the plugin switched on. Off unless the caller says otherwise: a
   * plugin's hooks and servers are programs, and switching one on is for a caller that showed the
   * person what it brings first.
   */
  enabled?: boolean;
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
/** The one spelling of the plugin-name rule, shared with the public catalogue's normalization. */
export function isPluginName(value: unknown): value is string {
  return typeof value === "string" && NAME_RE.test(value);
}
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
export const PLUGIN_CAPABILITIES = ["mcp", "skills", "commands", "hooks", "agents", "runtime"] as const;
export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];
const STATE_MODE = 0o600;
const CLONE_TIMEOUT_MS = 120_000;
/** A zip package is read into memory before it is unpacked, so its bound is a memory bound. */
const ARCHIVE_TIMEOUT_MS = 120_000;
const MAX_ARCHIVE_BYTES = 80 * 1024 * 1024;
/** Kept next to the plugin command so every refusal says the same thing. */
const SOURCE_REASON = "install source must be an existing local folder or an https:// git URL";
const UNTRUSTED_REASON = "the project folder is not trusted; its plugins are not loaded";
/** What an update check says of a stored source that is not an address it would fetch. */
const SHOWN_UNFETCHABLE = "(a source that is not an https git address)";
/**
 * An update moves the installed folder to `<plugins>/.staging-old-<name>` before the new one
 * takes its place. The name is fixed, not random: it is what makes an interrupted update readable.
 */
const ASIDE_PREFIX = ".staging-old-";

interface PluginStateEntry {
  enabled: boolean;
  source: string;
  upstream?: PluginUpstream;
  update?: PluginUpdate;
}

type PluginState = Record<string, PluginStateEntry>;

interface FetchedSource {
  /** Folder holding the plugin manifest: the plugin folder of a repository, or the source itself. */
  root: string;
  /** The folder that was cloned / read; a revision is read here, and the plugin folder is below it. */
  dir: string;
  /** True when a git clone produced the folder, whose `.git` metadata is not plugin content. */
  cloned: boolean;
  /** Removes the temporary clone; a no-op for a local folder read in place. */
  dispose: () => void;
}

function nexonHome(opts?: PluginOptions): string {
  return opts?.home ?? resolveNexonHome();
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
export function isRelativeInside(value: string): boolean {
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

export function validateManifest(raw: unknown): PluginManifest {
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
  if (raw.interface !== undefined) manifest.interface = parseInterface(raw.interface);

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
  const agents = manifestPaths(raw.agents, "agents");
  if (agents !== undefined) manifest.agents = agents;
  if (raw.runtime !== undefined) {
    manifest.runtime = parseRuntimeSpec(raw.runtime);
    // A runtime entry is code the host will launch. Declaring it without asking for the
    // `runtime` capability would leave it silently dormant, so the mismatch is refused.
    if (manifest.capabilities !== undefined && !manifest.capabilities.includes("runtime")) {
      throw manifestError("capabilities", 'must include "runtime" when a runtime entry is declared');
    }
  }

  return manifest;
}

interface ReadManifest {
  manifest: PluginManifest;
  /** Files a translated layout must write at the installed folder's root; empty for a native manifest. */
  generated: GeneratedFile[];
  /** True when the manifest was translated from a source layout rather than read natively. */
  translated: boolean;
  /** Source-relative files a translated layout consumed and the installed folder does not keep. */
  excluded: string[];
}

/** Reads a native root `plugin.json`; null when there is none. Invalid ones throw like before. */
function readNativeManifestFile(dir: string, limits: PluginLimits): PluginManifest | null {
  const file = path.join(dir, "plugin.json");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new PluginError(400, `plugin.json: cannot read: ${errorMessage(err)}`);
    }
    return null;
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

function readManifest(dir: string, limits: PluginLimits): ReadManifest {
  const native = readNativeManifestFile(dir, limits);
  if (native !== null) {
    for (const surface of ["skills", "commands", "agents", "hooks"] as const) {
      for (const rel of native[surface] ?? []) {
        if (isUpstreamConfigPath(rel)) {
          throw new PluginError(
            400,
            `plugin.json: ${surface} path ${JSON.stringify(rel)} is inside an upstream host configuration folder, which is not installed`,
          );
        }
      }
    }
    return { manifest: native, generated: [], translated: false, excluded: [] };
  }
  // A source with another layout has no native manifest at the folder root. Translating it here
  // keeps preview, install and listing on one validation path.
  const translated = readCommunityManifest(dir, limits) ?? readSingleSkillManifest(dir, limits);
  if (translated !== null) {
    return {
      manifest: translated.manifest,
      generated: translated.generated,
      translated: true,
      excluded: translated.excluded,
    };
  }
  throw new PluginError(400, "plugin.json: missing from the plugin folder");
}

function readManifestFile(dir: string, limits: PluginLimits): PluginManifest {
  return readManifest(dir, limits).manifest;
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

/**
 * Why a declared `runtime.entry` cannot start, or null when it is a regular file inside the
 * plugin folder. The same checks the host runs before spawning are applied here so a broken entry
 * shows as a blocked row with a reason instead of an enabled plugin that never runs.
 */
function runtimeEntryProblem(dir: string, spec: PluginRuntimeSpec): string | null {
  if (!insideRoot(dir, spec.entry)) {
    return `runtime.entry escapes the plugin folder: ${JSON.stringify(spec.entry)}`;
  }
  const abs = path.resolve(dir, spec.entry);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch (err) {
    return `runtime.entry cannot be read: ${errorMessage(err)}`;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return `runtime.entry must be a regular file inside the plugin: ${JSON.stringify(spec.entry)}`;
  }
  return null;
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
    // Entries written by a newer version may carry more fields; only the known ones are
    // authoritative. A malformed one is dropped rather than making the whole file unreadable.
    if (!isRecord(value)) continue;
    const entry: PluginStateEntry = {
      enabled: value.enabled !== false,
      source: typeof value.source === "string" ? value.source : "",
    };
    const upstream = value.upstream;
    // `path` may be "" for a repository root; ref and tree must name a commit / tree.
    if (
      isRecord(upstream) &&
      typeof upstream.ref === "string" && upstream.ref !== "" &&
      typeof upstream.tree === "string" && upstream.tree !== "" &&
      typeof upstream.path === "string"
    ) {
      entry.upstream = { ref: upstream.ref, tree: upstream.tree, path: upstream.path };
    }
    const update = value.update;
    if (
      isRecord(update) &&
      (update.state === "available" || update.state === "current") &&
      typeof update.checkedAt === "number" && Number.isFinite(update.checkedAt)
    ) {
      entry.update = { state: update.state, checkedAt: update.checkedAt };
    }
    state[name] = entry;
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

/** Where an update puts the installed folder while the new one takes its place. */
function asideDir(userRoot: string, name: string): string {
  return path.join(userRoot, `${ASIDE_PREFIX}${name}`);
}

/**
 * The folder an installed user plugin's files are in. It is its own folder, except after an update
 * was interrupted between its two moves: then the previous version is still under the aside name
 * with nothing in its place, and every action on the plugin — switching, removing, updating —
 * acts on that folder until one of them puts a real one back.
 */
function userPluginDir(userRoot: string, name: string): string | null {
  const target = pluginFolder(userRoot, name);
  if (target === null || isRealDirectory(target)) return target;
  const aside = asideDir(userRoot, name);
  return NAME_RE.test(name) && isRealDirectory(aside) ? aside : null;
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
  const tracking = {
    ...(entry?.upstream !== undefined ? { upstream: entry.upstream } : {}),
    ...(entry?.update !== undefined ? { update: entry.update } : {}),
  };
  try {
    const manifest = readManifestFile(dir, limits);
    const base = {
      name,
      version: manifest.version,
      ...(manifest.description !== undefined ? { description: manifest.description } : {}),
      dir: path.resolve(dir),
      scope,
      source,
      ...tracking,
    };
    // A plugin that asks for a surface this host does not have contributes nothing, and says so
    // by name: quietly offering the rest would run part of a contract nobody agreed to.
    const refusal = capabilityRefusal(manifest);
    if (refusal !== null) {
      return { ...base, enabled: false, blocked: refusal, manifest };
    }
    // A runtime entry the host would refuse to launch must be said here, not left as an enabled
    // row that silently never starts a process.
    if (scope === "user" && manifest.runtime !== undefined) {
      const entry = runtimeEntryProblem(base.dir, manifest.runtime);
      if (entry !== null) return { ...base, enabled: false, blocked: entry, manifest };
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
      ...tracking,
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
  // An update moves the installed folder aside and the new one into its place. A process that
  // dies between the two leaves the previous version under the aside name and nothing in its
  // place: until an update or a removal replaces it, that folder is the plugin. Nothing is moved
  // here, so a listing can never get in the way of an update that is still swapping.
  //
  // Only a user plugin with a state entry can be in that situation. A removal deletes the entry,
  // and a successful update leaves the entry behind with the real folder; an aside folder that
  // outlived either is a leftover, not the plugin, and must never be listed (and enable the
  // previous version by default).
  for (const entry of entries) {
    if (scope !== "user" || !entry.isDirectory() || !entry.name.startsWith(ASIDE_PREFIX)) continue;
    const name = entry.name.slice(ASIDE_PREFIX.length);
    if (state[name] === undefined) continue;
    const target = pluginFolder(pluginsDir, name);
    if (target === null || isRealDirectory(target)) continue;
    found.push(listedPlugin(path.join(pluginsDir, entry.name), name, scope, state, limits));
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  return found;
}

export function listPlugins(opts?: PluginOptions): Plugin[] {
  const home = nexonHome(opts);
  const cwd = path.resolve(opts?.cwd ?? process.cwd());
  const limits = limitsOf(opts);
  const state = readStateFile(pluginsPath(home));
  migrateUserPlugins(home, limits);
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

/** The form an install records for a source: an https address with credentials and query removed. */
export function recordedSourceKey(value: string): string {
  const url = httpsSource(value.trim());
  return url === null ? value.trim() : withoutCredentials(url);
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

/**
 * What every git call for a plugin source runs with, as for the other git calls of this host:
 * the program resolved to an absolute path outside the folder the model can write (a bare name
 * is looked up in the current folder first on Windows), an environment without git's location
 * overrides, and the transports a URL or a config could otherwise lead git into closed. `ext`
 * runs a command the URL names and `file` reads a folder of this machine; a plugin source is an
 * https address and needs neither.
 */
function gitInvocation(workdir: string): { file: string; leading: string[]; env: NodeJS.ProcessEnv } {
  return {
    file: resolveTrustedBinary("git", workdir),
    leading: ["-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never"],
    env: gitEnvironment(undefined, workdir),
  };
}

/** Runs one git command with an argument array, never a shell: the URL and paths are data. */
async function git(workdir: string, dir: string | null, args: string[]): Promise<void> {
  const { file, leading, env } = gitInvocation(workdir);
  await execFileAsync(file, [...leading, ...(dir === null ? [] : ["-C", dir]), ...args], {
    windowsHide: true,
    timeout: CLONE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    env,
  });
}

/**
 * Optional opt-in HTTPS proxy prefix (`NEXON_GIT_PROXY`) for `https://github.com/` clones in
 * restricted networks. Never enabled by default because third-party proxies terminate TLS.
 */
export function applyGitProxy(url: string): string {
  const raw = process.env.NEXON_GIT_PROXY?.trim();
  if (!raw || !url.startsWith("https://github.com/")) return url;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return url;
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) return url;
  // A query or fragment on the proxy address would swallow the target URL if spliced as text;
  // the prefix is the origin and path only, normalised to end with one slash.
  const prefix = `${parsed.origin}${parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`}`;
  return `${prefix}${url}`;
}

async function gitClone(
  workdir: string,
  url: string,
  dir: string,
  options: { subdirectory?: string; checkout: boolean },
): Promise<void> {
  const sparse = options.checkout ? ["--sparse"] : ["--no-checkout"];
  const targetUrl = applyGitProxy(url);
  await git(workdir, null, [
    "clone", "--quiet", "--depth", "1", "--filter=blob:none", ...sparse, "--", targetUrl, dir,
  ]);
  if (!options.checkout) return;
  // A sparse clone checks out only the plugin's folder; the full tree costs far more when the
  // repository carries many plugins. Without a subdirectory the whole tree is checked out, with
  // blobs fetched on demand.
  if (options.subdirectory !== undefined) {
    await git(workdir, dir, ["sparse-checkout", "set", "--", options.subdirectory]);
  } else {
    await git(workdir, dir, ["sparse-checkout", "disable"]);
  }
}

/** The commit and the tree of the plugin's own folder; null for a folder that is not a checkout. */
async function gitRevision(
  workdir: string,
  dir: string,
  subdirectory?: string,
): Promise<{ ref: string; tree: string } | null> {
  // Asynchronous on purpose: this runs inside the service, where a synchronous call would hold
  // every stream and request for its duration.
  const read = async (args: string[]): Promise<string> => {
    const { file, leading, env } = gitInvocation(workdir);
    return (await execFileAsync(file, [...leading, "-C", dir, ...args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: CLONE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env,
    })).stdout.trim();
  };
  try {
    const ref = await read(["rev-parse", "HEAD"]);
    const tree = await read(["rev-parse", subdirectory !== undefined && subdirectory !== "" ? `HEAD:${subdirectory}` : "HEAD^{tree}"]);
    if (ref === "" || tree === "") return null;
    return { ref, tree };
  } catch {
    // A source fetched by a test's clone need not be a git checkout at all.
    return null;
  }
}

/**
 * Why a subdirectory cannot name a plugin folder, judged from the text alone. Read before any
 * clone so a bad one costs no network; `subdirectoryRoot` applies the rule again against the
 * clone, where links can be followed.
 */
function subdirectoryRefusal(subdirectory: string): string | null {
  if (!isRelativeInside(subdirectory)) {
    return "subdirectory must be a relative path inside the repository";
  }
  // Windows drops a trailing dot or space from a name, so "plugins/x." is one folder to the file
  // system and another to git: such a path names nothing that could be checked against the clone.
  if (subdirectory.split(/[\\/]+/).some((segment) => /[. ]$/.test(segment))) {
    return "subdirectory must not end a folder name with a dot or a space";
  }
  return null;
}

/** The plugin folder a subdirectory names, checked against the clone once it exists. */
function subdirectoryRoot(dir: string, subdirectory: string): string {
  const refusal = subdirectoryRefusal(subdirectory);
  if (refusal !== null) throw new PluginError(400, refusal);
  const root = path.resolve(dir, subdirectory);
  // Lexical resolution above cannot see a junction; insideRoot follows links for the real answer.
  if (!insideRoot(dir, subdirectory)) {
    throw new PluginError(400, "subdirectory resolves outside the repository");
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(root);
  } catch {
    throw new PluginError(400, "subdirectory: not found in the repository");
  }
  if (!stat.isDirectory()) throw new PluginError(400, "subdirectory: not a directory");
  return root;
}

/**
 * Why an archive member path cannot name a folder, judged from the text alone. It follows the same
 * rule as a repository subdirectory: relative, inside the package, and no trailing dot or space
 * (Windows would read such a name differently than the archive does).
 */
function archivePathRefusal(memberPath: string): string | null {
  if (memberPath === "") return "archive path must be a non-empty relative path inside the package";
  if (!isRelativeInside(memberPath)) return "archive path must be a relative path inside the package";
  if (memberPath.split(/[\\/]+/).some((segment) => /[. ]$/.test(segment))) {
    return "archive path must not end a folder name with a dot or a space";
  }
  return null;
}

/** The folder inside the unpacked package that holds the plugin, checked once the package is out. */
function archiveRoot(dir: string, memberPath: string): string {
  const refusal = archivePathRefusal(memberPath);
  if (refusal !== null) throw new PluginError(400, refusal);
  if (!insideRoot(dir, memberPath)) {
    throw new PluginError(400, "archive path resolves outside the package");
  }
  const root = path.resolve(dir, memberPath);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(root);
  } catch {
    throw new PluginError(400, "archive path: not found in the package");
  }
  if (!stat.isDirectory()) throw new PluginError(400, "archive path: not a directory");
  return root;
}

/**
 * The default package download: https only, every hop of a redirect classified and its address
 * pinned as for the `fetch` tool, and a byte count kept while it streams.
 */
function downloadArchive(url: string): Promise<Buffer> {
  return downloadGuarded(url, { maxBytes: MAX_ARCHIVE_BYTES, timeoutMs: ARCHIVE_TIMEOUT_MS });
}

async function fetchSource(source: string, opts?: PluginOptions): Promise<FetchedSource> {
  const trimmed = source.trim();
  const subdirectory = opts?.subdirectory;
  const archive = opts?.archive;

  if (archive !== undefined) {
    // A package and a repository subdirectory name two different fetches; taking one silently
    // would install something other than what the caller asked for.
    if (subdirectory !== undefined) {
      throw new PluginError(400, "a source cannot be both a zip package and a subdirectory");
    }
    const archiveUrl = httpsSource(archive.url);
    if (!archiveUrl) throw new PluginError(400, "the archive address must be an https URL");
    if (!/^[0-9a-f]{64}$/i.test(archive.sha256)) {
      throw new PluginError(400, "the archive checksum must be 64 hexadecimal characters");
    }
    const refusal = archivePathRefusal(archive.path);
    if (refusal !== null) throw new PluginError(400, refusal);

    const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-plugin-zip-"));
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-plugin-"));
    const dispose = () => {
      removeQuietly(downloadDir);
      removeQuietly(extractDir);
    };
    try {
      const bytes = await (opts?.download ?? downloadArchive)(archiveUrl.href);
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== archive.sha256.toLowerCase()) {
        throw new PluginError(
          400,
          "the downloaded package does not match the checksum the catalogue gave for it; it was not unpacked",
        );
      }
      const zipPath = path.join(downloadDir, "plugin.zip");
      fs.writeFileSync(zipPath, bytes);
      await (opts?.extract ?? ((zip: string, into: string) => unpackArchive(zip, into, limitsOf(opts))))(zipPath, extractDir);
      const root = archiveRoot(extractDir, archive.path);
      return { root, dir: extractDir, cloned: true, dispose };
    } catch (err) {
      dispose();
      // A package refused whole is a bad package, not a failed request: the message already says so.
      if (err instanceof UnpackError) throw new PluginError(400, err.message);
      if (err instanceof PluginError) throw err;
      throw fetchFailure(archiveUrl, err);
    }
  }

  // Refused before any clone: a subdirectory that cannot name a folder is a bad request, not a
  // fetch failure, and must not cost a round trip.
  if (subdirectory !== undefined) {
    const refusal = subdirectoryRefusal(subdirectory);
    if (refusal !== null) throw new PluginError(400, refusal);
  }
  const local = trimmed === "" ? { kind: "missing" as const } : localSource(trimmed);
  if (local.kind === "directory") {
    // A subdirectory names a folder of a repository. Ignored for a local folder it would quietly
    // install something else than the folder that was named.
    if (subdirectory !== undefined) {
      throw new PluginError(400, "subdirectory applies to a git source only");
    }
    return { root: local.path, dir: local.path, cloned: false, dispose: () => {} };
  }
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
    const workdir = path.resolve(opts?.cwd ?? process.cwd());
    await (opts?.clone ?? gitClone.bind(null, workdir))(url.href, dir, {
      checkout: true,
      ...(subdirectory !== undefined ? { subdirectory } : {}),
    });
    const root = subdirectory !== undefined ? subdirectoryRoot(dir, subdirectory) : dir;
    return { root, dir, cloned: true, dispose };
  } catch (err) {
    dispose();
    if (err instanceof PluginError) throw err;
    throw fetchFailure(url, err);
  }
}

/**
 * The error of a fetch that failed. Git's own message quotes the command line it was given, the
 * address and its credentials included, so the address is put back without them in every form
 * git may have printed it: the address is the one thing in a clone that can carry a secret.
 */
/** One `scheme://` token without credentials, query or fragment; null when it is not an address. */
function sanitizedAddressToken(token: string): string | null {
  try {
    return withoutCredentials(new URL(token));
  } catch {
    return null;
  }
}

/**
 * An error text with every address it quotes put back without credentials. Git may spell an
 * address differently than it was given: without userinfo, with a trailing slash, or with the
 * query's case changed. Rewriting the exact href alone leaves those forms in the message, so each
 * address-looking token is parsed and stripped here.
 */
function withoutAddressSecretsIn(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>]+/gi, (token) => {
    const stripped = sanitizedAddressToken(token);
    if (stripped !== null) return stripped;
    // Unparseable text (a port over 65535, an unclosed bracket, a bad percent escape) cannot be
    // taken apart as a URL, but a query or fragment may still hold a token: drop everything from
    // them on, then remove the userinfo the rule always finds.
    return token
      .replace(/[?#].*$/s, "")
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/\s'"`]*@/i, "$1***@");
  });
}

function fetchFailure(url: URL, err: unknown): PluginError {
  const shown = withoutCredentials(url);
  const text = withoutAddressSecretsIn(errorMessage(err).split(url.href).join(shown));
  return new PluginError(400, `could not fetch ${shown}: ${text}`);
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

/** Upstream host configuration folders that are never part of an installed plugin. */
const UPSTREAM_CONFIG_DIRECTORIES = [".claude-plugin", ".zcode-plugin"] as const;

/** License files carry the source's terms and are kept wherever the source put them. */
function isLicenseFile(rel: string): boolean {
  const name = path.posix.basename(rel);
  return /^(LICENSE|COPYING|NOTICE)(\.[A-Za-z0-9._-]+)?$/i.test(name);
}

/** A source path inside one of the upstream host configuration folders. */
function isUpstreamConfigPath(rel: string): boolean {
  const first = rel.split("/")[0] ?? "";
  return (UPSTREAM_CONFIG_DIRECTORIES as readonly string[]).includes(first);
}

/**
 * Root-level documentation from the upstream package: `UPSTREAM.md` is never plugin content,
 * and a translated layout's own README files are replaced by the generated README.
 */
function isRootUpstreamDoc(rel: string, translated: boolean): boolean {
  if (rel.includes("/")) return false;
  const name = rel.toLowerCase();
  if (name === "upstream.md") return true;
  return translated && (name === "readme" || name.startsWith("readme."));
}

/** The bytes of a generated file: JSON in the manifest style, or exact text. */
function generatedContent(file: GeneratedFile): string {
  return file.text !== undefined ? file.text : `${JSON.stringify(file.data, null, 2)}\n`;
}

interface FinalFiles {
  /** Source files to copy, already stripped of upstream config and overwritten generated paths. */
  source: string[];
  generated: GeneratedFile[];
  /** Every installed relative path, sorted, including generated files. */
  names: string[];
}

/**
 * The exact files an install would leave in the plugin folder: source files minus upstream host
 * residue (and the layout's consumed configuration), plus the generated manifest, hooks and README.
 * Preview, install, update and the digest all use this one set, so none of them promise a file
 * list or bytes that the installed folder does not have.
 */
function finalFileSet(root: string, limits: PluginLimits, cloned: boolean, read: ReadManifest): FinalFiles {
  const generatedNames = new Set(read.generated.map((file) => file.name));
  const consumed = new Set(read.excluded);
  const source = sourceFiles(root, limits, cloned).filter((rel) => {
    if (generatedNames.has(rel)) return false;
    // Upstream host folders are removed whole, including any licence or user file inside them;
    // licences anywhere else in the plugin are kept.
    if (isUpstreamConfigPath(rel)) return false;
    if (isLicenseFile(rel)) return true;
    if (isRootUpstreamDoc(rel, read.translated)) return false;
    if (read.translated && consumed.has(rel)) return false;
    return true;
  });
  const names = [...source, ...generatedNames].sort();
  return { source, generated: read.generated, names };
}

/**
 * Exactly the bytes an install would write: each final file's relative path and its contents, in
 * sorted order. Preview, install and the digest all read this one list, with generated files
 * taking their final bytes from the translated layout.
 */
function finalFileContents(root: string, files: FinalFiles): { path: string; content: Buffer }[] {
  const generated = new Map(
    files.generated.map((file) => [file.name, Buffer.from(generatedContent(file), "utf8")]),
  );
  const entries: { path: string; content: Buffer }[] = [];
  for (const rel of files.names) {
    let content = generated.get(rel);
    if (content === undefined) {
      try {
        content = fs.readFileSync(path.join(root, ...rel.split("/")));
      } catch (err) {
        throw new PluginError(400, `cannot read source file ${rel}: ${errorMessage(err)}`);
      }
    }
    entries.push({ path: rel, content });
  }
  return entries;
}

/**
 * The pre-v1 fingerprint kept as `preview.digest` and `expectDigest` so existing previews and
 * callers keep working; new consumers read `contentDigest` (`sha256-tree-v1:<hex>`).
 */
function legacyFinalDigest(entries: readonly { path: string; content: Buffer }[]): string {
  const hash = createHash("sha256");
  for (const { path: rel, content } of entries) {
    // The length-prefixed name keeps two different file layouts from hashing the same.
    hash.update(`${rel.length}:${rel}\u0000${content.length}:`);
    hash.update(content);
  }
  return hash.digest("hex");
}

/**
 * A fingerprint of exactly the bytes an install would write. Preview and install each compute it
 * over the source they fetched, so an install that follows a preview can refuse a source that
 * changed in between — a remote branch that moved, or a local folder someone edited while the
 * preview was open.
 */
function finalDigest(root: string, files: FinalFiles): string {
  return legacyFinalDigest(finalFileContents(root, files));
}

function contentDigestOf(root: string, files: FinalFiles): string {
  try {
    return digestEntries(finalFileContents(root, files));
  } catch (err) {
    if (err instanceof TreeDigestError) throw new PluginError(400, err.message);
    throw err;
  }
}

/**
 * Check a previewed source against the digests the caller carried. Called once on the source and
 * again on the staged bytes, so a source edited while it is being copied cannot install bytes the
 * preview never showed.
 */
function assertExpectedDigests(root: string, files: FinalFiles, opts?: PluginOptions): void {
  const changed = (): never => {
    throw new PluginError(
      409,
      "the source changed since it was previewed; preview it again to see what would be installed",
    );
  };
  if (opts?.expectDigest !== undefined && finalDigest(root, files) !== opts.expectDigest) changed();
  if (opts?.expectContentDigest !== undefined && contentDigestOf(root, files) !== opts.expectContentDigest) changed();
}

function removeQuietly(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Best effort: the caller's original failure is the one worth reporting.
  }
}

/**
 * Removes one path inside a plugin folder without traversing a link in an intermediate component.
 * A link at the final component is unlinked itself; a directory is removed recursively only after
 * every component was verified to be a real folder.
 */
function removeEntry(root: string, relative: string): void {
  if (!isRelativeInside(relative)) return;
  const parts = relative.split("/").filter(Boolean);
  if (parts.length === 0) return;
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index] ?? "");
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      if (index === parts.length - 1) fs.unlinkSync(current);
      return;
    }
    if (index < parts.length - 1) {
      if (!stat.isDirectory()) return;
    } else if (stat.isDirectory()) {
      fs.rmSync(current, { recursive: true, force: true, maxRetries: 3 });
    } else {
      fs.unlinkSync(current);
    }
  }
}

/** Whether an entry directly in `dir` is a regular file, never a link or folder. */
function isRegularFileEntry(dir: string, name: string): boolean {
  try {
    return fs.lstatSync(path.join(dir, name)).isFile();
  } catch {
    return false;
  }
}

export interface PluginPreview {
  manifest: PluginManifest;
  files: string[];
  contributes: PluginContributes;
  /** Agent files that could not be used, each with its reason. */
  agentProblems: string[];
  /** Legacy 64-hex fingerprint used by `expectDigest`. */
  digest: string;
  /** Versioned final-content digest (`sha256-tree-v1:<hex>`) of the same installed bytes. */
  contentDigest: string;
}

export async function previewPlugin(source: string, opts?: PluginOptions): Promise<PluginPreview> {
  const limits = limitsOf(opts);
  const fetched = await fetchSource(source, opts);
  try {
    const read = readManifest(fetched.root, limits);
    const { manifest } = read;
    const refusal = capabilityRefusal(manifest);
    if (refusal !== null) throw new PluginError(400, refusal);
    const files = finalFileSet(fetched.root, limits, fetched.cloned, read);
    const generatedNames = new Set(read.generated.map((file) => file.name));
    const contributes = resolvedContributes(fetched.root, manifest, generatedNames);
    const agents = opts?.agents?.(fetched.root, manifest);
    if (agents) {
      // What a preview counts is what would be offered: agent files, not the folders holding them.
      contributes.agents = agents.names;
    }
    opts?.judge?.({ manifest, contributes });
    const entries = finalFileContents(fetched.root, files);
    let contentDigest: string;
    try {
      contentDigest = digestEntries(entries);
    } catch (err) {
      if (err instanceof TreeDigestError) throw new PluginError(400, err.message);
      throw err;
    }
    return {
      manifest,
      files: files.names.slice(0, PREVIEW_FILE_LIMIT),
      contributes,
      agentProblems: agents?.problems ?? [],
      digest: legacyFinalDigest(entries),
      contentDigest,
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
  agents: string[];
}

/**
 * The manifest's paths that resolve in a plugin's folder, by the same rule `pluginContributions`
 * applies to an installed plugin: a skills, commands or agents entry is a folder, a hooks entry a
 * file, and one that is missing or of the other kind contributes nothing. Counting the manifest
 * alone would let a preview promise parts the installed row then shows as absent.
 */
function resolvedContributes(
  root: string,
  manifest: PluginManifest,
  generatedNames: ReadonlySet<string> = new Set(),
): PluginContributes {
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
      ? (manifest.hooks ?? []).filter(
        (rel) => existingTarget(root, rel, "file") !== null || generatedNames.has(rel),
      )
      : [],
    agents: declared.has("agents")
      ? (manifest.agents ?? []).filter((rel) => existingTarget(root, rel, "directory") !== null)
      : [],
  };
}

/**
 * The caller's rule applied to a source that was just read. An install and an update are shown
 * what a preview was shown — for agents, the files that could be used and not the folder — so
 * the rule decides here exactly what it decided at the preview.
 */
function judgeSource(
  fetched: FetchedSource,
  manifest: PluginManifest,
  generated: GeneratedFile[],
  opts?: PluginOptions,
): void {
  const contributes = resolvedContributes(
    fetched.root,
    manifest,
    new Set(generated.map((file) => file.name)),
  );
  const agents = opts?.agents?.(fetched.root, manifest);
  if (agents) contributes.agents = agents.names;
  opts?.judge?.({ manifest, contributes });
}

/** The generated files, written at the installed folder's root so the host reads them natively. */
function writeGeneratedFiles(staging: string, generated: GeneratedFile[]): void {
  for (const file of generated) {
    const target = path.join(staging, ...file.name.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, generatedContent(file), "utf8");
  }
}

/** The root entry names of a plugin folder; an unreadable folder has none. */
function rootEntryNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** Whether a user plugin folder carries upstream host remnants to clean up. */
function hasMigrationRemnant(dir: string): boolean {
  for (const name of rootEntryNames(dir)) {
    if ((UPSTREAM_CONFIG_DIRECTORIES as readonly string[]).includes(name)) return true;
    if (name.toLowerCase() === "upstream.md") return true;
  }
  return false;
}

/** Writes one generated file in place, leaving the previous contents untouched on failure. */
function writeGeneratedFile(targetDir: string, file: GeneratedFile): void {
  if (!isRelativeInside(file.name) || file.name === "" || file.name === ".") {
    throw new PluginError(400, `generated file has an invalid path: ${JSON.stringify(file.name)}`);
  }
  const target = path.join(targetDir, ...file.name.split("/"));
  const content = generatedContent(file);
  let same = false;
  try {
    const stat = fs.lstatSync(target);
    if (stat.isFile()) same = fs.readFileSync(target, "utf8") === content;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (same) return;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    // "wx" keeps a stale or linked temp path from being reused, as the other config writes do.
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // The original failure is the one worth reporting.
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // A leftover temp file must not mask the write failure.
    }
    throw err;
  }
}

/** Removes only the upstream host configuration and upstream-only documentation left behind. */
function cleanNativeRemnants(dir: string): void {
  for (const name of UPSTREAM_CONFIG_DIRECTORIES) removeEntry(dir, name);
  for (const name of rootEntryNames(dir)) {
    if (name.toLowerCase() === "upstream.md" && isRegularFileEntry(dir, name)) removeEntry(dir, name);
  }
}

/** Cleans an old translated install in place and restores the Nexon README, manifest and hooks. */
function migrateTranslatedPlugin(dir: string, translation: TranslatedPlugin): void {
  const generatedNames = new Set(translation.generated.map((file) => file.name));
  for (const file of translation.generated) writeGeneratedFile(dir, file);
  for (const name of rootEntryNames(dir)) {
    if (generatedNames.has(name)) continue;
    if (isRootUpstreamDoc(name, true) && isRegularFileEntry(dir, name)) removeEntry(dir, name);
  }
  for (const rel of translation.excluded) {
    if (!isRelativeInside(rel)) continue;
    const normalized = path.posix.normalize(rel);
    if (normalized === "" || normalized === "." || normalized.startsWith("../")) continue;
    if (isLicenseFile(normalized) || generatedNames.has(normalized)) continue;
    removeEntry(dir, normalized);
  }
  for (const name of UPSTREAM_CONFIG_DIRECTORIES) removeEntry(dir, name);
}

/**
 * One-time cleanup for plugins installed by an earlier layout. A translated install carries its
 * upstream configuration folder (and possibly upstream docs); a native plugin with only a stray
 * remnant keeps its author's manifest and README. Work is in place and per plugin, so a failure
 * leaves the plugin as usable as it was, and a later load retries any leftover.
 */
function migrateUserPlugins(home: string, limits: PluginLimits): void {
  const pluginsDir = path.join(home, "plugins");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const candidates: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // A staging or backup folder is an install or update in progress, not an installed plugin.
    if (entry.name.startsWith(".staging-")) continue;
    const dir = path.join(pluginsDir, entry.name);
    if (hasMigrationRemnant(dir)) candidates.push(dir);
  }
  if (candidates.length === 0) return;

  try {
    withFileLock(pluginsPath(home), () => {
      for (const dir of candidates) {
        try {
          if (!hasMigrationRemnant(dir)) continue;
          let rootManifest: PluginManifest | null = null;
          try {
            rootManifest = readNativeManifestFile(dir, limits);
          } catch {
            // An unreadable root manifest is regenerated only when a layout can be translated.
            rootManifest = null;
          }
          let translation: TranslatedPlugin | null = null;
          try {
            translation = readCommunityManifest(dir, limits) ?? readSingleSkillManifest(dir, limits);
          } catch {
            // A layout that cannot be read is left for the normal listing to report; a usable
            // native plugin keeps working, and only clear remnants are removed below.
            translation = null;
          }
          if (
            translation !== null &&
            (rootManifest === null || isDeepStrictEqual(rootManifest, translation.manifest))
          ) {
            migrateTranslatedPlugin(dir, translation);
          } else if (rootManifest !== null) {
            cleanNativeRemnants(dir);
          }
        } catch {
          // Migration is best effort per plugin and never hides the others. A leftover remnant
          // makes the next load try that plugin again.
        }
      }
    });
  } catch {
    // A lock timeout or filesystem failure while migrating must not break listing the plugins.
  }
}

/** Where the fetched source stands, recorded only for a source that was actually fetched. */
async function upstreamOf(fetched: FetchedSource, opts?: PluginOptions): Promise<PluginUpstream | null> {
  // A package is identified by its checksum, which the catalogue already gave: there is no
  // revision to read and nothing to clone.
  if (opts?.archive !== undefined) {
    return { ref: opts.archive.sha256.toLowerCase(), tree: opts.archive.sha256.toLowerCase(), path: opts.archive.path };
  }
  if (!fetched.cloned) return null;
  // Read while the clone still exists.
  const revision = await (opts?.revision ?? gitRevision.bind(null, path.resolve(opts?.cwd ?? process.cwd())))(
    fetched.dir,
    opts?.subdirectory,
  );
  if (revision === null) return null;
  return { ref: revision.ref, tree: revision.tree, path: opts?.subdirectory ?? "" };
}

/** A source that was just fetched is, by definition, what upstream holds now. */
function justFetched(upstream: PluginUpstream | null): { upstream?: PluginUpstream; update?: PluginUpdate } {
  return upstream === null
    ? {}
    : { upstream, update: { state: "current", checkedAt: Date.now() } };
}

/** The source as the state file stores it: a clone's credentials and signed query are stripped. */
function recordedSource(fetched: FetchedSource, source: string): string {
  return fetched.cloned ? withoutCredentials(new URL(source.trim())) : source.trim();
}

export async function installPlugin(
  source: string,
  opts?: PluginOptions,
): Promise<{ name: string; upstream?: PluginUpstream }> {
  const home = nexonHome(opts);
  const limits = limitsOf(opts);
  const fetched = await fetchSource(source, opts);
  try {
    const read = readManifest(fetched.root, limits);
    const { manifest, generated } = read;
    const refusal = capabilityRefusal(manifest);
    if (refusal !== null) throw new PluginError(400, refusal);
    const files = finalFileSet(fetched.root, limits, fetched.cloned, read);
    // The caller's rule about sources, shown what a preview showed it.
    judgeSource(fetched, manifest, generated, opts);
    // A preview is what the person decided on; installing something else would make the decision
    // meaningless. Only checked when the caller carried a digest, so a direct install still works.
    assertExpectedDigests(fetched.root, files, opts);
    // Before the clone is disposed.
    const upstream = await upstreamOf(fetched, opts);

    const pluginsDir = path.join(home, "plugins");
    const target = path.join(pluginsDir, manifest.name);
    if (userPluginDir(pluginsDir, manifest.name) !== null) {
      throw new PluginError(409, `${manifest.name}: a plugin with this name is already installed`);
    }
    fs.mkdirSync(pluginsDir, { recursive: true, mode: 0o700 });

    // The plugin is built next to its final home and renamed into place, so a failed copy never
    // leaves a half-installed folder behind and a reader never sees one either.
    const staging = fs.mkdtempSync(path.join(pluginsDir, ".staging-"));
    let placed = false;
    try {
      copySourceFiles(fetched.root, staging, files.source);
      // Written after the copy: generated files replace any source file of the same name and are
      // the ones the manifest names.
      writeGeneratedFiles(staging, generated);
      assertExpectedDigests(staging, files, opts);
      withFileLock(pluginsPath(home), () => {
        // Checked again under the lock: another process may have installed the same name meanwhile.
        if (userPluginDir(pluginsDir, manifest.name) !== null) {
          throw new PluginError(409, `${manifest.name}: a plugin with this name is already installed`);
        }
        fs.renameSync(staging, target);
        placed = true;
        // The real folder is here now, so the previous version of an interrupted update is only
        // a leftover.
        removeQuietly(asideDir(pluginsDir, manifest.name));
        const stateFile = pluginsPath(home);
        const state = readStateFile(stateFile);
        // A plugin's hooks and MCP servers are programs, so whether an install leaves it on is the
        // caller's to say: a marketplace install follows the preview the person confirmed and
        // arrives switched on (their decision, 2026-12-12); a caller that shows nothing leaves it
        // off. A git install is recorded as compared with upstream the moment it was taken from there.
        state[manifest.name] = {
          enabled: opts?.enabled === true,
          source: recordedSource(fetched, source),
          ...justFetched(upstream),
        };
        writeStateFile(stateFile, state);
      });
    } catch (err) {
      removeQuietly(staging);
      // If the folder was already renamed into place, undo it too: an install either finishes or
      // leaves nothing, including when writing the state file fails.
      if (placed) removeQuietly(target);
      throw err;
    }
    return { name: manifest.name, ...(upstream !== null ? { upstream } : {}) };
  } finally {
    fetched.dispose();
  }
}

/**
 * Replaces an installed user plugin in place. The new folder is built beside the old one and
 * swapped under the lock, so a failure leaves the previous version exactly as it was.
 */
export async function updatePlugin(
  name: string,
  source: string,
  opts?: PluginOptions,
): Promise<{ name: string; upstream?: PluginUpstream }> {
  const targets = targetsOf(opts);
  const home = targets.home;
  const limits = limitsOf(opts);
  const pluginsDir = targets.userRoot;
  // The plugin's real home, and the folder its files are in now: the two differ only after an
  // update was interrupted, in which case this update is also what puts the real home back.
  const target = pluginFolder(pluginsDir, name);
  const current = userPluginDir(pluginsDir, name);
  if (target === null || current === null) throw missingPluginError(targets, name);

  const fetched = await fetchSource(source, opts);
  try {
    const read = readManifest(fetched.root, limits);
    const { manifest, generated } = read;
    const refusal = capabilityRefusal(manifest);
    if (refusal !== null) throw new PluginError(400, refusal);
    const files = finalFileSet(fetched.root, limits, fetched.cloned, read);
    // The caller's rule about sources, shown what a preview showed it.
    judgeSource(fetched, manifest, generated, opts);
    assertExpectedDigests(fetched.root, files, opts);
    // The name the settings page acted on must be the name this source carries: updating a
    // different plugin under that name would silently swap what the person sees.
    if (manifest.name !== name) {
      throw new PluginError(
        400,
        `${name}: this source names itself ${JSON.stringify(manifest.name)}; it cannot update ${JSON.stringify(name)}`,
      );
    }
    const upstream = await upstreamOf(fetched, opts);

    const staging = fs.mkdtempSync(path.join(pluginsDir, ".staging-"));
    try {
      copySourceFiles(fetched.root, staging, files.source);
      writeGeneratedFiles(staging, generated);
      assertExpectedDigests(staging, files, opts);
      withFileLock(pluginsPath(home), () => {
        const stateFile = pluginsPath(home);
        // Read before the swap so a corrupt state file fails with the old plugin still in place.
        const state = readStateFile(stateFile);
        const previous = state[name];
        const aside = asideDir(pluginsDir, name);
        const installed = userPluginDir(pluginsDir, name);
        if (installed === null) throw missingPluginError(targets, name);
        if (installed !== aside) {
          // A leftover of an update that finished but could not delete it; the real folder exists.
          removeQuietly(aside);
          fs.renameSync(installed, aside);
        }
        try {
          fs.renameSync(staging, target);
        } catch (err) {
          // Roll back, but report the failure that happened first if the rollback also fails.
          try {
            if (installed !== aside) fs.renameSync(aside, target);
          } catch {
            // The original failure is the one worth reporting.
          }
          throw err;
        }
        try {
          state[name] = {
            // The enable flag belongs to the person's choice, not to the version swapped in.
            enabled: previous?.enabled !== false,
            source: recordedSource(fetched, source),
            ...justFetched(upstream),
          };
          writeStateFile(stateFile, state);
        } catch (err) {
          // Put the previous version back rather than leaving a half-updated plugin.
          removeQuietly(target);
          try {
            fs.renameSync(aside, target);
          } catch {
            // The original failure is the one worth reporting.
          }
          throw err;
        }
        removeQuietly(aside);
      });
    } catch (err) {
      removeQuietly(staging);
      throw err;
    }
    return { name: manifest.name, ...(upstream !== null ? { upstream } : {}) };
  } finally {
    fetched.dispose();
  }
}

export interface PluginUpdateCheck {
  checkedAt: number;
  /** Sources that could not be fetched; their recorded updates are left as they were. */
  unreachable: string[];
  plugins: { name: string; state: "available" | "current" }[];
}

/** At most this many distinct sources are fetched in one check; the rest are left for the next. */
const MAX_UPDATE_SOURCES = 20;

/** One package a catalogue now offers, compared against what an install recorded. */
export interface PluginArchiveSource {
  name: string;
  url: string;
  sha256: string;
}

/**
 * The checksum the catalogue now gives for an installed plugin's package, if it gives one. The
 * address decides first. An install whose record says it is a package is then matched by name
 * alone, because the catalogue addresses each version at its own path and it is the same plugin
 * at every version; only the catalogue installs packages. Several different checksums under one
 * name would leave it unclear which is meant, and nothing is compared then.
 */
function catalogueChecksum(
  archives: Map<string, Map<string, string>>,
  name: string,
  entry: PluginStateEntry,
): string | undefined {
  const byAddress = archives.get(name);
  if (byAddress === undefined) return undefined;
  const exact = byAddress.get(recordedSourceKey(entry.source));
  if (exact !== undefined || !isPackageInstall(entry.upstream)) return exact;
  const checksums = [...new Set(byAddress.values())];
  return checksums.length === 1 ? checksums[0] : undefined;
}

/**
 * Compares each installed git plugin's own folder upstream with what was installed, without
 * touching the repository HEAD: siblings change every day, the plugin's folder is what matters.
 *
 * A plugin installed from a package is compared by its recorded checksum instead: the catalogue
 * already names the bytes, so no download is needed to tell whether they moved.
 */
export async function checkPluginUpdates(
  opts?: PluginOptions,
  archives?: Iterable<PluginArchiveSource>,
): Promise<PluginUpdateCheck> {
  const home = nexonHome(opts);
  const state = readStateFile(pluginsPath(home));

  // Matching is by name and by the address the install recorded, so a same-named package from a
  // different catalogue does not decide this plugin's update; an install made from a package is
  // matched by name alone from then on (`catalogueChecksum`).
  const archiveByName = new Map<string, Map<string, string>>();
  if (archives !== undefined) {
    for (const archive of archives) {
      let byUrl = archiveByName.get(archive.name);
      if (byUrl === undefined) {
        byUrl = new Map();
        archiveByName.set(archive.name, byUrl);
      }
      byUrl.set(recordedSourceKey(archive.url), archive.sha256.toLowerCase());
    }
  }

  const groups = new Map<string, Array<{ name: string; path: string }>>();

  const checkedAt = Date.now();
  const unreachable: string[] = [];
  const plugins: { name: string; state: "available" | "current" }[] = [];
  const updates = new Map<string, "available" | "current">();

  for (const [name, entry] of Object.entries(state)) {
    if (entry.upstream === undefined) continue;
    const archiveSha = catalogueChecksum(archiveByName, name, entry);
    if (archiveSha !== undefined) {
      const result = entry.upstream.ref.toLowerCase() === archiveSha ? "current" : "available";
      updates.set(name, result);
      plugins.push({ name, state: result });
      continue;
    }
    // A package is never a repository. With no checksum to compare it against, its recorded
    // result stands; its address is not something to clone.
    if (isPackageInstall(entry.upstream)) continue;
    const group = groups.get(entry.source);
    if (group === undefined) groups.set(entry.source, [{ name, path: entry.upstream.path }]);
    else group.push({ name, path: entry.upstream.path });
  }

  let sources = 0;
  for (const [source, group] of groups) {
    if (sources >= MAX_UPDATE_SOURCES) break;
    sources += 1;
    const url = httpsSource(source.trim());
    // A source the state file carries is shown the way an install records it: never with
    // credentials, and never as an address this host would not fetch.
    if (!url) {
      unreachable.push(SHOWN_UNFETCHABLE);
      continue;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-plugin-"));
    try {
      const workdir = path.resolve(opts?.cwd ?? process.cwd());
      await (opts?.clone ?? gitClone.bind(null, workdir))(url.href, dir, { checkout: false });
      const revisionOf = opts?.revision ?? gitRevision.bind(null, workdir);
      let compared = 0;
      for (const item of group) {
        const revision = await revisionOf(dir, item.path === "" ? undefined : item.path);
        const installed = state[item.name]?.upstream;
        // A folder that is gone upstream, or whose revision cannot be read, keeps the result it
        // had. Its neighbours in the repository are still compared: one removed folder must not
        // make every plugin beside it look unreachable.
        if (revision === null || installed === undefined) continue;
        compared += 1;
        const result = revision.tree === installed.tree ? "current" : "available";
        updates.set(item.name, result);
        plugins.push({ name: item.name, state: result });
      }
      // Only a repository none of whose folders could be read is reported as unreachable.
      if (compared === 0) unreachable.push(withoutCredentials(url));
    } catch {
      unreachable.push(withoutCredentials(url));
    } finally {
      removeQuietly(dir);
    }
  }

  if (updates.size > 0) {
    updateState(home, (written) => {
      for (const [name, value] of updates) {
        const entry = written[name];
        if (entry === undefined || entry.upstream === undefined) continue;
        entry.update = { state: value, checkedAt };
      }
    });
  }

  return { checkedAt, unreachable, plugins };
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
  const userDir = userPluginDir(targets.userRoot, name);
  if (userDir === null) throw missingPluginError(targets, name);

  updateState(targets.home, (state) => {
    const previous = state[name];
    // The switch changes the flag only. Where the plugin came from and when it was last compared
    // with upstream stay: without the origin a later check would silently have nothing to compare.
    state[name] = {
      enabled,
      source: previous?.source ?? "",
      ...(previous?.upstream !== undefined ? { upstream: previous.upstream } : {}),
      ...(previous?.update !== undefined ? { update: previous.update } : {}),
    };
  });
}

export function removePlugin(name: string, opts?: PluginOptions): void {
  const targets = targetsOf(opts);
  // The folder the files are in, which is not its own when an update was interrupted.
  const userDir = userPluginDir(targets.userRoot, name);
  if (userDir === null) throw missingPluginError(targets, name);
  const leaf = path.basename(userDir);
  // A link at the folder's own path already fails the lstat above; this also covers a plugin
  // folder that was swapped for a link between the two checks, so `rm -r` can never climb out.
  if (!insideRoot(targets.userRoot, leaf)) {
    throw new PluginError(400, `refusing to remove ${name}: it resolves outside ${targets.userRoot}`);
  }
  // Read the state once before deleting anything: a corrupt file must fail here, not after the
  // folder is already gone.
  readStateFile(pluginsPath(targets.home));

  fs.rmSync(userDir, { recursive: true, force: true, maxRetries: 3 });
  // A previous version may still sit under the aside name when an update could not delete it.
  // Deleting the entry while that folder remains would make the next listing offer the old
  // version as a plugin with no state, i.e. switched on: either both go or the entry stays.
  const aside = asideDir(targets.userRoot, name);
  if (aside !== userDir && fs.existsSync(aside)) {
    removeQuietly(aside);
    if (fs.existsSync(aside)) {
      throw new PluginError(
        409,
        `${name}: the previous version's folder could not be removed: ${aside}; delete it by hand and remove the plugin again`,
      );
    }
  }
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

export interface PluginRuntimeContribution {
  plugin: string;
  version: string;
  dir: string;
  spec: PluginRuntimeSpec;
}

export function pluginContributions(plugins: Plugin[]): {
  mcpServers: { name: string; config: unknown; plugin: string }[];
  skillRoots: string[];
  commandRoots: string[];
  hookFiles: string[];
  agentRoots: string[];
  runtimePlugins: PluginRuntimeContribution[];
} {
  const active = plugins
    .filter((plugin) => plugin.enabled && plugin.blocked === undefined)
    .sort((a, b) => a.name.localeCompare(b.name));

  const mcpServers: { name: string; config: unknown; plugin: string }[] = [];
  const skillRoots: string[] = [];
  const commandRoots: string[] = [];
  const hookFiles: string[] = [];
  const agentRoots: string[] = [];
  const runtimePlugins: PluginRuntimeContribution[] = [];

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
    if (declared.has("agents")) {
      for (const rel of plugin.manifest.agents ?? []) {
        const target = existingTarget(plugin.dir, rel, "directory");
        if (target !== null) agentRoots.push(target);
      }
    }
    // Isolated subprocess runtimes are strictly user-level only: a project repository's plugin
    // must never auto-spawn a runtime process.
    if (
      plugin.scope === "user"
      && declared.has("runtime")
      && plugin.manifest.runtime !== undefined
    ) {
      const target = existingTarget(plugin.dir, plugin.manifest.runtime.entry, "file");
      if (target !== null) {
        runtimePlugins.push({
          plugin: plugin.name,
          version: plugin.version,
          dir: plugin.dir,
          spec: plugin.manifest.runtime,
        });
      }
    }
  }

  return { mcpServers, skillRoots, commandRoots, hookFiles, agentRoots, runtimePlugins };
}
