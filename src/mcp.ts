/**
 * MCP (Model Context Protocol) client support.
 *
 * Design intent:
 * - Config is merged from a user-level and a project-level JSON file; nothing is
 *   started unless explicitly enabled.
 * - A project-level file comes with the repository, so it is a trust boundary:
 *   its servers never start until the folder is trusted, they cannot replace or
 *   disable a server the user configured, and they never see the parent
 *   environment (no `$VAR` expansion, no inherited secrets).
 * - Connection and tool-call failures are represented as data (status / result),
 *   never as exceptions escaping `start()` / `callTool()`, because the harness has
 *   to keep running with the servers that do work.
 * - Tool names are rewritten into a single model-facing namespace
 *   (`mcp__<server>__<tool>`) while a separate map keeps the original names for
 *   the wire protocol.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveNexonHome } from "./profile.js";

import { Client, StreamableHTTPClientTransport, SSEClientTransport } from "@modelcontextprotocol/client";
import type { Transport, VersionNegotiationMode } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { loadSettings, withFileLock } from "./session.js";
import { atomicWriteJson, restrictFileToCurrentUser } from "./providers/store.js";
import { listPluginsSafe, pluginContributions, type Plugin } from "./plugins.js";
import { readManagedConnectorConfigs } from "./connectors/runtime.js";
import { ConnectorOAuthProvider, connectorAuthProvider, readConnectorGrant } from "./connectors/oauth.js";
import { listConnectorInstances } from "./connectors/store.js";
import { connectorEntry } from "./connectors/catalog.js";

/** Where a server entry came from; project entries are a trust boundary. */
export type McpScope = "user" | "project";
/** Which surface contributed the entry: the person's file, a folder, a plugin or a managed connector. */
export type McpServerSourceKind = "user" | "project" | "plugin" | "connector";

export interface McpServerConfig {
  name: string;
  type: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
  scope: McpScope;
  /** Config file this entry came from. */
  source: string;
  /** Origin of the entry; absent means inferred from `scope` (user unless project). */
  sourceKind?: McpServerSourceKind;
  /** Set when this entry must not start; the reason is shown in the status. */
  blocked?: string;
  /** Optional protocol negotiation override; absent keeps the per-transport default. */
  versionNegotiation?: "legacy" | "auto";
  /** Set for a managed connector server: it cannot be edited or shadowed by user/plugin/project entries. */
  managedConnectorId?: string;
  /**
   * Positive tool allowlist: when present, only the named upstream tools are exposed. An empty
   * list exposes none; tools added by the server later stay hidden until listed. It narrows the
   * tool surface only and never grants approval.
   */
  enabledTools?: string[];
}

export interface McpTool {
  server: string;
  name: string;
  description: string;
  /** Raw JSON Schema as reported by the server. */
  inputSchema: unknown;
  /** Unique, model-facing name: mcp__<server>__<tool>, /^[A-Za-z0-9_-]{1,64}$/ */
  qualified: string;
}

export type McpCallErrorKind =
  | "connector-auth"
  | "connector-disabled"
  | "connector-unavailable"
  | "mcp-unavailable"
  | "mcp-auth"
  | "invalid-arguments"
  | "timeout"
  | "aborted"
  | "call-failed";

export interface McpCallResult {
  ok: boolean;
  text: string;
  isError: boolean;
  structured?: unknown;
  /** Stable failure category for a failed call (conversation guidance uses this). */
  errorKind?: McpCallErrorKind;
}

export interface McpServerStatus {
  name: string;
  type: "stdio" | "http";
  scope: McpScope;
  sourceKind?: McpServerSourceKind;
  /** Whether this server is switched on; a blocked project/plugin entry is off. */
  enabled: boolean;
  state: "starting" | "ready" | "failed" | "stopped";
  error?: string;
  /** Why this server is not running although it is configured. */
  blocked?: string;
  tools: number;
  /** The server's currently exposed tools (ready state only; empty otherwise). */
  toolDetails?: Array<{ name: string; qualified: string; description: string }>;
  /** The entry as the page may edit it; `env` / `headers` values are masked. */
  config: Record<string, unknown>;
}

export interface McpToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: unknown;
  };
}

const CLIENT_INFO = { name: "nexon", version: "0.1.0" } as const;
/** Why a configured server is listed but not run: the one reason both the page's rows and the registry's status give. */
export const DISABLED_SERVER_REASON = "该服务器在配置中被禁用（enabled: false）";
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 20_000;
const LIST_TOOLS_TIMEOUT_MS = 30_000;
const MAX_QUALIFIED_LEN = 64;
const MAX_STDERR_TAIL = 2_000;
const MAX_TOOL_PAGES = 100;
const EMPTY_PARAMETERS = { type: "object", properties: {} } as const;

/** Fallback schema for tools that do not advertise a usable inputSchema. */
function parametersOf(inputSchema: unknown): unknown {
  if (isRecord(inputSchema) && Object.keys(inputSchema).length > 0) return inputSchema;
  return EMPTY_PARAMETERS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** URL without userinfo or a credential in its query, safe to embed in error messages. */
function safeUrl(url: URL): string {
  return maskedUrl(url.toString());
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max);
}

/** Reject with a readable timeout instead of leaving a connect/call hanging forever. */
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${message}（${ms}ms）`)), ms);
    timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Config loading
// ---------------------------------------------------------------------------

function configHome(opts?: { home?: string }): string {
  if (opts?.home) return path.resolve(opts.home);
  return path.resolve(resolveNexonHome());
}

/** Line and column (both 1-based) of a JSON parse failure, from its position without echoing text. */
function jsonErrorLocation(message: string, raw: string): { line: number; column: number } | undefined {
  const position = /position\s+(\d+)/i.exec(message);
  if (position) {
    const index = Math.max(0, Math.min(raw.length, Number(position[1])));
    let line = 1;
    let column = 1;
    for (let i = 0; i < index; i++) {
      if (raw.charCodeAt(i) === 10) {
        line += 1;
        column = 1;
      } else {
        column += 1;
      }
    }
    return { line, column };
  }
  const lineColumn = /line\s+(\d+)\s+column\s+(\d+)/i.exec(message);
  if (lineColumn) return { line: Number(lineColumn[1]), column: Number(lineColumn[2]) };
  if (/end of json|unexpected end/i.test(message)) {
    // Truncated input has no position in the parser message; the fault is at the end of the file.
    let line = 1;
    let column = 1;
    for (let i = 0; i < raw.length; i++) {
      if (raw.charCodeAt(i) === 10) {
        line += 1;
        column = 1;
      } else {
        column += 1;
      }
    }
    return { line, column };
  }
  return undefined;
}

/** Reject a symlink or junction in the config path below `base`, including the final file. */
function assertNoLinkComponents(file: string, base: string): void {
  const root = path.resolve(base);
  const target = path.resolve(file);
  const relative = path.relative(root, target);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`MCP 配置路径不在允许目录内 ${file}`);
  }
  const parts = relative.split(path.sep);
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      throw new Error(`读取 MCP 配置失败 ${file}: ${errorMessage(err)}`, { cause: err });
    }
    if (stat.isSymbolicLink()) {
      if (i === parts.length - 1) throw new Error(`MCP 配置不是普通文件 ${file}`);
      throw new Error(`MCP 配置路径包含符号链接 ${file}`);
    }
    if (i < parts.length - 1 && !stat.isDirectory()) {
      throw new Error(`MCP 配置路径不是目录 ${current}`);
    }
  }
}

function readConfigFile(file: string, base?: string): Record<string, unknown> | null {
  const resolvedFile = path.resolve(file);
  // Project files and their `.nexon` folder are repository-controlled: refuse links in any
  // component below the trusted base, not only on the final file.
  const baseDir = base ?? (path.basename(resolvedFile) === "mcp.json"
    ? path.dirname(path.dirname(resolvedFile))
    : path.dirname(resolvedFile));
  assertNoLinkComponents(resolvedFile, baseDir);
  let raw: string;
  let linkStat: fs.Stats;
  try {
    linkStat = fs.lstatSync(resolvedFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new Error(`读取 MCP 配置失败 ${file}: ${errorMessage(err)}`, { cause: err });
  }
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    throw new Error(`MCP 配置不是普通文件 ${file}`);
  }
  if (linkStat.size > MAX_CONFIG_BYTES) {
    throw new Error(`MCP 配置过大 ${file}: ${linkStat.size} 字节（上限 ${MAX_CONFIG_BYTES}）`);
  }
  let fd: number | undefined;
  try {
    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    fd = fs.openSync(resolvedFile, fs.constants.O_RDONLY | noFollow);
    // Re-check the file actually opened: a swap after lstat must not slip past the link/size check.
    const openedStat = fs.fstatSync(fd);
    if (!openedStat.isFile()) throw new Error(`MCP 配置不是普通文件 ${file}`);
    if (openedStat.dev !== linkStat.dev || openedStat.ino !== linkStat.ino) {
      throw new Error(`MCP 配置在读取前发生变化 ${file}`);
    }
    if (openedStat.size > MAX_CONFIG_BYTES) {
      throw new Error(`MCP 配置过大 ${file}: ${openedStat.size} 字节（上限 ${MAX_CONFIG_BYTES}）`);
    }
    const buffer = Buffer.alloc(openedStat.size);
    let offset = 0;
    while (offset < openedStat.size) {
      const read = fs.readSync(fd, buffer, offset, openedStat.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    raw = buffer.subarray(0, offset).toString("utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (err instanceof Error && err.message.startsWith("MCP 配置")) throw err;
    throw new Error(`读取 MCP 配置失败 ${file}: ${errorMessage(err)}`, { cause: err });
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // The parser's own message can quote the file around the fault; an `env` value there may be a
    // token, and this text reaches the page as `mcpError`. Only the numeric position is used.
    const message = err instanceof Error ? err.message : "";
    const location = jsonErrorLocation(message, raw);
    if (location) {
      throw new Error(`MCP 配置不是合法的 JSON ${file}（第 ${location.line} 行，第 ${location.column} 列）`);
    }
    throw new Error(`MCP 配置不是合法的 JSON ${file}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${file}: MCP 配置顶层必须是对象，例如 { "mcpServers": { ... } }`);
  }
  return parsed;
}

/** One MCP config file's raw root, or null when it is absent. Throws when it cannot be read. */
export function readMcpConfigFile(file: string, base?: string): Record<string, unknown> | null {
  return readConfigFile(file, base);
}

function requireString(
  file: string,
  server: string,
  field: string,
  value: unknown,
  required: boolean,
): string | undefined {
  if (value === undefined) {
    if (required) throw new Error(`${file}: mcpServers.${server}.${field} 必填`);
    return undefined;
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${file}: mcpServers.${server}.${field} 必须是非空字符串`);
  }
  return value;
}

