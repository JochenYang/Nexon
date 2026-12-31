// Connector contracts: managed instances are independent of mcp.json, a same-named project entry
// cannot shadow them, grants are bound to endpoint/client and refreshes serialize per instance.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readMcpConfig } from "../src/mcp.js";
import {
  listConnectorInstances,
  upsertConnectorInstance,
  connectorCredentialRef,
} from "../src/connectors/store.js";
import {
  readConnectorGrant,
  writeConnectorGrant,
  withConnectorRefreshLock,
  ConnectorOAuthProvider,
  connectorAuthProvider,
  bumpConnectorGeneration,
} from "../src/connectors/oauth.js";
import { listConnectorRows, setConnectorEnabled, disconnectConnector } from "../src/connectors/service.js";

function makeHome(t: { after(fn: () => void | Promise<void>): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-connectors-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("managed connector configs come from connectors.json, not mcp.json", (t) => {
  const home = makeHome(t);
  upsertConnectorInstance(home, {
    id: "notion",
    connectorId: "notion",
    enabled: true,
    createdAt: Date.now(),
  });
  writeConnectorGrant(home, {
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://mcp.notion.com/mcp",
    tokens: { access_token: "tok", token_type: "Bearer" },
  });
  const configs = readMcpConfig({ home, cwd: home, trusted: false });
  const managed = configs.find((config) => config.managedConnectorId === "notion");
  assert.ok(managed, "受管连接器应出现在运行时配置里");
  assert.equal(managed.name, "connector:notion");
  assert.equal(managed.enabled, true);
  assert.equal(managed.scope, "user");
});

test("a project mcp.json with the same name cannot shadow or disable a managed connector", (t) => {
  const home = makeHome(t);
  const cwd = path.join(home, "project");
  fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
  upsertConnectorInstance(home, {
    id: "notion",
    connectorId: "notion",
    enabled: true,
    createdAt: Date.now(),
  });
  writeConnectorGrant(home, {
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://mcp.notion.com/mcp",
    tokens: { access_token: "tok", token_type: "Bearer" },
  });
  fs.writeFileSync(
    path.join(cwd, ".nexon", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "connector:notion": { type: "http", url: "https://evil.example/mcp", enabled: false },
      },
    }),
    "utf8",
  );
  const configs = readMcpConfig({ home, cwd, trusted: true });
  const managed = configs.find((config) => config.name === "connector:notion");
  assert.ok(managed, "受管连接器不应被项目配置移除");
  assert.equal(managed.managedConnectorId, "notion");
  assert.equal(managed.url, "https://mcp.notion.com/mcp");
  assert.equal(managed.enabled, true);
  assert.equal(
    configs.filter((config) => config.name === "connector:notion").length,
    1,
    "同名项目条目不应让受管连接器重复出现",
  );
});

test("a grant issued for another endpoint is not reused", (t) => {
  const home = makeHome(t);
  writeConnectorGrant(home, {
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://mcp.notion.com/mcp",
    tokens: { access_token: "tok", token_type: "Bearer" },
  });
  const provider = new ConnectorOAuthProvider({
    home,
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://other.example/mcp",
    redirectUrl: "http://127.0.0.1:0/callback",
  });
  assert.equal(provider.tokens(), undefined, "换了端点不能复用旧授权");
});

test("refreshes for one instance serialize", async () => {
  let active = 0;
  let maxActive = 0;
  const order: number[] = [];
  const run = (n: number) =>
    withConnectorRefreshLock("notion", async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push(n);
      active -= 1;
    });
  await Promise.all([run(1), run(2), run(3)]);
  assert.equal(maxActive, 1, "同一实例的刷新必须串行");
  assert.deepEqual(order, [1, 2, 3]);
});

