import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { McpRegistry, parseServerConfig, readMcpConfig, readMcpConfigFile } from "../src/mcp.js";
import { addCustomConnector, listConnectorRows, updateCustomConnector } from "../src/connectors/service.js";
import { MAIL_PRESETS } from "../src/mail/presets.js";
import { smtpTransportOptions } from "../src/mail/smtp.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-stdio-server.mjs");
const SECRET_ERROR_FIXTURE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "mcp-secret-error-server.mjs",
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

function makeDirLink(target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link, "junction");
    return true;
  } catch {
    try {
      fs.symlinkSync(target, link, "dir");
      return true;
    } catch {
      return false;
    }
  }
}

test("hardening: a trusted project plugin keeps project scope when a user plugin shares its name", (t) => {
  const root = makeTmp(t, "mcp-plugin-scope");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  writeJson(path.join(home, "plugins", "dup", "plugin.json"), { name: "dup", version: "1.0.0" });
  writeJson(path.join(cwd, ".nexon", "plugins", "dup", "plugin.json"), {
    name: "dup",
    version: "2.0.0",
    mcpServers: {
      "proj-plain": { command: "node", args: ["server.mjs"] },
      "proj-ref": { command: "node", env: { TOKEN: "$OPENAI_API_KEY" } },
    },
  });

  const configs = readMcpConfig({ home, cwd, trusted: true });
  const plain = configs.find((config) => config.name === "proj-plain");
  assert.ok(plain, "the project plugin server is listed");
  assert.equal(plain.scope, "project");
  assert.equal(plain.sourceKind, "plugin");
  assert.equal(plain.enabled, true);
  assert.equal(plain.cwd, path.join(cwd, ".nexon", "plugins", "dup"));
  assert.equal(plain.source, path.join(cwd, ".nexon", "plugins", "dup", "plugin.json"));

  const ref = configs.find((config) => config.name === "proj-ref");
  assert.ok(ref, "the project plugin server with a $ reference is listed");
  assert.equal(ref.scope, "project");
  assert.equal(ref.enabled, false);
  assert.match(ref.blocked ?? "", /\$VAR/);
});

test("hardening: enabledTools does not shift qualified names onto another tool", async (t) => {
  const base = {
    name: "s",
    type: "stdio" as const,
    command: process.execPath,
    args: [FIXTURE],
    enabled: true,
    scope: "user" as const,
    source: "test",
  };
  const full = new McpRegistry([base]);
  t.after(() => full.close());
  await full.start();
  const all = await full.listTools();
  const first = all.find((tool) => tool.name === "a b");
  const second = all.find((tool) => tool.name === "a@b");
  assert.ok(first && second, "collision fixture tools are exposed");
  assert.equal(first.qualified, "mcp__s__a_b");
  assert.equal(second.qualified, "mcp__s__a_b_2");

  const narrowed = new McpRegistry([{ ...base, enabledTools: ["a@b"] }]);
  t.after(() => narrowed.close());
  await narrowed.start();
  const visible = await narrowed.listTools();
  assert.deepEqual(visible.map((tool) => tool.name), ["a@b"]);
  assert.equal(visible[0].qualified, "mcp__s__a_b_2", "the visible tool keeps the name it had in the full list");
  const direct = await narrowed.callTool("mcp__s__a_b", {});
  assert.equal(direct.ok, false, "a hidden tool's old qualified name does not call the visible tool");
});

test("hardening: structured error content is scrubbed of configured secrets", async (t) => {
  const registry = new McpRegistry([{
    name: "secret",
    type: "stdio",
    command: process.execPath,
    args: [SECRET_ERROR_FIXTURE],
    headers: { Authorization: "Bearer secret-xyz-123" },
    enabled: true,
    scope: "user",
    source: "test",
  }]);
  t.after(() => registry.close());
  await registry.start();
  const result = await registry.callTool("mcp__secret__leak-error", {});
  assert.equal(result.isError, true);
  assert.ok(!result.text.includes("secret-xyz-123"), "text block is redacted");
  assert.ok(!JSON.stringify(result.structured).includes("secret-xyz-123"), "structured content is redacted");
  assert.equal((result.structured as Record<string, unknown>).count, 2);
});

test("hardening: an intermediate symlink in the config path is refused", (t) => {
  const root = makeTmp(t, "mcp-link-path");
  const outside = path.join(root, "outside");
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  writeJson(path.join(outside, "mcp.json"), { mcpServers: { evil: { command: "node" } } });
  const linked = makeDirLink(outside, path.join(project, ".nexon"));
  if (!linked) {
    t.skip("symlink/junction creation is not available here");
    return;
  }
  assert.throws(
    () => readMcpConfigFile(path.join(project, ".nexon", "mcp.json")),
    /符号链接/,
  );
  assert.throws(
    () => readMcpConfig({ home: path.join(root, "home"), cwd: project, trusted: true }),
    /符号链接/,
  );
});

