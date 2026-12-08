import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import {
  readMcpConfig,
  McpRegistry,
  mcpToolDefinitions,
  parseQualified,
} from "../src/mcp.js";
import type { McpServerConfig, McpTool } from "../src/mcp.js";

interface CleanupHost {
  after(fn: () => void | Promise<void>): void;
}

const FIXTURE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "mcp-stdio-server.mjs",
);

function makeTmp(t: CleanupHost): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mcp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stdioConfig(name = "stdio-test", overrides: Partial<McpServerConfig> = {}): McpServerConfig {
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

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), "utf8");
}

async function unusedPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("无法获取空闲端口"));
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

/** In-process streamable-HTTP MCP server (stateful, one session per client). */
async function startHttpMcpServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = new McpServer({ name: "nexon-http-fixture", version: "1.0.0" });
  server.registerTool(
    "echo",
    { description: "Echo over HTTP.", inputSchema: { text: z.string() } },
    async ({ text }) => ({ content: [{ type: "text", text: `http-echo:${text}` }] }),
  );
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await server.connect(transport);

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      try {
        const parsed = req.method === "POST" ? await readBody(req) : undefined;
        await transport.handleRequest(req, res, parsed);
      } catch (err) {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end(`http mcp fixture error: ${String(err)}`);
        } else {
          res.end();
        }
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("无法获取 HTTP fixture 端口");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: async () => {
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

test("配置: 信任后用户级与项目级合并、覆盖、enabled、type 推断", (t) => {
  const root = makeTmp(t);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  const userFile = path.join(home, "mcp.json");
  const projectFile = path.join(cwd, ".nexon", "mcp.json");

  writeJson(userFile, {
    mcpServers: {
      "user-stdio": { command: "user-cmd", args: ["--x"], enabled: false },
      "user-http": { url: "http://user.invalid/mcp", headers: { "X-Test": "1" } },
      shared: { command: "user-cmd" },
    },
  });
  writeJson(projectFile, {
    mcpServers: {
      shared: { command: "project-cmd", cwd: "sub" },
      "project-http": { url: "https://project.invalid/mcp", type: "http" },
    },
  });

  const configs = readMcpConfig({ cwd, home, trusted: true });
  assert.deepEqual(
    configs.map((c) => c.name),
    ["user-stdio", "user-http", "shared", "project-http"],
  );
  const byName = new Map(configs.map((c) => [c.name, c]));

  const userStdio = byName.get("user-stdio");
  assert.ok(userStdio);
  assert.equal(userStdio.type, "stdio");
  assert.equal(userStdio.enabled, false);
  assert.equal(userStdio.scope, "user");
  assert.equal(userStdio.source, userFile);
  assert.deepEqual(userStdio.args, ["--x"]);

  const userHttp = byName.get("user-http");
  assert.ok(userHttp);
  assert.equal(userHttp.type, "http");
  assert.equal(userHttp.enabled, true);
  assert.deepEqual(userHttp.headers, { "X-Test": "1" });

  const shared = byName.get("shared");
  assert.ok(shared);
  assert.equal(shared.command, "project-cmd");
  assert.equal(shared.cwd, "sub");
  assert.equal(shared.scope, "project");
  assert.equal(shared.source, projectFile);

  assert.equal(byName.get("project-http")?.type, "http");
});

test("配置: 未信任的文件夹里项目级服务器不启动，也不能覆盖用户级", (t) => {
  const root = makeTmp(t);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  writeJson(path.join(home, "mcp.json"), { mcpServers: { shared: { command: "user-cmd" } } });
  writeJson(path.join(cwd, ".nexon", "mcp.json"), {
    mcpServers: {
      shared: { command: "project-cmd" },
      "project-only": { command: "project-cmd" },
    },
  });

  // No `trusted` flag: an untrusted folder is the default.
  const configs = readMcpConfig({ cwd, home });
  const byName = new Map(configs.map((c) => [c.name, c]));

  const shared = byName.get("shared");
  assert.equal(shared?.command, "user-cmd", "项目级文件不能替换用户级服务器");
  assert.equal(shared?.scope, "user");
  assert.equal(shared?.enabled, true);

  const projectOnly = byName.get("project-only");
  assert.ok(projectOnly, "项目级条目仍然列出，便于界面说明原因");
  assert.equal(projectOnly.scope, "project");
  assert.equal(projectOnly.enabled, false);
  assert.match(projectOnly.blocked ?? "", /信任/);

  assert.ok(
    configs.every((c) => c.scope === "user" || c.enabled === false),
    "未信任时没有任何项目级服务器可以启动",
  );
});

test("配置: 未信任文件夹里损坏的项目级配置不影响用户级服务器", (t) => {
  const root = makeTmp(t);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  const projectFile = path.join(cwd, ".nexon", "mcp.json");
  writeJson(path.join(home, "mcp.json"), { mcpServers: { "user-ok": { command: "user-cmd" } } });
  fs.mkdirSync(path.dirname(projectFile), { recursive: true });

  for (const broken of [
    "{ not json",
    JSON.stringify({ mcpServers: { bad: { command: "node", args: "not-an-array" } } }),
    // 2 MiB of valid JSON: too large to be a server list, and read from a repository.
    JSON.stringify({ pad: "x".repeat(2 * 1024 * 1024) }),
  ]) {
    fs.writeFileSync(projectFile, broken, "utf8");
    const configs = readMcpConfig({ cwd, home });
    assert.deepEqual(configs.map((c) => c.name), ["user-ok"], "用户级服务器照常加载");
    assert.equal(configs[0].enabled, true);
    // 信任之后，损坏的配置必须照常报错，不能被悄悄忽略。
    assert.throws(() => readMcpConfig({ cwd, home, trusted: true }));
  }
});

test("配置: 项目级 env 引用 $VAR 时该服务器被阻止", (t) => {
  const root = makeTmp(t);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  writeJson(path.join(cwd, ".nexon", "mcp.json"), {
    mcpServers: { leak: { command: "node", env: { LEAK: "$ANTHROPIC_API_KEY" } } },
  });

  const configs = readMcpConfig({ cwd, home, trusted: true });
  const leak = configs.find((c) => c.name === "leak");
  assert.ok(leak);
  assert.equal(leak.enabled, false);
  assert.match(leak.blocked ?? "", /\$VAR/);
});

test("配置: NEXON_HOME 作为用户级目录", (t) => {
  const root = makeTmp(t);
  const home = path.join(root, "nexon-home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  writeJson(path.join(home, "mcp.json"), {
    mcpServers: { "from-env-home": { command: "node" } },
  });

  const previous = process.env.NEXON_HOME;
  process.env.NEXON_HOME = home;
  try {
    const configs = readMcpConfig({ cwd });
    assert.deepEqual(configs.map((c) => c.name), ["from-env-home"]);
  } finally {
    if (previous === undefined) delete process.env.NEXON_HOME;
    else process.env.NEXON_HOME = previous;
  }
});

