import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  CHECKPOINT_SECTIONS,
  SUM_PREFIX,
  compactTranscript,
  foldInstruction,
  parseCheckpointSummary,
  renderHostProjection,
  type CompactionAdmissionDecision,
} from "../src/compact.js";
import { SessionController } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import type { Provider } from "../src/provider.js";

const sys: ChatMessage = { role: "system", content: "system" };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A deterministic token-like measure that also counts media payloads. */
function rawSize(items: ChatMessage[]): number {
  return Math.ceil(JSON.stringify(items).length / 4);
}

function conversation(count = 20): ChatMessage[] {
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < count; i += 1) {
    items.push({ role: i % 2 ? "assistant" : "user", content: `m${i} ${"x".repeat(60)}` });
  }
  return items;
}

const exactSummary = [
  "## Goal",
  "Keep the context snapshot accurate.",
  "## Constraints & Preferences",
  "Keep the old context payload fields.",
  "## Completed Work",
  "Added the snapshot module.",
  "## Current State",
  "Checkpoint validation is in progress.",
  "## Blockers",
  "(none)",
  "## Key Decisions",
  "Anchor the total on provider usage.",
  "## Pending User Asks",
  "Confirm the snapshot field name.",
  "## Critical Context & Relevant Files",
  "src/context-usage.ts",
].join("\n");

test("checkpoint protocol: a complete, ordered eight-section summary is exact", async () => {
  const items = conversation();
  const snapshot = JSON.stringify(items);
  const result = await compactTranscript(items, 4, async () => exactSummary);
  assert.ok(result, "the fold happened");
  assert.equal(JSON.stringify(items), snapshot, "the input items are not mutated");
  assert.equal(result.checkpoint.status, "exact");
  assert.deepEqual(result.checkpoint.missing, []);
  assert.deepEqual(result.checkpoint.extra, []);
  assert.deepEqual(result.checkpoint.duplicate, []);
  assert.equal(result.checkpoint.orderOk, true);
  assert.equal(result.checkpoint.found.length, CHECKPOINT_SECTIONS.length);
  assert.match(result.checkpoint.diagnostics.join(" "), /complete and ordered/);
  const summary = String(result.items[1]?.content ?? "");
  assert.ok(summary.startsWith(SUM_PREFIX));
  assert.ok(summary.includes("## Goal"));
  assert.equal(result.source, "summarizer");
});

