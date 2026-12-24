import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { toolsSdkText } from "../src/code-sdk.js";
import { compileJsonSchema, parseJsonReply } from "../src/json-schema.js";
import type { Provider } from "../src/provider.js";
import { trustFolder } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const usage = { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 };

test("json schema: validates object, required, enum, ranges and local refs", () => {
  const schema = compileJsonSchema({
    type: "object",
    properties: {
      name: { type: "string", minLength: 1 },
      count: { type: "integer", minimum: 0, maximum: 5 },
      role: { enum: ["admin", "user"] },
      tags: { type: "array", items: { type: "string" }, maxItems: 2 },
      meta: { $ref: "#/$defs/meta" },
    },
    required: ["name", "count", "meta"],
    additionalProperties: false,
    $defs: {
      meta: { type: "object", properties: { on: { type: "boolean" } }, required: ["on"], additionalProperties: false },
    },
  });
  assert.deepEqual(schema.validate({ name: "a", count: 2, role: "admin", tags: ["x"], meta: { on: true } }), []);
  const bad = schema.validate({ name: "", count: 9, role: "root", tags: ["a", "b", "c"], meta: { on: "yes" }, extra: 1 });
  assert.ok(bad.some((line) => /at least 1 character/.test(line)), bad.join("; "));
  assert.ok(bad.some((line) => /<= 5/.test(line)), bad.join("; "));
  assert.ok(bad.some((line) => /enumerated values/.test(line)), bad.join("; "));
  assert.ok(bad.some((line) => /at most 2 item/.test(line)), bad.join("; "));
  assert.ok(bad.some((line) => /meta\/on: expected boolean/.test(line)), bad.join("; "));
  assert.ok(bad.some((line) => /unexpected property "extra"/.test(line)), bad.join("; "));
  assert.deepEqual(schema.validate({ name: "b", count: 0, meta: { on: false } }), []);
  assert.throws(() => compileJsonSchema({ type: "nonsense" }), /JSON Schema/);
  assert.throws(() => compileJsonSchema({ type: "object", properties: { x: { $ref: "#/missing" } } }), /\$ref/);
  assert.throws(() => compileJsonSchema({ type: "object", properties: { x: { $ref: 5 } } }), /\$ref must be a string/);
  // Keywords this validator does not enforce are refused instead of silently passing values.
  assert.throws(() => compileJsonSchema({ type: "string", pattern: "^[a-z]+$" }), /unsupported JSON Schema keyword "pattern"/);
  assert.throws(() => compileJsonSchema({ if: { type: "string" }, then: { minLength: 3 } }), /unsupported JSON Schema keyword "if"/);
  assert.throws(() => compileJsonSchema({ type: "object", propertyNames: { type: "string" } }), /unsupported JSON Schema keyword "propertyNames"/);
  assert.throws(() => compileJsonSchema({ type: "string", maxLength: "5" }), /non-negative integer/);
  assert.throws(() => compileJsonSchema({ type: "array", uniqueItems: "yes" }), /uniqueItems must be a boolean/);
  const unique = compileJsonSchema({ type: "array", uniqueItems: true, items: { type: "integer" } });
  const many = Array.from({ length: 205 }, (_, index) => index);
  assert.deepEqual(unique.validate(many), []);
  assert.match(unique.validate([...many, 0]).join("; "), /items must be unique/);
  const uniqueAny = compileJsonSchema({ type: "array", uniqueItems: true });
  assert.match(uniqueAny.validate([{ a: 1, b: 2 }, { b: 2, a: 1 }]).join("; "), /items must be unique/, "object key order alone is still a duplicate");
  assert.deepEqual(uniqueAny.validate([{ a: 1, b: 2 }, { a: 1, b: 3 }]), []);
  const tuple = compileJsonSchema({ type: "array", prefixItems: [{ type: "string" }], additionalItems: false });
  assert.deepEqual(tuple.validate(["a"]), []);
  assert.match(tuple.validate(["a", 123]).join("; "), /no value is allowed here/);
  // A recursive schema resolves at compile time, and validation of one nested value stays finite.
  const tree = compileJsonSchema({
    type: "object",
    properties: { value: { type: "string" }, children: { type: "array", items: { $ref: "#" } } },
    required: ["value"],
  });
  assert.deepEqual(tree.validate({ value: "a", children: [{ value: "b", children: [] }] }), []);
  assert.match(tree.validate({ value: "a", children: [{ value: 3 }] }).join("; "), /children\/0\/value: expected string/);
});

test("json schema: parses a reply wrapped in one code fence", () => {
  assert.deepEqual(parseJsonReply('```json\n{"ok":true}\n```'), { ok: true, value: { ok: true } });
  assert.deepEqual(parseJsonReply('{"ok":false}'), { ok: true, value: { ok: false } });
  assert.equal(parseJsonReply("not json").ok, false);
  assert.equal(parseJsonReply("  ").ok, false);
});

test("json reply: long whitespace after an opening fence does not backtrack", () => {
  const started = Date.now();
  const result = parseJsonReply(`\`\`\`json${" ".repeat(20_000)}x`);
  assert.equal(result.ok, false);
  assert.ok(Date.now() - started < 300, "fence stripping must be linear time");
});

test("json schema: a deeply nested schema is refused as a schema error", () => {
  let node: unknown = { type: "string" };
  for (let i = 0; i < 400; i += 1) node = { type: "array", items: node };
  assert.throws(() => compileJsonSchema(node), /nests too deeply/);
});

