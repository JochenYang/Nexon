import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config } from "../src/types.js";
import { saveSettings } from "../src/session.js";

function names(tools: unknown[]): string[] {
  return tools
    .map((tool) => {
      const fn = (tool as { function?: { name?: unknown } }).function;
      return typeof fn?.name === "string" ? fn.name : "";
    })
    .filter(Boolean);
}

test("disabled_tools leaves a tool out of the definitions and refuses a direct call", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-disabled-tools-"));
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const marker = path.join(root, "bash-ran.txt");
  saveSettings({ disabled_tools: ["bash", "fetch", "mcp__demo__ping"] }, root);

  const usage = { promptTokens: 1, completionTokens: 1 };
  const offered: string[][] = [];
  let calls = 0;
  let foreignCalls = 0;
  let gates = 0;

  const provider: Provider = {
    async chat(messages: ChatMessage[], tools: unknown[]) {
      calls += 1;
      offered.push(names(tools));
      if (calls === 1) {
        return {
          content: null,
          toolCalls: [
            { id: "b1", name: "bash", arguments: { command: `echo ran > "${marker}"` } },
            { id: "f1", name: "fetch", arguments: { url: "http://127.0.0.1:9/" } },
            { id: "m1", name: "mcp__demo__ping", arguments: {} },
          ],
          usage,
        };
      }
      const results = messages.filter((message) => message.role === "tool");
      assert.equal(results.length, 3, "each refused call has a tool result");
      for (const result of results) {
        assert.match(String(result.content), /disabled in settings \(disabled_tools\)/);
      }
      return { content: "done", toolCalls: [], usage };
    },
  };

  try {
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "try disabled tools",
      provider,
      home: root,
      configOverride: { workdir: work, apiBase: "http://x/v1", maxTurns: 4 },
      extraTools: [{
        type: "function",
        function: { name: "mcp__demo__ping", description: "p", parameters: { type: "object", properties: {} } },
      }],
      callTool: async () => {
        foreignCalls += 1;
        return { ok: true, text: "pong" };
      },
    });
    agent.setGate(async () => {
      gates += 1;
      return "allow";
    });

    const result = await agent.run();
    assert.equal(result.reply, "done");
    for (const tools of offered) {
      assert.ok(!tools.includes("bash"), "bash is not offered");
      assert.ok(!tools.includes("fetch"), "fetch is not offered");
      assert.ok(!tools.includes("mcp__demo__ping"), "the MCP tool is not offered");
      assert.ok(tools.includes("read"), "the other built-in tools are still offered");
    }
    assert.equal(fs.existsSync(marker), false, "the disabled bash command never ran");
    assert.equal(foreignCalls, 0, "the disabled MCP tool's runner was never called");
    assert.equal(gates, 0, "a disabled tool does not reach the gate");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
