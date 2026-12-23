import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { APPROVED_PLAN_INSTRUCTION } from "../src/plan-snapshot.js";
import type { Provider } from "../src/provider.js";
import { saveProvider } from "../src/providers/store.js";
import { SessionStore, saveSettings } from "../src/session.js";
import { startServer } from "../src/server.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const USAGE = { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 };
const tempDirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-c9-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may hold a handle briefly */ }
  }
});

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check: () => boolean, label: string, timeoutMs = 6_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await wait(10);
  }
}

class ScriptedProvider implements Provider {
  calls: ChatMessage[][] = [];
  constructor(private replyText = "ok") {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage: USAGE };
    this.calls.push(structuredClone(messages));
    return { content: this.replyText, toolCalls: [], usage: USAGE };
  }
}

class ScriptAgentProvider implements Provider {
  calls: ChatMessage[][] = [];
  constructor(private readonly scripts: ModelReply[]) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.calls.push(structuredClone(messages));
    return this.scripts[Math.min(this.calls.length - 1, this.scripts.length - 1)];
  }
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: USAGE };
}

function todoBlock(items: Array<{ title: string; status: string }>): string {
  return `\`\`\`todo\n${JSON.stringify(items)}\n\`\`\``;
}

async function apiCall(
  origin: string,
  headers: Record<string, string>,
  method: string,
  target: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${origin}${target}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

interface ReviewerStubHit {
  model: string;
  tools: unknown;
  messages: ChatMessage[];
}

async function reviewerStub(replies: Array<{ status?: number; content?: string }>): Promise<{
  url: string; hits: ReviewerStubHit[]; close: () => Promise<void>;
}> {
  const hits: ReviewerStubHit[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { /* answered below */ }
      hits.push({
        model: String(parsed.model ?? ""),
        tools: parsed.tools,
        messages: (parsed.messages ?? []) as ChatMessage[],
      });
      const step = replies[Math.min(hits.length - 1, replies.length - 1)];
      if ((step.status ?? 200) !== 200) {
        res.writeHead(step.status ?? 500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "reviewer refused" } }));
        return;
      }
      const content = step.content ?? "NO_CONCERNS";
      if (parsed.stream === true) {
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

function configureReviewer(home: string, url: string): string {
  const provider = saveProvider(home, {
    name: "Reviewer",
    protocol: "openai-chat",
    apiBase: `${url}/v1`,
    models: ["review-model"],
  });
  saveSettings({
    // Plan-change review is mandatory in plan mode; the optional automatic gate is off here so
    // the test proves the plan-change path itself triggers the reviewer.
    review_mode: "off",
    review_provider: provider.id,
    review_model: "review-model",
  }, home);
  return provider.id;
}

function joinedContent(messages: readonly ChatMessage[]): string {
  return messages.map((message) => {
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      return message.content.map((part) => (part.type === "text" ? part.text : JSON.stringify(part))).join("\n");
    }
    return "";
  }).join("\n");
}