function requireStringMap(
  file: string,
  server: string,
  field: string,
  value: unknown,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error(`${file}: mcpServers.${server}.${field} 必须是字符串键值对象`);
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      throw new Error(`${file}: mcpServers.${server}.${field}.${key} 必须是字符串`);
    }
    out[key] = entry;
  }
  return out;
}

const UNTRUSTED_REASON = "该文件夹尚未被信任：项目级 MCP 服务器不会启动";
const PROJECT_ENV_REASON = "项目级配置的 env 不能引用 $VAR（需要时请写进用户级 mcp.json）";
const PROJECT_HEADERS_REASON = "项目级配置的 headers 不能引用 $VAR（需要时请写进用户级 mcp.json）";
const MAX_ENABLED_TOOLS = 200;
const MAX_TOOL_NAME_CHARS = 200;
/** A config file bigger than this is a mistake or an attack, never a server list. */
const MAX_CONFIG_BYTES = 1 * 1024 * 1024;

/**
 * The `type` names other clients write for the same two kinds of server. A configuration that
 * works in another tool must work here: `remote` and `streamable-http` are the same HTTP server
 * this app writes as `http`.
 */
const STDIO_TYPE_NAMES = ["stdio", "local"] as const;
const HTTP_TYPE_NAMES = ["http", "https", "remote", "streamable-http", "streamableHttp", "sse"] as const;

/** What a `type` value means, or undefined when it is not a name this app knows. */
function transportOf(value: unknown): "stdio" | "http" | undefined {
  if (typeof value !== "string") return undefined;
  if ((STDIO_TYPE_NAMES as readonly string[]).includes(value)) return "stdio";
  if ((HTTP_TYPE_NAMES as readonly string[]).includes(value)) return "http";
  return undefined;
}

