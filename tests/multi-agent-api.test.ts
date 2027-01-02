import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { forkSession } from "../src/fork.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, loadSettings, saveSettings, trustFolder } from "../src/session.js";
import { readRuns, writeRun } from "../src/subagent-runs.js";
import { foldSubagentStart, subagentEnded, subagentStarted, type SubagentRow } from "../desktop/renderer/src/lib/subagents.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

/**
 * W12 checks: a fork copies sub-agent registrations and traces but never the report store or the
 * pending inbox (a branch cannot adopt the source conversation's reports); the budget settings
 * round-trip; and the page folds rows by runId so a late ending of an earlier run cannot relabel a
 * newer run on the same context.
 */

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("fork keeps sub-agent registrations and traces but not the report store or pending inbox", () => {
  const root = tmp("nexon-ma-fork-");
  try {
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const store = new SessionStore(home);
    const record = store.create(work);
    const dir = store.dir(record.id);
    const agentId = "abcdef012345";
    const events = [
      JSON.stringify({ type: "user", text: "first", at: 1 }),
      JSON.stringify({ type: "assistant", text: "one", at: 2 }),
      JSON.stringify({ type: "subagent_start", id: agentId, name: "explore", description: "scan", startedAt: 3, at: 3, runId: "run_111111111111" }),
      JSON.stringify({ type: "turn_end", status: "done", at: 4 }),
      JSON.stringify({ type: "user", text: "second", at: 5 }),
      JSON.stringify({ type: "assistant", text: "two", at: 6 }),
      JSON.stringify({ type: "turn_end", status: "done", at: 7 }),
    ];
    fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify([
      { role: "system", content: "system" },
      { role: "user", content: "first" },
      { role: "assistant", content: "one" },
      { role: "user", content: "second" },
      { role: "assistant", content: "two" },
    ]) + "\n", "utf8");
    fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), events.join("\n") + "\n", "utf8");
    const folder = path.join(dir, "log", "subagents");
    writeRun(folder, {
      id: agentId, runId: "run_111111111111", name: "explore", description: "scan", parent: null, pid: null,
      startedAt: 3, status: "done", endedAt: 4, durationMs: 1_000, toolCalls: 1, modelCalls: 1,
    });
    fs.writeFileSync(path.join(folder, `${agentId}.jsonl`), JSON.stringify({ k: "task", d: { text: "scan" }, at: 3 }) + "\n", "utf8");
    const reports = path.join(dir, "log", "subagent-reports");
    fs.mkdirSync(reports, { recursive: true });
    fs.writeFileSync(path.join(reports, "rep_aaaaaaaaaaaa.md"), "the report body", "utf8");
    fs.writeFileSync(path.join(reports, "rep_aaaaaaaaaaaa.json"), JSON.stringify({
      version: 1, reportId: "rep_aaaaaaaaaaaa", agentId, runId: "run_111111111111",
      status: "done", textFile: "rep_aaaaaaaaaaaa.md", pending: true,
    }), "utf8");
    fs.writeFileSync(path.join(reports, "inbox.json"), JSON.stringify({ version: 1, pending: ["rep_aaaaaaaaaaaa"] }), "utf8");

    const forked = forkSession(store, record.id, 2);
    const forkedDir = store.dir(forked.id);
    assert.equal(fs.existsSync(path.join(forkedDir, "log", "subagents", `${agentId}.json`)), true, "the registration is copied");
    assert.equal(fs.existsSync(path.join(forkedDir, "log", "subagents", `${agentId}.jsonl`)), true, "the trace is copied");
    assert.equal(fs.existsSync(path.join(forkedDir, "log", "subagent-reports")), false,
      "a branch never inherits the report store or its pending inbox");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the collaboration budget settings round-trip through settings.json", () => {
  const root = tmp("nexon-ma-budget-settings-");
  try {
    const home = path.join(root, "home");
    saveSettings({ subagent_budget_requests: 12, subagent_budget_tokens: 50_000 }, home);
    const loaded = loadSettings(home);
    assert.equal(loaded.subagent_budget_requests, 12);
    assert.equal(loaded.subagent_budget_tokens, 50_000);
    saveSettings({ subagent_budget_requests: null, subagent_budget_tokens: null }, home);
    const cleared = loadSettings(home);
    assert.equal(cleared.subagent_budget_requests, undefined);
    assert.equal(cleared.subagent_budget_tokens, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("subagents panel stays read-only (no composer, direct message input or hint footer)", () => {
  const panel = fs.readFileSync(path.join(process.cwd(), "desktop", "renderer", "src", "panels", "subagents-panel.tsx"), "utf8");
  assert.equal(panel.includes("Textarea"), false, "no text input for messaging a sub-agent directly");
  assert.equal(panel.includes("sendInstruction"), false, "the panel does not send directly to sub-agents");
  assert.equal(panel.includes("subagent-readonly-hint"), false, "no hint footer; the panel is just the list and the trace");
});

test("the subagents settings page keeps a role's access tier through its read/save round-trip", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "desktop", "renderer", "src", "settings", "pages", "subagents.tsx"), "utf8");
  assert.match(source, /access\?: "inspect" \| "verify" \| "edit"/, "the page profile carries the access field");
  assert.match(source, /record\.access === "inspect"/, "the page reads a stored access tier");
  assert.match(source, /draft\.access \? \{ access: draft\.access \}/, "saving a role keeps its access tier");
});