test("C9: plan approval persists a snapshot, exposes it in state, and injects exact text into the implementation turn", async () => {
  const home = tmpDir("home");
  const work = tmpDir("work");
  const provider = new ScriptedProvider("implemented");
  const store = new SessionStore(home);
  const running = await startServer({ store, provider });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token") ?? "";
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const planBody = [
    "# Implementation plan",
    "",
    "1. Read the module.",
    "2. Change the exact line.",
    "",
    "```ts",
    "const marker = \"EXACT_PLAN_BODY_9f2a\";",
    "```",
  ].join("\n");
  const plan = {
    id: "plan-c9-1",
    title: "C9 plan",
    summary: "Exact snapshot",
    body: planBody,
    steps: ["Read the module", "Change the exact line"],
  };
  try {
    const made = await apiCall(origin, headers, "POST", "/api/sessions", { cwd: work });
    const id = String(made.body.id);
    await apiCall(origin, headers, "POST", `/api/sessions/${id}/trust`, {});
    await apiCall(origin, headers, "POST", `/api/sessions/${id}/config`, { key: "mode", value: "plan" });

    const approved = await apiCall(origin, headers, "POST", `/api/sessions/${id}/plan`, { action: "approve", plan });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const approvedPlan = approved.body.plan as Record<string, unknown>;
    const approvedState = approved.body.state as Record<string, unknown>;
    assert.equal(approvedPlan.status, "approved");
    assert.equal(approvedPlan.body, planBody);
    assert.deepEqual(approvedPlan.steps, plan.steps);
    const statePlan = approvedState.plan as Record<string, unknown>;
    assert.equal(statePlan.status, "approved");
    assert.equal(statePlan.id, plan.id);
    assert.equal(statePlan.body, planBody);

    const read = await apiCall(origin, headers, "GET", `/api/sessions/${id}`);
    const readState = read.body.state as Record<string, unknown>;
    assert.equal((readState.plan as Record<string, unknown>).status, "approved");
    assert.equal((readState.plan as Record<string, unknown>).body, planBody);

    // Leaving plan mode does not clear the snapshot: the implementation turn runs in another mode
    // and must still receive the exact approved text.
    await apiCall(origin, headers, "POST", `/api/sessions/${id}/config`, { key: "mode", value: "confirm" });
    const controller = running.hub.controller(id)!;
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((event: UiEvent) => {
        if (event.type === "idle") { off(); resolve(); }
      });
    });
    assert.equal(controller.send("Approved plan. Proceed with the implementation.", "queue").result, "sent");
    await idle;
    const sent = joinedContent(provider.calls.at(-1) ?? []);
    assert.ok(sent.includes(planBody), "the exact approved plan body is in the implementation request");
    assert.ok(sent.includes(APPROVED_PLAN_INSTRUCTION), "the stop-and-report immutable instruction is present");
    assert.match(sent, /immutable/i);
    assert.match(sent, /infeasible/i);
    assert.match(sent, /stop and report/i);

    // The snapshot survives a fresh controller (a service restart).
    const restartedStore = new SessionStore(home);
    const restarted = new SessionController({ id, cwd: work, store: restartedStore, provider: new ScriptedProvider() });
    try {
      const restartedPlan = restarted.state().plan as Record<string, unknown>;
      assert.equal(restartedPlan.status, "approved");
      assert.equal(restartedPlan.body, planBody);
    } finally {
      restarted.close();
    }

    // A new approval replaces the snapshot; clear removes it.
    const nextBody = "# Next plan\n\nSecond exact body.";
    const replaced = await apiCall(origin, headers, "POST", `/api/sessions/${id}/plan`, {
      action: "approve",
      plan: { ...plan, id: "plan-c9-2", title: "Next", body: nextBody },
    });
    assert.equal(replaced.status, 200);
    assert.equal(((replaced.body.state as Record<string, unknown>).plan as Record<string, unknown>).body, nextBody);
    const cleared = await apiCall(origin, headers, "POST", `/api/sessions/${id}/plan`, { action: "clear" });
    assert.equal(cleared.status, 200);
    assert.equal((cleared.body.state as Record<string, unknown>).plan, null);
    assert.equal(fs.existsSync(path.join(store.dir(id), "plan.json")), false);
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
  }
});