test("SDK guidance: helpers carry the usage rule and llm schema documentation", () => {
  const definition = {
    type: "function",
    function: { name: "read", description: "reads", parameters: { type: "object", properties: {} } },
  };
  const text = toolsSdkText([definition], { codeHelpers: true });
  assert.match(text, /schema\?: object/);
  assert.match(text, /Use `agent\(\)` only when the person asks for parallel sub-agents/);
  assert.match(text, /use `llm\(\)` to classify, extract, summarize or verify/);
  assert.match(text, /retried up to `retries` times/);
});

/** Runs one code script with a scripted provider; structured replies answer llm() calls. */
async function runLlmScript(
  code: string,
  structuredReplies: string[],
  options: { retries?: number } = {},
): Promise<{ output: string; modelCalls: number; inputTokens: number; outputTokens: number; llmRequests: ChatMessage[][] }> {
  const home = tmp("nexon-llm-schema-home-");
  const cwd = tmp("nexon-llm-schema-cwd-");
  try {
    trustFolder(cwd, home);
    let codeSent = false;
    let llmIndex = 0;
    const llmRequests: ChatMessage[][] = [];
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        const structured = messages.some((message) => (
          typeof message.content === "string"
          && message.role === "user"
          && message.content.includes("Return only a JSON value that matches this JSON Schema")
        ));
        if (structured) {
          llmRequests.push(messages);
          const reply = structuredReplies[llmIndex] ?? "{}";
          llmIndex += 1;
          return { content: reply, toolCalls: [], usage };
        }
        if (!codeSent) {
          codeSent = true;
          return {
            content: null,
            toolCalls: [{ id: "c1", name: "code", arguments: { code } }],
            usage,
          };
        }
        return { content: "done", toolCalls: [], usage };
      },
    };
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "session"),
      task: "schema helper",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "code") {
          outputs.push(String((data as { output?: unknown }).output ?? ""));
        }
      },
    });
    agent.setGate(async () => "allow");
    try {
      await agent.run();
      return {
        output: outputs[0] ?? "",
        modelCalls: agent.meta.modelCalls,
        inputTokens: agent.meta.inputTokens,
        outputTokens: agent.meta.outputTokens,
        llmRequests,
      };
    } finally {
      agent.dispose();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

test("llm schema: returns the parsed value and retries with the validation errors", async () => {
  const schema = '{"type":"object","properties":{"count":{"type":"integer"}},"required":["count"],"additionalProperties":false}';
  const code = `
    const v = await llm("count the items", { schema: ${schema} });
    result = typeof v + "|" + v.count;
  `;
  const run = await runLlmScript(code, ['{"count":"two"}', "```json\n{\"count\":2}\n```"]);
  assert.match(run.output, /\[result\]\nobject\|2/);
  assert.equal(run.llmRequests.length, 2, "one retry after the schema mismatch");
  assert.ok(run.llmRequests[0]!.some((message) => typeof message.content === "string" && message.content.includes('"required":["count"]')), "the schema goes with the request");
  const retryText = String(run.llmRequests[1]!.at(-1)?.content ?? "");
  assert.match(retryText, /did not match the JSON Schema/);
  assert.match(retryText, /count: expected integer/);
  assert.equal(run.modelCalls, 4, "two main calls and two llm attempts are all counted");
  assert.equal(run.inputTokens, 40, "every attempt's prompt tokens are accounted");
  assert.equal(run.outputTokens, 16, "every attempt's completion tokens are accounted");
});

test("llm schema: retries outside 0-3 is refused before a model call", async () => {
  const schema = '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}';
  const code = `
    let message = "";
    try { await llm("answer", { schema: ${schema}, retries: 4 }); } catch (err) { message = String(err.message); }
    result = message;
  `;
  const run = await runLlmScript(code, ["never"]);
  assert.match(run.output, /retries must be an integer from 0 to 3/);
  assert.equal(run.llmRequests.length, 0);
  assert.equal(run.modelCalls, 2, "only the main conversation's two calls");
});

test("llm schema: the per-run model-call attempt budget caps retries across calls", async () => {
  const schema = '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}';
  const code = `
    const messages = [];
    for (let i = 0; i < 5; i += 1) {
      try { await llm("answer " + i, { schema: ${schema}, retries: 3 }); }
      catch (err) { messages.push(String(err.message)); }
    }
    result = messages.join(" | ");
  `;
  const run = await runLlmScript(code, Array.from({ length: 20 }, () => "not json"));
  assert.match(run.output, /model-call attempt budget \(16 attempts\)/);
  assert.equal(run.llmRequests.length, 16, "no provider call starts after the attempt budget is spent");
  assert.equal(run.modelCalls, 18, "two main calls plus sixteen llm attempts");
});

test("llm schema: an invalid schema fails before spending a model call", async () => {
  const code = `
    let message = "";
    try { await llm("x", { schema: { type: "nonsense" } }); } catch (err) { message = String(err.message); }
    result = message;
  `;
  const run = await runLlmScript(code, ["never"]);
  assert.match(run.output, /schema is not a JSON Schema this runtime can validate/);
  assert.equal(run.llmRequests.length, 0, "no structured call reached the provider");
  assert.equal(run.modelCalls, 2, "only the main conversation's two calls");
});

test("llm schema: retries 0 fails after one attempt with the reason", async () => {
  const schema = '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}';
  const code = `
    let message = "";
    try { await llm("answer", { schema: ${schema}, retries: 0 }); } catch (err) { message = String(err.message); }
    result = message;
  `;
  const run = await runLlmScript(code, ["not json"]);
  assert.match(run.output, /did not match the schema after 1 attempt/);
  assert.match(run.output, /not valid JSON/);
  assert.equal(run.llmRequests.length, 1);
  assert.equal(run.modelCalls, 3, "main call, one llm attempt, final main call");
});
