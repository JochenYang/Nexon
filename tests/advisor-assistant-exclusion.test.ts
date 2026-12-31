import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { configDefaults } from "../src/config.js";
import { SessionController } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { saveProvider } from "../src/providers/store.js";
import { REVIEW_NOTE } from "../src/review.js";
import { saveSettings, SessionStore, trustFolder } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const USAGE = { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: USAGE };
}

/** A loopback reviewer endpoint that records every request. */
async function reviewerStub(content = "CLEAR"): Promise<{ url: string; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      hits.push(raw);
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { /* answered below */ }
      if (parsed.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 3 },
      }));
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

function configureReviewer(home: string, url: string, settings: Record<string, unknown>): void {
  const provider = saveProvider(home, {
    name: "Advisor",
    protocol: "openai-chat",
    apiBase: `${url}/v1`,
    models: ["review-model"],
  });
  saveSettings({ review_provider: provider.id, review_model: "review-model", ...settings }, home);
}

/** A working model that records the offered tools and system prompt of every call. */
function recordingProvider(scripts: ModelReply[]): {
  provider: Provider;
  offered: string[][];
  prompts: string[];
} {
  const offered: string[][] = [];
  const prompts: string[] = [];
  let calls = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[], tools) {
      offered.push(tools.map((tool) => String(((tool as { function?: { name?: string } }).function?.name) ?? "")));
      prompts.push(String(messages[0]?.content ?? ""));
      calls += 1;
      return scripts[Math.min(calls - 1, scripts.length - 1)]!;
    },
  };
  return { provider, offered, prompts };
}

test("Nex精灵 (assistant) never runs proactive advisor checks, automatic review, plan review or the review tool", async () => {
  const dir = tmp("nexon-advisor-assistant-");
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const main = recordingProvider([
    // A forced review call, then some tool work that would trigger periodic checks, then a reply.
    reply(null, [{ id: "r1", name: "review", arguments: {} }]),
    reply(null, [{ id: "g1", name: "goal", arguments: { action: "get" } }]),
    reply("done"),
  ]);
  try {
    const stub = await reviewerStub();
    configureReviewer(home, stub.url, {
      proactive_advisor: true,
      review_mode: "on_demand",
      review_every_steps: 1,
      auto_review_approvals: true,
    });
    try {
      const agent = new Agent({
        sessionDir: path.join(dir, "session"),
        task: "do work",
        provider: main.provider,
        home,
        sessionKind: "assistant",
        configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0, maxTurns: 6 } as Partial<Config>,
        onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
      });
      const result = await agent.run();
      assert.equal(result.status, "done");
      assert.equal(stub.hits.length, 0, "the reviewer model is never called from the assistant");
      assert.equal(main.offered.every((names) => !names.includes("review")), true, "the review tool is not offered");
      assert.equal(main.prompts.every((prompt) => !prompt.includes(REVIEW_NOTE.trim())), true, "the review note is not in the system prompt");
      assert.equal(events.some((event) => event.kind === "advisor_check_start" || event.kind === "advisor_check_end"), false);
      assert.equal(events.some((event) => event.kind === "review_check" || event.kind === "review_suggestion"), false);
      // A forced call is refused without any reviewer request.
      const refused = await agent.transcript.get().find((message) => message.role === "tool" && message.tool_call_id === "r1");
      assert.match(String(refused?.content ?? ""), /review tool is not available in the assistant conversation/);
      // Plan review is part of conversation review and is skipped too.
      const planReviewed = await (agent as unknown as { reviewPlanChange: () => Promise<unknown> }).reviewPlanChange();
      assert.equal(planReviewed, null);
      assert.equal(stub.hits.length, 0, "plan review never reaches the reviewer from the assistant");
    } finally {
      await stub.close();
    }
  } finally {
    cleanup(dir);
  }
});

test("Nex精灵 (assistant) legacy automatic review also never calls the reviewer", async () => {
  const dir = tmp("nexon-advisor-assistant-auto-");
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await reviewerStub("CONCERNS\nshould never be seen");
  try {
    configureReviewer(home, stub.url, { proactive_advisor: false, review_mode: "auto" });
    const main = recordingProvider([reply("delivered")]);
    const agent = new Agent({
      sessionDir: path.join(dir, "session"),
      task: "do work",
      provider: main.provider,
      home,
      sessionKind: "assistant",
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0 } as Partial<Config>,
    });
    const result = await agent.run();
    assert.equal(result.reply, "delivered");
    assert.equal(stub.hits.length, 0, "legacy automatic review does not run for the assistant");
    assert.equal(main.offered.every((names) => !names.includes("review")), true);
  } finally {
    await stub.close();
    cleanup(dir);
  }
});