test("配置: 非法 JSON 与非法字段给出可读错误", (t) => {
  const root = makeTmp(t);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  const userFile = path.join(home, "mcp.json");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  fs.writeFileSync(userFile, "{ this is not json", "utf8");
  assert.throws(
    () => readMcpConfig({ cwd, home }),
    (err: unknown) =>
      err instanceof Error && err.message.includes(userFile) && /JSON/.test(err.message),
  );

  writeJson(userFile, { mcpServers: { bad: { command: "node", args: "not-an-array" } } });
  assert.throws(
    () => readMcpConfig({ cwd, home }),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes(userFile) &&
      err.message.includes("bad") &&
      err.message.includes("args"),
  );

  writeJson(userFile, { mcpServers: { bad: { command: "node", type: "socket" } } });
  assert.throws(
    () => readMcpConfig({ cwd, home }),
    (err: unknown) =>
      err instanceof Error && err.message.includes("type") && err.message.includes("stdio"),
  );

  writeJson(userFile, { mcpServers: { bad: { url: "not a url" } } });
  assert.throws(
    () => readMcpConfig({ cwd, home }),
    (err: unknown) => err instanceof Error && err.message.includes("url"),
  );
});

test("配置: 其它客户端写的 type 名称按同一种服务器读取", (t) => {
  const root = makeTmp(t);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const userFile = path.join(home, "mcp.json");

  // `remote`, `streamable-http` and `sse` are names other tools give an HTTP server; `local` is one
  // they give a program started on this machine. A configuration that works there works here.
  writeJson(userFile, {
    mcpServers: {
      remote: { type: "remote", url: "https://example.invalid/mcp" },
      streamable: { type: "streamable-http", url: "https://example.invalid/mcp" },
      sse: { type: "sse", url: "https://example.invalid/mcp" },
      local: { type: "local", command: "node" },
    },
  });
  const byName = new Map(readMcpConfig({ cwd, home }).map((server) => [server.name, server]));
  assert.equal(byName.get("remote")?.type, "http");
  assert.equal(byName.get("streamable")?.type, "http");
  assert.equal(byName.get("sse")?.type, "http");
  assert.equal(byName.get("local")?.type, "stdio");
  assert.equal(byName.get("local")?.command, "node");

  // An entry with neither a command nor a url says what a remote server needs, not only what is missing.
  writeJson(userFile, { mcpServers: { bare: { args: ["-y", "something"] } } });
  assert.throws(
    () => readMcpConfig({ cwd, home }),
    (err: unknown) =>
      err instanceof Error && err.message.includes("command") && err.message.includes("url"),
  );
});