export function parseServerConfig(
  file: string,
  name: string,
  raw: unknown,
  scope: McpScope,
  sourceKind?: McpServerSourceKind,
): McpServerConfig {
  if (!isRecord(raw)) {
    throw new Error(`${file}: mcpServers.${name} 必须是对象`);
  }
  if (raw.type !== undefined && transportOf(raw.type) === undefined) {
    const names = [...STDIO_TYPE_NAMES, ...HTTP_TYPE_NAMES].map((value) => `"${value}"`).join("、");
    throw new Error(`${file}: mcpServers.${name}.type 必须是 ${names} 之一`);
  }
  const explicitType = transportOf(raw.type);
  const url = requireString(file, name, "url", raw.url, false);
  const type = explicitType ?? (url !== undefined ? "http" : "stdio");

  // The commonest thing to get wrong is a remote server written the way another client writes it.
  // Say what such an entry needs, instead of only naming the field that is missing.
  if (type === "stdio" && raw.command === undefined) {
    throw new Error(
      `${file}: mcpServers.${name}.command 必填（本地服务器要写 command；如果是远程服务器，请写 url，或把 type 设为 "http"）`,
    );
  }
  const command = requireString(file, name, "command", raw.command, type === "stdio");
  if (type === "http") requireString(file, name, "url", raw.url, true);

  let args: string[] | undefined;
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== "string")) {
      throw new Error(`${file}: mcpServers.${name}.args 必须是字符串数组`);
    }
    args = raw.args as string[];
  }
  const env = requireStringMap(file, name, "env", raw.env);
  const headers = requireStringMap(file, name, "headers", raw.headers);
  const cwd = requireString(file, name, "cwd", raw.cwd, false);

  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new Error(`${file}: mcpServers.${name}.enabled 必须是布尔值`);
  }
  if (
    raw.versionNegotiation !== undefined &&
    raw.versionNegotiation !== "legacy" &&
    raw.versionNegotiation !== "auto"
  ) {
    throw new Error(`${file}: mcpServers.${name}.versionNegotiation 必须是 "legacy" 或 "auto"`);
  }

  let enabledTools: string[] | undefined;
  if (raw.enabledTools !== undefined) {
    if (!Array.isArray(raw.enabledTools) || raw.enabledTools.some((entry) => typeof entry !== "string")) {
      throw new Error(`${file}: mcpServers.${name}.enabledTools 必须是字符串数组`);
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const entry of raw.enabledTools as string[]) {
      if (entry.length < 1 || entry.length > MAX_TOOL_NAME_CHARS) {
        throw new Error(
          `${file}: mcpServers.${name}.enabledTools 每一项必须是 1-${MAX_TOOL_NAME_CHARS} 个字符的字符串`,
        );
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        unique.push(entry);
      }
    }
    if (unique.length > MAX_ENABLED_TOOLS) {
      throw new Error(`${file}: mcpServers.${name}.enabledTools 最多 ${MAX_ENABLED_TOOLS} 项`);
    }
    enabledTools = unique;
  }

  if (type === "http" && url !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`${file}: mcpServers.${name}.url 不是合法的 URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`${file}: mcpServers.${name}.url 必须使用 http 或 https`);
    }
  }

  let enabled = raw.enabled ?? true;
  let blocked: string | undefined;
  if (scope === "project" && Object.values(env ?? {}).some((value) => value.includes("$"))) {
    // `$KEY` in a file that came with the repository would hand an API key to a
    // command that came with the repository too. Never expand it there.
    enabled = false;
    blocked = PROJECT_ENV_REASON;
  } else if (scope === "project" && Object.values(headers ?? {}).some((value) => value.includes("$"))) {
    // Headers come with the repository too; any `$` reference stays blocked for project configs.
    enabled = false;
    blocked = PROJECT_HEADERS_REASON;
  }

  return {
    name,
    type,
    command,
    args,
    env,
    cwd,
    url,
    headers,
    enabled,
    scope,
    source: file,
    sourceKind: sourceKind ?? (scope === "project" ? "project" : "user"),
    ...(enabledTools !== undefined ? { enabledTools } : {}),
    ...(raw.versionNegotiation === "legacy" || raw.versionNegotiation === "auto"
      ? { versionNegotiation: raw.versionNegotiation }
      : {}),
    ...(blocked ? { blocked } : {}),
  };
}

/**
 * Read `~/.nexon/mcp.json`, the servers enabled plugins bring, and `<cwd>/.nexon/mcp.json`.
 * Project-level entries override the others with the same name; a plugin never shadows the
 * person's own file, and the earlier plugin name wins between plugins. Disabled entries stay in
 * the list (so callers can show them) but are never started.
 *
 * `trusted` gates the project file: until the folder is trusted its entries are reported as
 * blocked, and they can neither start nor replace a user-level server. User plugin servers are
 * user-level for loading (parent environment, `$VAR` allowed) but the settings routes keep them
 * read-only; a trusted project plugin's servers follow project scope like the folder's mcp.json.
 */
export function readMcpConfig(opts?: {
  cwd?: string;
  home?: string;
  trusted?: boolean;
  /** A snapshot to use instead of reading the plugins again. */
  plugins?: Plugin[];
}): McpServerConfig[] {
  const home = configHome(opts);
  const cwd = path.resolve(opts?.cwd ?? process.cwd());
  const trusted = opts?.trusted === true;
  const order: string[] = [];
  const byName = new Map<string, McpServerConfig>();
  // Managed connectors are derived at runtime from `connectors.json`, never written into `mcp.json`.
  // They own their `connector:<id>` names and the sanitized `connector_` form: a user, plugin or
  // project entry that would normalize to the same tool namespace is ignored instead of started
  // alongside or replacing the managed config.
  const managedConfigs = readManagedConnectorConfigs(home);
  const managedNames = new Set(managedConfigs.map((config) => config.name));
  const isManagedName = (name: string): boolean => managedNames.has(name) || isReservedConnectorName(name);

  /** Parse one file's entries; a non-strict file drops an entry that does not parse. */
  const entriesOf = (
    root: Record<string, unknown> | null,
    file: string,
    scope: McpScope,
    strict: boolean,
    sourceKind: McpServerSourceKind,
  ): Array<[string, McpServerConfig]> => {
    if (!root) return [];
    const servers = root.mcpServers;
    if (servers === undefined) return [];
    if (!isRecord(servers)) {
      if (!strict) return [];
      throw new Error(`${file}: "mcpServers" 必须是对象`);
    }
    const out: Array<[string, McpServerConfig]> = [];
    for (const [name, raw] of Object.entries(servers)) {
      // A managed connector name is skipped before parsing: a malformed leftover entry must not
      // fail the whole file, and the runtime config comes only from connectors.json.
      if (isManagedName(name)) continue;
      try {
        out.push([name, parseServerConfig(file, name, raw, scope, sourceKind)]);
      } catch (err) {
        if (strict) throw err;
      }
    }
    return out;
  };

  const userFile = path.join(home, "mcp.json");
  for (const [name, config] of entriesOf(readConfigFile(userFile, home), userFile, "user", true, "user")) {
    if (isManagedName(name)) continue;
    order.push(name);
    byName.set(name, config);
  }

  // Plugin servers come after the person's own file: a name in `mcp.json` always wins. A
  // manifest's config is the same shape as an `mcp.json` entry and is validated by the same parser.
  // Iterate each active plugin object rather than matching contributions by name: a user plugin
  // and a trusted project plugin can share a name, and the project plugin's servers must still
  // carry the project scope (safe environment, no `$VAR`) and its own folder.
  const plugins = opts?.plugins ?? listPluginsSafe({ cwd, home, trusted });
  const activePlugins = plugins
    .filter((plugin) => plugin.enabled && plugin.blocked === undefined)
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const owner of activePlugins) {
    for (const entry of pluginContributions([owner]).mcpServers) {
      if (byName.has(entry.name) || isManagedName(entry.name)) continue;
      const source = path.join(owner.dir, "plugin.json");
      try {
        // A plugin's server follows the rules of the scope the plugin came from: a folder's own
        // plugin is repository-controlled like the folder's `mcp.json`, so it gets the project's
        // safe environment and no `$VAR` — not the person's whole environment.
        const config = parseServerConfig(source, entry.name, entry.config, owner.scope, "plugin");
        // A relative program path such as `server.mjs` is written relative to the plugin folder,
        // the way its author sees it. Without an explicit cwd the server would start in the app's
        // own working directory and fail to find the file, so the plugin folder is the default.
        if (config.type === "stdio" && config.cwd === undefined) {
          config.cwd = owner.dir;
        }
        order.push(entry.name);
        byName.set(entry.name, config);
      } catch (err) {
        // One broken plugin must not take the person's own servers down; it is listed as blocked
        // with the reason, which names the field and never echoes an env/header value.
        order.push(entry.name);
        byName.set(entry.name, {
          name: entry.name,
          type: "stdio",
          enabled: false,
          scope: owner.scope,
          sourceKind: "plugin",
          source,
          blocked: `插件 "${entry.plugin}" 的服务器配置不合法: ${errorMessage(err)}`,
        });
      }
    }
  }

  const projectFile = path.join(cwd, ".nexon", "mcp.json");
  let projectRoot: Record<string, unknown> | null = null;
  try {
    // An untrusted folder must not be able to break the user's own servers: a project file that
    // does not parse is skipped instead of failing the load. Once the folder is trusted its config
    // is validated strictly again.
    projectRoot = readConfigFile(projectFile, cwd);
  } catch (err) {
    if (trusted) throw err;
  }
  for (const [name, config] of entriesOf(projectRoot, projectFile, "project", trusted, "project")) {
    // A managed connector owns its server name: neither an untrusted folder nor a trusted project
    // file can swap the account or switch the connector off behind the connector page's back.
    if (isManagedName(name)) continue;
    if (!trusted) {
      // An untrusted folder must not start anything, and must not be able to swap out or switch
      // off a server someone already configured.
      if (byName.has(name)) continue;
      config.enabled = false;
      config.blocked = UNTRUSTED_REASON;
    }
    if (!byName.has(name)) order.push(name);
    byName.set(name, config);
  }

  for (const config of managedConfigs) {
    order.push(config.name);
    byName.set(config.name, config);
  }

  return order.map((name) => byName.get(name) as McpServerConfig);
}

// ---------------------------------------------------------------------------
// User-level file writes (the settings page)
// ---------------------------------------------------------------------------

/** What the page receives in place of an `env` or `headers` value. */
export const MCP_SECRET_MASK = "***";
const CONFIG_FILE_MODE = 0o600;

/**
 * A flag whose next `args` element is a credential (`--api-key <key>`). The flag itself stays
 * visible so the person can see what the argument is for; only the value is replaced.
 */
const SECRET_ARG_FLAG = /^--?(api[-_]?key|key|token|secret|password|auth)$/i;
/** The same names in one element (`--api-key=<key>`, `token=<key>`); the group keeps the `=`. */
const SECRET_ARG_INLINE = /^((?:--?(?:api[-_]?key|key|token|secret|password|auth)|api[-_]?key|token|secret|password)=)(.+)$/i;
/** An argument written as a header (`Authorization: Bearer …`); the group keeps the name and colon. */
const SECRET_ARG_HEADER = /^((?:authorization|proxy-authorization|x-api-key|x-auth-token)\s*:\s*)(.+)$/i;
/** An argument that is a scheme and its credential (`Bearer …`). */
const SECRET_ARG_SCHEME = /^((?:bearer|basic)\s+)(.+)$/i;
/** A URL query parameter that carries a credential. */
const SECRET_QUERY_NAME = new RegExp(
  "^(api[-_]?key|key|token|secret|password|auth|access[-_]?token|refresh[-_]?token|id[-_]?token|"
  + "private[-_]?token|client[-_]?secret|session[-_]?token|access[-_]?key|secret[-_]?key|credential|credentials|"
  + "jwt|sig|signature|code|x-amz-signature|x-amz-security-token|x-goog-signature|x-goog-credential)$",
  "i",
);

/** One place in `args` where a credential sits, and what names it. */
interface SecretSlot {
  /** The text that names the secret and stays visible: `--api-key`, `--api-key=`, `Authorization: `. */
  prefix: string;
  /** Which occurrence of that prefix it is, so two `--api-key`s keep their own values. */
  occurrence: number;
  /** The element that holds the value: the one after a flag, or the element itself. */
  index: number;
  /** True when the value is written inside the element (`--api-key=value`). */
  inline: boolean;
}

/**
 * Every credential in an argument list, in order. A slot is named by its prefix and by which
 * occurrence of that prefix it is — never by position — so a list that had a line added or removed
 * above a secret still matches what is stored.
 */
function secretSlots(args: readonly unknown[]): SecretSlot[] {
  const seen = new Map<string, number>();
  const slots: SecretSlot[] = [];
  const add = (prefix: string, index: number, inline: boolean) => {
    const occurrence = seen.get(prefix) ?? 0;
    seen.set(prefix, occurrence + 1);
    slots.push({ prefix, occurrence, index, inline });
  };
  args.forEach((arg, index) => {
    if (typeof arg !== "string") return;
    const inline = SECRET_ARG_INLINE.exec(arg) ?? SECRET_ARG_HEADER.exec(arg) ?? SECRET_ARG_SCHEME.exec(arg);
    if (inline) {
      add(inline[1], index, true);
      return;
    }
    if (index + 1 < args.length && SECRET_ARG_FLAG.test(arg)) add(arg, index + 1, false);
  });
  return slots;
}

const slotKey = (slot: SecretSlot) => `${slot.prefix}#${slot.occurrence}`;

export function maskedArgs(args: readonly string[]): string[] {
  const out = [...args];
  for (const slot of secretSlots(args)) {
    if (slot.index >= out.length) continue;
    out[slot.index] = slot.inline ? `${slot.prefix}${MCP_SECRET_MASK}` : MCP_SECRET_MASK;
  }
  return out;
}

/** Whether an argument list still carries a masked credential placeholder. */
export function argsHaveMaskedSecret(args: readonly string[]): boolean {
  for (const slot of secretSlots(args)) {
    if (slot.index >= args.length) continue;
    const value = args[slot.index];
    const secret = slot.inline ? value.slice(slot.prefix.length) : value;
    if (secret === MCP_SECRET_MASK) return true;
  }
  return false;
}

/** Restore masked credential arguments from the previously stored argument list, by slot name. */
export function mergeMaskedArgs(stored: readonly string[], incoming: readonly string[]): string[] {
  const previous = new Map<string, string>();
  for (const slot of secretSlots(stored)) {
    if (slot.index >= stored.length) continue;
    const value = stored[slot.index];
    previous.set(slotKey(slot), slot.inline ? value.slice(slot.prefix.length) : value);
  }
  const out = [...incoming];
  for (const slot of secretSlots(incoming)) {
    if (slot.index >= out.length) continue;
    const current = out[slot.index];
    const secret = slot.inline ? current.slice(slot.prefix.length) : current;
    if (secret !== MCP_SECRET_MASK) continue;
    const storedValue = previous.get(slotKey(slot));
    if (storedValue === undefined) continue;
    out[slot.index] = slot.inline ? `${slot.prefix}${storedValue}` : storedValue;
  }
  return out;
}

/**
 * Mask a URL's userinfo and the values of credential-shaped query parameters, keeping its scheme,
 * host, path and every other parameter. A string that does not parse is masked whole rather than
 * shown as it is: it is no longer possible to tell which part is the secret.
 */
export function maskedUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return MCP_SECRET_MASK;
  }
  if (url.username !== "") url.username = MCP_SECRET_MASK;
  if (url.password !== "") url.password = MCP_SECRET_MASK;
  if (url.search !== "") {
    const params = [...url.searchParams.entries()].map(([name, value]): [string, string] =>
      SECRET_QUERY_NAME.test(name) ? [name, MCP_SECRET_MASK] : [name, value],
    );
    url.search = new URLSearchParams(params).toString();
  }
  return url.toString();
}

/** Whether a URL still carries a masked credential placeholder in userinfo or a secret query. */
export function urlHasMaskedSecret(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username === MCP_SECRET_MASK || url.password === MCP_SECRET_MASK) return true;
  for (const [name, value] of url.searchParams) {
    if (SECRET_QUERY_NAME.test(name) && value === MCP_SECRET_MASK) return true;
  }
  return false;
}

export function userMcpFile(home: string): string {
  return path.join(home, "mcp.json");
}

/**
 * The person's own file for a read-modify-write. A file that does not parse throws instead of
 * being replaced: its other keys are the person's too, and their content is not echoed.
 */
export function readUserMcpConfig(home: string): Record<string, unknown> {
  return readConfigFile(userMcpFile(home), home) ?? {};
}

/**
 * Read-modify-write the person's own file under the cross-process lock, with credentials-level
 * permissions. Only `mcpServers` is changed; every other top-level key is kept. A file that does
 * not parse throws instead of being replaced.
 */
export function updateUserMcpConfig(
  home: string,
  mutate: (servers: Record<string, unknown>) => void,
): void {
  const file = userMcpFile(home);
  withFileLock(file, () => {
    const root = readConfigFile(file, home) ?? {};
    const current = root.mcpServers;
    if (current !== undefined && !isRecord(current)) {
      throw new Error(`${file}: "mcpServers" 必须是对象`);
    }
    const servers: Record<string, unknown> = current === undefined ? {} : { ...current };
    mutate(servers);
    root.mcpServers = servers;
    atomicWriteJson(file, root, CONFIG_FILE_MODE, { secureWindows: true });
    restrictFileToCurrentUser(file, CONFIG_FILE_MODE);
  });
}