test("page rows fold by runId: a late ending of an earlier run cannot relabel the newer run", () => {
  const agentId = "abcdef012345";
  let items: Array<{ kind: string; agentId?: string }> = [];
  const start1 = { type: "subagent_start", id: agentId, name: "explore", description: "first", runId: "run_111111111111", startedAt: 10, at: 10 };
  items = foldSubagentStart(items, "row-1", start1, 10);
  const row1 = items[0] as unknown as SubagentRow;
  assert.equal(row1.runId, "run_111111111111");

  // A continuation starts a new run on the same agentId.
  const start2 = { type: "subagent_start", id: agentId, name: "explore", description: "second", runId: "run_222222222222", startedAt: 20, at: 20, resumed: true };
  items = foldSubagentStart(items, "row-2", start2, 20);
  assert.equal(items.length, 1, "the same context reopens its one row");
  const row2 = items[0] as unknown as SubagentRow;
  assert.equal(row2.runId, "run_222222222222");
  assert.equal(row2.status, "running");

  // The old run's late ending arrives after the new run started: it must not touch the new row.
  items = subagentEnded(items, { type: "subagent_end", id: agentId, status: "done", runId: "run_111111111111", at: 21 }, 21);
  assert.equal((items[0] as unknown as SubagentRow).status, "running", "the late old ending is ignored");

  // The new run's own ending applies.
  items = subagentEnded(items, { type: "subagent_end", id: agentId, status: "done", runId: "run_222222222222", at: 25 }, 25);
  assert.equal((items[0] as unknown as SubagentRow).status, "done");
  assert.equal((items[0] as unknown as SubagentRow).endedAt, 25);

  // A start without a runId keeps the old folding behaviour (no runId on the row).
  const legacy = subagentStarted("row-3", { type: "subagent_start", id: "000000000001", name: "explore", description: "x", at: 1 }, 1);
  assert.equal(legacy?.runId, undefined);
});

test("retract drops the sub-agent handle: no listing, no continuation, no report", async () => {
  const root = tmp("nexon-ma-retract-");
  try {
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    trustFolder(work, home);
    const store = new SessionStore(home);
    const record = store.create(work);
    const usage = { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 };
    let childCalls = 0;
    let rootCalls = 0;
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
        const joined = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        if (joined.includes("retract child task")) {
          childCalls += 1;
          return { content: "child done", toolCalls: [], usage };
        }
        rootCalls += 1;
        const lastUser = messages.map((m, i) => (m.role === "user" && typeof m.content === "string" && !m.content.includes("<nexon:") && !m.content.startsWith("[nexon]") ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
        const answered = messages.slice(lastUser + 1).some((m) => m.role === "tool");
        if (answered) return { content: "done", toolCalls: [], usage };
        return {
          content: null,
          toolCalls: [{
            id: "call_retract_child", name: "agent",
            arguments: { description: "retract child", prompt: "retract child task", subagent_type: "explore", run_in_background: true },
          }],
          usage,
        };
      },
    };
    const controller = new SessionController({ id: record.id, cwd: work, store, provider });
    controller.trust();
    controller.configure("mode", "full");
    try {
      const events: UiEvent[] = [];
      const idle = new Promise<void>((resolve) => {
        const off = controller.subscribe((event) => { events.push(event); if (event.type === "idle") { off(); resolve(); } });
      });
      assert.equal(controller.send("start it").result, "sent");
      await idle;
      const start = events.find((event) => event.type === "subagent_start") as { id?: string } | undefined;
      assert.ok(start?.id, "the sub-agent started");
      const agentId = start.id;
      const folder = path.join(store.dir(record.id), "log", "subagents");
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && readRuns(folder).find((row) => row.id === agentId)?.status !== "done") {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(readRuns(folder).find((row) => row.id === agentId)?.status, "done");
      assert.equal(childCalls, 1);

      const retracted = await controller.retract(1, undefined, { files: false });
      assert.equal(retracted.ok, true);
      const internal = controller as unknown as {
        agent: {
          executeSendMessage: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
          executeListAgents: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => ChatMessage;
          executeReadReport: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => ChatMessage;
        };
      };
      const listed = JSON.parse(String(internal.agent.executeListAgents({ id: "l", name: "list_agents", arguments: {} }).content)) as { agents: Array<{ agentId: string }> };
      assert.equal(listed.agents.some((row) => row.agentId === agentId), false, "a retracted sub-agent is no longer listed");
      const continued = await internal.agent.executeSendMessage({
        id: "sm_after_retract", name: "send_message", arguments: { agentId, message: "continue please" },
      });
      assert.match(String(continued.content), /not run/i, "a retracted sub-agent cannot be continued");
      assert.equal(childCalls, 1, "no second child run was started");
      const report = JSON.parse(String(internal.agent.executeReadReport({ id: "r", name: "read_report", arguments: { agentId } }).content)) as { found: boolean };
      assert.equal(report.found, false, "the retracted report is not readable");
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});