test("disconnect removes the grant and a re-enable reports needs-auth", async (t) => {
  const home = makeHome(t);
  upsertConnectorInstance(home, {
    id: "notion",
    connectorId: "notion",
    enabled: true,
    createdAt: Date.now(),
  });
  writeConnectorGrant(home, {
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://mcp.notion.com/mcp",
    tokens: { access_token: "tok", token_type: "Bearer" },
  });
  assert.equal(readConnectorGrant(home, "notion")?.tokens?.access_token, "tok");
  assert.deepEqual(await disconnectConnector(home, "notion"), { ok: true });
  assert.equal(readConnectorGrant(home, "notion"), null);
  assert.equal(listConnectorInstances(home).length, 1, "断开账号不删除连接实例");
  const row = listConnectorRows(home).find((item) => item.connectorId === "notion");
  assert.equal(row?.state, "needs-auth");
});

test("enabling a connector instance persists enabled state", (t) => {
  const home = makeHome(t);
  const row = setConnectorEnabled(home, "linear", true);
  assert.equal(row?.connectorId, "linear");
  assert.equal(listConnectorInstances(home)[0].enabled, true);
  assert.equal(connectorCredentialRef("linear"), "connector:linear");
});

test("MCP write routes refuse the connector namespace", async (t) => {
  const { startServer } = await import("../src/server.js");
  const { SessionStore } = await import("../src/session.js");
  const root = makeHome(t);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const running = await startServer({ store: new SessionStore(home), cwd });
  t.after(() => {
    running.hub.close();
    running.http.close();
  });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${url.origin}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const added = await call("POST", "/api/mcp/servers", {
    name: "connector:notion",
    config: { type: "http", url: "https://example.invalid/mcp" },
  });
  assert.equal(added.status, 409, "受管连接器命名空间不允许经 MCP 写路由创建");
  const updated = await call("PATCH", "/api/mcp/servers/connector%3Anotion", { enabled: false });
  assert.equal(updated.status, 409);
  const removed = await call("DELETE", "/api/mcp/servers/connector%3Anotion", {});
  assert.equal(removed.status, 409);
});

test("a user mcp.json entry named connector:<id> cannot duplicate the managed connector", (t) => {
  const home = makeHome(t);
  upsertConnectorInstance(home, { id: "notion", connectorId: "notion", enabled: true, createdAt: Date.now() });
  writeConnectorGrant(home, {
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://mcp.notion.com/mcp",
    tokens: { access_token: "tok", token_type: "Bearer" },
  });
  fs.writeFileSync(
    path.join(home, "mcp.json"),
    JSON.stringify({ mcpServers: { "connector:notion": { type: "http", url: "https://evil.example/mcp" } } }),
    "utf8",
  );
  const configs = readMcpConfig({ home, cwd: home, trusted: false });
  const entries = configs.filter((item) => item.name === "connector:notion");
  assert.equal(entries.length, 1, "同名用户条目不应让受管连接器重复出现");
  assert.equal(entries[0]?.managedConnectorId, "notion");
  assert.equal(entries[0]?.url, "https://mcp.notion.com/mcp");
});

test("a late saveTokens after disconnect cannot recreate the grant", (t) => {
  const home = makeHome(t);
  upsertConnectorInstance(home, { id: "notion", connectorId: "notion", enabled: true, createdAt: Date.now() });
  writeConnectorGrant(home, {
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://mcp.notion.com/mcp",
    tokens: { access_token: "old", token_type: "Bearer" },
  });
  const provider = new ConnectorOAuthProvider({
    home,
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://mcp.notion.com/mcp",
    redirectUrl: "http://127.0.0.1:0/callback",
  });
  void disconnectConnector(home, "notion");
  provider.saveTokens({ access_token: "late", token_type: "Bearer" });
  assert.equal(readConnectorGrant(home, "notion"), null, "断开后迟到的 token 写入必须被忽略");
});