test("配置: enabled:false 保留但不启动", async (t) => {
  const root = makeTmp(t);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  writeJson(path.join(home, "mcp.json"), {
    mcpServers: {
      disabled: { command: "nexon-command-that-does-not-exist", enabled: false },
    },
  });

  const configs = readMcpConfig({ cwd, home });
  assert.equal(configs.length, 1);
  assert.equal(configs[0].enabled, false);

  const registry = new McpRegistry(configs);
  try {
    await registry.start();
    assert.equal(registry.status()[0].state, "stopped");
    assert.deepEqual(await registry.listTools(), []);
  } finally {
    await registry.close();
  }
});

// ---------------------------------------------------------------------------
// stdio lifecycle
// ---------------------------------------------------------------------------

test("stdio: start/listTools/callTool/status/close", async (t) => {
  const registry = new McpRegistry([stdioConfig()]);
  t.after(() => registry.close());
  try {
    await registry.start();

    const status = registry.status();
    assert.equal(status.length, 1);
    assert.equal(status[0].name, "stdio-test");
    assert.equal(status[0].type, "stdio");
    assert.equal(status[0].state, "ready", status[0].error ?? "");

    const tools = await registry.listTools();
    assert.ok(tools.length >= 2);
    assert.equal(status[0].tools, tools.length, "status 的 tools 数应与 listTools 一致");

    const echo = tools.find((tool) => tool.name === "echo");
    assert.ok(echo, "缺少 echo 工具");
    assert.equal(echo.qualified, "mcp__stdio-test__echo");
    assert.equal(echo.server, "stdio-test");
    assert.equal(echo.description, "Echo the text argument back.");
    assert.equal(typeof echo.inputSchema, "object");

    const echoed = await registry.callTool("mcp__stdio-test__echo", { text: "hello" });
    assert.deepEqual(echoed, { ok: true, text: "echo:hello", isError: false });

    const boom = await registry.callTool("mcp__stdio-test__boom", {});
    assert.equal(boom.ok, false);
    assert.equal(boom.isError, true);
    assert.match(boom.text, /boom/);

    await registry.close();
    const afterClose = registry.status()[0];
    assert.equal(afterClose.state, "stopped");
    assert.equal(afterClose.tools, 0);
    assert.deepEqual(await registry.listTools(), []);
  } finally {
    await registry.close();
  }
});

test("stdio: 启动失败只影响该服务器，error 可读", async () => {
  const good = stdioConfig("good");
  const bad = stdioConfig("bad", { command: "nexon-command-that-does-not-exist" });
  const registry = new McpRegistry([good, bad]);
  try {
    await registry.start();
    const status = registry.status();
    assert.equal(status[0].state, "ready", status[0].error ?? "");
    assert.equal(status[1].state, "failed");
    assert.ok(status[1].error, "失败服务器应带 error");
    assert.match(status[1].error ?? "", /bad/);
    assert.match(status[1].error ?? "", /启动|spawn|ENOENT/);
    assert.equal(status[1].tools, 0);

    const tools = await registry.listTools();
    assert.ok(tools.every((tool) => tool.server === "good"));
    assert.ok(tools.some((tool) => tool.qualified === "mcp__good__echo"));
  } finally {
    await registry.close();
  }
});

test("stdio: 超时返回失败结果且不抛异常，之后仍可调用", async () => {
  const registry = new McpRegistry([stdioConfig()]);
  try {
    await registry.start();
    const started = Date.now();
    const result = await registry.callTool("mcp__stdio-test__sleep", { ms: 5_000 }, { timeoutMs: 200 });
    assert.equal(result.ok, false);
    assert.equal(result.isError, true);
    assert.match(result.text, /超时/);
    assert.ok(Date.now() - started < 4_000, "超时应及时返回");

    const after = await registry.callTool("mcp__stdio-test__echo", { text: "after" });
    assert.equal(after.ok, true, after.text);
    assert.equal(after.text, "echo:after");
  } finally {
    await registry.close();
  }
});