test("C9: a plan-mode turn that changes the todo block and ends text-only triggers review; unchanged plan does not", async () => {
  const home = tmpDir("review-home");
  const work = tmpDir("review-work");
  const stub = await reviewerStub([{ content: "NO_CONCERNS — the plan change is consistent." }]);
  configureReviewer(home, stub.url);
  const planA = todoBlock([{ title: "Read the plan", status: "pending" }]);
  const planB = todoBlock([{ title: "Read the plan", status: "in-progress" }]);
  try {
    // Changed plan in plan mode, text-only (no present_plan card): the runtime reviews it.
    let mode = "plan";
    const changedEvents: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const changedProvider = new ScriptAgentProvider([reply(`${planA}\nPlan drafted.`)]);
    const changedAgent = new Agent({
      sessionDir: path.join(home, "changed"),
      task: "draft a plan",
      provider: changedProvider,
      home,
      permissionMode: () => mode,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", model: "worker-model", maxTurns: 10, stallThreshold: 0 },
      onEvent: (kind, data) => changedEvents.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    const changed = await changedAgent.run();
    assert.equal(changed.status, "done");
    assert.equal(stub.hits.length, 1, "the changed text-only plan triggers one review call");
    const planReview = changedEvents.find((event) => event.kind === "tool_end" && event.data.name === "review");
    assert.ok(planReview, "the review path is shown as a review step");
    const reviewArgs = planReview.data.args as Record<string, unknown> | undefined;
    assert.match(String(reviewArgs?.description ?? ""), /plan change/i);
    assert.equal(changed.meta.reviewCalls, 1, "the review call is counted apart");

    // An unchanged plan in plan mode, text-only: no review is triggered.
    let mode2 = "confirm";
    const unchangedEvents: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const unchangedProvider = new ScriptAgentProvider([
      reply(`${planA}\nFirst reply.`),
      reply(`${planA}\nSame plan, no change.`),
    ]);
    const unchangedAgent = new Agent({
      sessionDir: path.join(home, "unchanged"),
      task: "first turn",
      provider: unchangedProvider,
      home,
      permissionMode: () => mode2,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", model: "worker-model", maxTurns: 10, stallThreshold: 0 },
      onEvent: (kind, data) => unchangedEvents.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    assert.equal((await unchangedAgent.run()).status, "done");
    assert.equal(stub.hits.length, 1, "a non-plan turn does not trigger the plan-change review");
    mode2 = "plan";
    assert.equal((await unchangedAgent.send("keep the plan")).status, "done");
    assert.equal(stub.hits.length, 1, "an unchanged plan in plan mode triggers no review");
    assert.equal(
      unchangedEvents.some((event) => event.kind === "tool_end" && event.data.name === "review"),
      false,
      "no review step is emitted when the plan did not change",
    );

    // A structured present_plan card in the same turn is the review path instead of the fallback.
    let mode3 = "plan";
    const presentedEvents: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const presentedProvider = new ScriptAgentProvider([
      reply(null, [{ id: "plan-call", name: "present_plan", arguments: { title: "Plan card", body: "# Plan\n\nDo the work." } }]),
      reply(`${planB}\nPlan card presented.`),
    ]);
    const presentedAgent = new Agent({
      sessionDir: path.join(home, "presented"),
      task: "present a plan",
      provider: presentedProvider,
      home,
      permissionMode: () => mode3,
      renderWidget: true,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", model: "worker-model", maxTurns: 10, stallThreshold: 0 },
      onEvent: (kind, data) => presentedEvents.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    assert.equal((await presentedAgent.run()).status, "done");
    assert.equal(stub.hits.length, 1, "a turn with a present_plan card does not trigger the fallback review");
    assert.equal(
      presentedEvents.some((event) => event.kind === "tool_end" && event.data.name === "review"),
      false,
      "the present_plan card is itself the structured review path",
    );
  } finally {
    await stub.close();
  }
});

test("C9: a plan-mode turn that updates steps with update_steps and ends text-only triggers review", async () => {
  const home = tmpDir("review-steps-home");
  const work = tmpDir("review-steps-work");
  const stub = await reviewerStub([{ content: "NO_CONCERNS — the step plan is consistent." }]);
  configureReviewer(home, stub.url);
  try {
    const mode = "plan";
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const provider = new ScriptAgentProvider([
      reply(null, [{
        id: "step-call-1",
        name: "update_steps",
        arguments: {
          steps: [
            { title: "Read the plan", status: "in_progress" },
            { title: "Change the module", status: "pending" },
          ],
        },
      }]),
      reply("Plan drafted."),
    ]);
    const agent = new Agent({
      sessionDir: path.join(home, "steps"),
      task: "draft a plan",
      provider,
      home,
      permissionMode: () => mode,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", model: "worker-model", maxTurns: 10, stallThreshold: 0 },
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(stub.hits.length, 1, "a changed step list in plan mode triggers one review call");
    const planReview = events.find((event) => event.kind === "tool_end" && event.data.name === "review");
    assert.ok(planReview, "the review path is shown as a review step");
    const reviewArgs = planReview.data.args as Record<string, unknown> | undefined;
    assert.match(String(reviewArgs?.description ?? ""), /plan change/i);
  } finally {
    await stub.close();
  }
});

test("C9: retract is refused in plan mode with plan-locked and allowed in another mode", async () => {
  const dir = tmpDir("retract");
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const provider = new ScriptedProvider("ok");
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  try {
    controller.trust();
    controller.configure("mode", "plan");
    const idle = new Promise<void>((resolve) => {
      const off = controller.subscribe((event: UiEvent) => {
        if (event.type === "idle") { off(); resolve(); }
      });
    });
    assert.equal(controller.send("one", "queue").result, "sent");
    await idle;

    const preview = await controller.retractPreview(1);
    assert.equal(preview.ok, false);
    assert.equal(preview.code, "plan-locked");
    const refused = await controller.retract(1);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "plan-locked");
    assert.match(String(refused.error), /plan mode/i);
    assert.equal(controller.history().filter((event) => event.type === "user").length, 1, "the message is still there");

    controller.configure("mode", "confirm");
    const allowed = await controller.retract(1);
    assert.equal(allowed.ok, true, allowed.error);
    assert.equal(controller.history().filter((event) => event.type === "user").length, 0);
  } finally {
    controller.close();
  }

  // The HTTP route carries the same refusal code.
  const home2 = tmpDir("retract-route-home");
  const work2 = tmpDir("retract-route-work");
  const routeStore = new SessionStore(home2);
  const routeProvider = new ScriptedProvider("ok");
  const running = await startServer({ store: routeStore, provider: routeProvider });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    const made = await apiCall(url.origin, headers, "POST", "/api/sessions", { cwd: work2 });
    const id = String(made.body.id);
    await apiCall(url.origin, headers, "POST", `/api/sessions/${id}/trust`, {});
    await apiCall(url.origin, headers, "POST", `/api/sessions/${id}/config`, { key: "mode", value: "plan" });
    const routeController = running.hub.controller(id)!;
    const idle = new Promise<void>((resolve) => {
      const off = routeController.subscribe((event: UiEvent) => {
        if (event.type === "idle") { off(); resolve(); }
      });
    });
    assert.equal(routeController.send("one", "queue").result, "sent");
    await idle;
    await until(() => routeProvider.calls.length >= 1, "the turn reached the provider");
    const refused = await apiCall(url.origin, headers, "POST", `/api/sessions/${id}/retract`, { n: 1 });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, "plan-locked");
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
  }
});