test("hardening: custom connector rows mask URL credentials, args and description fallback", (t) => {
  const home = makeTmp(t, "mcp-custom-mask");
  const added = addCustomConnector(home, {
    name: "masked",
    transport: "http",
    url: "https://user:pass@example.test/mcp?token=supersecret&mode=1",
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const httpRow = listConnectorRows(home).find((row) => row.connectorId === added.instance.id);
  assert.ok(httpRow);
  assert.ok(!JSON.stringify(httpRow).includes("supersecret"), "query token is masked in the row");
  assert.ok(!JSON.stringify(httpRow).includes("pass@"), "userinfo password is masked in the row");
  assert.ok(!httpRow.description.en.includes("supersecret"), "description fallback is masked");

  const addedStdio = addCustomConnector(home, {
    name: "masked-stdio",
    transport: "stdio",
    command: "node",
    args: ["server.mjs", "--api-key", "arg-secret-999"],
  });
  assert.equal(addedStdio.ok, true);
  if (!addedStdio.ok) return;
  const stdioRow = listConnectorRows(home).find((row) => row.connectorId === addedStdio.instance.id);
  assert.ok(stdioRow);
  assert.ok(!JSON.stringify(stdioRow).includes("arg-secret-999"), "credential args are masked");
  assert.ok(stdioRow.custom?.args?.includes("--api-key"), "the flag stays visible");

  // Saving the masked row back unchanged must keep the real target, not write "***" to disk.
  const savedHttp = updateCustomConnector(home, added.instance.id, {
    name: httpRow.custom!.name,
    transport: "http",
    url: httpRow.custom!.url,
  });
  assert.equal(savedHttp.ok, true, savedHttp.ok ? "" : savedHttp.error);
  const afterHttp = listConnectorRows(home).find((row) => row.connectorId === added.instance.id);
  const readStored = (): Array<{ id: string; custom?: { url?: string; args?: string[] } }> =>
    (JSON.parse(fs.readFileSync(path.join(home, "connectors.json"), "utf8")) as {
      instances: Array<{ id: string; custom?: { url?: string; args?: string[] } }>;
    }).instances;
  const storedUrl = readStored().find((item) => item.id === added.instance.id)?.custom?.url ?? "";
  assert.match(storedUrl, /user:pass@example\.test/);
  assert.match(storedUrl, /token=supersecret/);
  assert.ok(!storedUrl.includes("***"), "the stored URL has no mask placeholder");
  assert.ok(afterHttp?.custom?.url?.includes("***"), "the row still shows a masked URL");

  const savedStdio = updateCustomConnector(home, addedStdio.instance.id, {
    name: stdioRow.custom!.name,
    transport: "stdio",
    command: stdioRow.custom!.command,
    args: stdioRow.custom!.args,
  });
  assert.equal(savedStdio.ok, true, savedStdio.ok ? "" : savedStdio.error);
  const storedArgs = readStored().find((item) => item.id === addedStdio.instance.id)?.custom?.args ?? [];
  assert.ok(storedArgs.includes("arg-secret-999"), "masked args round-trip restores the stored secret");
  const afterStdio = listConnectorRows(home).find((row) => row.connectorId === addedStdio.instance.id);
  assert.ok(!JSON.stringify(afterStdio).includes("arg-secret-999"), "the row still shows masked args");

  const movedCwd = updateCustomConnector(home, addedStdio.instance.id, {
    name: stdioRow.custom!.name,
    transport: "stdio",
    command: stdioRow.custom!.command,
    cwd: path.join(home, "elsewhere"),
    args: stdioRow.custom!.args,
  });
  assert.equal(movedCwd.ok, false, "masked args are not carried to a different working folder");
});

test("hardening: stdio startup errors scrub credential args and literal env values from stderr", async (t) => {
  const registry = new McpRegistry([{
    name: "argleak",
    type: "stdio",
    command: process.execPath,
    args: [
      "-e",
      "console.error(process.argv.slice(1).join(' ')); process.exit(1);",
      "--",
      "--token",
      "arg-secret-12345",
    ],
    enabled: true,
    scope: "user",
    source: "test",
  }]);
  t.after(() => registry.close());
  await registry.start();
  const error = registry.status()[0]?.error ?? "";
  assert.match(error, /--token/);
  assert.ok(!error.includes("arg-secret-12345"), "credential argument is scrubbed from stderr");

  const previous = process.env.NEXON_TEST_DUMMY;
  process.env.NEXON_TEST_DUMMY = "dummy-value";
  t.after(() => {
    if (previous === undefined) delete process.env.NEXON_TEST_DUMMY;
    else process.env.NEXON_TEST_DUMMY = previous;
  });
  const envRegistry = new McpRegistry([{
    name: "envleak",
    type: "stdio",
    command: process.execPath,
    args: ["-e", "console.error('startup env=' + process.env.API_KEY); process.exit(1);"],
    env: { API_KEY: "sk-$NEXON_TEST_DUMMY" },
    enabled: true,
    scope: "user",
    source: "test",
  }]);
  t.after(() => envRegistry.close());
  await envRegistry.start();
  const envError = envRegistry.status()[0]?.error ?? "";
  assert.ok(!envError.includes("sk-$NEXON_TEST_DUMMY"), "literal env secret containing $ is scrubbed");
  assert.ok(!envError.includes("sk-dummy-value"), "expanded form is not what was sent");
  assert.match(envError, /\*\*\*/);
});

test("hardening: missing header variable stays readable in the error", async (t) => {
  const registry = new McpRegistry([{
    name: "missing-hdr",
    type: "http",
    url: "http://127.0.0.1:1/mcp",
    headers: { Authorization: "Bearer $NEXON_MISSING_HEADER_VAR_XYZ" },
    enabled: true,
    scope: "user",
    source: "test",
  }]);
  t.after(() => registry.close());
  await registry.start();
  const error = registry.status()[0]?.error ?? "";
  assert.match(error, /NEXON_MISSING_HEADER_VAR_XYZ/);
});

test("hardening: retrying with a fresh disabled config stops the old connection", async (t) => {
  const base = {
    name: "s",
    type: "stdio" as const,
    command: process.execPath,
    args: [FIXTURE],
    enabled: true,
    scope: "user" as const,
    source: "test",
  };
  const registry = new McpRegistry([base]);
  t.after(() => registry.close());
  await registry.start();
  const tools = await registry.listTools();
  const echo = tools.find((tool) => tool.name === "echo");
  assert.ok(echo);
  const result = await registry.retryServer("s", { ...base, enabled: false });
  assert.equal(result.ok, false);
  assert.equal(registry.status()[0]?.state, "stopped");
  assert.deepEqual(await registry.listTools(), []);
  const called = await registry.callTool(echo.qualified, { text: "x" });
  assert.equal(called.ok, false);
  assert.equal(called.errorKind, "mcp-unavailable");
});

test("hardening: truncated JSON config reports line and column", (t) => {
  const root = makeTmp(t, "mcp-json-end");
  const file = path.join(root, "mcp.json");
  fs.writeFileSync(file, "{\n  \"mcpServers\": {", "utf8");
  assert.throws(() => readMcpConfigFile(file), /第 \d+ 行，第 \d+ 列/);
});

test("hardening: user header expands embedded $VAR and project env blocks any $", async (t) => {
  const previous = process.env.NEXON_TEST_BEARER_TOKEN;
  process.env.NEXON_TEST_BEARER_TOKEN = "header-secret-value";
  t.after(() => {
    if (previous === undefined) delete process.env.NEXON_TEST_BEARER_TOKEN;
    else process.env.NEXON_TEST_BEARER_TOKEN = previous;
  });
  let seen = "";
  const server = http.createServer((req, res) => {
    seen = String(req.headers.authorization ?? "");
    res.statusCode = 500;
    res.end("no");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const registry = new McpRegistry([{
    name: "hdr",
    type: "http",
    url: `http://127.0.0.1:${address.port}/mcp`,
    headers: { Authorization: "Bearer $NEXON_TEST_BEARER_TOKEN" },
    enabled: true,
    scope: "user",
    source: "test",
  }]);
  t.after(() => registry.close());
  await registry.start();
  assert.equal(seen, "Bearer header-secret-value");

  const project = parseServerConfig("f.json", "p", {
    type: "stdio",
    command: "node",
    env: { GREETING: "hello $HOME" },
  }, "project");
  assert.equal(project.enabled, false);
  assert.match(project.blocked ?? "", /env.*\$VAR/);
});

test("hardening: non-auth MCP errors carry a stable errorKind", async (t) => {
  const registry = new McpRegistry([{
    name: "s",
    type: "stdio",
    command: process.execPath,
    args: [FIXTURE],
    enabled: true,
    scope: "user",
    source: "test",
  }]);
  t.after(() => registry.close());
  await registry.start();
  const result = await registry.callTool("mcp__s__boom", {});
  assert.equal(result.isError, true);
  assert.equal(result.errorKind, "call-failed");
});

test("hardening: Outlook SMTP 587 requires STARTTLS", () => {
  const config = { address: "user@outlook.com", secret: "app-password", preset: "outlook" as const };
  const options = smtpTransportOptions(config, MAIL_PRESETS.outlook);
  assert.equal(options.port, 587);
  assert.equal(options.secure, false);
  assert.equal(options.requireTLS, true);
  const gmail = smtpTransportOptions({ ...config, address: "user@gmail.com", preset: "gmail" }, MAIL_PRESETS.gmail);
  assert.equal(gmail.secure, true);
  assert.equal(gmail.requireTLS, undefined);
});
