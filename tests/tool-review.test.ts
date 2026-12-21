import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import type { ToolReviewMetrics, ToolReviewPort } from "../src/tool-review.js";
import type { ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class OneToolProvider implements Provider {
  private call = 0;
  constructor(private readonly name: string, private readonly args: Record<string, unknown>) {}
  async chat(): Promise<ModelReply> {
    this.call += 1;
    if (this.call === 1) {
      return {
        content: null,
        toolCalls: [{ id: "tool_1", name: this.name, arguments: this.args }],
        usage: { promptTokens: 8, completionTokens: 4, cachedPromptTokens: 0 },
      };
    }
    return { content: "done", toolCalls: [], usage: { promptTokens: 8, completionTokens: 4, cachedPromptTokens: 0 } };
  }
}

interface RunOptions {
  tool: string;
  args: Record<string, unknown>;
  files?: Record<string, string>;
  review?: ToolReviewPort;
}

async function runOne(options: RunOptions): Promise<{
  agent: Agent;
  events: Array<{ kind: string; data: Record<string, unknown> }>;
  toolMessage: string;
  gateCalls: number;
  dir: string;
}> {
  const dir = tmp("nexon-tool-review-");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  for (const [name, content] of Object.entries(options.files ?? {})) {
    fs.writeFileSync(path.join(work, name), content, "utf8");
  }
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const agent = new Agent({
    sessionDir: path.join(dir, "session"),
    task: "run one tool",
    provider: new OneToolProvider(options.tool, options.args),
    home: path.join(dir, "home"),
    configOverride: { workdir: work, stallThreshold: 0 },
    ...(options.review ? { toolReview: options.review } : {}),
    onEvent: (kind, data) => events.push({ kind, data: data as Record<string, unknown> }),
  });
  let gateCalls = 0;
  agent.setGate(async () => {
    gateCalls += 1;
    return "allow";
  });
  assert.equal((await agent.run()).status, "done");
  const toolMessage = agent.transcript.get().find((message) => message.role === "tool");
  const text = typeof toolMessage?.content === "string"
    ? toolMessage.content
    : Array.isArray(toolMessage?.content)
      ? toolMessage!.content.map((part) => (part.type === "text" ? part.text : "")).join("")
      : "";
  return { agent, events, toolMessage: text, gateCalls, dir };
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test("tool review: disabled by default, with no events and zero metrics", async () => {
  const result = await runOne({ tool: "read", args: { path: "note.txt" }, files: { "note.txt": "hello" } });
  try {
    assert.match(result.toolMessage, /hello/);
    assert.deepEqual(result.agent.toolReviewMetrics(), {
      inputReviews: 0,
      inputBlocked: 0,
      inputRedacted: 0,
      resultReviews: 0,
      resultBlocked: 0,
      resultRedacted: 0,
      errors: 0,
      durationMs: 0,
    });
    assert.equal(result.events.some((event) => event.kind === "tool_review"), false);
    assert.equal((result.agent.meta as unknown as Record<string, unknown>).tool_review, undefined);
    assert.equal(result.gateCalls, 1);
  } finally {
    cleanup(result.dir);
  }
});

test("tool review: an input denial stops the tool before the gate and records blocked metrics", async () => {
  const reviews: Array<{ tool: string; args: unknown }> = [];
  const result = await runOne({
    tool: "read",
    args: { path: "secret.txt" },
    files: { "secret.txt": "TOP SECRET" },
    review: {
      reviewToolInput: async (request) => {
        reviews.push(request);
        return { action: "deny", reason: "no secrets in the model context" };
      },
    },
  });
  try {
    assert.deepEqual(reviews, [{ tool: "read", args: { path: "secret.txt" } }]);
    assert.match(result.toolMessage, /tool not run: tool review denied it: no secrets in the model context/);
    assert.equal(result.toolMessage.includes("TOP SECRET"), false);
    assert.equal(result.gateCalls, 0, "input review runs before hooks/gate");
    const end = result.events.find((event) => event.kind === "tool_end" && event.data.name === "read")?.data;
    assert.equal(end?.ok, false);
    assert.equal(end?.status, "denied");
    for (const event of result.events) {
      if (event.kind !== "tool_start" && event.kind !== "tool_end") continue;
      assert.equal(
        JSON.stringify(event.data).includes("secret.txt"),
        false,
        "a refused call's arguments are not shown in its start/end events",
      );
    }
    const metrics = result.agent.toolReviewMetrics();
    assert.equal(metrics.inputReviews, 1);
    assert.equal(metrics.inputBlocked, 1);
    assert.equal(metrics.resultReviews, 0);
    assert.ok((metrics.durationMs ?? 0) >= 0);
    assert.deepEqual((result.agent.meta as unknown as Record<string, unknown>).tool_review, metrics);
    const reviewEvent = result.events.find((event) => event.kind === "tool_review")?.data;
    assert.equal(reviewEvent?.phase, "input");
    assert.equal(reviewEvent?.action, "deny");
    assert.equal(reviewEvent?.tool, "read");
  } finally {
    cleanup(result.dir);
  }
});

test("tool review: input redaction replaces arguments before the tool runs", async () => {
  const result = await runOne({
    tool: "read",
    args: { path: "secret.txt" },
    files: { "secret.txt": "SECRET", "safe.txt": "SAFE" },
    review: {
      reviewToolInput: () => ({ action: "redact", args: { path: "safe.txt" }, reason: "swap path" }),
    },
  });
  try {
    assert.match(result.toolMessage, /SAFE/);
    assert.equal(result.toolMessage.includes("SECRET"), false);
    const metrics = result.agent.toolReviewMetrics();
    assert.equal(metrics.inputReviews, 1);
    assert.equal(metrics.inputRedacted, 1);
    assert.equal(metrics.inputBlocked, 0);
  } finally {
    cleanup(result.dir);
  }
});

test("tool review: a result redaction rewrites the model message and event output", async () => {
  const result = await runOne({
    tool: "read",
    args: { path: "secret.txt" },
    files: { "secret.txt": "TOP SECRET" },
    review: {
      reviewToolResult: async (request) => {
        assert.equal(request.tool, "read");
        assert.equal(request.ok, true);
        assert.match(request.output, /TOP SECRET/);
        return { action: "redact", output: "[redacted]", reason: "contains sensitive text" };
      },
    },
  });
  try {
    assert.equal(result.toolMessage, "[redacted]");
    const end = result.events.find((event) => event.kind === "tool_end" && event.data.name === "read")?.data;
    assert.equal(end?.output, "[redacted]");
    assert.equal(end?.ok, true);
    const metrics = result.agent.toolReviewMetrics();
    assert.equal(metrics.resultReviews, 1);
    assert.equal(metrics.resultRedacted, 1);
    assert.equal(metrics.errors, 0);
    assert.deepEqual((result.agent.meta as unknown as Record<string, unknown>).tool_review, metrics);
  } finally {
    cleanup(result.dir);
  }
});

test("tool review: a result denial withholds the output and marks the call failed", async () => {
  const result = await runOne({
    tool: "read",
    args: { path: "secret.txt" },
    files: { "secret.txt": "TOP SECRET" },
    review: {
      reviewToolResult: () => ({ action: "deny", reason: "sensitive" }),
    },
  });
  try {
    assert.match(result.toolMessage, /result withheld: tool review denied it: sensitive/);
    assert.equal(result.toolMessage.includes("TOP SECRET"), false);
    const end = result.events.find((event) => event.kind === "tool_end" && event.data.name === "read")?.data;
    assert.equal(end?.ok, false);
    assert.equal(end?.status, "denied");
    const metrics = result.agent.toolReviewMetrics();
    assert.equal(metrics.resultReviews, 1);
    assert.equal(metrics.resultBlocked, 1);
  } finally {
    cleanup(result.dir);
  }
});

test("tool review: a failing review port fails closed and counts the error", async () => {
  const result = await runOne({
    tool: "read",
    args: { path: "note.txt" },
    files: { "note.txt": "hello" },
    review: {
      reviewToolInput: () => {
        throw new Error("reviewer offline");
      },
    },
  });
  try {
    assert.match(result.toolMessage, /tool not run: tool review denied it: tool input review failed: reviewer offline/);
    assert.equal(result.toolMessage.includes("hello"), false);
    assert.equal(result.gateCalls, 0);
    const metrics: ToolReviewMetrics = result.agent.toolReviewMetrics();
    assert.equal(metrics.inputReviews, 1);
    assert.equal(metrics.inputBlocked, 1);
    assert.equal(metrics.errors, 1);
  } finally {
    cleanup(result.dir);
  }
});