test("checkpoint protocol: missing, extra, duplicate and out-of-order sections are soft_fallback with diagnostics", async () => {
  const missing = parseCheckpointSummary(exactSummary.replace(/## Blockers\n\(none\)\n/, ""));
  assert.equal(missing.status, "soft_fallback");
  assert.deepEqual(missing.missing, ["Blockers"]);
  assert.ok(missing.diagnostics.some((line) => /missing checkpoint sections: Blockers/.test(line)));

  const extra = parseCheckpointSummary(`${exactSummary}\n## Notes\nextra context`);
  assert.equal(extra.status, "soft_fallback");
  assert.deepEqual(extra.extra, ["Notes"]);

  const duplicate = parseCheckpointSummary(`${exactSummary}\n## Goal\na second goal`);
  assert.equal(duplicate.status, "soft_fallback");
  assert.deepEqual(duplicate.duplicate, ["Goal"]);

  const swapped = exactSummary
    .replace("## Goal\nKeep the context snapshot accurate.", "## Constraints & Preferences\nTMP")
    .replace("## Constraints & Preferences\nKeep the old context payload fields.", "## Goal\nKeep the old context payload fields.")
    .replace("## Constraints & Preferences\nTMP", "## Constraints & Preferences\nKeep the context snapshot accurate.");
  const order = parseCheckpointSummary(swapped);
  assert.equal(order.status, "soft_fallback");
  assert.equal(order.orderOk, false);
  assert.ok(order.diagnostics.some((line) => /out of order/.test(line)));

  const result = await compactTranscript(conversation(), 4, async () => "## Goal\nOnly the goal.");
  assert.ok(result, "a malformed summary still folds without damaging the session");
  assert.equal(result.checkpoint.status, "soft_fallback");
  assert.equal(result.checkpoint.missing.length, CHECKPOINT_SECTIONS.length - 1);
  assert.ok(result.checkpoint.diagnostics[0]?.includes("missing checkpoint sections"));
  assert.equal(result.items[0], sys);
  assert.ok(String(result.items[1]?.content ?? "").startsWith(SUM_PREFIX));
  assert.ok(String(result.items[1]?.content ?? "").includes("Only the goal."));
});

test("checkpoint protocol: summary generation failure falls back to mechanical without corrupting the session", async () => {
  const items = conversation();
  const before = JSON.stringify(items);
  const result = await compactTranscript(items, 4, async () => {
    throw new Error("summary provider down");
  });
  assert.ok(result, "the mechanical summary still folds");
  assert.equal(result.source, "mechanical");
  assert.equal(result.checkpoint.status, "soft_fallback");
  assert.ok(result.checkpoint.missing.length > 0);
  assert.equal(JSON.stringify(items), before, "the input items are untouched");
  assert.equal(result.items[0], sys);
  assert.ok(String(result.items[1]?.content ?? "").startsWith(SUM_PREFIX));
  assert.ok(String(result.items[1]?.content ?? "").includes("[user]:"));
});

test("checkpoint protocol: the fold prompt asks for the exact eight sections in order", () => {
  const instruction = foldInstruction(4);
  assert.match(instruction, /eight checkpoint sections/);
  assert.match(instruction, /last 4 messages are kept exactly as they are/);
  let at = -1;
  for (const section of CHECKPOINT_SECTIONS) {
    const next = instruction.indexOf(section, at + 1);
    assert.ok(next > at, `${section} appears in order`);
    at = next;
  }
});

test("candidates: media and old tool results degrade deterministically to fit the budget", async () => {
  const items = conversation();
  items.push({ role: "user", content: "recent request" });
  items.push({
    role: "assistant", content: null,
    tool_calls: [{ id: "tc-big", name: "bash", arguments: { command: "echo big" } }],
  });
  items.push({ role: "tool", tool_call_id: "tc-big", content: "T".repeat(40_000) });
  items.push({
    role: "user",
    content: [
      { type: "text", text: "look at this" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(40_000)}` } },
    ],
  });
  const decisions: CompactionAdmissionDecision[] = [];
  const result = await compactTranscript(items, 4, undefined, undefined, {
    admission: {
      budget: 6_000,
      estimate: rawSize,
      onDecision: (decision) => decisions.push(decision),
    },
  });
  assert.ok(result, "a candidate fits the budget");
  assert.equal(result.candidate, "strip_old_tool_results");
  assert.equal(result.footprint.admitted, true);
  assert.equal(result.footprint.budgetKnown, true);
  assert.ok(result.footprint.afterTokens <= 6_000);
  assert.ok(result.footprint.beforeTokens > result.footprint.afterTokens);
  assert.deepEqual([...new Set(decisions.map((decision) => decision.candidate))],
    ["primary", "strip_media", "strip_old_tool_results"]);
  assert.equal(decisions[0]?.admitted, false);
  assert.equal(decisions.at(-1)?.admitted, true);
  assert.ok(decisions.slice(0, -1).every((decision) => decision.admitted === false));

  // The tool call and its result stay paired; the result is shortened rather than dropped.
  const callAt = result.items.findIndex((item) =>
    item.role === "assistant" && item.tool_calls?.some((call) => call.id === "tc-big"));
  assert.ok(callAt >= 0, "the tool call is still in the kept tail");
  assert.equal(result.items[callAt + 1]?.role, "tool");
  assert.equal(result.items[callAt + 1]?.tool_call_id, "tc-big");
  assert.match(String(result.items[callAt + 1]?.content ?? ""), /omitted/);
  assert.ok(!JSON.stringify(result.items).includes("A".repeat(1_000)), "the media payload is gone");
});

test("candidates: the minimal skeleton keeps recent user words when only it fits", async () => {
  const items = conversation();
  items.push({ role: "user", content: "first recent" });
  items.push({ role: "assistant", content: "A".repeat(40_000) });
  items.push({ role: "user", content: "latest request" });
  const result = await compactTranscript(items, 3, undefined, undefined, {
    admission: { budget: 1_000, estimate: rawSize },
  });
  assert.ok(result, "the skeleton candidate fits");
  assert.equal(result.candidate, "skeleton_recent_user");
  assert.ok(result.footprint.afterTokens <= 1_000);
  const summary = String(result.items[1]?.content ?? "");
  assert.ok(summary.startsWith(SUM_PREFIX));
  assert.ok(summary.includes("m0"), "the person's earlier words are still summarized");
  const serialized = JSON.stringify(result.items);
  assert.ok(!serialized.includes("A".repeat(1_000)), "the huge assistant text was dropped");
  const tail = result.items.slice(2);
  assert.ok(tail.some((item) => item.role === "user" && item.content === "latest request"));
  assert.ok(tail.some((item) => item.role === "user" && item.content === "first recent"));
});

test("admission: an over-budget candidate chain is rejected with a readable reason", async () => {
  const items = conversation();
  items.push({ role: "user", content: "first recent" });
  items.push({ role: "assistant", content: "A".repeat(40_000) });
  items.push({ role: "user", content: "latest request" });
  const before = JSON.stringify(items);
  const decisions: CompactionAdmissionDecision[] = [];
  let rejected = "";
  const result = await compactTranscript(items, 3, undefined, undefined, {
    admission: { budget: 1, estimate: rawSize, onDecision: (decision) => decisions.push(decision) },
    onRejected: (reason) => { rejected = reason; },
  });
  assert.equal(result, null, "no candidate fits, so the fold is refused");
  assert.ok(rejected.includes("compaction rejected"));
  assert.ok(rejected.includes("over budget 1"));
  assert.ok(decisions.length >= 3);
  assert.ok(decisions.every((decision) => decision.admitted === false));
  assert.equal(JSON.stringify(items), before, "a rejected fold leaves the conversation untouched");
});

test("admission: an unknown budget is skipped and marked, and an injectable measure is used for both sides", async () => {
  const items = conversation();
  const unmeasured = await compactTranscript(items, 4);
  assert.ok(unmeasured);
  assert.equal(unmeasured.footprint.budgetKnown, false);
  assert.equal(unmeasured.footprint.budget, null);
  assert.equal(unmeasured.footprint.skipped, true);
  assert.equal(unmeasured.footprint.reason, "budget_unknown");
  assert.equal(unmeasured.footprint.admitted, true);

  let measuredCalls = 0;
  const measured = await compactTranscript(items, 4, undefined, undefined, {
    admission: {
      budget: 5_000,
      measure: async (list) => {
        measuredCalls += 1;
        return rawSize(list);
      },
    },
  });
  assert.ok(measured);
  assert.ok(measuredCalls >= 2, "measure was called for the request before and after the fold");
  assert.equal(measured.footprint.measured, true);
  assert.equal(measured.footprint.admitted, true);
  assert.equal(measured.footprint.beforeTokens, rawSize(items));
  assert.equal(measured.footprint.afterTokens, rawSize(measured.items));
});

test("host projection: Todo, running work, tasks, sub-agents and recent files survive without model text", async () => {
  const projection = renderHostProjection({
    todos: [{ title: "Ship checkpoint", status: "in-progress" }],
    runningWork: ["agent-1 (explore): search notes"],
    backgroundTasks: [{ id: "bg-abc123", status: "running", description: "dev server" }],
    subagents: [{ id: "agent-1", name: "explore", status: "running", description: "search notes" }],
    recentFiles: ["/work/a.ts", { path: "/work/b.ts" }],
  });
  assert.ok(projection);
  assert.deepEqual(projection.counts, {
    todos: 1, runningWork: 1, backgroundTasks: 1, subagents: 1, recentFiles: 2,
  });
  assert.match(projection.text, /## Host Checkpoint/);
  assert.match(projection.text, /<nexon:checkpoint_host>/);
  assert.match(projection.text, /Ship checkpoint/);
  assert.match(projection.text, /bg-abc123/);
  assert.match(projection.text, /agent-1/);
  assert.match(projection.text, /\/work\/a\.ts/);

  const result = await compactTranscript(conversation(), 4, async () => exactSummary, undefined, {
    hostProjection: {
      todos: [{ title: "Ship checkpoint", status: "in-progress" }],
      backgroundTasks: [{ id: "bg-abc123", status: "running", description: "dev server" }],
      recentFiles: ["/work/a.ts"],
    },
  });
  assert.ok(result);
  assert.equal(result.checkpoint.status, "exact", "the model summary itself still validates as exact");
  assert.equal(result.host?.counts.todos, 1);
  assert.equal(result.host?.counts.backgroundTasks, 1);
  assert.equal(result.host?.counts.recentFiles, 1);
  const summary = String(result.items[1]?.content ?? "");
  assert.ok(summary.includes("Ship checkpoint"));
  assert.ok(summary.includes("bg-abc123"));
  assert.ok(summary.includes("/work/a.ts"));
  assert.ok(summary.includes("<nexon:checkpoint_host>"));
});

test("host projection: controller compaction projects the live Todo state into the checkpoint", async () => {
  const root = tmp("nexon-checkpoint-host-");
  try {
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const store = new SessionStore(home);
    const record = store.create(work);
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 2 } };
      },
    };
    const controller = new SessionController({
      id: record.id, cwd: work, store, provider,
      configOverride: {
        workdir: work, apiBase: "http://127.0.0.1:1/v1", contextWindow: 200_000,
        stallThreshold: 0, compactionKeepRecent: 4,
      } as Partial<Config>,
    });
    try {
      const items: ChatMessage[] = [
        { role: "system", content: "system" },
        {
          role: "assistant",
          content: "```todo\n[{\"title\":\"ship checkpoint\",\"status\":\"in-progress\"}]\n```",
        },
        ...Array.from({ length: 20 }, (_, i): ChatMessage => ({
          role: i % 2 ? "assistant" : "user",
          content: `m${i}`,
        })),
      ];
      controller.agent.transcript.replaceAll(items);
      controller.agent.syncTodos();
      const compacted = await controller.compact();
      assert.ok(compacted && compacted.removed > 0);
      const event = [...controller.history()].reverse().find((row) => row.type === "compaction");
      assert.ok(event, "compaction event was emitted");
      assert.equal((event.host as { todos?: number })?.todos, 1);
      assert.equal((event.checkpoint as { status?: string })?.status, "soft_fallback");
      assert.ok(typeof event.tokensBefore === "number" && typeof event.tokensAfter === "number");
      const summary = String(event.summary ?? "");
      assert.match(summary, /ship checkpoint/);
      assert.match(summary, /<nexon:checkpoint_host>/);
      controller.close();
      const reopened = new SessionController({
        id: record.id, cwd: work, store, provider,
        configOverride: { workdir: work, contextWindow: 200_000, stallThreshold: 0 } as Partial<Config>,
      });
      try {
        assert.deepEqual(reopened.state().todos, [{ id: "0", title: "ship checkpoint", status: "in-progress" }],
          "the plan recorded in the folded summary survives a restart");
      } finally {
        reopened.close();
      }
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("compatibility: legacy summaries are folded and old-shaped model output stays readable", async () => {
  const items = conversation();
  items.splice(1, 0, {
    role: "user",
    content: "[nexon] earlier conversation (compacted):\nold summary of the work",
  });
  let previousSeen = "";
  const folded = await compactTranscript(items, 4, async (_older, previous) => {
    previousSeen = previous;
    return exactSummary;
  });
  assert.ok(folded);
  assert.ok(previousSeen.includes("old summary of the work"), "the legacy summary is folded in");
  assert.ok(String(folded.items[1]?.content ?? "").startsWith(SUM_PREFIX));
  assert.equal(folded.checkpoint.status, "exact");

  const legacyOutput = "1. Primary request and intent: keep the conversation's state.\n6. Current work: the fold itself.";
  const legacy = await compactTranscript(conversation(), 4, async () => legacyOutput);
  assert.ok(legacy);
  const summary = String(legacy.items[1]?.content ?? "");
  assert.ok(summary.startsWith(SUM_PREFIX));
  assert.ok(summary.includes("Primary request and intent"), "legacy model text is preserved");
  assert.equal(legacy.checkpoint.status, "soft_fallback");
  assert.ok(legacy.checkpoint.extra.includes("Primary request and intent"));
});
