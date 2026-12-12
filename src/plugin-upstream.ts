/**
 * Translates a source layout — a manifest under `.claude-plugin/` plus folders named by
 * convention, or the second layout — into this host's plugin manifest. A source with neither a
 * native manifest nor one of those layouts is not a plugin at all.
 *
 * The translation is deliberately narrow: it refuses by name the parts of a layout this host
 * cannot honour, instead of installing a plugin that silently loses servers, permissions or a
 * root variable the host does not set.
 */
import fs from "node:fs";
import path from "node:path";

import { PluginError, isRelativeInside, validateManifest } from "./plugins.js";
import type { PluginLimits, PluginManifest } from "./plugins.js";

/** The first layout's manifest, relative to the plugin folder. */
const COMMUNITY_MANIFEST = ".claude-plugin/plugin.json";
/** The second plugin layout's manifest (the one allowed spelling of that path in this code). */
const SECOND_LAYOUT_MANIFEST = ".zcode-plugin/plugin.json";
/** The variable the first layout uses to address its own root; this host never sets it. */
const COMMUNITY_ROOT_VARIABLE = "${CLAUDE_PLUGIN_ROOT}";
/** The same bound `validateManifest` enforces for a description. */
const MAX_DESCRIPTION_CHARS = 500;
/** Events this host has an implementation for; `TurnEnd` has no counterpart upstream. */
const SUPPORTED_HOOK_EVENTS = ["SessionStart", "PreToolUse", "PostToolUse"] as const;
/** The same ceiling the hook loader enforces (ten minutes). */
const MAX_HOOK_TIMEOUT_MS = 10 * 60_000;

/** A file the translation must write at the installed folder's root. */
export interface GeneratedFile {
  name: string;
  data: unknown;
}

/** The host manifest plus the files that make the source's parts readable natively. */
export interface TranslatedPlugin {
  manifest: PluginManifest;
  generated: GeneratedFile[];
}

/** Layout-only keys this host does not implement, with the reason each refusal names. */
const REJECTED_KEYS: ReadonlyArray<[key: string, reason: string]> = [
  ["lspServers", "language servers"],
  ["userConfig", "userConfig"],
  ["outputStyles", "outputStyles"],
  ["settings", "settings"],
  ["permissions", "permissions"],
];

const SURFACES = ["commands", "agents", "skills"] as const;
type Surface = (typeof SURFACES)[number];

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A path inside the source that exists as a regular file. Links are not followed. */
function isFile(target: string): boolean {
  try {
    return fs.lstatSync(target).isFile();
  } catch {
    return false;
  }
}

/** A path inside the source that exists as a real directory (not a link). */
function isDirectory(target: string): boolean {
  try {
    return fs.lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

function layoutRefusal(reason: string): PluginError {
  return new PluginError(
    400,
    `community plugin layout: ${reason} are not supported by this host; the plugin was not installed`,
  );
}

/**
 * The first file whose contents refer to the community root variable, walking the source in
 * sorted order. The walk is bounded by the same file count / size limits as the install, and
 * reads text only.
 */
function firstRootVariableFile(dir: string, limits: PluginLimits): string | null {
  let count = 0;
  let total = 0;

  const walk = (current: string, rel: string): string | null => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      throw new PluginError(400, `cannot read source folder ${rel === "" ? "." : rel}: ${errorMessage(err)}`);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const absolute = path.join(current, entry.name);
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
        const found = walk(absolute, child);
        if (found !== null) return found;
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
      let text: string;
      try {
        text = fs.readFileSync(absolute, "utf8");
      } catch (err) {
        throw new PluginError(400, `cannot read source file ${child}: ${errorMessage(err)}`);
      }
      if (text.includes(COMMUNITY_ROOT_VARIABLE)) return child;
    }
    return null;
  };

  return walk(dir, "");
}

