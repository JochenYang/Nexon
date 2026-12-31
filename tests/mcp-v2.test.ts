// MCP v2 migration contracts: stdio stays on the legacy handshake (no extra probe child),
// and an auth failure on Streamable HTTP is not retried over SSE.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { McpRegistry, parseServerConfig } from "../src/mcp.js";
import type { McpServerConfig } from "../src/mcp.js";

function makeTmp(t: { after(fn: () => void | Promise<void>): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mcp-v2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("config: versionNegotiation accepts legacy/auto and rejects anything else", () => {
  const ok = parseServerConfig(
    "mcp.json",
    "s",
    { command: "node", versionNegotiation: "auto" },
    "user",
  );
  assert.equal(ok.versionNegotiation, "auto");
  const legacy = parseServerConfig(
    "mcp.json",
    "s",
    { command: "node", versionNegotiation: "legacy" },
    "user",
  );
  assert.equal(legacy.versionNegotiation, "legacy");
  assert.throws(
    () => parseServerConfig("mcp.json", "s", { command: "node", versionNegotiation: "modern" }, "user"),
    /versionNegotiation/,
  );
});

test("stdio: the default stays on the legacy handshake and spawns the child once", async (t) => {
  const dir = makeTmp(t);
  const marker = path.join(dir, "spawns.log");
  // A wrapper that records each process start, then runs the real fixture.
  const wrapper = path.join(dir, "spawn-counter.mjs");
  const fixture = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "fixtures", "mcp-stdio-server.mjs");
  fs.writeFileSync(
    wrapper,
    `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(marker)}, "start\\n");\nawait import(${JSON.stringify("file:///" + fixture.replace(/\\/g, "/"))});\n`,
    "utf8",
  );
  const config: McpServerConfig = {
    name: "legacy-stdio",
    type: "stdio",
    command: process.execPath,
    args: [wrapper],
    enabled: true,
    scope: "user",
    source: "test",
  };
  const registry = new McpRegistry([config]);
  t.after(() => registry.close());
  await registry.start();
  const status = registry.status()[0];
  assert.equal(status.state, "ready", status.error ?? "");
  const starts = fs.readFileSync(marker, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(starts.length, 1, `存量 stdio 不应额外启动探测进程，实际启动 ${starts.length} 次`);
  const tools = await registry.listTools();
  assert.ok(tools.some((tool) => tool.name === "echo"));
});

test("http: a 401 answer is classified as an auth failure and is not retried over SSE", async (t) => {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    res.statusCode = 401;
    res.setHeader("WWW-Authenticate", 'Bearer resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource"');
    res.end("unauthorized");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const registry = new McpRegistry([
    {
      name: "auth-http",
      type: "http",
      url: `http://127.0.0.1:${address.port}/mcp`,
      enabled: true,
      scope: "user",
      source: "test",
    },
  ]);
  t.after(() => registry.close());
  await registry.start();
  const status = registry.status()[0];
  assert.equal(status.state, "failed");
  assert.match(status.error ?? "", /授权|认证/);
  assert.equal(requests, 1, "认证失败后不应再向 SSE 发第二次请求");
});

test("http: auto negotiation completes the modern 2026 handshake and calls tools", async (t) => {
  let sawDiscover = false;
  let sawLegacyInitialize = false;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const msg = body ? JSON.parse(body) as { method?: string; params?: { name?: string; arguments?: Record<string, unknown> }; id?: unknown } : {};
      res.writeHead(200, { "content-type": "application/json" });
      if (msg.method === "server/discover") {
        sawDiscover = true;
        assert.equal(req.headers["mcp-protocol-version"], "2026-07-28");
        res.end(JSON.stringify({
          jsonrpc: "2.0", id: msg.id,
          result: {
            resultType: "complete", ttlMs: 0, cacheScope: "private",
            supportedVersions: ["2026-07-28"], capabilities: { tools: {} },
            serverInfo: { name: "modern-v2-server", version: "1.0.0" },
          },
        }));
        return;
      }
      if (msg.method === "initialize") sawLegacyInitialize = true;
      if (msg.method === "tools/list") {
        res.end(JSON.stringify({
          jsonrpc: "2.0", id: msg.id,
          result: {
            resultType: "complete", ttlMs: 0, cacheScope: "private",
            tools: [{ name: "greet", description: "Greet a person", inputSchema: { type: "object", properties: { name: { type: "string" } } } }],
          },
        }));
        return;
      }
      if (msg.method === "tools/call") {
        const name = String(msg.params?.arguments?.name ?? "");
        res.end(JSON.stringify({
          jsonrpc: "2.0", id: msg.id,
          result: { resultType: "complete", content: [{ type: "text", text: `hello ${name}` }] },
        }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? 1, result: {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");

  const config = parseServerConfig("test.json", "modern-http", {
    type: "http",
    url: `http://127.0.0.1:${address.port}/mcp`,
    versionNegotiation: "auto",
  }, "user");
  const registry = new McpRegistry([config]);
  t.after(() => registry.close());
  await registry.start();
  assert.equal(registry.status()[0]?.state, "ready", registry.status()[0]?.error ?? "");
  assert.ok(sawDiscover, "client probed server/discover for the modern era");
  assert.equal(sawLegacyInitialize, false, "modern era does not fall back to legacy initialize");
  const tools = await registry.listTools();
  const greet = tools.find((tool) => tool.name === "greet");
  assert.ok(greet, `modern server tools are listed: ${tools.map((tool) => tool.name).join(",")}`);
  const called = await registry.callTool(greet.qualified, { name: "Nexon" });
  assert.equal(called.isError, false, called.text);
  assert.match(called.text, /hello Nexon/);
});
