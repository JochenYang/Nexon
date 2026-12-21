import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import { MemoryTelemetryCollector, TelemetryContext } from "../src/telemetry.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

/** A provider that asks for one extra tool and then answers. */
function toolProvider(): Provider {
  let calls = 0;
  return {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        return {
          content: "calling the tool",
          toolCalls: [{ id: "call_1", name: "fake_tool", arguments: {} }],
          usage,
        };
      }
      return { content: "finished", toolCalls: [], usage };
    },
  };
}

test("agent telemetry: a turn produces a turn span and links its tool event to it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-telemetry-agent-"));
  try {
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const collector = new MemoryTelemetryCollector();
    const telemetry = new TelemetryContext({ collector });
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      provider: toolProvider(),
      home: path.join(root, "home"),
      telemetry,
      permissionMode: () => "full",
      extraTools: [{ type: "function", function: { name: "fake_tool", description: "test", parameters: { type: "object", properties: {} } } }],
      callTool: async () => ({ ok: true, text: "tool ran" }),
      configOverride: {
        workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 5, stallThreshold: 0,
        compactionKeepRecent: 4, contextWindow: 200_000,
      },
    });
    const result = await agent.send("go");
    assert.equal(result.status, "done");
    const spans = collector.listSpans();
    const turn = spans.find((span) => span.kind === "turn");
    assert.ok(turn, "a turn span was recorded");
    assert.equal(turn!.status, "ok");
    assert.equal(typeof turn!.attributes.model, "string");
    const toolEvents = collector.events().filter((event) => event.kind === "tool");
    assert.equal(toolEvents.length, 1);
    assert.equal(toolEvents[0]?.name, "tool_end");
    assert.equal(toolEvents[0]?.attributes.tool, "fake_tool");
    assert.equal(toolEvents[0]?.attributes.ok, true);
    assert.equal(toolEvents[0]?.spanId, turn!.id, "the tool event links to the turn span");
    assert.equal("args" in (toolEvents[0]?.attributes ?? {}), false, "no tool arguments enter telemetry");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
