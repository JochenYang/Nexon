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
  assert.equal(await disconnectConnector(home, "notion"), true);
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