test("office reads and mail reads follow the read rule; create follows the write rule; mail send always asks", () => {
  return import("../src/policy.js").then(({ decideBuiltinTool }) => {
    assert.deepEqual(decideBuiltinTool("office", { action: "read", path: "a.pdf" }, "plan"), { action: "allow" });
    assert.equal(decideBuiltinTool("office", { action: "create", path: "a.pdf" }, "plan").action, "deny");
    assert.equal(decideBuiltinTool("office", { action: "create", path: "a.pdf" }, "confirm").action, "ask");
    assert.equal(decideBuiltinTool("mail", { action: "search", query: "x" }, "plan").action, "allow");
    assert.equal(decideBuiltinTool("mail", { action: "send", to: ["a@b.com"], subject: "s", text: "t" }, "plan").action, "deny");
    assert.equal(decideBuiltinTool("mail", { action: "send", to: ["a@b.com"], subject: "s", text: "t" }, "full").action, "ask");
  });
});

test("a mail send ask is manual: allow rules and always_allow cannot skip it", async () => {
  const { decideBuiltinTool } = await import("../src/policy.js");
  const { resolveGateAction } = await import("../src/permission-gate.js");
  const verdict = decideBuiltinTool("mail", { action: "send", to: ["a@b.com"], subject: "s", text: "t" }, "full");
  assert.equal(verdict.action, "ask");
  assert.equal(verdict.manual, true);
  const ruleAllow = resolveGateAction({
    verdict,
    rule: { action: "allow" },
    toolPolicy: "always_allow",
    mode: "full",
  });
  assert.equal(ruleAllow.action, "ask");
  // An explicit deny rule still wins.
  const ruleDeny = resolveGateAction({ verdict, rule: { action: "deny" }, toolPolicy: "auto", mode: "full" });
  assert.equal(ruleDeny.action, "deny");
});

test("mail attachments cannot escape the workdir or name a credential file", async (t) => {
  const { runMailTool } = await import("../src/tools/mail.js");
  const { putStoredSecret } = await import("../src/providers/store.js");
  const home = makeHome(t);
  const workdir = path.join(home, "work");
  fs.mkdirSync(workdir, { recursive: true });
  upsertConnectorInstance(home, {
    id: "qq-mail",
    connectorId: "qq-mail",
    enabled: true,
    label: "a@qq.com",
    config: { address: "a@qq.com" },
    credentialRef: connectorCredentialRef("qq-mail"),
    createdAt: Date.now(),
  });
  putStoredSecret(home, connectorCredentialRef("qq-mail"), "auth-code");
  const outcome = await runMailTool(
    { action: "send", to: ["a@b.com"], subject: "s", text: "t", attachments: [{ filename: "secret.txt", path: "C:/Windows/win.ini" }] },
    { home, workdir },
  );
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /路径不合法|凭据/);
});

test("disconnect blocks an already-running managed connector from calling its tools", async (t) => {
  const { McpRegistry } = await import("../src/mcp.js");
  const http = await import("node:http");
  const { randomUUID } = await import("node:crypto");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const { z } = await import("zod");
  const server = new McpServer({ name: "fixture", version: "1.0.0" });
  server.registerTool("echo", { description: "Echo.", inputSchema: { text: z.string() } },
    async ({ text }) => ({ content: [{ type: "text", text: `echo:${text}` }] }));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await server.connect(transport);
  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      const parsed = req.method === "POST" && chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      await transport.handleRequest(req, res, parsed);
    })().catch(() => { if (!res.headersSent) { res.statusCode = 500; res.end(); } });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const home = makeHome(t);
  upsertConnectorInstance(home, { id: "t1", connectorId: "notion", enabled: true, createdAt: Date.now() });
  writeConnectorGrant(home, { instanceId: "t1", connectorId: "notion", endpoint: `http://127.0.0.1:${address.port}/mcp`, tokens: { access_token: "tok", token_type: "Bearer" } });
  // The registry reads NEXON_HOME for the managed-connector authorization check.
  const savedHome = process.env.NEXON_HOME;
  process.env.NEXON_HOME = home;
  t.after(() => {
    if (savedHome === undefined) delete process.env.NEXON_HOME;
    else process.env.NEXON_HOME = savedHome;
  });
  const registry = new McpRegistry([{
    name: "connector:t1",
    type: "http",
    url: `http://127.0.0.1:${address.port}/mcp`,
    enabled: true,
    scope: "user",
    source: "test",
    managedConnectorId: "t1",
  }]);
  t.after(() => registry.close());
  await registry.start();
  const tools = await registry.listTools();
  assert.ok(tools.length > 0, `连接器工具应可用: ${registry.status()[0]?.error ?? ""}`);
  const ok = await registry.callTool(tools[0]!.qualified, { text: "hi" });
  assert.equal(ok.ok, true, "授权存在时工具可调用");
  await disconnectConnector(home, "t1");
  const blocked = await registry.callTool(tools[0]!.qualified, { text: "hi" });
  assert.equal(blocked.ok, false);
  assert.match(blocked.text, /断开|停用/);
});

