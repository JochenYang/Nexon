import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { saveProvider } from "../src/providers/store.js";
import type { Provider } from "../src/provider.js";
import { saveSettings } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { REVIEW_TOOL_NAME } from "../src/review.js";

const usage = { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage };
}

interface ReviewHit {
  body: Record<string, unknown>;
  messages: ChatMessage[];
}

interface StubStep {
  status?: number;
  content?: string;
  errorMessage?: string;
}

async function reviewerServer(
  respond: (hit: ReviewHit, index: number) => StubStep | Promise<StubStep>,
): Promise<{ url: string; hits: ReviewHit[]; close: () => Promise<void> }> {
  const hits: ReviewHit[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* answered below */ }
      const hit: ReviewHit = { body, messages: (body.messages ?? []) as ChatMessage[] };
      hits.push(hit);
      const index = hits.length - 1;
      void Promise.resolve(respond(hit, index)).then((step) => {
        if (res.writableEnded || res.destroyed) return;
        try {
          if ((step.status ?? 200) !== 200) {
            res.writeHead(step.status ?? 500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: step.errorMessage ?? "reviewer refused" } }));
            return;
          }
          const content = step.content ?? "NO_CONCERNS";
          if (body.stream === true) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 12, completion_tokens: 3 },
            })}\n\n`);
            res.end("data: [DONE]\n\n");
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 3 },
          }));
        } catch { /* aborted */ }
      }, () => {
        if (res.writableEnded || res.destroyed) return;
        try {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "stub failed" } }));
        } catch { /* aborted */ }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function configureOnDemand(home: string, url: string): void {
  const provider = saveProvider(home, {
    name: "Reviewer",
    protocol: "openai-chat",
    apiBase: `${url}/v1`,
    models: ["review-model"],
  });
  saveSettings({
    review_mode: "on_demand",
    review_provider: provider.id,
    review_model: "review-model",
  }, home);
}

function configureAdvisor(home: string, url: string): void {
  const provider = saveProvider(home, {
    name: "Advisor",
    protocol: "openai-chat",
    apiBase: `${url}/v1`,
    models: ["review-model"],
  });
  saveSettings({
    review_provider: provider.id,
    review_model: "review-model",
    review_mode: "off",
    proactive_advisor: true,
    review_every_steps: 1,
  }, home);
}

function makeWork(root: string): string {
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  return work;
}

function agentFor(root: string, home: string, work: string, provider: Provider): Agent {
  return new Agent({
    sessionDir: path.join(root, "session"),
    task: "answer the user",
    provider,
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0, maxTurns: 10 } as Partial<Config>,
  });
}

function reviewCall(id: string, args: Record<string, unknown>): ModelReply["toolCalls"] {
  return [{ id, name: REVIEW_TOOL_NAME, arguments: args }];
}

function messageText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

function requestText(hit: ReviewHit): string {
  return hit.messages.map((message) => messageText(message.content)).join("\n");
}

/** The review directives that travel outside the transcript data block: system prompt or trailer. */
function directiveText(hit: ReviewHit): string {
  const system = hit.messages.filter((message) => message.role === "system").map((message) => messageText(message.content));
  const outside = hit.messages
    .filter((message) => message.role !== "system")
    .map((message) => messageText(message.content).replace(/<conversation>[\s\S]*<\/conversation>/g, ""));
  return [...system, ...outside].join("\n");
}

function toolResultText(messages: ChatMessage[]): string {
  return messages.filter((message) => message.role === "tool").map((message) => messageText(message.content)).join("\n");
}

function offeredReviewTool(tools: unknown[]): { properties?: Record<string, unknown>; required?: unknown } | null {
  for (const tool of tools) {
    const fn = (tool as { function?: { name?: unknown; parameters?: { properties?: Record<string, unknown>; required?: unknown } } }).function;
    if (fn?.name === REVIEW_TOOL_NAME) return { properties: fn.parameters?.properties, required: fn.parameters?.required };
  }
  return null;
}

class ScriptProvider implements Provider {
  seen: ChatMessage[][] = [];
  offered: unknown[][] = [];
  private index = 0;
  constructor(private readonly scripts: ModelReply[]) {}
  async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
    this.seen.push(messages);
    this.offered.push(tools);
    return this.scripts[Math.min(this.index++, this.scripts.length - 1)];
  }
}

test("on-demand review carries focus, question and targets to the reviewer request", async () => {
  const root = tmp("nexon-review-focus-");
  const home = path.join(root, "home");
  const work = makeWork(root);
  const question = "REVIEW_QUESTION_UNIQUE_42: is the layering sound?";
  const targets = ["src/agent.ts", "src/review.ts"];
  const stub = await reviewerServer(() => ({ content: "NO_CONCERNS — focused review clear." }));
  configureOnDemand(home, stub.url);
  const main = new ScriptProvider([
    reply(null, reviewCall("r1", { focus: "architecture", question, targets })),
    reply("Finished."),
  ]);
  try {
    const agent = agentFor(root, home, work, main);
    const result = await agent.run();
    assert.equal(result.status, "done");
    const tool = offeredReviewTool(main.offered[0] ?? []);
    assert.ok(tool, "the review tool is offered");
    const properties = tool.properties ?? {};
    for (const key of ["focus", "question", "targets"]) {
      assert.ok(Object.hasOwn(properties, key), `the review tool schema declares ${key}`);
    }
    assert.equal(stub.hits.length, 1, "the focused review was sent once");
    const directives = directiveText(stub.hits[0]!);
    assert.ok(directives.includes(question), "the question reaches the reviewer as a directive, not only as transcript data");
    assert.ok(directives.includes(targets[0]!) && directives.includes(targets[1]!), "the targets reach the reviewer");
    assert.match(directives, /architecture/i, "the focus reaches the reviewer");
    assert.match(toolResultText(main.seen[1] ?? []), /^\[review\] NO_CONCERNS/);
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("on-demand review still works with no arguments", async () => {
  const root = tmp("nexon-review-noargs-");
  const home = path.join(root, "home");
  const work = makeWork(root);
  const stub = await reviewerServer(() => ({ content: "NO_CONCERNS — legacy call clear." }));
  configureOnDemand(home, stub.url);
  const main = new ScriptProvider([
    reply(null, reviewCall("r1", {})),
    reply("Finished."),
  ]);
  try {
    const agent = agentFor(root, home, work, main);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(stub.hits.length, 1, "the reviewer was asked once");
    assert.match(toolResultText(main.seen[1] ?? []), /^\[review\] NO_CONCERNS/);
    assert.equal(result.meta.reviewCalls, 1);
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("on-demand review rejects an unknown focus without sending a reviewer request", async () => {
  const root = tmp("nexon-review-badfocus-");
  const home = path.join(root, "home");
  const work = makeWork(root);
  const stub = await reviewerServer(() => ({ content: "NO_CONCERNS — must not be reached." }));
  configureOnDemand(home, stub.url);
  const main = new ScriptProvider([
    reply(null, reviewCall("r1", { focus: "bogus-focus", question: "should not go out", targets: ["src/agent.ts"] })),
    reply("Finished."),
  ]);
  try {
    const agent = agentFor(root, home, work, main);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(stub.hits.length, 0, "an invalid focus sends no reviewer request");
    const text = toolResultText(main.seen[1] ?? []);
    assert.match(text, /focus/i, "the failure names the invalid focus field");
    assert.match(text, /invalid|unsupported|unknown/i, "the failure says the focus was rejected");
    assert.equal(/NO_CONCERNS/.test(text), false, "the reply is not a review verdict");
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("repeating the same pure review call does not bill the reviewer again", async () => {
  const root = tmp("nexon-review-dedupe-");
  const home = path.join(root, "home");
  const work = makeWork(root);
  const args = { focus: "architecture", question: "same question", targets: ["src/agent.ts"] };
  const stub = await reviewerServer(() => ({ content: "NO_CONCERNS — same answer." }));
  configureOnDemand(home, stub.url);
  const main = new ScriptProvider([
    reply(null, reviewCall("r1", args)),
    reply(null, reviewCall("r2", args)),
    reply("Finished."),
  ]);
  try {
    const agent = agentFor(root, home, work, main);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(stub.hits.length, 1, "the identical pure review call reused the first result");
    assert.equal(result.meta.reviewCalls, 1, "the reviewer was billed once");
    const first = toolResultText(main.seen[1] ?? []);
    const second = toolResultText((main.seen[2] ?? []).filter(m => m.tool_call_id === "r2"));
    assert.match(first, /NO_CONCERNS — same answer\./);
    assert.equal(second, first, "the repeated call received the same review result");
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("an empty reviewer reply is reported as an explicit empty failure, not model_unavailable", async () => {
  const root = tmp("nexon-review-empty-");
  const home = path.join(root, "home");
  const work = makeWork(root);
  const stub = await reviewerServer(() => ({ content: "" }));
  configureOnDemand(home, stub.url);
  const main = new ScriptProvider([
    reply(null, reviewCall("r1", {})),
    reply("Finished."),
  ]);
  try {
    const agent = agentFor(root, home, work, main);
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(stub.hits.length, 1, "the reviewer was asked once and answered nothing");
    const text = toolResultText(main.seen[1] ?? []);
    assert.match(text, /empty|blank/i, "the working model is told the reviewer gave an empty reply");
    assert.equal(text.includes("model_unavailable"), false, "an empty reply is not reported as an unreachable model");
    assert.equal(/NO_CONCERNS/.test(text), false, "an empty reply is not a clearance");
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("automatic advisor checks a change alongside work, explicit zero skips it", { timeout: 12000 }, async () => {
  for (const every of [null, 0]) {
    const root = tmp("nexon-advisor-milestone-");
    const home = path.join(root, "home");
    const work = makeWork(root);
    const stub = await reviewerServer(() => ({ content: "CLEAR" }));
    configureAdvisor(home, stub.url);
    saveSettings({ review_every_steps: every }, home);
    const checks: string[] = [];
    let calls = 0;
    let release!: () => void;
    const completed = new Promise<void>(resolve => { release = resolve; });
    const agent = new Agent({ sessionDir: path.join(root, "session"), task: "write a note", home,
      configOverride: { workdir: work }, provider: { async chat() {
        if (!calls++) return reply(null, [{ id: "w1", name: "write", arguments: { path: "note.txt", content: "hello" } }]);
        if (every === null) await completed;
        return reply("final wording");
      } },
      onEvent: (kind, data) => {
        if (kind !== "advisor_check_end") return;
        checks.push((data as {kind: string}).kind);
        release();
      } });
    try {
      assert.equal((await agent.run()).reply, "final wording");
      assert.deepEqual(checks, every === null ? ["periodic", "final"] : ["final"]);
      assert.match(requestText(stub.hits.at(-1)!), /final wording/);
    } finally { await stub.close(); cleanup(root); }
  }
});

test("an advisor deadline releases delivery before the longer request deadline", { timeout: 14000 }, async () => {
  const root = tmp("nexon-advisor-delivery-");
  const home = path.join(root, "home");
  const stub = await reviewerServer(() => new Promise<StubStep>(() => {}));
  configureAdvisor(home, stub.url);
  saveSettings({ review_final_wait_s: 5, review_timeout_s: 60 }, home);
  const events: string[] = [];
  const agent = new Agent({ sessionDir: path.join(root, "session"), task: "finish", home,
    provider: new ScriptProvider([reply("finished")]), configOverride: { workdir: makeWork(root) },
    onEvent: (kind, data) => { if (kind === "review_check") events.push(String((data as { outcome: string }).outcome)); } });
  try {
    const start = Date.now();
    assert.equal((await agent.run()).reply, "finished");
    assert.deepEqual(events, ["timeout"], "the deadline is recorded as a diagnostic; nothing is shown as a suggestion");
    assert.ok(Date.now() - start >= 4900 && Date.now() - start < 12000);
  } finally {
    await stub.close();
    cleanup(root);
  }
});

test("after a periodic CLEAR the final advisor check still sees the latest user requirement and final answer", async () => {
  const root = tmp("nexon-advisor-flow-");
  const home = path.join(root, "home");
  const work = makeWork(root);
  const latest = "LATEST_USER_REQUIREMENT_UNIQUE_77";
  const finalAnswer = "FINAL_ANSWER_UNIQUE_88";
  const stub = await reviewerServer(() => ({ content: "CLEAR" }));
  configureAdvisor(home, stub.url);
  let calls = 0;
  let agent!: Agent;
  const main: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) return reply("working", [{ id: "g1", name: "goal", arguments: { action: "get" } }]);
      if (calls === 2) {
        // The person's newest requirement arrives while the model is writing its first final attempt.
        agent.steer(latest);
        return reply("INTERMEDIATE_ANSWER_UNIQUE");
      }
      return reply(finalAnswer);
    },
  };
  try {
    agent = agentFor(root, home, work, main);
    const result = await agent.run();
    assert.equal(result.status, "done", result.reply);
    assert.equal(result.reply, finalAnswer);
    assert.equal(stub.hits.length, 2, "one periodic CLEAR check and one final check");
    assert.match(requestText(stub.hits[0]!), /check partway through the task/, "the first check is periodic");
    const finalHit = stub.hits.find((hit) => requestText(hit).includes("review before the final delivery"));
    assert.ok(finalHit, "the final check ran after the final answer");
    const finalRequest = requestText(finalHit);
    assert.ok(finalRequest.includes(latest), "the final check sees the user's latest requirement");
    assert.ok(finalRequest.includes(finalAnswer), "the final check sees the final answer");
  } finally {
    await stub.close();
    cleanup(root);
  }
});