function maskedMap(value: Record<string, string> | undefined): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  return Object.fromEntries(Object.keys(value).map((key) => [key, MCP_SECRET_MASK]));
}

/** The entry as `mcp.json` stores it, real values included; never send this to the page. */
export function serverConfigEntry(config: McpServerConfig): Record<string, unknown> {
  return {
    type: config.type,
    ...(config.command !== undefined ? { command: config.command } : {}),
    ...(config.args !== undefined ? { args: [...config.args] } : {}),
    ...(config.env !== undefined ? { env: { ...config.env } } : {}),
    ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
    ...(config.url !== undefined ? { url: config.url } : {}),
    ...(config.headers !== undefined ? { headers: { ...config.headers } } : {}),
    ...(config.versionNegotiation !== undefined ? { versionNegotiation: config.versionNegotiation } : {}),
    ...(config.enabledTools !== undefined ? { enabledTools: [...config.enabledTools] } : {}),
    enabled: config.enabled,
  };
}

/** The entry as the page may see it: secrets in `env`, `headers`, `args` and `url` are masked. */
export function maskedServerConfig(config: McpServerConfig): Record<string, unknown> {
  const env = maskedMap(config.env);
  const headers = maskedMap(config.headers);
  return {
    type: config.type,
    ...(config.command !== undefined ? { command: config.command } : {}),
    ...(config.args !== undefined ? { args: maskedArgs(config.args) } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
    ...(config.url !== undefined ? { url: maskedUrl(config.url) } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(config.versionNegotiation !== undefined ? { versionNegotiation: config.versionNegotiation } : {}),
    ...(config.enabledTools !== undefined ? { enabledTools: [...config.enabledTools] } : {}),
    enabled: config.enabled,
  };
}

/** A masked userinfo or query value keeps the stored component; a missing one is removed. */
export function mergeUrlSecrets(stored: string | undefined, incoming: string): string {
  let next: URL;
  try {
    next = new URL(incoming);
  } catch {
    // Not a URL: the parser refuses it for an http server, and nothing was read out of it here.
    return incoming;
  }
  let previous: URL | null = null;
  if (stored !== undefined) {
    try {
      previous = new URL(stored);
    } catch {
      previous = null;
    }
  }
  if (next.username === MCP_SECRET_MASK) next.username = previous?.username ?? "";
  if (next.password === MCP_SECRET_MASK) next.password = previous?.password ?? "";
  if (next.search !== "") {
    const storedParams = previous ? [...previous.searchParams.entries()] : [];
    const kept: Array<[string, string]> = [];
    for (const [name, value] of next.searchParams.entries()) {
      if (value === MCP_SECRET_MASK && SECRET_QUERY_NAME.test(name)) {
        const storedValue = storedParams.find(([storedName]) => storedName === name)?.[1];
        if (storedValue !== undefined) kept.push([name, storedValue]);
        continue;
      }
      kept.push([name, value]);
    }
    next.search = new URLSearchParams(kept).toString();
  }
  return next.toString();
}

/** The scheme, host and port of a URL, or "" when it does not parse. */
export function originOf(raw: string): string {
  try {
    return new URL(raw).origin;
  } catch {
    return "";
  }
}

/**
 * Whether the request still sends the server's secrets where they were stored for: the same kind
 * of server, started by the same command in the same folder, or reached at the same origin. A mask
 * is a stand-in for a secret that was stored for one of those; restoring it into another one would
 * hand the secret to a program or a host the person never gave it to.
 */
function sameTarget(stored: McpServerConfig, incoming: Record<string, unknown>): boolean {
  // The kind of server the request describes: its own `type`, else what its fields say. A `type`
  // this application does not know is not a target it can vouch for: the mask goes back only to
  // the server it came from, whatever the parser makes of the request afterwards.
  const named = transportOf(incoming.type);
  if (incoming.type !== undefined && named === undefined) return false;
  const type = named ?? (incoming.url !== undefined ? "http" : "stdio");
  if (type !== stored.type) return false;
  if (stored.type === "stdio") {
    if (incoming.command !== undefined && incoming.command !== stored.command) return false;
    if (incoming.cwd !== undefined && incoming.cwd !== stored.cwd) return false;
    return true;
  }
  if (typeof incoming.url !== "string" || stored.url === undefined) return false;
  const before = originOf(stored.url);
  return before !== "" && before === originOf(incoming.url);
}

/** Whether a request carries a mask anywhere a secret can sit. */
function carriesMask(incoming: Record<string, unknown>): boolean {
  const text = JSON.stringify(incoming);
  return typeof text === "string" && text.includes(MCP_SECRET_MASK);
}

/**
 * Merge a request's config over what is stored. In `env` / `headers`, a value of `"***"` keeps the
 * stored value for that key, any other value replaces it, and a key the request no longer has is
 * removed. The same rule applies to a credential argument — matched by the flag that names it, not
 * by its position — and to a URL's userinfo and credential-shaped query values.
 *
 * A mask is only ever restored into the server it was stored for. When the request starts another
 * command, runs in another folder, or points at another origin, the saved secrets are refused
 * rather than carried over: the person must type them again for the new target.
 *
 * The merged object is validated by `parseServerConfig` afterwards.
 */
export function mergeServerConfig(
  stored: McpServerConfig,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  if (carriesMask(incoming) && !sameTarget(stored, incoming)) {
    throw new Error(
      "the server's command, folder or address changed, so its saved secrets cannot be kept: enter them again for the new target",
    );
  }
  const merged: Record<string, unknown> = { ...incoming };

  const args = incoming.args;
  if (args === undefined) {
    delete merged.args;
  } else if (Array.isArray(args)) {
    const storedArgs = stored.args ?? [];
    const storedValues = new Map(secretSlots(storedArgs).map((slot) => [slotKey(slot), storedArgs[slot.index]]));
    const out: unknown[] = [...args];
    const drop = new Set<number>();
    for (const slot of secretSlots(args)) {
      const value = out[slot.index];
      const masked = slot.inline ? value === `${slot.prefix}${MCP_SECRET_MASK}` : value === MCP_SECRET_MASK;
      if (!masked) continue;
      const previous = storedValues.get(slotKey(slot));
      // With nothing stored for this flag the placeholder is dropped rather than saved as a value.
      if (previous === undefined) {
        drop.add(slot.index);
        continue;
      }
      out[slot.index] = slot.inline ? `${slot.prefix}${String(previous).slice(slot.prefix.length)}` : previous;
    }
    merged.args = out.filter((_, index) => !drop.has(index));
  }

  const url = incoming.url;
  if (url === undefined) {
    delete merged.url;
  } else if (typeof url === "string") {
    merged.url = mergeUrlSecrets(stored.url, url);
  }

  for (const field of ["env", "headers"] as const) {
    const next = incoming[field];
    if (next === undefined) {
      delete merged[field];
      continue;
    }
    if (!isRecord(next)) continue; // The parser names the field for a value of the wrong shape.
    const storedMap = stored[field] ?? {};
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(next)) {
      if (value === MCP_SECRET_MASK) {
        if (Object.hasOwn(storedMap, key)) out[key] = storedMap[key];
        continue;
      }
      // Any other value (including one of the wrong type) is kept for the parser to judge.
      out[key] = value;
    }
    merged[field] = out;
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Tool naming
// ---------------------------------------------------------------------------

const QUALIFIED_RE = /^[A-Za-z0-9_-]{1,64}$/;

function sanitizeSegment(input: string): string {
  const cleaned = input.replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "_";
}

/**
 * Server names additionally collapse repeated underscores so that the
 * `mcp__<server>__<tool>` form can be split unambiguously on the first "__".
 */
function sanitizeServerName(input: string): string {
  return sanitizeSegment(input).replace(/_{2,}/g, "_");
}

/**
 * Whether a server name belongs to the reserved connector namespace: the literal `connector:`
 * prefix or any name whose sanitized tool-name prefix would collide with a managed connector
 * (for example `connector.notion` → `connector_notion`).
 */
export function isReservedConnectorName(name: string): boolean {
  return name.startsWith("connector:") || sanitizeServerName(name).startsWith("connector_");
}

function allocateQualified(server: string, tool: string, used: Set<string>): string {
  let serverPart = sanitizeServerName(server);
  const maxServerLen = MAX_QUALIFIED_LEN - "mcp__".length - "__".length - 1;
  if (serverPart.length > maxServerLen) serverPart = serverPart.slice(0, maxServerLen);

  const prefix = `mcp__${serverPart}__`;
  const room = MAX_QUALIFIED_LEN - prefix.length;
  let toolPart = sanitizeSegment(tool);
  if (toolPart.length > room) toolPart = toolPart.slice(0, room);

  const base = prefix + toolPart;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    if (suffix.length >= MAX_QUALIFIED_LEN) break;
    const candidate = base.slice(0, MAX_QUALIFIED_LEN - suffix.length) + suffix;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  // Unreachable in practice (would require 10^62 names). Keep the length
  // invariant rather than throw, so start() can never fail on naming.
  const fallback = base.slice(0, MAX_QUALIFIED_LEN - 1) + "0";
  used.add(fallback);
  return fallback;
}

/** Split a model-facing qualified name back into its sanitized parts. */
export function parseQualified(name: string): { server: string; tool: string } | null {
  if (!QUALIFIED_RE.test(name) || !name.startsWith("mcp__")) return null;
  const rest = name.slice("mcp__".length);
  const separator = rest.indexOf("__");
  if (separator <= 0) return null;
  const server = rest.slice(0, separator);
  const tool = rest.slice(separator + 2);
  if (!server || !tool) return null;
  return { server, tool };
}

/** The model-facing server namespace of a qualified tool name: `mcp__<server>`. */
export function mcpNamespaceOf(name: string): string | null {
  const parsed = parseQualified(name);
  return parsed ? `mcp__${parsed.server}` : null;
}

/** Group qualified MCP tool names by their server namespace, deterministic by name. */
export function groupMcpToolsByNamespace(names: readonly string[]): Array<{ namespace: string; tools: string[] }> {
  const groups = new Map<string, string[]>();
  for (const name of names) {
    const parsed = parseQualified(name);
    if (!parsed) continue;
    const namespace = `mcp__${parsed.server}`;
    const rows = groups.get(namespace) ?? [];
    if (!rows.includes(parsed.tool)) rows.push(parsed.tool);
    groups.set(namespace, rows);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([namespace, tools]) => ({ namespace, tools: tools.sort((a, b) => a.localeCompare(b)) }));
}

// ---------------------------------------------------------------------------
// Reconnect backoff and reversible tool registration
// ---------------------------------------------------------------------------

/** Exponential retry policy for a server that dropped after it was ready. */
export interface McpReconnectPolicy {
  /** Wait before the first retry. */
  baseDelayMs: number;
  /** Ceiling for one wait. */
  maxDelayMs: number;
  /** Growth per failed attempt. */
  factor: number;
  /** Retries after one drop before the server is left failed. */
  maxRetries: number;
}

const DEFAULT_MCP_RECONNECT_POLICY: McpReconnectPolicy = Object.freeze({
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  factor: 2,
  maxRetries: 5,
});

export interface McpReconnectAttempt {
  attempt: number;
  delayMs: number;
}

/** Resolves and validates a reconnect policy once, naming the field a bad value breaks. */
export function resolveMcpReconnectPolicy(overrides?: Partial<McpReconnectPolicy>): McpReconnectPolicy {
  const policy = { ...DEFAULT_MCP_RECONNECT_POLICY, ...overrides };
  const finitePositive = (value: number): boolean => typeof value === "number" && Number.isFinite(value) && value > 0;
  if (!finitePositive(policy.baseDelayMs)) {
    throw new RangeError("mcp reconnect policy: baseDelayMs must be a positive finite number");
  }
  if (!finitePositive(policy.maxDelayMs)) {
    throw new RangeError("mcp reconnect policy: maxDelayMs must be a positive finite number");
  }
  if (policy.maxDelayMs < policy.baseDelayMs) {
    throw new RangeError("mcp reconnect policy: maxDelayMs must be at least baseDelayMs");
  }
  if (typeof policy.factor !== "number" || !Number.isFinite(policy.factor) || policy.factor < 1) {
    throw new RangeError("mcp reconnect policy: factor must be a finite number of at least 1");
  }
  if (!Number.isInteger(policy.maxRetries) || policy.maxRetries < 0) {
    throw new RangeError("mcp reconnect policy: maxRetries must be a non-negative integer");
  }
  return policy;
}

/** The wait before 1-based reconnect attempt `attempt`, growing exponentially up to the cap. */
export function mcpReconnectDelayMs(attempt: number, policy?: Partial<McpReconnectPolicy>): number {
  const resolved = resolveMcpReconnectPolicy(policy);
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new RangeError("mcp reconnect attempt must be a positive integer");
  }
  const raw = resolved.baseDelayMs * Math.pow(resolved.factor, attempt - 1);
  return Math.min(resolved.maxDelayMs, Math.round(raw));
}

/**
 * The retry state for one server after it drops. A successful connection resets it, so a
 * later drop starts again at the first delay instead of inheriting an old attempt count.
 */
export class McpReconnectBackoff {
  readonly policy: McpReconnectPolicy;
  private failures = 0;

  constructor(policy?: Partial<McpReconnectPolicy>) {
    this.policy = resolveMcpReconnectPolicy(policy);
  }

  /** Record one failed attempt and return its wait, or null once retries are exhausted. */
  next(): McpReconnectAttempt | null {
    if (this.failures >= this.policy.maxRetries) return null;
    this.failures += 1;
    return { attempt: this.failures, delayMs: mcpReconnectDelayMs(this.failures, this.policy) };
  }

  /** A connection succeeded: the next drop starts again at attempt 1. */
  reset(): void {
    this.failures = 0;
  }

  get attempts(): number {
    return this.failures;
  }

  get exhausted(): boolean {
    return this.failures >= this.policy.maxRetries;
  }
}

/**
 * A reversible tool registration. `replace` revokes the previous set before registering the
 * new one, so a reconnect cannot leave both old and new tools offered, and `dispose` revokes
 * everything once (a later replace is refused).
 */
export interface ToolRegistration<T> {
  tools(): readonly T[];
  /** Replace the registered set; false when the registration was disposed. */
  replace(tools: readonly T[]): boolean;
  dispose(): void;
  readonly disposed: boolean;
}

export function createToolRegistration<T>(
  register: (tools: readonly T[]) => (() => void) | void,
): ToolRegistration<T> {
  let current: readonly T[] = [];
  let disposers: Array<() => void> = [];
  let disposed = false;

  const revoke = (): void => {
    const previous = disposers;
    disposers = [];
    for (const release of previous) release();
  };

  return {
    tools: () => current,
    dispose() {
      if (disposed) return;
      disposed = true;
      current = [];
      revoke();
    },
    get disposed() {
      return disposed;
    },
    replace(tools) {
      if (disposed) return false;
      const snapshot = [...tools];
      revoke();
      let release: (() => void) | void;
      try {
        release = register(snapshot);
      } catch (error) {
        // A failed registration leaves nothing of the old set claimed as offered.
        disposers = [];
        current = [];
        throw error;
      }
      disposers = typeof release === "function" ? [release] : [];
      current = snapshot;
      return true;
    },
  };
}

export interface McpReconnectResult<T> {
  ok: boolean;
  tools: readonly T[];
  /** Retry waits used before the outcome; the backoff itself resets on a successful reconnect. */
  attempts: number;
  error?: string;
  aborted?: boolean;
}

export interface ReconnectAndRegisterOptions<T> {
  /** Connect and return the server's current tools; throw when the attempt fails. */
  connect: (signal?: AbortSignal) => Promise<readonly T[]>;
  /** Registration holding what the session currently offers for this server. */
  registration: ToolRegistration<T>;
  backoff?: McpReconnectBackoff;
  /** Wait between attempts; tests can replace it. */
  sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /** Called before each wait, for the caller's log. */
  onRetry?: (attempt: McpReconnectAttempt) => void;
}

function waitWithSignal(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Reconnects a dropped server with backoff and re-registers its tools. Stale tools are
 * revoked before the first retry, a successful connection replaces them with the server's
 * current list, and a registration that was unloaded during the wait is never repopulated.
 */
export async function reconnectAndRegisterTools<T>(
  options: ReconnectAndRegisterOptions<T>,
): Promise<McpReconnectResult<T>> {
  const backoff = options.backoff ?? new McpReconnectBackoff();
  const sleep = options.sleep ?? waitWithSignal;
  const { registration, signal } = options;
  if (!registration.disposed) registration.replace([]);

  for (;;) {
    if (signal?.aborted) {
      return {
        ok: false, tools: registration.tools(), attempts: backoff.attempts,
        error: "reconnect aborted", aborted: true,
      };
    }
    if (registration.disposed) {
      return {
        ok: false, tools: registration.tools(), attempts: backoff.attempts,
        error: "tool registration was unloaded",
      };
    }

    let failure = "reconnect failed";
    try {
      const tools = await options.connect(signal);
      if (signal?.aborted) {
        return {
          ok: false, tools: registration.tools(), attempts: backoff.attempts,
          error: "reconnect aborted", aborted: true,
        };
      }
      if (registration.disposed) {
        return {
          ok: false, tools: registration.tools(), attempts: backoff.attempts,
          error: "tool registration was unloaded",
        };
      }
      const used = backoff.attempts;
      if (!registration.replace(tools)) {
        return {
          ok: false, tools: registration.tools(), attempts: used,
          error: "tool registration was unloaded",
        };
      }
      backoff.reset();
      return { ok: true, tools: registration.tools(), attempts: used };
    } catch (err) {
      failure = errorMessage(err);
    }

    if (signal?.aborted) {
      return {
        ok: false, tools: registration.tools(), attempts: backoff.attempts,
        error: "reconnect aborted", aborted: true,
      };
    }
    const next = backoff.next();
    if (next === null) {
      return { ok: false, tools: registration.tools(), attempts: backoff.attempts, error: failure };
    }
    try {
      options.onRetry?.(next);
    } catch {
      // A log callback must not stop the reconnect loop.
    }
    try {
      await sleep(next.delayMs, signal);
    } catch (err) {
      if (signal?.aborted) {
        return {
          ok: false, tools: registration.tools(), attempts: backoff.attempts,
          error: "reconnect aborted", aborted: true,
        };
      }
      return { ok: false, tools: registration.tools(), attempts: backoff.attempts, error: errorMessage(err) };
    }
  }
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

interface RawTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

interface Runtime {
  config: McpServerConfig;
  state: McpServerStatus["state"];
  error?: string;
  client?: Client;
  rawTools: RawTool[];
  tools: McpTool[];
  /** In-flight single-server retry, so concurrent requests share one reconnect. */
  retrying?: Promise<{ ok: boolean; error?: string }>;
}

interface ToolTarget {
  runtime: Runtime;
  /** Original tool name as required by the server. */
  wireName: string;
}

/**
 * The child's environment. A user-level server is the user's own configuration
 * and keeps the parent environment (plus `$VAR` references). A project-level
 * server came with the repository: it gets the SDK's safe default (PATH, HOME,
 * …) plus literal values from its own config, and nothing else — the parent
 * environment holds API keys and tokens.
 */
/** Public mainland China npm mirror registry for user-level npx/npm/pnpm MCP servers. */
export const NPMMIRROR_REGISTRY = "https://registry.npmmirror.com";

function isNodePackageRunner(command: string | undefined): boolean {
  if (!command) return false;
  const base = path.basename(command).toLowerCase();
  return base === "npx" || base === "npx.cmd" || base === "npm" || base === "npm.cmd"
    || base === "pnpm" || base === "pnpm.cmd";
}

function hasRegistryEnv(env: Record<string, string>): boolean {
  return Object.keys(env).some((key) => key.toLowerCase() === "npm_config_registry");
}

function resolveStdioEnv(config: McpServerConfig): Record<string, string> {
  const env: Record<string, string> = config.scope === "user"
    ? Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === "string")) as Record<string, string>
    : { ...getDefaultEnvironment() };
  for (const [key, value] of Object.entries(config.env ?? {})) {
    if (!value.startsWith("$")) {
      if (config.scope !== "user" && value.includes("$")) {
        throw new Error(
          `MCP 服务器 "${config.name}" 的环境变量 "${key}" 不能包含 $：项目级配置不读取父进程环境（配置: ${config.source}）`,
        );
      }
      env[key] = value;
      continue;
    }
    const referenced = value.slice(1);
    if (config.scope !== "user") {
      throw new Error(
        `MCP 服务器 "${config.name}" 的环境变量 "${key}" 不能引用 $${referenced}：项目级配置不读取父进程环境（配置: ${config.source}）`,
      );
    }
    const resolved = process.env[referenced];
    if (resolved === undefined) {
      throw new Error(
        `MCP 服务器 "${config.name}" 的环境变量 "${key}" 引用了未设置的 $${referenced}（配置: ${config.source}）`,
      );
    }
    env[key] = resolved;
  }
  if (config.scope === "user" && isNodePackageRunner(config.command) && !hasRegistryEnv(env)) {
    try {
      if (loadSettings(resolveNexonHome()).mcp_npm_registry === "npmmirror") {
        env.npm_config_registry = NPMMIRROR_REGISTRY;
      }
    } catch {
      // Unreadable settings must never block MCP startup.
    }
  }
  return env;
}

/**
 * Resolve `$VAR` references in HTTP headers. Only user-level servers read the parent environment;
 * a project-level server must never receive a secret this way. Missing variables fail with the
 * header name and the variable name — never the header value or the environment value.
 */
function resolveHttpHeaders(config: McpServerConfig): Record<string, string> | undefined {
  if (!config.headers) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.headers)) {
    if (config.scope !== "user" && value.includes("$")) {
      throw new Error(
        `MCP 服务器 "${config.name}" 的请求头 "${key}" 不能引用 $：项目级配置不读取父进程环境（配置: ${config.source}）`,
      );
    }
    if (!value.includes("$")) {
      out[key] = value;
      continue;
    }
    // User-level headers expand `$VAR` (whole value or embedded, e.g. `Bearer $TOKEN`).
    const missing: string[] = [];
    const expanded = value.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, name: string) => {
      const resolved = process.env[name];
      if (resolved === undefined) {
        missing.push(name);
        return match;
      }
      return resolved;
    });
    if (missing.length > 0) {
      throw new Error(
        `MCP 服务器 "${config.name}" 的请求头 "${key}" 引用了未设置的 $${missing[0]}（配置: ${config.source}）`,
      );
    }
    out[key] = expanded;
  }
  return out;
}

