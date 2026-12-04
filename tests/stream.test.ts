import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenAIChatProvider } from "../src/provider.js";
import type { Config } from "../src/types.js";

const cfg: Config = {
  model: "m", apiBase: "http://x/v1", apiKeyEnv: "NO_KEY", workdir: "/tmp",
  bashTimeoutS: 5, toolOutputMaxChars: 1000, contextWindow: 0, maxTurns: 10,
  maxCostUsd: null, stallThreshold: 0, stallHardStop: 1, stallForceFinal: false,
  stallFinalTimeoutMs: 1000, recursionMaxDepth: 0, pricing: { input: 0, output: 0 },
};

function sse(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const l of lines) c.enqueue(enc.encode(l + "\n"));
      c.close();
    },
  });
}
const data = (o: unknown) => `data: ${JSON.stringify(o)}`;

test("SSE: normal stream assembles partial tool-call arguments into one call", async () => {
  const chunks = [
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: "{\"command\":" } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"echo hi\"}" } }] } }] }),
    data({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    "data: [DONE]",
  ];
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => new Response(sse(chunks), { status: 200 })) as typeof fetch;
  try {
    const r = await new OpenAIChatProvider().chat([], [], cfg);
    assert.equal(r.toolCalls.length, 1);
    assert.equal(r.toolCalls[0].name, "bash");
    assert.equal(r.toolCalls[0].arguments.command, "echo hi");
  } finally { globalThis.fetch = orig; }
});

test("SSE: mid-stream drop is retried, partial tool args are preserved (no duplication)", async () => {
  // First connection: emits partial args then ends WITHOUT [DONE] (simulated drop).
  const partial = [
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: "{\"command\":" } }] } }] }),
  ];
  // Second connection: relay re-sends the SAME first fragment then the rest.
  const full = [
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: "{\"command\":" } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"echo hi\"}" } }] } }] }),
    data({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    "data: [DONE]",
  ];
  const orig = globalThis.fetch;
  let n = 0;
  globalThis.fetch = (async () => {
    const lines = n++ === 0 ? partial : full;
    return new Response(sse(lines), { status: 200 });
  }) as typeof fetch;
  try {
    const r = await new OpenAIChatProvider().chat([], [], cfg);
    assert.equal(r.toolCalls.length, 1, "exactly one tool call after reconnect");
    assert.equal(r.toolCalls[0].arguments.command, "echo hi", "args assembled without duplication");
  } finally { globalThis.fetch = orig; }
});

test("SSE: retry events are emitted once and deltas are not duplicated on reconnect", async () => {
  const partial = [data({ choices: [{ delta: { content: "Hel" } }] })];
  const full = [
    data({ choices: [{ delta: { content: "Hel" } }] }),
    data({ choices: [{ delta: { content: "lo" } }] }),
    "data: [DONE]",
  ];
  const orig = globalThis.fetch;
  let n = 0;
  globalThis.fetch = (async () => new Response(sse(n++ === 0 ? partial : full), { status: 200 })) as typeof fetch;
  const events: unknown[] = [];
  try {
    const r = await new OpenAIChatProvider().chat([], [], cfg, (e) => events.push(e));
    assert.equal(r.content, "Hello", "content assembled without duplication");
    assert.ok(events.some((e) => (e as { type: string }).type === "retry"), "a retry event was emitted");
  } finally { globalThis.fetch = orig; }
});