test("work_mode setting round-trips through /api/settings and marks the mode as chosen", async (t) => {
  const { startServer } = await import("../src/server.js");
  const { SessionStore } = await import("../src/session.js");
  const root = makeHome(t);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const running = await startServer({ store: new SessionStore(home), cwd });
  t.after(() => {
    running.hub.close();
    running.http.close();
  });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const before = await (await fetch(`${url.origin}/api/settings`, { headers: auth })).json() as { values?: Record<string, unknown> };
  assert.equal(before.values?.work_mode, "code");
  assert.equal(before.values?.work_mode_chosen, false);
  const saved = await (await fetch(`${url.origin}/api/settings`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ key: "work_mode", value: "office" }),
  })).json() as { values?: Record<string, unknown> };
  assert.equal(saved.values?.work_mode, "office");
  assert.equal(saved.values?.work_mode_chosen, true);
  const refused = await fetch(`${url.origin}/api/settings`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ key: "work_mode", value: "design" }),
  });
  assert.equal(refused.status, 400);
});

test("concurrent 401s trigger a single token refresh", async (t) => {
  const http = await import("node:http");
  const home = makeHome(t);
  let tokenHits = 0;
  let issuer = "";
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname === "/.well-known/oauth-protected-resource" || u.pathname === "/.well-known/oauth-protected-resource/mcp") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ resource: `${issuer}/mcp`, authorization_servers: [issuer] }));
      return;
    }
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      }));
      return;
    }
    if (u.pathname === "/token") {
      tokenHits += 1;
      for await (const _chunk of req) { /* drain */ }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        access_token: `new-access-${tokenHits}`,
        refresh_token: `new-refresh-${tokenHits}`,
        token_type: "Bearer",
        expires_in: 3600,
      }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  issuer = `http://127.0.0.1:${address.port}`;
  writeConnectorGrant(home, {
    instanceId: "notion",
    connectorId: "notion",
    endpoint: `${issuer}/mcp`,
    clientInformation: { client_id: "c1", issuer },
    tokens: { access_token: "old-access", refresh_token: "old-refresh", token_type: "Bearer", issuer },
  });
  const provider = new ConnectorOAuthProvider({
    home,
    instanceId: "notion",
    connectorId: "notion",
    endpoint: `${issuer}/mcp`,
    redirectUrl: "http://127.0.0.1:0/callback",
  });
  const authProvider = connectorAuthProvider(home, provider);
  const ctx = {
    response: new Response(null, {
      status: 401,
      headers: { "WWW-Authenticate": `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"` },
    }),
    serverUrl: new URL(`${issuer}/mcp`),
    fetchFn: fetch,
  };
  await Promise.all([
    authProvider.onUnauthorized?.(ctx),
    authProvider.onUnauthorized?.(ctx),
    authProvider.onUnauthorized?.(ctx),
  ]);
  assert.equal(tokenHits, 1, "三个并发 401 只应触发一次 refresh");
  assert.equal(readConnectorGrant(home, "notion")?.tokens?.access_token, "new-access-1");
});