test("ordinary conversations with the same settings still run advisor checks", async () => {
  const dir = tmp("nexon-advisor-ordinary-");
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const stub = await reviewerStub("CLEAR");
  try {
    configureReviewer(home, stub.url, { proactive_advisor: true, review_mode: "off" });
    const main = recordingProvider([reply("done")]);
    const agent = new Agent({
      sessionDir: path.join(dir, "session"),
      task: "do work",
      provider: main.provider,
      home,
      configOverride: { ...configDefaults(), workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0 } as Partial<Config>,
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    const result = await agent.run();
    assert.equal(result.reply, "done");
    assert.equal(stub.hits.length, 1, "the final advisor check runs for an ordinary conversation");
    assert.equal(events.some((event) => event.kind === "review_check" && event.data.outcome === "clear"), true);
  } finally {
    await stub.close();
    cleanup(dir);
  }
});

test("coordinator task conversations and scheduled runs also skip review and advisor checks", async () => {
  const dir = tmp("nexon-advisor-task-");
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await reviewerStub("CONCERNS\nshould never be seen");
  try {
    configureReviewer(home, stub.url, { proactive_advisor: true, review_mode: "off", review_every_steps: 1 });
    // A coordinator task conversation: an ordinary-looking session record carrying task_id.
    const { SessionStore, trustFolder, saveSettings } = await import("../src/session.js");
    const { SessionController } = await import("../src/controller.js");
    const { isControllerCall } = await import("./fixtures/naming.js");
    saveSettings({ review_provider: saveProvider(home, { name: "Advisor", protocol: "openai-chat", apiBase: `${stub.url}/v1`, models: ["review-model"] }).id, review_model: "review-model", review_mode: "off", proactive_advisor: true, review_every_steps: 1 }, home);
    trustFolder(work, home);
    const store = new SessionStore(home);
    const record = store.create(work);
    store.patch(record.id, { task_id: "task-123", mode: "confirm" });
    const events: Array<{ type: string }> = [];
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        if (isControllerCall(messages)) return { content: "", toolCalls: [], usage: USAGE };
        return reply("task done");
      },
    };
    const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
    const unsubscribe = controller.subscribe((event) => events.push({ type: event.type }));
    try {
      controller.send("go");
      const deadline = Date.now() + 10_000;
      while (!events.some((event) => event.type === "idle") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(events.some((event) => event.type === "idle"), true, "the task turn finished");
      assert.equal(stub.hits.length, 0, "a coordinator task never calls the reviewer model");
      assert.equal(events.some((event) => event.type === "review_check" || event.type === "review_suggestion" || event.type === "advisor_check_start"), false);
    } finally {
      unsubscribe();
      controller.close();
    }

    // A scheduled run sets the same exclusion flag on its agent.
    const main = recordingProvider([reply("scheduled done")]);
    const agent = new Agent({
      sessionDir: path.join(dir, "scheduled"),
      task: "do scheduled work",
      provider: main.provider,
      home,
      reviewExcluded: true,
      configOverride: { ...configDefaults(), workdir: work, apiBase: "http://127.0.0.1:1/v1", stallThreshold: 0 } as Partial<Config>,
    });
    const result = await agent.run();
    assert.equal(result.reply, "scheduled done");
    assert.equal(stub.hits.length, 0, "a scheduled run never calls the reviewer model");
    assert.equal(main.offered.every((names) => !names.includes("review")), true);
  } finally {
    await stub.close();
    cleanup(dir);
  }
});

test("standalone no-project tasks and Team Workers stay excluded while a project Lead keeps review", async () => {
  const dir = tmp("nexon-advisor-matrix-");
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const stub = await reviewerStub("CLEAR");
  try {
    configureReviewer(home, stub.url, { proactive_advisor: true, review_mode: "off" });
    trustFolder(work, home);
    const store = new SessionStore(home);
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        if (isControllerCall(messages)) return { content: "", toolCalls: [], usage: USAGE };
        return reply("done");
      },
    };
    const runOne = async (recordId: string, cwd: string): Promise<{ hits: number; events: string[] }> => {
      const before = stub.hits.length;
      const events: string[] = [];
      const controller = new SessionController({ id: recordId, cwd, store, provider });
      const unsubscribe = controller.subscribe((event) => events.push(event.type));
      try {
        controller.send("go");
        const deadline = Date.now() + 10_000;
        while (!events.includes("idle") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(events.includes("idle"), true, "the turn finished");
      } finally {
        unsubscribe();
        controller.close();
      }
      return { hits: stub.hits.length - before, events };
    };

    // A standalone "任务" conversation (project === null) never calls the reviewer.
    const standalone = store.create(work, null);
    const standaloneRun = await runOne(standalone.id, standalone.cwd);
    assert.equal(standaloneRun.hits, 0, "a standalone no-project task has no advisor check");
    assert.equal(standaloneRun.events.some((type) => type === "review_check" || type === "advisor_check_start"), false);

    // A Team Worker (record.team.role === "worker"), even without a team context loaded, is excluded.
    const worker = store.create(work);
    store.patch(worker.id, { team: { team_id: "team-1", role: "worker", lead_session_id: "lead-1", worker_id: "w1", role_name: "dev", label: "dev" } });
    const workerRun = await runOne(worker.id, worker.cwd);
    assert.equal(workerRun.hits, 0, "a Team Worker has no advisor check");
    assert.equal(workerRun.events.some((type) => type === "review_check" || type === "advisor_check_start"), false);

    // A project Lead keeps conversation review like any ordinary project conversation.
    const lead = store.create(work);
    store.patch(lead.id, { team: { team_id: "team-1", role: "lead" } });
    const leadRun = await runOne(lead.id, lead.cwd);
    assert.equal(leadRun.hits, 1, "a project Lead runs the final advisor check");
    assert.equal(leadRun.events.includes("review_check"), true);

    // A no-project Lead stays excluded: Lead never overrides the no-project exclusion.
    const scratchLead = store.create(work, null);
    store.patch(scratchLead.id, { team: { team_id: "team-2", role: "lead" } });
    const scratchLeadRun = await runOne(scratchLead.id, scratchLead.cwd);
    assert.equal(scratchLeadRun.hits, 0, "a Lead without a project folder stays excluded");
  } finally {
    await stub.close();
    cleanup(dir);
  }
});