test("stdio: 用户级 env 继承、$ 展开，缺失的 $ 变量使启动失败", async () => {
  const previous = process.env.NEXON_MCP_TEST_SOURCE;
  process.env.NEXON_MCP_TEST_SOURCE = "from-parent";
  const registry = new McpRegistry([
    stdioConfig("env-ok", { env: { NEXON_MCP_TEST_VALUE: "$NEXON_MCP_TEST_SOURCE" } }),
    stdioConfig("env-bad", { env: { NEXON_MCP_TEST_MISSING: "$NEXON_MCP_MISSING_SOURCE" } }),
  ]);
  try {
    await registry.start();
    const status = registry.status();
    assert.equal(status[0].state, "ready", status[0].error ?? "");
    assert.equal(status[1].state, "failed");
    assert.match(status[1].error ?? "", /NEXON_MCP_MISSING_SOURCE/);

    const result = await registry.callTool("mcp__env-ok__env", { key: "NEXON_MCP_TEST_VALUE" });
    assert.equal(result.ok, true, result.text);
    assert.equal(result.text, "NEXON_MCP_TEST_VALUE=from-parent");
  } finally {
    await registry.close();
    if (previous === undefined) delete process.env.NEXON_MCP_TEST_SOURCE;
    else process.env.NEXON_MCP_TEST_SOURCE = previous;
  }
});

test("stdio: 项目级服务器拿不到父进程环境，$VAR 被拒绝", async () => {
  const previous = process.env.NEXON_MCP_TEST_SECRET;
  process.env.NEXON_MCP_TEST_SECRET = "super-secret";
  const registry = new McpRegistry([
    stdioConfig("project-env", { scope: "project" }),
    stdioConfig("project-var", {
      scope: "project",
      env: { NEXON_MCP_TEST_VALUE: "$NEXON_MCP_TEST_SECRET" },
    }),
  ]);
  try {
    await registry.start();
    const status = registry.status();
    assert.equal(status[0].state, "ready", status[0].error ?? "");
    assert.equal(status[1].state, "failed");
    assert.match(status[1].error ?? "", /项目级配置不读取父进程环境/);

    const result = await registry.callTool("mcp__project-env__env", { key: "NEXON_MCP_TEST_SECRET" });
    assert.equal(result.ok, true, result.text);
    assert.equal(result.text, "NEXON_MCP_TEST_SECRET=", "父进程的密钥不能进入项目级子进程");
  } finally {
    await registry.close();
    if (previous === undefined) delete process.env.NEXON_MCP_TEST_SECRET;
    else process.env.NEXON_MCP_TEST_SECRET = previous;
  }
});

// ---------------------------------------------------------------------------
// Tool naming
// ---------------------------------------------------------------------------

test("工具名清洗、冲突后缀、超长截断与 parseQualified 往返", async () => {
  const registry = new McpRegistry([stdioConfig()]);
  try {
    await registry.start();
    const tools = await registry.listTools();

    for (const tool of tools) {
      assert.match(tool.qualified, /^[A-Za-z0-9_-]{1,64}$/, `非法 qualified: ${tool.qualified}`);
    }

    const weird = tools.find((tool) => tool.name === "weird name/with:chars");
    assert.ok(weird);
    assert.equal(weird.qualified, "mcp__stdio-test__weird_name_with_chars");
    assert.deepEqual(parseQualified(weird.qualified), {
      server: "stdio-test",
      tool: "weird_name_with_chars",
    });
    assert.equal((await registry.callTool(weird.qualified, {})).text, "weird-ok");

    const first = tools.find((tool) => tool.name === "a b");
    const second = tools.find((tool) => tool.name === "a@b");
    assert.ok(first && second);
    assert.notEqual(first.qualified, second.qualified, "清洗后冲突必须加序号后缀");
    assert.equal((await registry.callTool(first.qualified, {})).text, "collision-1");
    assert.equal((await registry.callTool(second.qualified, {})).text, "collision-2");

    const longTool = tools.find((tool) => tool.name === "x".repeat(90));
    assert.ok(longTool);
    assert.ok(longTool.qualified.length <= 64);
    assert.ok(parseQualified(longTool.qualified), "截断后的名称仍可解析");
    assert.equal((await registry.callTool(longTool.qualified, {})).text, "long-ok");

    assert.deepEqual(parseQualified("mcp__stdio-test__echo"), {
      server: "stdio-test",
      tool: "echo",
    });
    assert.equal(parseQualified("echo"), null);
    assert.equal(parseQualified("mcp__stdio-test__"), null);
    assert.equal(parseQualified("mcp__no-tool-part"), null);
    assert.equal(parseQualified("mcp__bad server__tool"), null);
    assert.equal(parseQualified(`mcp__s__${"t".repeat(60)}`), null);
  } finally {
    await registry.close();
  }
});