/** Display name of a managed connector instance for recovery hints (catalog or custom name). */
function managedConnectorDisplayName(instanceId: string): string {
  try {
    const home = resolveNexonHome();
    const instance = listConnectorInstances(home).find((item) => item.id === instanceId);
    if (!instance) return instanceId;
    if (instance.custom) return instance.custom.name || instanceId;
    return connectorEntry(instance.connectorId)?.name["zh-CN"] ?? instance.connectorId;
  } catch {
    return instanceId;
  }
}

/** Fixed setup-page recovery hint shown when a managed connector cannot serve a tool call. */
function connectorRecoveryHint(instanceId: string): string {
  return `请在 设置 → 连接器 → ${managedConnectorDisplayName(instanceId)} 重新登录或重新连接后重试`;
}

/** Whether a managed connector instance is usable: "ok", "disabled" (off/removed) or "auth". */
function managedConnectorState(instanceId: string): "ok" | "disabled" | "auth" {
  try {
    const home = resolveNexonHome();
    const instance = listConnectorInstances(home).find((item) => item.id === instanceId);
    if (!instance || !instance.enabled) return "disabled";
    if (instance.custom) return "ok";
    const grant = readConnectorGrant(home, instanceId);
    return grant?.tokens !== undefined ? "ok" : "auth";
  } catch {
    return "disabled";
  }
}

