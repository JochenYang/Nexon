// Minimal stdio MCP server used by tests/mcp.test.ts.
// It only exercises the protocol plumbing; it is not part of the product.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "nexon-mcp-fixture", version: "1.0.0" });

const text = (value) => ({ content: [{ type: "text", text: value }] });

server.registerTool(
  "echo",
  { description: "Echo the text argument back.", inputSchema: { text: z.string() } },
  async ({ text: value }) => text(`echo:${value}`),
);

server.registerTool(
  "boom",
  { description: "Always reports an error.", inputSchema: { text: z.string().optional() } },
  async () => ({ content: [{ type: "text", text: "boom: intentional failure" }], isError: true }),
);

server.registerTool(
  "sleep",
  { description: "Sleeps before answering, for timeout tests.", inputSchema: { ms: z.number().optional() } },
  async ({ ms }) => {
    await new Promise((resolve) => setTimeout(resolve, ms ?? 30_000));
    return text("slept");
  },
);

server.registerTool(
  "env",
  { description: "Return an environment variable as key=value.", inputSchema: { key: z.string() } },
  async ({ key }) => text(`${key}=${process.env[key] ?? ""}`),
);

// Names that need sanitizing; the last two collide after sanitizing.
server.registerTool(
  "weird name/with:chars",
  { description: "Tool whose name needs sanitizing.", inputSchema: {} },
  async () => text("weird-ok"),
);
server.registerTool(
  "a b",
  { description: "First collision candidate.", inputSchema: {} },
  async () => text("collision-1"),
);
server.registerTool(
  "a@b",
  { description: "Second collision candidate.", inputSchema: {} },
  async () => text("collision-2"),
);
server.registerTool(
  "x".repeat(90),
  { description: "Tool with an over-long name.", inputSchema: {} },
  async () => text("long-ok"),
);

await server.connect(new StdioServerTransport());
