/**
 * Starter templates for tool-providing Nexon plugins (Phase 1 of `docs/plans/plugin-runtime.md`).
 *
 * These templates introduce no new host runtime: they package standard stdio MCP servers alongside
 * `plugin.json` so authors can add tools with zero external dependencies (Node ESM) or FastMCP
 * (Python). Credentials always flow through `$VAR` references in `env`, never hardcoded literals.
 */

export interface TemplateFile {
  /** Path relative to the plugin root, using `/` separators. */
  path: string;
  content: string;
}

const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function assertTemplateName(name: string): string {
  const trimmed = name.trim();
  if (!SAFE_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid plugin template name: ${JSON.stringify(name)}`);
  }
  return trimmed;
}

/**
 * Zero-dependency Node ESM stdio MCP server implementing newline-delimited JSON-RPC 2.0 for
 * `initialize`, `tools/list`, `tools/call`, and `ping`. Runs directly on Node >= 20 with no
 * `npm install` step required.
 */
export function nodeMcpServerSource(serverName: string): string {
  const name = assertTemplateName(serverName);
  return `import readline from "node:readline";

const SERVER_INFO = { name: ${JSON.stringify(name)}, version: "0.1.0" };
const PROTOCOL_VERSION = "2024-11-05";

const TOOLS = [
  {
    name: "echo",
    description: "Return the provided text unchanged (starter MCP tool).",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to echo back." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
];

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

function handle(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== null;
  if (!hasId) return; // Notification (e.g. notifications/initialized)

  switch (msg.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    case "ping":
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    case "tools/list":
      send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
      return;
    case "tools/call": {
      const toolName = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      if (toolName === "echo") {
        const text = typeof args.text === "string" ? args.text : "";
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text }] },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: \`Unknown tool: \${String(toolName)}\` },
      });
      return;
    }
    default:
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: \`Method not found: \${String(msg.method)}\` },
      });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handle(JSON.parse(trimmed));
  } catch (err) {
    send({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" },
    });
  }
});
`;
}

export function buildMcpNodeTemplate(name: string, options?: { description?: string }): TemplateFile[] {
  const pluginName = assertTemplateName(name);
  const description = options?.description?.trim()
    || `Starter zero-dependency Node ESM MCP tool plugin (${pluginName}).`;
  const manifest = {
    name: pluginName,
    version: "0.1.0",
    description,
    capabilities: ["mcp"],
    mcpServers: {
      [pluginName]: {
        type: "stdio",
        command: "node",
        args: ["server.mjs"],
      },
    },
  };
  const readme = `# ${pluginName}

${description}

## Requirements

- Node.js >= 20 (zero npm dependencies required for the starter server).
- If you add npm dependencies or switch to \`npx\`, mainland China users can enable the \`npmmirror\` option in Plugins → Filter (or set \`npm_config_registry=https://registry.npmmirror.com\`).

## Credentials

Never hardcode secrets in \`plugin.json\` or source files. Reference host environment variables with \`$VAR\`, for example:

\`\`\`json
"env": {
  "MY_API_KEY": "$MY_API_KEY"
}
\`\`\`

## Security & Install

Validate and preview before installing. Installed plugins start switched off — enable them in Plugins → Installed after reviewing the exact command and arguments shown in the preview.
`;
  return [
    { path: "plugin.json", content: JSON.stringify(manifest, null, 2) + "\n" },
    { path: "server.mjs", content: nodeMcpServerSource(pluginName) },
    { path: "README.md", content: readme },
  ];
}

export function buildMcpPythonTemplate(name: string, options?: { description?: string }): TemplateFile[] {
  const pluginName = assertTemplateName(name);
  const description = options?.description?.trim()
    || `Starter Python FastMCP stdio tool plugin (${pluginName}).`;
  const manifest = {
    name: pluginName,
    version: "0.1.0",
    description,
    capabilities: ["mcp"],
    mcpServers: {
      [pluginName]: {
        type: "stdio",
        command: "python",
        args: ["server.py"],
      },
    },
  };
  const serverPy = `"""Starter stdio MCP server built with FastMCP.

Install once inside your environment:
    pip install mcp
    # Or in mainland China:
    pip install -i https://pypi.tuna.tsinghua.edu.cn/simple mcp
"""

from mcp.server.fastmcp import FastMCP

mcp = FastMCP(${JSON.stringify(pluginName)})


@mcp.tool()
def echo(text: str) -> str:
    """Return the provided text unchanged (starter MCP tool)."""
    return text


if __name__ == "__main__":
    mcp.run(transport="stdio")
`;
  const readme = `# ${pluginName}

${description}

## Requirements

- Python >= 3.10 with \`mcp\` installed (\`pip install mcp\`; mainland China mirror: \`pip install -i https://pypi.tuna.tsinghua.edu.cn/simple mcp\`).

## Credentials

Never hardcode secrets in \`plugin.json\` or Python files. Reference host environment variables with \`$VAR\` in \`mcpServers.<name>.env\`.
`;
  return [
    { path: "plugin.json", content: JSON.stringify(manifest, null, 2) + "\n" },
    { path: "server.py", content: serverPy },
    { path: "README.md", content: readme },
  ];
}

/**
 * Starter template for a Node subprocess runtime plugin (`capabilities: ["runtime"]`).
 * Demonstrates tool registration, scoped config reads, redacted host logging, and event handling.
 */
export function buildRuntimeNodeTemplate(name: string, options?: { description?: string }): TemplateFile[] {
  const pluginName = assertTemplateName(name);
  const description = options?.description?.trim()
    || `Starter Node runtime plugin (${pluginName}).`;
  const manifest = {
    name: pluginName,
    version: "0.1.0",
    description,
    capabilities: ["runtime"],
    runtime: {
      entry: "dist/index.mjs",
      engine: "node",
      permissions: ["tools:register", "events:read", "config:read"],
      config: {
        greetingPrefix: "hello",
      },
      timeoutMs: 5000,
    },
  };
  const entry = `import readline from "node:readline";

let nextId = 1;
let prefix = "hello";

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function callHost(method, params) {
  send({ jsonrpc: "2.0", id: nextId++, method, params });
}

function handle(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
  if (typeof msg.method !== "string") {
    if (msg.result && typeof msg.result.value === "string") {
      prefix = msg.result.value;
    }
    return;
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== null;
  switch (msg.method) {
    case "runtime/initialize":
      if (msg.params?.config && typeof msg.params.config.greetingPrefix === "string") {
        prefix = msg.params.config.greetingPrefix;
      }
      callHost("host/tools.register", {
        name: "greet",
        description: "Return a greeting using the plugin's scoped config prefix.",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
          additionalProperties: false,
        },
        risk: "read",
      });
      callHost("host/log", { level: "info", message: "runtime plugin initialized" });
      if (hasId) send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
      return;
    case "runtime/health":
      if (hasId) send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
      return;
    case "tools/call": {
      const target = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      if (target === "greet") {
        const who = typeof args.name === "string" ? args.name : "world";
        if (hasId) send({ jsonrpc: "2.0", id: msg.id, result: { text: \`\${prefix}, \${who}!\` } });
        return;
      }
      if (hasId) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: \`Unknown tool: \${String(target)}\` } });
      return;
    }
    case "events/dispatch":
      callHost("host/log", { level: "debug", message: \`event: \${String(msg.params?.event)}\` });
      return;
    case "runtime/shutdown":
      if (hasId) send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
      process.exit(0);
      return;
    default:
      if (hasId) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: \`Unknown method: \${msg.method}\` } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handle(JSON.parse(trimmed));
  } catch (err) {
    callHost("host/log", { level: "error", message: err instanceof Error ? err.message : "parse error" });
  }
});
`;
  const readme = `# ${pluginName}

${description}

## Runtime contract

Declares \`capabilities: ["runtime"]\` with entry \`dist/index.mjs\` and explicit permissions
(\`tools:register\`, \`events:read\`, \`config:read\`). Runs in its own Node subprocess with a
minimal inherited environment; it runs with your user privileges, so install runtime plugins only
from authors you trust.
`;
  return [
    { path: "plugin.json", content: JSON.stringify(manifest, null, 2) + "\n" },
    { path: "dist/index.mjs", content: entry },
    { path: "README.md", content: readme },
  ];
}