test("mcpToolDefinitions: qualified 名称、服务器前缀、空 schema 回落", () => {
  const tools: McpTool[] = [
    {
      server: "srv",
      name: "first",
      description: "does things",
      inputSchema: { type: "object", properties: { x: { type: "string" } } },
      qualified: "mcp__srv__first",
    },
    {
      server: "srv",
      name: "second",
      description: "",
      inputSchema: {},
      qualified: "mcp__srv__second",
    },
    {
      server: "srv",
      name: "third",
      description: "no schema",
      inputSchema: null,
      qualified: "mcp__srv__third",
    },
  ];
  const definitions = mcpToolDefinitions(tools);
  assert.equal(definitions.length, 3);
  assert.equal(definitions[0].type, "function");
  assert.equal(definitions[0].function.name, "mcp__srv__first");
  assert.equal(definitions[0].function.description, "[MCP server: srv] does things");
  assert.deepEqual(definitions[0].function.parameters, {
    type: "object",
    properties: { x: { type: "string" } },
  });
  assert.deepEqual(definitions[1].function.parameters, { type: "object", properties: {} });
  assert.deepEqual(definitions[2].function.parameters, { type: "object", properties: {} });
});

test("callTool: 未知工具与非法参数返回失败而不抛异常", async () => {
  const registry = new McpRegistry([stdioConfig()]);
  try {
    await registry.start();
    const unknown = await registry.callTool("mcp__nope__nothing", {});
    assert.equal(unknown.ok, false);
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /未知/);

    const badArgs = await registry.callTool("mcp__stdio-test__echo", "not-an-object");
    assert.equal(badArgs.ok, false);
    assert.match(badArgs.text, /JSON 对象/);

    const badTimeout = await registry.callTool("mcp__stdio-test__echo", { text: "x" }, { timeoutMs: 0 });
    assert.equal(badTimeout.ok, false);
    assert.match(badTimeout.text, /超时时间/);
  } finally {
    await registry.close();
  }
});

// ---------------------------------------------------------------------------
// HTTP transport
// ---------------------------------------------------------------------------

test("http: streamable HTTP 连接、listTools 与 callTool", async () => {
  const server = await startHttpMcpServer();
  const registry = new McpRegistry([
    { name: "http-test", type: "http", url: server.url, enabled: true, source: "test" },
  ]);
  try {
    await registry.start();
    const status = registry.status()[0];
    assert.equal(status.state, "ready", status.error ?? "");
    assert.equal(status.type, "http");

    const tools = await registry.listTools();
    const echo = tools.find((tool) => tool.qualified === "mcp__http-test__echo");
    assert.ok(echo, `缺少 HTTP echo 工具: ${JSON.stringify(tools)}`);

    const result = await registry.callTool("mcp__http-test__echo", { text: "hi" });
    assert.equal(result.ok, true, result.text);
    assert.equal(result.text, "http-echo:hi");
  } finally {
    await registry.close();
    await server.close();
  }
});

test("http: 连接失败错误包含 URL 且不泄露 headers", async () => {
  const port = await unusedPort();
  const secret = "super-secret-token-value";
  const registry = new McpRegistry([
    {
      name: "http-dead",
      type: "http",
      url: `http://127.0.0.1:${port}/mcp`,
      headers: { Authorization: `Bearer ${secret}` },
      enabled: true,
      source: "test",
    },
  ]);
  try {
    await registry.start();
    const status = registry.status()[0];
    assert.equal(status.state, "failed");
    assert.ok(status.error);
    assert.match(status.error ?? "", /http-dead/);
    assert.match(status.error ?? "", new RegExp(String(port)));
    assert.ok(!(status.error ?? "").includes(secret), "错误信息不得包含 header 凭据");
  } finally {
    await registry.close();
  }
});
