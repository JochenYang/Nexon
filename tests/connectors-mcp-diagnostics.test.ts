import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import {
  McpRegistry,
  maskedServerConfig,
  parseServerConfig,
  readMcpConfig,
  readMcpConfigFile,
  serverConfigEntry,
  type McpServerConfig,
  type McpServerStatus,
} from "../src/mcp.js";
import {
  MAIL_PRESET_IDS,
  MAIL_PRESETS,
  isMailPresetId,
  validateMailAccountConfig,
} from "../src/mail/index.js";
import { connectorEntry } from "../src/connectors/catalog.js";
import {
  addCustomConnector,
  listConnectorRows,
  mailPresetOf,
  setConnectorEnabled,
  disconnectConnector,
} from "../src/connectors/service.js";
import {
  connectorCredentialRef,
  upsertConnectorInstance,
} from "../src/connectors/store.js";
import { writeConnectorGrant } from "../src/connectors/oauth.js";
import { putStoredSecret } from "../src/providers/store.js";
import { saveSettings } from "../src/session.js";
import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";

const FIXTURE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "mcp-stdio-server.mjs",
);

interface CleanupHost {
  after(fn: () => void | Promise<void>): void;
}

function makeTmp(t: CleanupHost, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  });
  return dir;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function stdioConfig(name: string, overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    name,
    type: "stdio",
    command: process.execPath,
    args: [FIXTURE],
    enabled: true,
    scope: "user",
    source: "test",
    ...overrides,
  };
}

function fakeRegistry(rows: Partial<McpServerStatus>[]): { status: () => McpServerStatus[] } {
  const full = rows.map((row) => ({
    name: "",
    type: "http" as const,
    scope: "user" as const,
    enabled: true,
    state: "starting" as const,
    tools: 0,
    config: {},
    ...row,
  }));
  return { status: () => full as McpServerStatus[] };
}

async function unusedPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("no port"));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.length > 0 ? JSON.parse(raw) : undefined;
}

interface HttpMcpFixture {
  url: string;
  port: number;
  state: { calls: number; auth: string[] };
  goUp: () => void;
  close: () => Promise<void>;
}