/** A surface's paths from the manifest or, absent there, from the conventional folder. */
function surfacePaths(raw: Record<string, unknown>, surface: Surface, dir: string): string[] | null {
  const value = raw[surface];
  if (value === undefined) {
    return isDirectory(path.join(dir, surface)) ? [surface] : null;
  }
  if (typeof value === "string") {
    if (!isRelativeInside(value)) {
      throw new PluginError(400, `community plugin layout: ${surface} must be a relative path inside the plugin`);
    }
    return [value];
  }
  if (!Array.isArray(value)) {
    throw new PluginError(400, `community plugin layout: ${surface} must be a string or an array of relative paths`);
  }
  return value.map((item, index) => {
    if (typeof item !== "string" || item === "" || !isRelativeInside(item)) {
      throw new PluginError(
        400,
        `community plugin layout: ${surface}[${index}] must be a non-empty relative path inside the plugin`,
      );
    }
    return item;
  });
}

/** The variable reference a text carries, if any; `${` is never passed through to this host. */
function variableReference(value: string): string | null {
  const start = value.indexOf("${");
  if (start === -1) return null;
  // A reference is named as it was written; an unclosed `${` still names the start of one.
  const end = value.indexOf("}", start + 2);
  return end === -1 ? "${...}" : value.slice(start, end + 1);
}