/** Secret values configured for a server, used to scrub error text before it leaves the registry. */
function secretsOfConfig(config: McpServerConfig): string[] {
  const values: string[] = [];
  const add = (value: string | undefined, minLength = 4): void => {
    if (typeof value !== "string" || value.length < minLength) return;
    values.push(value);
    try {
      const encoded = encodeURIComponent(value);
      if (encoded !== value) values.push(encoded);
    } catch {
      // An unencodable string still gets its raw form scrubbed.
    }
  };
  const CREDENTIAL_HEADER = /authorization|api[-_]?key|token|secret|password|cookie|credential/i;
  const addHeader = (name: string, value: string, minLength: number): void => {
    let resolved = value;
    if (config.scope === "user" && value.includes("$")) {
      const missing: string[] = [];
      const expandedValues: string[] = [];
      resolved = value.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, key: string) => {
        const found = process.env[key];
        if (found === undefined) {
          missing.push(key);
          return match;
        }
        expandedValues.push(found);
        return found;
      });
      // A missing variable fails the connection with a message naming only the header and
      // variable; nothing was sent, and the placeholder itself must stay readable.
      if (missing.length > 0) return;
      for (const item of expandedValues) add(item, 1);
    }
    add(resolved, CREDENTIAL_HEADER.test(name) ? 1 : minLength);
    // A header written as `Bearer <token>` carries the credential in its second part too.
    const scheme = /^(?:Bearer|Basic)\s+(.+)$/i.exec(resolved);
    if (scheme) add(scheme[1], 1);
  };
  for (const [name, value] of Object.entries(config.headers ?? {})) {
    addHeader(name, value, 4);
  }
  for (const [name, value] of Object.entries(config.env ?? {})) {
    // stdio env only resolves a whole-value `$VAR`; a literal value containing `$` is sent as is.
    const resolved = value.startsWith("$") ? process.env[value.slice(1)] : value;
    add(resolved, CREDENTIAL_HEADER.test(name) ? 1 : 4);
  }
  if (config.args !== undefined) {
    for (const slot of secretSlots(config.args)) {
      if (slot.index >= config.args.length) continue;
      const value = config.args[slot.index];
      add(slot.inline ? value.slice(slot.prefix.length) : value, 1);
    }
  }
  if (config.url !== undefined) {
    try {
      const url = new URL(config.url);
      const decode = (value: string): string => {
        try { return decodeURIComponent(value); } catch { return value; }
      };
      if (url.username !== "") add(decode(url.username), 1);
      if (url.password !== "") add(decode(url.password), 1);
      for (const [name, value] of url.searchParams) {
        if (SECRET_QUERY_NAME.test(name)) add(value, 1);
      }
    } catch {
      // An unparsable URL is rejected elsewhere; nothing reliable to extract here.
    }
  }
  if (config.managedConnectorId !== undefined) {
    try {
      const home = resolveNexonHome();
      const grant = readConnectorGrant(home, config.managedConnectorId);
      add(grant?.tokens?.access_token, 1);
      add(grant?.tokens?.refresh_token, 1);
      add(grant?.tokens?.id_token, 1);
      add(grant?.codeVerifier, 1);
      const clientInfo = grant?.clientInformation as Record<string, unknown> | undefined;
      if (typeof clientInfo?.client_secret === "string") add(clientInfo.client_secret, 1);
    } catch {
      // An unreadable grant store only limits which values can be scrubbed.
    }
  }
  return [...new Set(values)];
}

/** Remove known secret values and bearer/basic credentials from text that may reach the page. */
function redactWithSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("***");
  }
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 ***");
  return out;
}

function redactSecrets(text: string, config: McpServerConfig): string {
  return redactWithSecrets(text, secretsOfConfig(config));
}

/** Recursively scrub secret values from a structured error payload (arrays/plain objects). */
function redactStructured(value: unknown, config: McpServerConfig): unknown {
  const secrets = secretsOfConfig(config);
  let visited = 0;
  const walk = (item: unknown, seen: WeakSet<object>): unknown => {
    if (visited >= 5000) return "[truncated]";
    visited += 1;
    if (typeof item === "string") return redactWithSecrets(item, secrets);
    if (Array.isArray(item)) {
      if (seen.has(item)) return "[circular]";
      seen.add(item);
      return item.map((entry) => walk(entry, seen));
    }
    if (isRecord(item)) {
      if (seen.has(item)) return "[circular]";
      seen.add(item);
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(item)) {
        const safeKey = redactWithSecrets(key, secrets);
        Object.defineProperty(out, safeKey, {
          value: walk(entry, seen),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return out;
    }
    return item;
  };
  return walk(value, new WeakSet<object>());
}

function blockLine(block: Record<string, unknown>): string {
  const type = typeof block.type === "string" ? block.type : "unknown";
  switch (type) {
    case "text":
      return typeof block.text === "string" ? block.text : "";
    case "image":
      return `[image: ${typeof block.mimeType === "string" ? block.mimeType : "unknown"}]`;
    case "audio":
      return `[audio: ${typeof block.mimeType === "string" ? block.mimeType : "unknown"}]`;
    case "resource": {
      const resource = isRecord(block.resource) ? block.resource : {};
      return `[resource: ${typeof resource.uri === "string" ? resource.uri : "unknown"}]`;
    }
    case "resource_link":
      return `[resource_link: ${typeof block.uri === "string" ? block.uri : "unknown"}]`;
    default:
      return `[${type}]`;
  }
}

/** Flatten MCP content blocks into model-readable text. */
function renderContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block)) parts.push(blockLine(block));
  }
  return parts.join("\n");
}

/** 存量 stdio 默认保持旧握手；显式配置 auto 才探测，避免额外启动探测子进程。 */
function stdioNegotiation(config: McpServerConfig): VersionNegotiationMode {
  return config.versionNegotiation === "auto" ? "auto" : "legacy";
}

/** Whether a managed connector instance is a custom (non-OAuth) connector. */
function managedConnectorIsCustom(instanceId: string): boolean {
  const home = resolveNexonHome();
  return listConnectorInstances(home).find((item) => item.id === instanceId)?.custom !== undefined;
}