async function startHttpMcpServer(options: {
  port?: number;
  initiallyDown?: boolean;
  register?: (server: McpServer, state: { calls: number; auth: string[] }) => void;
} = {}): Promise<HttpMcpFixture> {
  const state = { calls: 0, auth: [] as string[] };
  let up = !options.initiallyDown;
  const server = new McpServer({ name: "nexon-test-http", version: "1.0.0" });
  server.registerTool(
    "echo",
    { description: "Echo.", inputSchema: { text: z.string() } },
    async ({ text }) => {
      state.calls += 1;
      return { content: [{ type: "text", text: `echo:${text}` }] };
    },
  );
  options.register?.(server, state);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await server.connect(transport);
  const httpServer = http.createServer((req, res) => {
    if (!up) {
      req.resume();
      res.statusCode = 503;
      res.setHeader("Connection", "close");
      res.end("fixture down");
      return;
    }
    if (typeof req.headers.authorization === "string") state.auth.push(req.headers.authorization);
    void (async () => {
      try {
        const parsed = req.method === "POST" ? await readBody(req) : undefined;
        await transport.handleRequest(req, res, parsed);
      } catch {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end("fixture error");
        } else {
          res.end();
        }
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("no HTTP fixture port");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    port: address.port,
    state,
    goUp: () => { up = true; },
    close: async () => {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

interface Env {
  running: RunningServer;
  home: string;
  cwd: string;
  call: (method: string, route: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
  close: () => void;
}

async function startEnv(home: string, cwd: string): Promise<Env> {
  const running = await startServer({ store: new SessionStore(home), cwd });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${url.origin}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
    };
  };
  return {
    running,
    home,
    cwd,
    call,
    close: () => {
      running.hub.close();
      running.http.close();
    },
  };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// ---------------------------------------------------------------------------
// T3: Gmail / Outlook presets, catalog hints and mapping
// ---------------------------------------------------------------------------

test("T3: Gmail and Outlook presets, catalog hints and mail mapping", () => {
  assert.deepEqual([...MAIL_PRESET_IDS], ["qq", "foxmail", "163", "gmail", "outlook"]);
  assert.equal(MAIL_PRESETS.gmail.imap.host, "imap.gmail.com");
  assert.equal(MAIL_PRESETS.gmail.imap.port, 993);
  assert.equal(MAIL_PRESETS.gmail.imap.secure, true);
  assert.equal(MAIL_PRESETS.gmail.smtp.host, "smtp.gmail.com");
  assert.equal(MAIL_PRESETS.gmail.smtp.port, 465);
  assert.equal(MAIL_PRESETS.gmail.smtp.secure, true);
  assert.equal(MAIL_PRESETS.gmail.needsImapId, false);
  assert.equal(MAIL_PRESETS.outlook.imap.host, "outlook.office365.com");
  assert.equal(MAIL_PRESETS.outlook.imap.port, 993);
  assert.equal(MAIL_PRESETS.outlook.imap.secure, true);
  assert.equal(MAIL_PRESETS.outlook.smtp.host, "smtp.office365.com");
  assert.equal(MAIL_PRESETS.outlook.smtp.port, 587);
  assert.equal(MAIL_PRESETS.outlook.smtp.secure, false);
  assert.equal(MAIL_PRESETS.outlook.needsImapId, false);
  assert.equal(isMailPresetId("gmail"), true);
  assert.equal(isMailPresetId("outlook"), true);
  assert.equal(isMailPresetId("nope"), false);
  for (const preset of ["gmail", "outlook"] as const) {
    const validated = validateMailAccountConfig({ preset, address: "user@example.com", secret: "app-password" });
    assert.equal(validated.ok, true);
    if (validated.ok) assert.equal(validated.value.preset, preset);
  }

  const gmail = connectorEntry("gmail");
  const outlook = connectorEntry("outlook");
  assert.ok(gmail && outlook, "both mail catalog entries exist");
  assert.equal(gmail.category, "mail");
  assert.equal(gmail.carrier, "mail");
  assert.equal(outlook.category, "mail");
  assert.equal(outlook.carrier, "mail");
  assert.match(gmail.hint?.["zh-CN"] ?? "", /两步验证/);
  assert.match(gmail.hint?.["zh-CN"] ?? "", /应用专用密码/);
  assert.match(gmail.hint?.["zh-CN"] ?? "", /IMAP/);
  assert.match(gmail.hint?.en ?? "", /2-Step Verification/i);
  assert.match(gmail.hint?.en ?? "", /app password/i);
  assert.match(outlook.hint?.["zh-CN"] ?? "", /应用密码|授权码/);
  assert.match(outlook.hint?.["zh-CN"] ?? "", /组织.*IMAP|IMAP/);
  assert.match(outlook.hint?.en ?? "", /app password|authorization code/i);

  assert.equal(mailPresetOf("gmail"), "gmail");
  assert.equal(mailPresetOf("outlook"), "outlook");
  assert.equal(mailPresetOf("qq-mail"), "qq");
  assert.equal(mailPresetOf("foxmail"), "foxmail");
  assert.equal(mailPresetOf("mail-163"), "163");
});

// ---------------------------------------------------------------------------
// T1/T7: connector diagnostic state machine and tool details
// ---------------------------------------------------------------------------

test("T1/T7: mcp-oauth connector diagnostics and tool details", (t) => {
  const home = makeTmp(t, "conn-diag");
  const notion = () => listConnectorRows(home).find((row) => row.connectorId === "notion");

  // Never connected: not configured, not a failure.
  const initial = notion();
  assert.equal(initial?.state, "needs-auth");
  assert.equal(initial?.configured, undefined);
  assert.equal(initial?.diagnostic, undefined);

  upsertConnectorInstance(home, { id: "notion", connectorId: "notion", enabled: true, createdAt: Date.now() });
  const configuredNoGrant = notion();
  assert.equal(configuredNoGrant?.configured, true);
  assert.equal(configuredNoGrant?.state, "needs-auth");
  assert.equal(configuredNoGrant?.diagnostic?.kind, "needs-auth");
  assert.equal(configuredNoGrant?.diagnostic?.action, "connect");

  writeConnectorGrant(home, {
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://mcp.notion.com/mcp",
    tokens: { access_token: "tok", token_type: "Bearer" },
  });

  // Grant exists but the registry is starting/missing/stopped: starting, never connected.
  for (const rows of [[], [{ name: "connector:notion", state: "starting" as const }], [{ name: "connector:notion", state: "stopped" as const }]]) {
    const row = listConnectorRows(home, fakeRegistry(rows) as never).find((item) => item.connectorId === "notion");
    assert.equal(row?.state, "starting");
    assert.equal(row?.diagnostic?.kind, "not-ready");
    assert.equal(row?.diagnostic?.action, "retry");
    assert.equal(row?.toolDetails, undefined);
  }

  // Ready + tool details + disabled flags from settings.
  saveSettings({ disabled_tools: ["mcp__connector_notion__search"] }, home);
  const ready = listConnectorRows(home, fakeRegistry([{
    name: "connector:notion",
    state: "ready",
    tools: 2,
    toolDetails: [
      { name: "search", qualified: "mcp__connector_notion__search", description: "Search." },
      { name: "create", qualified: "mcp__connector_notion__create", description: "Create." },
    ],
  }]) as never).find((item) => item.connectorId === "notion");
  assert.equal(ready?.state, "connected");
  assert.equal(ready?.tools, 2);
  assert.equal(ready?.diagnostic, undefined);
  assert.deepEqual(ready?.toolDetails, [
    { name: "search", qualified: "mcp__connector_notion__search", description: "Search.", disabled: true, policy: true },
    { name: "create", qualified: "mcp__connector_notion__create", description: "Create.", disabled: false, policy: true },
  ]);

  // Failed: auth -> needs-reauth, network -> error/retryable, other -> service/error.
  const authFailed = listConnectorRows(home, fakeRegistry([{
    name: "connector:notion",
    state: "failed",
    error: "invalid_grant: token refresh rejected",
  }]) as never).find((item) => item.connectorId === "notion");
  assert.equal(authFailed?.state, "needs-reauth");
  assert.equal(authFailed?.diagnostic?.kind, "reauth");
  assert.equal(authFailed?.diagnostic?.action, "reauth");
  assert.match(authFailed?.diagnostic?.message ?? "", /invalid_grant/);

  const networkFailed = listConnectorRows(home, fakeRegistry([{
    name: "connector:notion",
    state: "failed",
    error: "fetch failed: ECONNREFUSED 127.0.0.1",
  }]) as never).find((item) => item.connectorId === "notion");
  assert.equal(networkFailed?.state, "error");
  assert.equal(networkFailed?.diagnostic?.kind, "network");
  assert.equal(networkFailed?.diagnostic?.action, "retry");
  assert.equal(networkFailed?.diagnostic?.retryable, true);

  const serviceFailed = listConnectorRows(home, fakeRegistry([{
    name: "connector:notion",
    state: "failed",
    error: "server crashed unexpectedly",
  }]) as never).find((item) => item.connectorId === "notion");
  assert.equal(serviceFailed?.state, "error");
  assert.equal(serviceFailed?.diagnostic?.kind, "service");
  assert.equal(serviceFailed?.diagnostic?.action, "retry");

  // Disabled: no diagnostic.
  upsertConnectorInstance(home, { id: "notion", connectorId: "notion", enabled: false, createdAt: Date.now() });
  const disabled = listConnectorRows(home, fakeRegistry([{
    name: "connector:notion",
    state: "failed",
    error: "boom",
  }]) as never).find((item) => item.connectorId === "notion");
  assert.equal(disabled?.state, "disabled");
  assert.equal(disabled?.configured, true);
  assert.equal(disabled?.diagnostic, undefined);
});

test("T1/T7: custom, mail and cli connector diagnostics", (t) => {
  const home = makeTmp(t, "conn-diag-custom");
  const added = addCustomConnector(home, {
    name: "内部 MCP",
    transport: "http",
    url: "https://mcp.example.com/mcp",
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const id = added.instance.id;
  const serverName = `connector:${id}`;

  const customRow = () => listConnectorRows(home, fakeRegistry([{
    name: serverName,
    state: "ready",
    tools: 1,
    toolDetails: [{ name: "ping", qualified: `mcp__connector_${id.replace(/[^A-Za-z0-9_-]/g, "_")}__ping`, description: "Ping." }],
  }]) as never).find((item) => item.connectorId === id);
  assert.equal(customRow()?.configured, true);
  assert.equal(customRow()?.state, "connected");
  assert.equal(customRow()?.toolDetails?.[0]?.policy, true);
  assert.equal(customRow()?.toolDetails?.[0]?.disabled, false);

  // No registry status: custom is starting with a not-ready diagnostic, not silently healthy.
  const starting = listConnectorRows(home).find((item) => item.connectorId === id);
  assert.equal(starting?.state, "starting");
  assert.equal(starting?.diagnostic?.kind, "not-ready");
  assert.equal(starting?.diagnostic?.action, "retry");

  const failed = listConnectorRows(home, fakeRegistry([{
    name: serverName,
    state: "failed",
    error: "connect timeout",
  }]) as never).find((item) => item.connectorId === id);
  assert.equal(failed?.state, "error");
  assert.equal(failed?.diagnostic?.kind, "network");

  const disabled = setConnectorEnabled(home, id, false);
  assert.equal(disabled?.state, "disabled");
  assert.equal(disabled?.diagnostic, undefined);
  assert.equal(disabled?.configured, true);

  // Mail: never connected vs configured without secret vs connected.
  const mailHome = makeTmp(t, "conn-diag-mail");
  const gmailInitial = listConnectorRows(mailHome).find((row) => row.connectorId === "gmail");
  assert.equal(gmailInitial?.state, "needs-auth");
  assert.equal(gmailInitial?.configured, undefined);
  assert.equal(gmailInitial?.diagnostic, undefined);
  assert.ok(gmailInitial?.hint?.["zh-CN"]);

  upsertConnectorInstance(mailHome, {
    id: "gmail",
    connectorId: "gmail",
    enabled: true,
    config: { address: "user@gmail.com" },
    credentialRef: connectorCredentialRef("gmail"),
    createdAt: Date.now(),
  });
  const gmailMissing = listConnectorRows(mailHome).find((row) => row.connectorId === "gmail");
  assert.equal(gmailMissing?.configured, true);
  assert.equal(gmailMissing?.state, "needs-auth");
  assert.equal(gmailMissing?.diagnostic?.kind, "needs-auth");
  assert.equal(gmailMissing?.diagnostic?.action, "connect");

  putStoredSecret(mailHome, connectorCredentialRef("gmail"), "app-password");
  const gmailConnected = listConnectorRows(mailHome).find((row) => row.connectorId === "gmail");
  assert.equal(gmailConnected?.state, "connected");
  assert.equal(gmailConnected?.diagnostic, undefined);

  // CLI: persisted states map to diagnostics; unconfigured stays without one.
  const cliUnconfiguredHome = makeTmp(t, "conn-diag-cli0");
  const cliInitial = listConnectorRows(cliUnconfiguredHome).find((row) => row.connectorId === "feishu");
  assert.equal(cliInitial?.state, "needs-auth");
  assert.equal(cliInitial?.configured, undefined);
  assert.equal(cliInitial?.diagnostic, undefined);

  const cliHome = makeTmp(t, "conn-diag-cli");
  upsertConnectorInstance(cliHome, { id: "feishu", connectorId: "feishu", enabled: true, createdAt: Date.now() });
  fs.writeFileSync(
    path.join(cliHome, "connector-cli-state.json"),
    JSON.stringify({ version: 1, states: { feishu: { state: "dependency-missing", at: Date.now() } } }),
    "utf8",
  );
  const cliMissing = listConnectorRows(cliHome).find((row) => row.connectorId === "feishu");
  assert.equal(cliMissing?.state, "dependency-missing");
  assert.equal(cliMissing?.configured, true);
  assert.equal(cliMissing?.diagnostic?.kind, "dependency-missing");
  assert.equal(cliMissing?.diagnostic?.action, "check-dependency");

  const cliHome2 = makeTmp(t, "conn-diag-cli2");
  upsertConnectorInstance(cliHome2, { id: "feishu", connectorId: "feishu", enabled: true, createdAt: Date.now() });
  fs.writeFileSync(
    path.join(cliHome2, "connector-cli-state.json"),
    JSON.stringify({ version: 1, states: { feishu: { state: "needs-auth", at: Date.now() } } }),
    "utf8",
  );
  const cliAuth = listConnectorRows(cliHome2).find((row) => row.connectorId === "feishu");
  assert.equal(cliAuth?.state, "needs-auth");
  assert.equal(cliAuth?.diagnostic?.kind, "needs-auth");
  assert.equal(cliAuth?.diagnostic?.action, "connect");
});

// ---------------------------------------------------------------------------
// T4/T11: MCP config sources, error positions, symlink hardening, $VAR rules
// ---------------------------------------------------------------------------

test("T4: MCP config sourceKind, JSON location and field errors", (t) => {
  const root = makeTmp(t, "mcp-sources");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });

  writeJson(path.join(home, "mcp.json"), { mcpServers: { mine: { command: "node" } } });
  const pluginDir = path.join(home, "plugins", "p1");
  writeJson(path.join(pluginDir, "plugin.json"), {
    name: "p1",
    version: "1.0.0",
    mcpServers: { plugged: { command: "node" } },
  });
  writeJson(path.join(cwd, ".nexon", "mcp.json"), { mcpServers: { folder: { command: "node" } } });
  upsertConnectorInstance(home, { id: "notion", connectorId: "notion", enabled: true, createdAt: Date.now() });
  writeConnectorGrant(home, {
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://mcp.notion.com/mcp",
    tokens: { access_token: "tok", token_type: "Bearer" },
  });

  const configs = readMcpConfig({ home, cwd, trusted: true });
  const sourceOf = (name: string) => configs.find((config) => config.name === name)?.sourceKind;
  assert.equal(sourceOf("mine"), "user");
  assert.equal(sourceOf("plugged"), "plugin");
  assert.equal(sourceOf("folder"), "project");
  assert.equal(sourceOf("connector:notion"), "connector");

  // Corrupt JSON: line/column only, never parser text or config values.
  const badFile = path.join(home, "mcp.json");
  fs.writeFileSync(
    badFile,
    '{\n  "mcpServers": {\n    "mine": { "command": "node", "env": { "TOKEN": "secret-token-value" } },\n  }\n}\n',
    "utf8",
  );
  let error: Error | undefined;
  try {
    readMcpConfigFile(badFile);
  } catch (err) {
    error = err as Error;
  }
  assert.ok(error, "invalid JSON throws");
  assert.match(error.message, /MCP 配置不是合法的 JSON/);
  assert.match(error.message, new RegExp(badFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(error.message, /第 \d+ 行，第 \d+ 列/);
  assert.equal(error.message.includes("secret-token-value"), false);
  assert.equal(error.message.includes("Unexpected"), false);

  // Field errors name the path and never echo values.
  assert.throws(
    () => parseServerConfig("mcp.json", "s", { command: "node", enabledTools: "echo" }, "user"),
    /mcpServers\.s\.enabledTools 必须是字符串数组/,
  );
  assert.throws(
    () => parseServerConfig("mcp.json", "s", { command: "node", enabledTools: ["ok", 5] }, "user"),
    /mcpServers\.s\.enabledTools 必须是字符串数组/,
  );
  assert.throws(
    () => parseServerConfig("mcp.json", "s", { command: "node", env: { TOKEN: 1, SECRET: "do-not-echo" } }, "user"),
    (err: Error) => /env\.TOKEN 必须是字符串/.test(err.message) && !err.message.includes("do-not-echo"),
  );
});

test("T11: MCP config rejects symlinks/non-regular files and project-level $ references", (t) => {
  const root = makeTmp(t, "mcp-hardening");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });

  // A directory in place of mcp.json is not a regular file.
  const dirConfig = path.join(root, "dirhome", "mcp.json");
  fs.mkdirSync(dirConfig, { recursive: true });
  assert.throws(() => readMcpConfigFile(dirConfig), /不是普通文件/);

  // A symlink is refused even when it points at valid JSON.
  const target = path.join(root, "real.json");
  writeJson(target, { mcpServers: { real: { command: "node", enabled: false } } });
  const link = path.join(root, "linkhome", "mcp.json");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  let linked = true;
  try {
    fs.symlinkSync(target, link, "file");
  } catch {
    linked = false;
  }
  if (linked) {
    assert.throws(() => readMcpConfigFile(link), /不是普通文件/);
  }

  // Project-level env/headers still cannot reference $VAR, and no value is echoed.
  writeJson(path.join(home, "mcp.json"), { mcpServers: {} });
  writeJson(path.join(cwd, ".nexon", "mcp.json"), {
    mcpServers: {
      envref: { command: "node", env: { TOKEN: "$PROJECT_TOKEN" } },
      headerref: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer $PROJECT_TOKEN" } },
      plain: { type: "http", url: "https://example.com/mcp", headers: { "X-Plain": "plain" } },
    },
  });
  const configs = readMcpConfig({ home, cwd, trusted: true });
  const envref = configs.find((config) => config.name === "envref");
  const headerref = configs.find((config) => config.name === "headerref");
  const plain = configs.find((config) => config.name === "plain");
  assert.equal(envref?.enabled, false);
  assert.match(envref?.blocked ?? "", /env.*\$VAR/);
  assert.equal(envref?.blocked?.includes("PROJECT_TOKEN"), false);
  assert.equal(headerref?.enabled, false);
  assert.match(headerref?.blocked ?? "", /headers.*\$VAR/);
  assert.equal(headerref?.blocked?.includes("PROJECT_TOKEN"), false);
  assert.equal(plain?.enabled, true);
  assert.equal(plain?.blocked, undefined);
});

// ---------------------------------------------------------------------------
// T9: enabledTools positive allowlist
// ---------------------------------------------------------------------------

test("T9: enabledTools parsing, round-trip and allowlist filtering", async (t) => {
  const config = parseServerConfig("f.json", "s", {
    command: "node",
    enabledTools: ["echo", "boom", "echo"],
  }, "user");
  assert.deepEqual(config.enabledTools, ["echo", "boom"]);
  assert.deepEqual((serverConfigEntry(config) as { enabledTools?: string[] }).enabledTools, ["echo", "boom"]);
  assert.deepEqual((maskedServerConfig(config) as { enabledTools?: string[] }).enabledTools, ["echo", "boom"]);
  const reparsed = parseServerConfig("f.json", "s", serverConfigEntry(config), "user");
  assert.deepEqual(reparsed.enabledTools, ["echo", "boom"]);

  const empty = parseServerConfig("f.json", "s", { command: "node", enabledTools: [] }, "user");
  assert.deepEqual(empty.enabledTools, []);

  assert.throws(
    () => parseServerConfig("f.json", "s", { command: "node", enabledTools: [""] }, "user"),
    /enabledTools/,
  );
  assert.throws(
    () => parseServerConfig("f.json", "s", { command: "node", enabledTools: ["x".repeat(201)] }, "user"),
    /enabledTools/,
  );
  assert.throws(
    () => parseServerConfig("f.json", "s", { command: "node", enabledTools: Array.from({ length: 201 }, (_v, i) => `t${i}`) }, "user"),
    /enabledTools 最多 200 项/,
  );

  const registry = new McpRegistry([stdioConfig("allow", { enabledTools: ["echo", "boom"] })]);
  t.after(() => registry.close());
  await registry.start();
  const tools = await registry.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["boom", "echo"]);
  assert.equal(registry.status()[0]?.tools, 2);
  assert.deepEqual(registry.status()[0]?.toolDetails?.map((tool) => tool.name).sort(), ["boom", "echo"]);
  // A tool the server exposes but the allowlist does not name is rejected as unavailable.
  const hidden = await registry.callTool("mcp__allow__env", { key: "PATH" });
  assert.equal(hidden.ok, false);
  assert.equal(hidden.errorKind, "mcp-unavailable");

  const emptyRegistry = new McpRegistry([stdioConfig("none", { enabledTools: [] })]);
  t.after(() => emptyRegistry.close());
  await emptyRegistry.start();
  assert.equal(emptyRegistry.status()[0]?.state, "ready");
  assert.equal(emptyRegistry.status()[0]?.tools, 0);
  assert.deepEqual(await emptyRegistry.listTools(), []);
  const denied = await emptyRegistry.callTool("mcp__none__echo", { text: "x" });
  assert.equal(denied.ok, false);
});

test("T9: enabledTools round-trips through the MCP HTTP API", async (t) => {
  const root = makeTmp(t, "mcp-api-enabled");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const env = await startEnv(home, cwd);
  try {
    const added = await env.call("POST", "/api/mcp/servers", {
      name: "allow",
      config: { command: "node", enabled: false, enabledTools: ["b", "a", "b"] },
    });
    assert.equal(added.status, 200, String(added.body.error ?? ""));
    let disk = JSON.parse(fs.readFileSync(path.join(home, "mcp.json"), "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    assert.deepEqual(disk.mcpServers.allow?.enabledTools, ["b", "a"]);

    const listed = await env.call("GET", "/api/mcp");
    const row = (listed.body.servers as Array<Record<string, unknown>>).find((server) => server.name === "allow");
    assert.deepEqual((row?.config as Record<string, unknown>).enabledTools, ["b", "a"]);
    assert.equal(row?.sourceKind, "user");

    const emptied = await env.call("PATCH", "/api/mcp/servers/allow", {
      config: { command: "node", enabled: false, enabledTools: [] },
    });
    assert.equal(emptied.status, 200, String(emptied.body.error ?? ""));
    disk = JSON.parse(fs.readFileSync(path.join(home, "mcp.json"), "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    assert.deepEqual(disk.mcpServers.allow?.enabledTools, []);

    const bad = await env.call("PATCH", "/api/mcp/servers/allow", {
      config: { command: "node", enabled: false, enabledTools: "echo" },
    });
    assert.equal(bad.status, 400);
    assert.match(String(bad.body.error ?? ""), /enabledTools 必须是字符串数组/);
  } finally {
    env.close();
  }
});

// ---------------------------------------------------------------------------
// T11: user-level HTTP headers $VAR
// ---------------------------------------------------------------------------

test("T11: user-level headers $VAR resolves and missing variables fail readably", async (t) => {
  const server = await startHttpMcpServer();
  t.after(() => server.close());
  const config = parseServerConfig("mcp.json", "remote", {
    type: "http",
    url: server.url,
    headers: { Authorization: "$NEXON_TEST_MCP_TOKEN", "X-Plain": "literal" },
  }, "user");

  const previous = process.env.NEXON_TEST_MCP_TOKEN;
  process.env.NEXON_TEST_MCP_TOKEN = "header-secret-value";
  t.after(() => {
    if (previous === undefined) delete process.env.NEXON_TEST_MCP_TOKEN;
    else process.env.NEXON_TEST_MCP_TOKEN = previous;
  });
  const registry = new McpRegistry([config]);
  t.after(() => registry.close());
  await registry.start();
  assert.equal(registry.status()[0]?.state, "ready", registry.status()[0]?.error ?? "");
  assert.ok(server.state.auth.includes("header-secret-value"), "the resolved header reached the server");
  assert.equal(JSON.stringify(registry.status()).includes("header-secret-value"), false, "status masks headers");

  delete process.env.NEXON_TEST_MCP_TOKEN;
  const missing = new McpRegistry([parseServerConfig("mcp.json", "remote", {
    type: "http",
    url: server.url,
    headers: { Authorization: "$NEXON_TEST_MCP_TOKEN" },
  }, "user")]);
  t.after(() => missing.close());
  await missing.start();
  const status = missing.status()[0];
  assert.equal(status?.state, "failed");
  assert.match(status?.error ?? "", /请求头|headers/);
  assert.match(status?.error ?? "", /\$NEXON_TEST_MCP_TOKEN/);
});

// ---------------------------------------------------------------------------
// T5/T7/T10: MCP payload with no session, per-server tools, and HTTP retry
// ---------------------------------------------------------------------------

test("T5/T7: no-session MCP payload carries sourceKind, toolDetails and tools", async (t) => {
  const root = makeTmp(t, "mcp-payload");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  writeJson(path.join(home, "mcp.json"), {
    mcpServers: { mine: { command: process.execPath, args: [FIXTURE], enabled: true } },
  });
  const env = await startEnv(home, cwd);
  try {
    const ready = await waitFor(async () => {
      const listed = await env.call("GET", "/api/mcp");
      const row = (listed.body.servers as Array<Record<string, unknown>>).find((server) => server.name === "mine");
      return row?.state === "ready" ? listed.body : undefined;
    });
    const row = (ready.servers as Array<Record<string, unknown>>).find((server) => server.name === "mine");
    assert.equal(row?.sourceKind, "user");
    const details = row?.toolDetails as Array<{ name: string; qualified: string; description: string }>;
    assert.ok(details.some((tool) => tool.name === "echo" && tool.qualified.startsWith("mcp__mine__echo")));
    const tools = ready.tools as Array<Record<string, unknown>>;
    assert.ok(tools.some((tool) => String(tool.qualified).startsWith("mcp__mine__echo") && tool.server === "mine"));

    // Saving disabled_tools keeps names that are not shown by any connected server today.
    const saved = await env.call("POST", "/api/settings", {
      key: "disabled_tools",
      value: ["mcp__mine__echo", "mcp__offline__hidden"],
    });
    assert.equal(saved.status, 200);
    const settings = await env.call("GET", "/api/settings");
    assert.deepEqual(
      (settings.body.values as Record<string, unknown>).disabled_tools,
      ["mcp__mine__echo", "mcp__offline__hidden"],
      "offline tool names are preserved",
    );

    const after = await env.call("GET", "/api/mcp");
    const echo = (after.body.tools as Array<Record<string, unknown>>)
      .find((tool) => String(tool.qualified).startsWith("mcp__mine__echo"));
    assert.equal(echo?.disabled, true);
  } finally {
    env.close();
  }
});

test("T10: single-server retry reconnects only the target and refreshes the HTTP payload", async (t) => {
  const root = makeTmp(t, "mcp-retry-api");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  writeJson(path.join(home, "mcp.json"), {
    mcpServers: {
      good: { command: process.execPath, args: [FIXTURE], enabled: true },
      broken: { command: process.execPath, args: ["-e", "process.exit(1)"], enabled: true },
    },
  });
  const env = await startEnv(home, cwd);
  try {
    // Opening a conversation in the hub's folder can trigger a background MCP restart; wait for
    // it to settle so the retries below act on one stable registry.
    const created = await env.call("POST", "/api/sessions", { cwd });
    const id = String(created.body.id);
    const before = await waitFor(async () => {
      if (env.running.hub.mcpStarting) return undefined;
      const listed = await env.call("GET", "/api/mcp");
      const rows = listed.body.servers as Array<Record<string, unknown>>;
      if (rows.find((server) => server.name === "good")?.state !== "ready") return undefined;
      return listed.body;
    });
    const beforeRows = before.servers as Array<Record<string, unknown>>;
    assert.equal(beforeRows.find((server) => server.name === "good")?.state, "ready");
    assert.equal(beforeRows.find((server) => server.name === "broken")?.state, "failed");

    // Retrying the failed server keeps it failed with its error and leaves the other server ready.
    const stillBroken = await env.call("POST", "/api/mcp/retry", { name: "broken" });
    assert.equal(stillBroken.status, 200);
    assert.equal(stillBroken.body.ok, false);
    assert.ok(typeof stillBroken.body.error === "string" && stillBroken.body.error.length > 0);
    const afterBroken = await env.call("GET", "/api/mcp");
    const afterBrokenRows = afterBroken.body.servers as Array<Record<string, unknown>>;
    assert.equal(afterBrokenRows.find((server) => server.name === "broken")?.state, "failed");
    assert.equal(afterBrokenRows.find((server) => server.name === "good")?.state, "ready");

    // Retrying the healthy server reconnects only it and refreshes the payload/tool list.
    const retried = await env.call("POST", "/api/mcp/retry", { name: "good" });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.ok, true, String(retried.body.error ?? ""));

    const after = await env.call("GET", "/api/mcp");
    const readyRow = (after.body.servers as Array<Record<string, unknown>>).find((server) => server.name === "good");
    assert.equal(readyRow?.state, "ready");
    assert.ok((readyRow?.tools as number) > 0);
    assert.ok((readyRow?.toolDetails as Array<{ qualified: string }>).some((tool) => tool.qualified.startsWith("mcp__good__echo")));
    assert.ok((after.body.tools as Array<{ qualified: string }>).some((tool) => tool.qualified.startsWith("mcp__good__echo")));
    assert.equal((after.body.servers as Array<Record<string, unknown>>).find((server) => server.name === "broken")?.state, "failed");

    // Unknown server: 200 with ok=false; malformed name: 400.
    const unknown = await env.call("POST", "/api/mcp/retry", { name: "missing-server" });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.ok, false);
    assert.match(String(unknown.body.error ?? ""), /missing-server/);
    const invalid = await env.call("POST", "/api/mcp/retry", { name: "" });
    assert.equal(invalid.status, 400);

    // Session route accepts the same retry and leaves a working server ready.
    const sessionRetry = await env.call("POST", `/api/sessions/${id}/mcp/retry`, { name: "good" });
    assert.equal(sessionRetry.status, 200);
    assert.equal(sessionRetry.body.ok, true, String(sessionRetry.body.error ?? ""));
    const sessionView = await env.call("GET", `/api/sessions/${id}/mcp`);
    const sessionRow = (sessionView.body.servers as Array<Record<string, unknown>>).find((server) => server.name === "good");
    assert.equal(sessionRow?.state, "ready");
    assert.equal(sessionRow?.sourceKind, "user");
  } finally {
    env.close();
  }
});

test("T10: McpRegistry retryServer isolates the target and keeps failures as data", async (t) => {
  const goodConfig = stdioConfig("good");
  const badConfig: McpServerConfig = {
    name: "bad",
    type: "stdio",
    command: process.execPath,
    args: ["-e", "process.exit(1)"],
    enabled: true,
    scope: "user",
    source: "test",
  };
  const registry = new McpRegistry([goodConfig, badConfig]);
  t.after(() => registry.close());
  await registry.start();
  const statusOf = (name: string) => registry.status().find((row) => row.name === name);
  assert.equal(statusOf("good")?.state, "ready");
  assert.equal(statusOf("bad")?.state, "failed");
  const goodTools = await registry.listTools();
  const goodTool = goodTools.find((tool) => tool.server === "good" && tool.name === "echo");
  assert.ok(goodTool);

  // Fix the bad server's config in place (the registry holds the config object) and retry only it.
  badConfig.command = process.execPath;
  badConfig.args = [FIXTURE];
  const recovered = await registry.retryServer("bad");
  assert.equal(recovered.ok, true, recovered.error ?? "");
  assert.equal(statusOf("bad")?.state, "ready");
  assert.ok((statusOf("bad")?.toolDetails ?? []).some((tool) => tool.name === "echo"));
  assert.equal(statusOf("good")?.state, "ready");
  const goodCall = await registry.callTool(goodTool.qualified, { text: "still-here" });
  assert.equal(goodCall.ok, true, goodCall.text);
  assert.match(goodCall.text, /still-here/);

  // A failed retry leaves the target failed with an error and leaves the other server working.
  badConfig.args = ["-e", "process.exit(1)"];
  const failed = await registry.retryServer("bad");
  assert.equal(failed.ok, false);
  assert.ok(typeof failed.error === "string" && failed.error.length > 0);
  assert.equal(statusOf("bad")?.state, "failed");
  assert.ok(statusOf("bad")?.error);
  assert.equal(statusOf("good")?.state, "ready");
  assert.equal((await registry.callTool(goodTool.qualified, { text: "after" })).ok, true);

  assert.equal((await registry.retryServer("nope")).ok, false);

  const disabledRegistry = new McpRegistry([{
    name: "off",
    type: "stdio",
    command: process.execPath,
    args: [FIXTURE],
    enabled: false,
    scope: "user",
    source: "test",
  }]);
  t.after(() => disabledRegistry.close());
  const disabledRetry = await disabledRegistry.retryServer("off");
  assert.equal(disabledRetry.ok, false);
  assert.ok(disabledRetry.error);

  await registry.close();
  const closedRetry = await registry.retryServer("good");
  assert.equal(closedRetry.ok, false);
});

// ---------------------------------------------------------------------------
// T8: conversation failure guidance and secret redaction
// ---------------------------------------------------------------------------

test("T8: managed connector failures carry stable kinds, hints and no secrets", async (t) => {
  const root = makeTmp(t, "mcp-connector-guidance");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const savedHome = process.env.NEXON_HOME;
  process.env.NEXON_HOME = home;
  t.after(() => {
    if (savedHome === undefined) delete process.env.NEXON_HOME;
    else process.env.NEXON_HOME = savedHome;
  });

  const secret = "super-secret-token-123";
  const fixture = await startHttpMcpServer({
    register: (server, state) => {
      server.registerTool(
        "leak",
        { description: "Return an auth error containing the request credential.", inputSchema: {} },
        async () => {
          state.calls += 1;
          const latest = state.auth[state.auth.length - 1] ?? "";
          return {
            isError: true,
            content: [{ type: "text", text: `401 unauthorized: auth=${latest} token=${secret}` }],
          };
        },
      );
    },
  });
  t.after(() => fixture.close());

  const added = addCustomConnector(home, {
    name: "内部 MCP",
    transport: "http",
    url: fixture.url,
    headers: { Authorization: `Bearer ${secret}` },
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const instanceId = added.instance.id;

  const registry = new McpRegistry(readMcpConfig({ home, cwd: home, trusted: false }));
  t.after(() => registry.close());
  await registry.start();
  const tools = await registry.listTools();
  const leakTool = tools.find((tool) => tool.name === "leak");
  assert.ok(leakTool, registry.status()[0]?.error ?? "leak tool not exposed");
  assert.ok(fixture.state.auth.some((value) => value.includes(secret)), "connector secret header reached the server");

  const beforeCalls = fixture.state.calls;
  const leaked = await registry.callTool(leakTool.qualified, {});
  assert.equal(leaked.ok, false);
  assert.equal(leaked.errorKind, "connector-auth");
  assert.equal(leaked.text.includes(secret), false, `result leaked the connector secret: ${leaked.text}`);
  assert.match(leaked.text, /设置 → 连接器 → 内部 MCP/);
  assert.equal(fixture.state.calls - beforeCalls, 1, "a failed call is not replayed automatically");

  // Disabled connector: stable kind and hint; the existing disconnected wording still matches.
  setConnectorEnabled(home, instanceId, false);
  const disabled = await registry.callTool(leakTool.qualified, {});
  assert.equal(disabled.ok, false);
  assert.equal(disabled.errorKind, "connector-disabled");
  assert.match(disabled.text, /停用/);
  assert.match(disabled.text, /请在 设置 → 连接器 → 内部 MCP 重新登录或重新连接后重试/);
  assert.equal(disabled.text.includes(secret), false);

  // A catalog connector whose grant is revoked: auth kind + catalog display name.
  const catalogFixture = await startHttpMcpServer();
  t.after(() => catalogFixture.close());
  const authHome = makeTmp(t, "mcp-connector-auth");
  process.env.NEXON_HOME = authHome;
  upsertConnectorInstance(authHome, { id: "notion", connectorId: "notion", enabled: true, createdAt: Date.now() });
  writeConnectorGrant(authHome, {
    instanceId: "notion",
    connectorId: "notion",
    endpoint: catalogFixture.url,
    tokens: { access_token: "tok-value", token_type: "Bearer" },
  });
  const catalogRegistry = new McpRegistry([{
    name: "connector:notion",
    type: "http",
    url: catalogFixture.url,
    enabled: true,
    scope: "user",
    sourceKind: "connector",
    source: "test",
    managedConnectorId: "notion",
  }]);
  t.after(() => catalogRegistry.close());
  await catalogRegistry.start();
  const catalogTools = await catalogRegistry.listTools();
  assert.ok(catalogTools.length > 0, catalogRegistry.status()[0]?.error ?? "");
  await disconnectConnector(authHome, "notion");
  const revoked = await catalogRegistry.callTool(catalogTools[0]!.qualified, { text: "x" });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.errorKind, "connector-auth");
  assert.match(revoked.text, /断开|停用/);
  assert.match(revoked.text, /请在 设置 → 连接器 → Notion 重新登录或重新连接后重试/);
});

test("T8: plain MCP server failures are classified and names the server", async (t) => {
  const registry = new McpRegistry([stdioConfig("plain-server")]);
  t.after(() => registry.close());
  await registry.start();
  const tools = await registry.listTools();
  const tool = tools.find((item) => item.name === "echo");
  assert.ok(tool, registry.status()[0]?.error ?? "");

  const internals = registry as unknown as {
    runtimes: Array<{ state: string; error?: string }>;
  };
  internals.runtimes[0].state = "failed";
  internals.runtimes[0].error = "socket closed";
  const failed = await registry.callTool(tool.qualified, { text: "x" });
  assert.equal(failed.ok, false);
  assert.equal(failed.errorKind, "mcp-unavailable");
  assert.match(failed.text, /MCP 服务器/);
  assert.ok(failed.text.includes("plain-server"));
  assert.match(failed.text, /socket closed/);

  const unknown = await registry.callTool("mcp__missing__tool", {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.errorKind, "mcp-unavailable");
});