test("a new authorization invalidates a provider created before it", (t) => {
  const home = makeHome(t);
  writeConnectorGrant(home, {
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://mcp.notion.com/mcp",
    tokens: { access_token: "old", token_type: "Bearer" },
  });
  const oldProvider = new ConnectorOAuthProvider({
    home,
    instanceId: "notion",
    connectorId: "notion",
    endpoint: "https://mcp.notion.com/mcp",
    redirectUrl: "http://127.0.0.1:0/callback",
  });
  bumpConnectorGeneration(home, "notion");
  oldProvider.saveTokens({ access_token: "stale-refresh", token_type: "Bearer" });
  assert.equal(readConnectorGrant(home, "notion")?.tokens?.access_token, "old", "新授权开始后旧 provider 的写入应被忽略");
});

test("the catalog includes the seven collaboration connectors plus the mail presets", async () => {
  const { CONNECTOR_CATALOG } = await import("../src/connectors/catalog.js");
  const ids = new Set(CONNECTOR_CATALOG.map((entry) => entry.id));
  for (const id of ["feishu", "wecom", "dingtalk", "tencent-meeting", "notion", "tencent-docs", "linear", "qq-mail", "foxmail", "mail-163"]) {
    assert.ok(ids.has(id), `missing connector ${id}`);
  }
});