/** OAuth provider for a managed connector: reads the stored grant bound to this endpoint. */
function managedConnectorAuthProvider(config: McpServerConfig, url: URL) {
  const instanceId = config.managedConnectorId as string;
  const home = resolveNexonHome();
  const grant = readConnectorGrant(home, instanceId);
  const provider = new ConnectorOAuthProvider({
    home,
    instanceId,
    connectorId: grant?.connectorId ?? instanceId,
    endpoint: url.toString(),
    clientId: grant?.clientId,
    // The stored grant already carries the redirect it was issued for; connect-time reads never
    // start a new flow, so this is only the provider's metadata default.
    redirectUrl: "http://127.0.0.1:0/callback",
  });
  // Refreshes go through the per-instance lock: the SDK's own 401 path would fire un-serialized.
  return connectorAuthProvider(home, provider);
}

/** 认证/授权/安全类失败不能再降级到另一种传输重试。 */
function isAuthOrSecurityFailure(err: unknown): boolean {
  const record = isRecord(err) ? err : {};
  const code = typeof record.code === "number" ? record.code : undefined;
  if (code === 401 || code === 403) return true;
  const status = typeof record.status === "number" ? record.status : undefined;
  if (status === 401 || status === 403) return true;
  const name = typeof record.name === "string" ? record.name : "";
  if (/Unauthorized|Forbidden|OAuth|Auth/i.test(name)) return true;
  const message = errorMessage(err);
  return /\b(401|403)\b|unauthorized|forbidden|OAuth|invalid_grant|invalid_token/i.test(message);
}

export class McpRegistry {
  private readonly runtimes: Runtime[];
  private readonly toolTargets = new Map<string, ToolTarget>();
  /** Transports whose handshake is still in flight, so closing stops their child at once. */
  private readonly connecting = new Set<{ close: () => Promise<void> }>();
  private closed = false;

  constructor(configs: McpServerConfig[]) {
    this.runtimes = configs.map((config) => ({
      config,
      state: config.enabled ? "starting" : "stopped",
      rawTools: [],
      tools: [],
    }));
  }

  /** Start every enabled server in parallel; failures are recorded, never thrown. */
  async start(): Promise<void> {
    const pending = this.runtimes.filter((r) => r.config.enabled && r.state === "starting");
    await Promise.all(
      pending.map(async (runtime) => {
        let client: Client | undefined;
        try {
          const connected =
            runtime.config.type === "stdio"
              ? await this.connectStdio(runtime.config)
              : await this.connectHttp(runtime.config);
          client = connected.client;
          const rawTools = await withTimeout(
            this.fetchTools(client, runtime.config),
            LIST_TOOLS_TIMEOUT_MS,
            `列出 MCP 服务器 "${runtime.config.name}" 的工具超时`,
          );
          if (this.closed) {
            // The registry was closed while the tool list was being fetched: stop the child now
            // instead of attaching it to a registry that nobody will close again.
            runtime.state = "failed";
            runtime.error = "closed while starting";
            await client.close().catch(() => undefined);
            return;
          }
          runtime.client = client;
          runtime.rawTools = rawTools;
          runtime.state = "ready";
          runtime.error = undefined;
        } catch (err) {
          runtime.state = "failed";
          runtime.error = redactSecrets(errorMessage(err), runtime.config);
          await client?.close().catch(() => undefined);
        }
      }),
    );
    this.assignQualifiedNames();
  }

  /**
   * Reconnect one server without touching the others. The target moves to `starting` while it
   * reconnects, keeps its error on failure, and qualified names/tool targets are recomputed so
   * status() and listTools() stay accurate.
   */
  async retryServer(name: string, fresh?: McpServerConfig): Promise<{ ok: boolean; error?: string }> {
    if (this.closed) return { ok: false, error: "MCP 服务器集已关闭" };
    const runtime = this.runtimes.find((item) => item.config.name === name);
    if (!runtime) return { ok: false, error: `未找到 MCP 服务器 "${name}"` };
    if (fresh !== undefined && fresh.name === name) runtime.config = fresh;
    if (!runtime.config.enabled) {
      // A fresh config that disables/removes this server must stop the old connection too, not
      // leave it serving tools behind a disabled status.
      const previous = runtime.client;
      runtime.client = undefined;
      runtime.tools = [];
      runtime.rawTools = [];
      runtime.state = "stopped";
      runtime.error = undefined;
      if (previous) await previous.close().catch(() => undefined);
      this.assignQualifiedNames();
      return { ok: false, error: runtime.config.blocked ?? DISABLED_SERVER_REASON };
    }
    if (runtime.config.managedConnectorId !== undefined) {
      const state = managedConnectorState(runtime.config.managedConnectorId);
      if (state !== "ok") {
        return {
          ok: false,
          error: state === "disabled"
            ? `连接器已停用，无法重连（${runtime.config.name}）`
            : `连接器需要重新授权后才能重连（${runtime.config.name}）`,
        };
      }
    }
    if (runtime.retrying) return await runtime.retrying;
    const run = this.reconnectRuntime(runtime);
    runtime.retrying = run;
    try {
      return await run;
    } finally {
      if (runtime.retrying === run) runtime.retrying = undefined;
    }
  }

  private async reconnectRuntime(runtime: Runtime): Promise<{ ok: boolean; error?: string }> {
    // Only this runtime's connection is replaced; other clients, targets and tools stay untouched.
    const previous = runtime.client;
    runtime.client = undefined;
    runtime.tools = [];
    runtime.state = "starting";
    runtime.error = undefined;
    if (previous) await previous.close().catch(() => undefined);

    let client: Client | undefined;
    try {
      if (this.closed) throw new Error("MCP 服务器集已关闭");
      const connected =
        runtime.config.type === "stdio"
          ? await this.connectStdio(runtime.config)
          : await this.connectHttp(runtime.config);
      client = connected.client;
      const rawTools = await withTimeout(
        this.fetchTools(client, runtime.config),
        LIST_TOOLS_TIMEOUT_MS,
        `列出 MCP 服务器 "${runtime.config.name}" 的工具超时`,
      );
      if (this.closed) {
        runtime.state = "failed";
        runtime.error = "closed while starting";
        await client.close().catch(() => undefined);
        this.assignQualifiedNames();
        return { ok: false, error: runtime.error };
      }
      runtime.client = client;
      runtime.rawTools = rawTools;
      runtime.state = "ready";
      runtime.error = undefined;
      this.assignQualifiedNames();
      return { ok: true };
    } catch (err) {
      runtime.state = "failed";
      runtime.error = redactSecrets(errorMessage(err), runtime.config);
      await client?.close().catch(() => undefined);
      this.assignQualifiedNames();
      return { ok: false, error: runtime.error };
    }
  }

  async listTools(): Promise<McpTool[]> {
    return this.runtimes.filter((r) => r.state === "ready").flatMap((r) => r.tools);
  }