/** One JSON object file inside a layout, size-capped like the manifest and never following links. */
function readLayoutObject(file: string, limits: PluginLimits, label: string): Record<string, unknown> {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    throw new PluginError(400, `${label}: cannot read: ${errorMessage(err)}`);
  }
  if (!stat.isFile()) throw new PluginError(400, `${label}: not a regular file`);
  if (stat.size > limits.maxManifestBytes) {
    throw new PluginError(400, `${label}: larger than ${limits.maxManifestBytes} bytes`);
  }
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new PluginError(400, `${label}: cannot read: ${errorMessage(err)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new PluginError(400, `${label}: invalid JSON: ${errorMessage(err)}`);
  }
  if (!isRecord(raw)) throw new PluginError(400, `${label}: must be a JSON object`);
  return raw;
}

/** The manifest of whichever layout the source carries; the first layout wins when both exist. */
function layoutManifest(dir: string, limits: PluginLimits): Record<string, unknown> | null {
  for (const rel of [COMMUNITY_MANIFEST, SECOND_LAYOUT_MANIFEST]) {
    const file = path.join(dir, ...rel.split("/"));
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new PluginError(400, `community plugin layout: cannot read its manifest: ${errorMessage(err)}`);
    }
    if (!stat.isFile()) {
      throw new PluginError(400, "community plugin layout: its manifest is not a regular file");
    }
    return readLayoutObject(file, limits, "community plugin layout: its manifest");
  }
  return null;
}

/** The first variable reference in a server config's strings, if it has one. */
function firstMcpVariable(config: Record<string, unknown>): string | null {
  const texts: string[] = [];
  for (const key of ["command", "url"] as const) {
    const value = config[key];
    if (typeof value === "string") texts.push(value);
  }
  if (Array.isArray(config.args)) {
    for (const arg of config.args) if (typeof arg === "string") texts.push(arg);
  }
  for (const key of ["env", "headers"] as const) {
    const map = config[key];
    if (isRecord(map)) {
      for (const value of Object.values(map)) if (typeof value === "string") texts.push(value);
    }
  }
  for (const text of texts) {
    const found = variableReference(text);
    if (found !== null) return found;
  }
  return null;
}

/**
 * The source's MCP servers, from the manifest's `mcpServers` or the root `.mcp.json`. Their
 * configs keep the shape `mcp.json` uses; a variable reference is refused because this host
 * cannot expand one at run time.
 */
function translatedMcpServers(
  dir: string,
  raw: Record<string, unknown>,
  limits: PluginLimits,
): Record<string, unknown> | null {
  let servers: unknown;
  if (raw.mcpServers !== undefined) {
    servers = raw.mcpServers;
  } else {
    const file = path.join(dir, ".mcp.json");
    if (!isFile(file)) return null;
    const root = readLayoutObject(file, limits, "community plugin layout: .mcp.json");
    servers = root.mcpServers;
    if (servers === undefined) {
      throw new PluginError(400, "community plugin layout: .mcp.json has no mcpServers object");
    }
  }
  if (!isRecord(servers)) {
    throw new PluginError(400, "community plugin layout: MCP servers must be an object keyed by name");
  }

  const translated: Record<string, unknown> = {};
  for (const [name, config] of Object.entries(servers)) {
    const where = `community plugin layout: MCP server ${JSON.stringify(name)}`;
    if (!isRecord(config)) throw new PluginError(400, `${where} must be an object`);
    if (typeof config.command !== "string" && typeof config.url !== "string") {
      throw new PluginError(400, `${where} must have a string command or a string url`);
    }
    for (const key of ["command", "url"] as const) {
      if (config[key] !== undefined && typeof config[key] !== "string") {
        throw new PluginError(400, `${where} ${key} must be a string`);
      }
    }
    if (config.args !== undefined && (!Array.isArray(config.args) || config.args.some((arg) => typeof arg !== "string"))) {
      throw new PluginError(400, `${where} args must be an array of strings`);
    }
    for (const key of ["env", "headers"] as const) {
      const map = config[key];
      if (map === undefined) continue;
      if (!isRecord(map) || Object.values(map).some((value) => typeof value !== "string")) {
        throw new PluginError(400, `${where} ${key} must be an object of strings`);
      }
    }
    const variable = firstMcpVariable(config);
    if (variable !== null) {
      throw new PluginError(
        400,
        `${where} refers to ${variable}; variable references are not supported by this host`,
      );
    }
    translated[name] = config;
  }
  return translated;
}

/** One row of this host's hook file, from one command the source declares. */
function translatedHookRow(hook: Record<string, unknown>, where: string): Record<string, unknown> {
  if (hook.type !== "command") {
    throw new PluginError(
      400,
      `${where} is a ${JSON.stringify(String(hook.type))} hook; this host only translates command hooks`,
    );
  }
  if (typeof hook.command !== "string" || hook.command.trim() === "") {
    throw new PluginError(400, `${where} must carry a non-empty string command`);
  }
  if (hook.matcher !== undefined && hook.matcher !== "*") {
    throw new PluginError(400, `${where} carries a matcher; hooks with a matcher are not translated yet`);
  }
  const variable = variableReference(hook.command);
  if (variable !== null) {
    throw new PluginError(400, `${where} refers to ${variable}; variable references are not supported by this host`);
  }
  const row: Record<string, unknown> = { command: hook.command };
  if (hook.timeout !== undefined) {
    if (typeof hook.timeout !== "number" || !Number.isFinite(hook.timeout) || hook.timeout <= 0) {
      throw new PluginError(400, `${where} timeout must be a positive number of seconds`);
    }
    const timeoutMs = hook.timeout * 1000;
    if (!Number.isFinite(timeoutMs) || timeoutMs > MAX_HOOK_TIMEOUT_MS) {
      throw new PluginError(400, `${where} timeout is longer than this host allows`);
    }
    row.timeoutMs = timeoutMs;
  }
  return row;
}

/** This host's `hooks.json` event map, from the source's event map. */
function translatedHookEvents(events: Record<string, unknown>): Record<string, Array<Record<string, unknown>>> {
  const translated: Record<string, Array<Record<string, unknown>>> = {};
  for (const [event, value] of Object.entries(events)) {
    if (!(SUPPORTED_HOOK_EVENTS as readonly string[]).includes(event)) {
      throw new PluginError(400, `community plugin layout: hook event ${JSON.stringify(event)} is not supported by this host`);
    }
    if (!Array.isArray(value)) {
      throw new PluginError(400, `community plugin layout: hooks.${event} must be an array`);
    }
    const rows: Array<Record<string, unknown>> = [];
    value.forEach((group, index) => {
      const where = `community plugin layout: hooks.${event}[${index}]`;
      if (!isRecord(group)) throw new PluginError(400, `${where} must be an object`);
      if (group.matcher !== undefined && group.matcher !== "*") {
        throw new PluginError(400, `${where} carries a matcher; hooks with a matcher are not translated yet`);
      }
      if (!Array.isArray(group.hooks)) {
        throw new PluginError(400, `${where} must carry a hooks array`);
      }
      group.hooks.forEach((hook, hookIndex) => {
        if (!isRecord(hook)) throw new PluginError(400, `${where}.hooks[${hookIndex}] must be an object`);
        rows.push(translatedHookRow(hook, `${where}.hooks[${hookIndex}]`));
      });
    });
    translated[event] = rows;
  }
  return translated;
}

/**
 * The source's hooks, from the manifest's `hooks` (a path or an event map) or `hooks/hooks.json`.
 * Only the events this host runs are accepted; any other event is refused by name rather than
 * silently dropped.
 */
function translatedHooks(
  dir: string,
  raw: Record<string, unknown>,
  limits: PluginLimits,
): Record<string, Array<Record<string, unknown>>> | null {
  let events: unknown;
  if (raw.hooks !== undefined) {
    if (typeof raw.hooks === "string") {
      if (!isRelativeInside(raw.hooks)) {
        throw new PluginError(400, "community plugin layout: hooks must be a relative path inside the plugin");
      }
      const file = path.join(dir, ...raw.hooks.split(/[\\/]+/));
      if (!isFile(file)) {
        throw new PluginError(400, `community plugin layout: hooks file ${JSON.stringify(raw.hooks)} was not found`);
      }
      events = readLayoutObject(file, limits, "community plugin layout: hooks file").hooks;
    } else if (isRecord(raw.hooks)) {
      // The manifest may carry the event map itself or wrap it the way the hooks file does.
      events = isRecord(raw.hooks.hooks) ? raw.hooks.hooks : raw.hooks;
    } else {
      throw new PluginError(400, "community plugin layout: hooks must be a relative path or an object");
    }
  } else {
    const file = path.join(dir, "hooks", "hooks.json");
    if (!isFile(file)) return null;
    events = readLayoutObject(file, limits, "community plugin layout: hooks/hooks.json").hooks;
  }
  if (!isRecord(events)) {
    throw new PluginError(400, "community plugin layout: hooks must be an object keyed by event");
  }
  return translatedHookEvents(events);
}

/**
 * The host manifest for a source that carries one of the supported layouts, or null when the
 * source has neither. Any other defect is a 400: reading a source never half-succeeds.
 */
export function readCommunityManifest(dir: string, limits: PluginLimits): TranslatedPlugin | null {
  const raw = layoutManifest(dir, limits);
  if (raw === null) return null;

  if (raw.ui !== undefined) {
    throw new PluginError(
      400,
      'community plugin layout: this plugin carries a user interface ("ui"), which this host cannot display',
    );
  }
  for (const [key, reason] of REJECTED_KEYS) {
    if (raw[key] !== undefined) throw layoutRefusal(reason);
  }
  const rootVariableFile = firstRootVariableFile(dir, limits);
  if (rootVariableFile !== null) {
    throw new PluginError(
      400,
      `community plugin layout: ${rootVariableFile} refers to ${COMMUNITY_ROOT_VARIABLE}; this host does not set that variable`,
    );
  }

  const manifest: Record<string, unknown> = {
    name: raw.name,
    // A version is optional upstream; the host validates a non-empty string.
    version: raw.version === undefined ? "0.0.0" : raw.version,
  };
  if (raw.description !== undefined) {
    // The host refuses a longer description; the upstream text is kept up to its bound.
    manifest.description =
      typeof raw.description === "string" && raw.description.length > MAX_DESCRIPTION_CHARS
        ? raw.description.slice(0, MAX_DESCRIPTION_CHARS)
        : raw.description;
  }

  const capabilities: string[] = [];
  for (const surface of SURFACES) {
    const paths = surfacePaths(raw, surface, dir);
    if (paths === null || paths.length === 0) continue;
    manifest[surface] = paths;
    capabilities.push(surface);
  }

  const mcpServers = translatedMcpServers(dir, raw, limits);
  if (mcpServers !== null) {
    manifest.mcpServers = mcpServers;
    capabilities.push("mcp");
  }

  const hooks = translatedHooks(dir, raw, limits);
  if (hooks !== null) {
    manifest.hooks = ["hooks.json"];
    capabilities.push("hooks");
  }
  // Only the surfaces that were found: a plugin offering nothing still installs, but does not
  // claim every surface the host has.
  manifest.capabilities = capabilities;

  const generated: GeneratedFile[] = [{ name: "plugin.json", data: manifest }];
  if (hooks !== null) generated.push({ name: "hooks.json", data: { hooks } });
  return { manifest: validateManifest(manifest), generated };
}