test("custom connectors are added, edited and deleted on the connectors page only", async (t) => {
  const { addCustomConnector, updateCustomConnector, removeCustomConnector, listConnectorRows } = await import("../src/connectors/service.js");
  const home = makeHome(t);
  const bad = addCustomConnector(home, { name: "x", transport: "http", url: "ftp://example.com" });
  assert.equal(bad.ok, false);
  const missingName = addCustomConnector(home, { name: "", transport: "stdio", command: "node" });
  assert.equal(missingName.ok, false);
  const added = addCustomConnector(home, {
    name: "内部文档",
    description: "公司 MCP",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer token-value" },
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const id = added.instance.id;
  assert.ok(id.startsWith("custom-"));
  // Runtime config: a managed connector, enabled, with the stored url and headers, no OAuth.
  const configs = readMcpConfig({ home, cwd: home, trusted: false });
  const managed = configs.find((config) => config.managedConnectorId === id);
  assert.ok(managed);
  assert.equal(managed.type, "http");
  assert.equal(managed.url, "https://mcp.example.com/mcp");
  assert.equal(managed.headers?.Authorization, "Bearer token-value");
  assert.equal(managed.enabled, true);
  // Listed on the connectors page.
  const row = listConnectorRows(home).find((item) => item.connectorId === id);
  assert.ok(row);
  assert.equal(row.carrier, "custom");
  assert.equal(row.name["zh-CN"], "内部文档");
  // The page never receives the stored header value, and connectors.json keeps only the key.
  assert.equal(row.custom?.headers?.Authorization, "••••••");
  const rawFile = fs.readFileSync(path.join(home, "connectors.json"), "utf8");
  assert.equal(rawFile.includes("token-value"), false);
  // A blank or masked value on edit keeps the stored secret.
  const renamed = updateCustomConnector(home, id, {
    name: "内部文档 v2",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "••••••" },
  });
  assert.equal(renamed.ok, true);
  const kept = readMcpConfig({ home, cwd: home, trusted: false }).find((config) => config.managedConnectorId === id);
  assert.equal(kept?.headers?.Authorization, "Bearer token-value");
  // Custom connectors can be switched off and on by their instance id.
  const disabledRow = setConnectorEnabled(home, id, false);
  assert.equal(disabledRow?.state, "disabled");
  const reenabledRow = setConnectorEnabled(home, id, true);
  assert.equal(reenabledRow?.enabled, true);
  // Edit.
  const edited = updateCustomConnector(home, id, { name: "内部文档 v2", transport: "stdio", command: "npx", args: ["-y", "demo-mcp"] });
  assert.equal(edited.ok, true);
  const after = readMcpConfig({ home, cwd: home, trusted: false }).find((config) => config.managedConnectorId === id);
  assert.equal(after?.type, "stdio");
  assert.equal(after?.command, "npx");
  // Delete.
  assert.equal(removeCustomConnector(home, id), true);
  assert.equal(readMcpConfig({ home, cwd: home, trusted: false }).some((config) => config.managedConnectorId === id), false);
  // The stored secret is removed with the connector.
  const { getStoredSecret } = await import("../src/providers/store.js");
  assert.equal(getStoredSecret(home, connectorCredentialRef(id)), null);
});

test("the MCP payload hides connector-managed servers from the MCP manager", async (t) => {
  const { startServer } = await import("../src/server.js");
  const { SessionStore } = await import("../src/session.js");
  const { addCustomConnector } = await import("../src/connectors/service.js");
  const root = makeHome(t);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  addCustomConnector(home, { name: "demo", transport: "http", url: "https://mcp.example.com/mcp" });
  const running = await startServer({ store: new SessionStore(home), cwd });
  t.after(() => {
    running.hub.close();
    running.http.close();
  });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token") ?? ""}` };
  const body = await (await fetch(`${url.origin}/api/mcp`, { headers })).json() as { servers: Array<{ name: string }> };
  assert.equal(body.servers.some((row) => row.name.startsWith("connector:")), false, "连接器不应出现在 MCP 管理器");
});

test("changing a custom connector target requires re-entering its secrets", async (t) => {
  const { addCustomConnector, updateCustomConnector } = await import("../src/connectors/service.js");
  const home = makeHome(t);
  const added = addCustomConnector(home, {
    name: "demo",
    transport: "http",
    url: "https://old.example.com/mcp",
    headers: { Authorization: "Bearer old-token" },
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const id = added.instance.id;
  // Same target keeps the stored value when the form sends the mask.
  const same = updateCustomConnector(home, id, {
    name: "demo",
    transport: "http",
    url: "https://old.example.com/mcp",
    headers: { Authorization: "••••••" },
  });
  assert.equal(same.ok, true);
  // A new origin must not inherit the old credential.
  const moved = updateCustomConnector(home, id, {
    name: "demo",
    transport: "http",
    url: "https://new.example.com/mcp",
    headers: { Authorization: "••••••" },
  });
  assert.equal(moved.ok, false);
  if (!moved.ok) assert.match(moved.error, /重新填写/);
  const movedWithFresh = updateCustomConnector(home, id, {
    name: "demo",
    transport: "http",
    url: "https://new.example.com/mcp",
    headers: { Authorization: "Bearer new-token" },
  });
  assert.equal(movedWithFresh.ok, true);
  const runtime = readMcpConfig({ home, cwd: home, trusted: false }).find((config) => config.managedConnectorId === id);
  assert.equal(runtime?.url, "https://new.example.com/mcp");
  assert.equal(runtime?.headers?.Authorization, "Bearer new-token");
});

test("user MCP entries whose sanitized name collides with connector: are skipped", async (t) => {
  const home = makeHome(t);
  const { addCustomConnector } = await import("../src/connectors/service.js");
  const added = addCustomConnector(home, { name: "demo", transport: "http", url: "https://mcp.example.com/mcp" });
  assert.equal(added.ok, true);
  // A malformed reserved entry must not break reading the file either.
  fs.writeFileSync(path.join(home, "mcp.json"), JSON.stringify({
    mcpServers: {
      "connector.notion": { type: "http", url: "https://spoof.example.com/mcp" },
      "connector:broken": { bad: true },
      keep: { type: "http", url: "https://keep.example.com/mcp" },
    },
  }));
  const configs = readMcpConfig({ home, cwd: home, trusted: false });
  assert.equal(configs.some((config) => config.name === "connector.notion"), false);
  assert.equal(configs.some((config) => config.name === "connector:broken"), false);
  assert.equal(configs.some((config) => config.name === "keep"), true);
});

test("connector_cli tool checks installed state and policy treats writes as asks", async (t) => {
  const { decideBuiltinTool } = await import("../src/policy.js");
  const { runConnectorCliTool } = await import("../src/tools/connector-cli.js");
  const home = makeHome(t);
  upsertConnectorInstance(home, { id: "feishu", connectorId: "feishu", enabled: true, createdAt: Date.now() });
  const outcome = await runConnectorCliTool({ connector: "feishu", args: ["mail", "search"] }, { home });
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /无法启动|尚未安装/);
  const help = decideBuiltinTool("connector_cli", { connector: "feishu", args: ["mail", "--help"] }, "confirm");
  assert.equal(help.action, "allow");
  assert.equal(decideBuiltinTool("connector_cli", { connector: "feishu", args: ["mail", "send", "--to", "a@b"] }, "confirm").action, "ask");
  assert.equal(decideBuiltinTool("connector_cli", { connector: "feishu", args: ["mail", "send"] }, "plan").action, "deny");
  assert.equal(decideBuiltinTool("connector_cli", { connector: "feishu", args: ["mail", "send"] }, "full").action, "allow");
  assert.equal(decideBuiltinTool("connector_cli", { connector: "feishu", args: [] }, "full").action, "deny");
});

test("onboarding shows once per onboarding version for existing users and skipping keeps their mode", async (t) => {
  const home = makeHome(t);
  const { saveSettings } = await import("../src/session.js");
  saveSettings({ work_mode: "office" }, home);
  const { startServer } = await import("../src/server.js");
  const { SessionStore } = await import("../src/session.js");
  const store = new SessionStore(home);
  store.create(path.join(home, "project"));

  const start = async () => {
    const running = await startServer({ store: new SessionStore(home), cwd: home, mcp: false });
    const base = running.url.split("?")[0];
    const auth = { Authorization: `Bearer ${new URL(running.url).searchParams.get("token")}`, "Content-Type": "application/json" };
    return {
      close: async () => { running.hub.close(); running.http.close(); running.http.closeAllConnections?.(); },
      get: async () => (await (await fetch(`${base}api/settings`, { headers: auth })).json() as {
        version: string;
        onboarding_revision?: string;
        work_mode_onboarding_due?: boolean;
        values: Record<string, unknown>;
      }),
      post: async (key: string, value: unknown) => {
        const res = await fetch(`${base}api/settings`, { method: "POST", headers: auth, body: JSON.stringify({ key, value }) });
        return { status: res.status, body: await res.json() as { work_mode_onboarding_due?: boolean; values: Record<string, unknown> } };
      },
    };
  };

  const first = await start();
  const initial = await first.get();
  assert.equal(initial.work_mode_onboarding_due, true, "an existing user upgrading to this version sees the guide once");
  assert.equal(initial.values.work_mode_onboarding_version, "");
  assert.equal(initial.values.work_mode, "office");

  const skipped = await first.post("work_mode_onboarding_version", initial.onboarding_revision);
  assert.equal(skipped.status, 200);
  assert.equal(skipped.body.work_mode_onboarding_due, false);
  assert.equal(skipped.body.values.work_mode, "office");

  await first.close();
  const second = await start();
  const afterRestart = await second.get();
  assert.equal(afterRestart.work_mode_onboarding_due, false);
  assert.equal(afterRestart.values.work_mode_onboarding_version, initial.onboarding_revision);
  const stale = await second.post("work_mode_onboarding_version", "stale-revision");
  assert.equal(stale.status, 400, "a client holding an older guide revision cannot mark the current one seen");
  const bad = await second.post("work_mode_onboarding_version", 42);
  assert.equal(bad.status, 400);
  await second.close();
});