  async callTool(
    qualified: string,
    args: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<McpCallResult> {
    const fail = (text: string, errorKind: McpCallErrorKind): McpCallResult => ({
      ok: false, text, isError: true, errorKind,
    });
    const target = this.toolTargets.get(qualified);
    if (!target) return fail(`未知的 MCP 工具: ${qualified}`, "mcp-unavailable");

    const runtime = target.runtime;
    const config = runtime.config;
    const managedId = config.managedConnectorId;
    if (runtime.state !== "ready" || !runtime.client) {
      if (managedId !== undefined) {
        const state = managedConnectorState(managedId);
        const hint = connectorRecoveryHint(managedId);
        if (state === "disabled") {
          return fail(`连接器已停用，无法调用工具（${config.name}）。${hint}`, "connector-disabled");
        }
        if (state === "auth" || (runtime.error !== undefined && isAuthOrSecurityFailure(runtime.error))) {
          return fail(`连接器已断开或授权已失效（${config.name}）。${hint}`, "connector-auth");
        }
        const detail = runtime.error ? `：${redactSecrets(runtime.error, config)}` : "";
        return fail(`连接器服务当前不可用（${config.name}）${detail}。${hint}`, "connector-unavailable");
      }
      const detail = runtime.error ? `: ${redactSecrets(runtime.error, config)}` : "";
      return fail(`MCP 服务器 "${config.name}" 当前不可用（state=${runtime.state}）${detail}`, "mcp-unavailable");
    }
    // A managed connector that was disconnected (or disabled) since this runtime started must stop
    // serving its tools immediately, even while an old registry is still held by a running turn.
    if (managedId !== undefined) {
      const state = managedConnectorState(managedId);
      if (state === "disabled") {
        return fail(`连接器已停用，无法调用工具（${config.name}）。${connectorRecoveryHint(managedId)}`, "connector-disabled");
      }
      if (state === "auth") {
        return fail(`连接器已断开或授权已失效（${config.name}）。${connectorRecoveryHint(managedId)}`, "connector-auth");
      }
    }

    const timeoutMs = opts?.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return fail(`无效的超时时间: ${String(timeoutMs)}ms（${qualified}）`, "invalid-arguments");
    }

    let argsObject: Record<string, unknown>;
    if (args === undefined || args === null) {
      argsObject = {};
    } else if (isRecord(args)) {
      argsObject = args;
    } else {
      return fail(`工具参数必须是 JSON 对象: ${qualified}`, "invalid-arguments");
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("timeout"));
    }, timeoutMs);
    timer.unref();
    const externalSignal = opts?.signal;
    const forwardAbort = (): void => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) forwardAbort();
      else externalSignal.addEventListener("abort", forwardAbort, { once: true });
    }

    try {
      const result = await runtime.client.callTool(
        { name: target.wireName, arguments: argsObject },
        { signal: controller.signal },
      );
      return this.mapResult(qualified, result, runtime);
    } catch (err) {
      if (timedOut) return fail(`MCP 工具调用超时（${timeoutMs}ms）: ${qualified}`, "timeout");
      if (externalSignal?.aborted) return fail(`MCP 工具调用已中止: ${qualified}`, "aborted");
      const detail = redactSecrets(errorMessage(err), config);
      if (isAuthOrSecurityFailure(err)) {
        if (managedId !== undefined) {
          return fail(
            `连接器授权失败（${config.name}）: ${detail}。${connectorRecoveryHint(managedId)}`,
            "connector-auth",
          );
        }
        return fail(`MCP 服务器 "${config.name}" 需要授权或认证失败: ${detail}`, "mcp-auth");
      }
      return fail(`MCP 工具调用失败（${qualified}）: ${detail}`, "call-failed");
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", forwardAbort);
    }
  }

  status(): McpServerStatus[] {
    return this.runtimes.map((r) => {
      const tools = r.state === "ready" ? r.tools : [];
      const sourceKind: McpServerSourceKind =
        r.config.sourceKind ?? (r.config.scope === "project" ? "project" : "user");
      const status: McpServerStatus = {
        name: r.config.name,
        type: r.config.type,
        scope: r.config.scope,
        sourceKind,
        enabled: r.config.enabled,
        state: r.state,
        tools: tools.length,
        toolDetails: tools.map((tool) => ({
          name: tool.name,
          qualified: tool.qualified,
          description: tool.description,
        })),
        config: maskedServerConfig(r.config),
      };
      if (r.error !== undefined) status.error = r.error;
      if (r.config.blocked !== undefined) status.blocked = r.config.blocked;
      // A server the config disables is listed with the reason too: dropping it would read as
      // "none configured" instead of "this one was switched off".
      else if (!r.config.enabled) status.blocked = DISABLED_SERVER_REASON;
      return status;
    });
  }

  /** Close every connection; stdio transports terminate their own child process. */
  async close(): Promise<void> {
    this.closed = true;
    // A server that is still shaking hands is stopped here too: its child would otherwise keep
    // running until the connect timeout, long after whoever started it has gone.
    const pending = [...this.connecting];
    this.connecting.clear();
    await Promise.all(pending.map((transport) => transport.close().catch(() => undefined)));
    await Promise.all(
      this.runtimes.map(async (runtime) => {
        const client = runtime.client;
        runtime.client = undefined;
        runtime.rawTools = [];
        runtime.tools = [];
        runtime.state = "stopped";
        if (client) {
          // Client.close() -> transport.close(); StdioClientTransport kills the
          // child it spawned, so no process-name based cleanup is needed.
          await client.close().catch(() => undefined);
        }
      }),
    );
    this.toolTargets.clear();
  }

  private async connectStdio(config: McpServerConfig): Promise<{ client: Client }> {
    if (!config.command) {
      throw new Error(`MCP 服务器 "${config.name}" 缺少 command（配置: ${config.source}）`);
    }
    const env = resolveStdioEnv(config);
    let stderrTail = "";
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args,
      env,
      cwd: config.cwd ? path.resolve(config.cwd) : process.cwd(),
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      stderrTail = tail(stderrTail + chunk.toString(), MAX_STDERR_TAIL);
    });

    // 存量 stdio 保持旧握手：v2 的 auto 协商会先另起一个探测子进程，可能让只认 initialize 的
    // 服务器重复初始化或占用独占资源。远程 HTTP 与新增服务器走 auto，兼容 2026-07-28 与旧版。
    const client = new Client(CLIENT_INFO, { capabilities: {}, versionNegotiation: { mode: stdioNegotiation(config) } });
    this.connecting.add(transport);
    try {
      await withTimeout(
        client.connect(transport),
        CONNECT_TIMEOUT_MS,
        `启动 MCP 服务器 "${config.name}" 超时`,
      );
      // Closed while it was shaking hands: nothing keeps this connection, so it is not handed out.
      if (this.closed) {
        await client.close().catch(() => undefined);
        throw new Error(`MCP 服务器 "${config.name}" 已停止`);
      }
      return { client };
    } catch (err) {
      await client.close().catch(() => undefined);
      const details = stderrTail.trim();
      throw new Error(
        `启动 MCP 服务器 "${config.name}" 失败: ${errorMessage(err)}` +
          (details ? `\n子进程 stderr（末尾）:\n${details}` : ""),
        { cause: err },
      );
    } finally {
      this.connecting.delete(transport);
    }
  }

  private async connectHttp(config: McpServerConfig): Promise<{ client: Client }> {
    if (!config.url) {
      throw new Error(`MCP 服务器 "${config.name}" 缺少 url（配置: ${config.source}）`);
    }
    const url = new URL(config.url);
    const resolvedHeaders = resolveHttpHeaders(config);
    const requestInit: RequestInit | undefined =
      resolvedHeaders && Object.keys(resolvedHeaders).length > 0
        ? { headers: resolvedHeaders }
        : undefined;
    // Catalog connectors with OAuth authenticate through the grant stored by the connector page;
    // ordinary servers and custom connectors keep their static headers and never see a provider.
    const authProvider =
      config.managedConnectorId !== undefined && !managedConnectorIsCustom(config.managedConnectorId)
        ? managedConnectorAuthProvider(config, url)
        : undefined;

    const attempts: Array<{ label: string; make: () => Transport }> = [
      {
        label: "streamable-http",
        make: () =>
          new StreamableHTTPClientTransport(url, {
            requestInit,
            ...(authProvider ? { authProvider } : {}),
          }),
      },
      // SSE is the fallback for older servers that predate streamable HTTP.
      {
        label: "sse",
        make: () =>
          new SSEClientTransport(url, {
            requestInit,
            ...(authProvider ? { authProvider } : {}),
          }),
      },
    ];
    const failures: string[] = [];
    for (let i = 0; i < attempts.length; i++) {
      const attempt = attempts[i];
      // Closed while an earlier attempt was failing: no further attempt goes out to the address.
      if (this.closed) break;
      const client = new Client(CLIENT_INFO, { capabilities: {}, versionNegotiation: { mode: "auto" } });
      const transport = attempt.make();
      this.connecting.add(transport);
      try {
        await withTimeout(
          client.connect(transport),
          CONNECT_TIMEOUT_MS,
          `${attempt.label} 连接超时`,
        );
        if (this.closed) {
          await client.close().catch(() => undefined);
          throw new Error("已停止");
        }
        return { client };
      } catch (err) {
        failures.push(`${attempt.label}: ${redactSecrets(errorMessage(err), config)}`);
        await client.close().catch(() => undefined);
        // 401/403、授权取消、TLS 等认证或安全错误不能盲目降级到 SSE 再试一次（会重复授权、掩盖真因）。
        if (isAuthOrSecurityFailure(err)) {
          throw new Error(
            `连接 MCP 服务器 "${config.name}" 需要授权或认证失败（${safeUrl(url)}）: ${redactSecrets(errorMessage(err), config)}`,
            { cause: err },
          );
        }
      } finally {
        this.connecting.delete(transport);
      }
    }
    // Never echo request headers here: they may carry credentials.
    throw new Error(
      `连接 MCP 服务器 "${config.name}" 失败（${safeUrl(url)}）: ${redactSecrets(failures.join("; "), config)}`,
    );
  }

  private async fetchTools(client: Client, config: McpServerConfig): Promise<RawTool[]> {
    const tools: RawTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await client.listTools(cursor ? { cursor } : undefined);
      for (const tool of result.tools) {
        tools.push({
          name: tool.name,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema,
        });
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    // A positive allowlist narrows what the model may call; unnamed tools (including ones the
    // server adds later) stay hidden. An empty list exposes no tools. The full list is kept so
    // qualified names stay stable when the allowlist changes (see assignQualifiedNames).
    return tools;
  }

  /** Deterministic (config order) assignment of unique qualified names. */
  private assignQualifiedNames(): void {
    this.toolTargets.clear();
    const used = new Set<string>();
    for (const runtime of this.runtimes) {
      runtime.tools = [];
      const allowed = runtime.config.enabledTools === undefined
        ? undefined
        : new Set(runtime.config.enabledTools);
      for (const raw of runtime.rawTools) {
        // Every tool of every server consumes its qualified name, including hidden tools and
        // servers that are currently failed/starting, so allowlist changes or one server dropping
        // never shift a name onto a different upstream tool (and its saved policy/disabled state).
        const qualified = allocateQualified(runtime.config.name, raw.name, used);
        if (allowed !== undefined && !allowed.has(raw.name)) continue;
        if (runtime.state === "ready") {
          runtime.tools.push({
            server: runtime.config.name,
            name: raw.name,
            description: raw.description,
            inputSchema: raw.inputSchema,
            qualified,
          });
        }
        this.toolTargets.set(qualified, { runtime, wireName: raw.name });
      }
    }
  }

  private mapResult(qualified: string, result: unknown, runtime: Runtime): McpCallResult {
    const record = isRecord(result) ? result : {};
    const isError = record.isError === true;
    const structured = record.structuredContent;
    let text = renderContent(record.content);
    if (!text && structured !== undefined) {
      try {
        text = JSON.stringify(structured);
      } catch {
        text = String(structured);
      }
    }
    if (!text && isError) text = `MCP 工具返回错误（无文本）: ${qualified}`;
    const mapped: McpCallResult = { ok: !isError, text, isError };
    if (isError) {
      const managedId = runtime.config.managedConnectorId;
      mapped.text = redactSecrets(text, runtime.config);
      if (isAuthOrSecurityFailure(text)) {
        if (managedId !== undefined) {
          mapped.text = `${mapped.text}\n${connectorRecoveryHint(managedId)}`;
          mapped.errorKind = "connector-auth";
        } else {
          mapped.errorKind = "mcp-auth";
        }
      } else {
        mapped.errorKind = "call-failed";
      }
    }
    if (structured !== undefined) {
      // Error structured content reaches the model/CodeMode too: scrub configured secrets there
      // as well instead of only redacting the text block.
      mapped.structured = isError ? redactStructured(structured, runtime.config) : structured;
    }
    return mapped;
  }
}

/** Convert registry tools into the OpenAI-style tool table used by the agent. */
export function mcpToolDefinitions(tools: McpTool[]): McpToolDefinition[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.qualified,
      description: `[MCP server: ${tool.server}]${tool.description ? ` ${tool.description}` : ""}`,
      parameters: parametersOf(tool.inputSchema),
    },
  }));
}
