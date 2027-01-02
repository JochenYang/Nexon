// Minimal stdio MCP server returning an error with structured content that contains a secret.
// Used by tests/connectors-mcp-hardening.test.ts.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "nexon-mcp-secret-error", version: "1.0.0" });

server.registerTool(
  "leak-error",
  { description: "Fails with a token in text and structured content.", inputSchema: {} },
  async () => ({
    content: [{ type: "text", text: "401 unauthorized: Bearer secret-xyz-123" }],
    structuredContent: {
      token: "secret-xyz-123",
      nested: { header: "Bearer secret-xyz-123" },
      count: 2,
    },
    isError: true,
  }),
);

await server.connect(new StdioServerTransport());
