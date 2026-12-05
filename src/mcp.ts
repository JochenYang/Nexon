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
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

/** Where a server entry came from; project entries are a trust boundary. */
export type McpScope = "user" | "project";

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
  /** Set when this entry must not start; the reason is shown in the status. */
  blocked?: string;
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

export interface McpCallResult {
  ok: boolean;
  text: string;
  isError: boolean;
  structured?: unknown;
}

export interface McpServerStatus {
  name: string;
  type: "stdio" | "http";
  scope: McpScope;
  state: "starting" | "ready" | "failed" | "stopped";
  error?: string;
  /** Why this server is not running although it is configured. */
  blocked?: string;
  tools: number;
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

/** URL without userinfo, safe to embed in error messages. */
function safeUrl(url: URL): string {
  const copy = new URL(url.toString());
  copy.username = "";
  copy.password = "";
  return copy.toString();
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
  const envHome = process.env.NEXON_HOME;
  if (envHome) return path.resolve(envHome);
  return path.join(os.homedir(), ".nexon");
}

function readConfigFile(file: string): Record<string, unknown> | null {
  let raw: string;
  try {
    // A project file is repository-controlled: cap it before reading it in, and
    // refuse anything that is not a regular file (a symlink to /dev/zero would
    // otherwise be read forever).
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error(`MCP 配置不是普通文件 ${file}`);
    if (stat.size > MAX_CONFIG_BYTES) {
      throw new Error(`MCP 配置过大 ${file}: ${stat.size} 字节（上限 ${MAX_CONFIG_BYTES}）`);
    }
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new Error(`读取 MCP 配置失败 ${file}: ${errorMessage(err)}`, { cause: err });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`MCP 配置不是合法的 JSON ${file}: ${errorMessage(err)}`, { cause: err });
  }
  if (!isRecord(parsed)) {
    throw new Error(`${file}: MCP 配置顶层必须是对象，例如 { "mcpServers": { ... } }`);
  }
  return parsed;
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
/** A config file bigger than this is a mistake or an attack, never a server list. */
const MAX_CONFIG_BYTES = 1 * 1024 * 1024;

function parseServerConfig(file: string, name: string, raw: unknown, scope: McpScope): McpServerConfig {
  if (!isRecord(raw)) {
    throw new Error(`${file}: mcpServers.${name} 必须是对象`);
  }
  if (raw.type !== undefined && raw.type !== "stdio" && raw.type !== "http") {
    throw new Error(`${file}: mcpServers.${name}.type 必须是 "stdio" 或 "http"`);
  }
  const explicitType = raw.type as "stdio" | "http" | undefined;
  const url = requireString(file, name, "url", raw.url, false);
  const type = explicitType ?? (url !== undefined ? "http" : "stdio");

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
  if (scope === "project" && Object.values(env ?? {}).some((value) => value.startsWith("$"))) {
    // `$KEY` in a file that came with the repository would hand an API key to a
    // command that came with the repository too. Never expand it there.
    enabled = false;
    blocked = PROJECT_ENV_REASON;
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
    ...(blocked ? { blocked } : {}),
  };
}

/**
 * Read `~/.nexon/mcp.json` and `<cwd>/.nexon/mcp.json`.
 * Project-level entries override user-level ones with the same name; disabled
 * entries stay in the list (so callers can show them) but are never started.
 *
 * `trusted` gates the project file: until the folder is trusted its entries are
 * reported as blocked, and they can neither start nor replace a user-level
 * server. Callers pass the folder's trust state; omitting it means untrusted.
 */
export function readMcpConfig(opts?: { cwd?: string; home?: string; trusted?: boolean }): McpServerConfig[] {
  const home = configHome(opts);
  const cwd = path.resolve(opts?.cwd ?? process.cwd());
  const trusted = opts?.trusted === true;
  const files: Array<{ file: string; scope: McpScope }> = [
    { file: path.join(home, "mcp.json"), scope: "user" },
    { file: path.join(cwd, ".nexon", "mcp.json"), scope: "project" },
  ];
  const order: string[] = [];
  const byName = new Map<string, McpServerConfig>();

  for (const { file, scope } of files) {
    // An untrusted folder must not be able to break the user's own servers: a
    // project file that does not parse is skipped instead of failing the load.
    // Once the folder is trusted its config is validated strictly again.
    const strict = scope === "user" || trusted;
    let root: Record<string, unknown> | null;
    try {
      root = readConfigFile(file);
    } catch (err) {
      if (strict) throw err;
      continue;
    }
    if (!root) continue;
    const servers = root.mcpServers;
    if (servers === undefined) continue;
    if (!isRecord(servers)) {
      if (!strict) continue;
      throw new Error(`${file}: "mcpServers" 必须是对象`);
    }
    for (const [name, raw] of Object.entries(servers)) {
      let config: McpServerConfig;
      try {
        config = parseServerConfig(file, name, raw, scope);
      } catch (err) {
        if (strict) throw err;
        continue;
      }
      if (scope === "project" && !trusted) {
        // An untrusted folder must not start anything, and must not be able to
        // swap out or switch off a server the user configured themselves.
        if (byName.has(name)) continue;
        config.enabled = false;
        config.blocked = UNTRUSTED_REASON;
      }
      if (!byName.has(name)) order.push(name);
      byName.set(name, config);
    }
  }
  return order.map((name) => byName.get(name) as McpServerConfig);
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
function resolveStdioEnv(config: McpServerConfig): Record<string, string> {
  const env: Record<string, string> = config.scope === "user"
    ? Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === "string")) as Record<string, string>
    : { ...getDefaultEnvironment() };
  for (const [key, value] of Object.entries(config.env ?? {})) {
    if (!value.startsWith("$")) {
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
  return env;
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

export class McpRegistry {
  private readonly runtimes: Runtime[];
  private readonly toolTargets = new Map<string, ToolTarget>();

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
            this.fetchTools(client),
            LIST_TOOLS_TIMEOUT_MS,
            `列出 MCP 服务器 "${runtime.config.name}" 的工具超时`,
          );
          runtime.client = client;
          runtime.rawTools = rawTools;
          runtime.state = "ready";
        } catch (err) {
          runtime.state = "failed";
          runtime.error = errorMessage(err);
          await client?.close().catch(() => undefined);
        }
      }),
    );
    this.assignQualifiedNames();
  }

  async listTools(): Promise<McpTool[]> {
    return this.runtimes.filter((r) => r.state === "ready").flatMap((r) => r.tools);
  }

  async callTool(
    qualified: string,
    args: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<McpCallResult> {
    const fail = (text: string): McpCallResult => ({ ok: false, text, isError: true });
    const target = this.toolTargets.get(qualified);
    if (!target) return fail(`未知的 MCP 工具: ${qualified}`);

    const runtime = target.runtime;
    if (runtime.state !== "ready" || !runtime.client) {
      const detail = runtime.error ? `: ${runtime.error}` : "";
      return fail(`MCP 服务器 "${runtime.config.name}" 当前不可用（state=${runtime.state}）${detail}`);
    }

    const timeoutMs = opts?.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return fail(`无效的超时时间: ${String(timeoutMs)}ms（${qualified}）`);
    }

    let argsObject: Record<string, unknown>;
    if (args === undefined || args === null) {
      argsObject = {};
    } else if (isRecord(args)) {
      argsObject = args;
    } else {
      return fail(`工具参数必须是 JSON 对象: ${qualified}`);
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
        CallToolResultSchema,
        { signal: controller.signal },
      );
      return this.mapResult(qualified, result);
    } catch (err) {
      if (timedOut) return fail(`MCP 工具调用超时（${timeoutMs}ms）: ${qualified}`);
      if (externalSignal?.aborted) return fail(`MCP 工具调用已中止: ${qualified}`);
      return fail(`MCP 工具调用失败（${qualified}）: ${errorMessage(err)}`);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", forwardAbort);
    }
  }

  status(): McpServerStatus[] {
    return this.runtimes.map((r) => {
      const status: McpServerStatus = {
        name: r.config.name,
        type: r.config.type,
        scope: r.config.scope,
        state: r.state,
        tools: r.state === "ready" ? r.tools.length : 0,
      };
      if (r.error !== undefined) status.error = r.error;
      if (r.config.blocked !== undefined) status.blocked = r.config.blocked;
      return status;
    });
  }

  /** Close every connection; stdio transports terminate their own child process. */
  async close(): Promise<void> {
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

    const client = new Client(CLIENT_INFO, { capabilities: {} });
    try {
      await withTimeout(
        client.connect(transport),
        CONNECT_TIMEOUT_MS,
        `启动 MCP 服务器 "${config.name}" 超时`,
      );
      return { client };
    } catch (err) {
      await client.close().catch(() => undefined);
      const details = stderrTail.trim();
      throw new Error(
        `启动 MCP 服务器 "${config.name}" 失败: ${errorMessage(err)}` +
          (details ? `\n子进程 stderr（末尾）:\n${details}` : ""),
        { cause: err },
      );
    }
  }

  private async connectHttp(config: McpServerConfig): Promise<{ client: Client }> {
    if (!config.url) {
      throw new Error(`MCP 服务器 "${config.name}" 缺少 url（配置: ${config.source}）`);
    }
    const url = new URL(config.url);
    const requestInit: RequestInit | undefined =
      config.headers && Object.keys(config.headers).length > 0
        ? { headers: config.headers }
        : undefined;

    const attempts: Array<{ label: string; make: () => Transport }> = [
      { label: "streamable-http", make: () => new StreamableHTTPClientTransport(url, { requestInit }) },
      // SSE is the fallback for older servers that predate streamable HTTP.
      { label: "sse", make: () => new SSEClientTransport(url, { requestInit }) },
    ];
    const failures: string[] = [];
    for (const attempt of attempts) {
      const client = new Client(CLIENT_INFO, { capabilities: {} });
      try {
        await withTimeout(
          client.connect(attempt.make()),
          CONNECT_TIMEOUT_MS,
          `${attempt.label} 连接超时`,
        );
        return { client };
      } catch (err) {
        failures.push(`${attempt.label}: ${errorMessage(err)}`);
        await client.close().catch(() => undefined);
      }
    }
    // Never echo request headers here: they may carry credentials.
    throw new Error(
      `连接 MCP 服务器 "${config.name}" 失败（${safeUrl(url)}）: ${failures.join("; ")}`,
    );
  }

  private async fetchTools(client: Client): Promise<RawTool[]> {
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
    return tools;
  }

  /** Deterministic (config order) assignment of unique qualified names. */
  private assignQualifiedNames(): void {
    this.toolTargets.clear();
    const used = new Set<string>();
    for (const runtime of this.runtimes) {
      runtime.tools = [];
      if (runtime.state !== "ready") continue;
      for (const raw of runtime.rawTools) {
        const qualified = allocateQualified(runtime.config.name, raw.name, used);
        runtime.tools.push({
          server: runtime.config.name,
          name: raw.name,
          description: raw.description,
          inputSchema: raw.inputSchema,
          qualified,
        });
        this.toolTargets.set(qualified, { runtime, wireName: raw.name });
      }
    }
  }

  private mapResult(qualified: string, result: unknown): McpCallResult {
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
    if (structured !== undefined) mapped.structured = structured;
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
