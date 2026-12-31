import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  CoordinatorTaskService, DEFAULT_TASK_SLOTS, readTaskStore, taskStorePath,
  type CoordinatorTask,
} from "../src/coordinator-tasks.js";
import { SessionStore, saveSettings, trustFolder } from "../src/session.js";
import { saveProvider } from "../src/providers/store.js";
import { startServer } from "../src/server.js";
import { runBuiltinTool } from "../src/tools/index.js";
import { createSpace, listSpaceArtifacts } from "../src/workline.js";
import { decideBuiltinTool } from "../src/policy.js";
import type { Provider } from "../src/provider.js";
import type { SessionController } from "../src/controller.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function names(tools: unknown[]): string[] {
  return tools.map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
    .filter((name): name is string => typeof name === "string");
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function until(check: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function conversationText(messages: ChatMessage[]): string {
  const parts: string[] = [];
  for (const row of messages) {
    if (typeof row.content === "string") parts.push(row.content);
    else if (Array.isArray(row.content)) {
      parts.push(...row.content.map((part) => (part.type === "text" ? part.text : "")));
    }
  }
  return parts.join("\n");
}

class TaskProvider implements Provider {
  seen: Array<{ text: string; tools: string[] }> = [];
  gates = new Map<string, Promise<string>>();
  private calls = 0;

  async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    const text = conversationText(messages);
    this.seen.push({ text, tools: names(tools) });
    this.calls += 1;
    if (text.includes("[Task report")) return { content: "checked the report", toolCalls: [], usage };
    if (text.includes("needs approval")) {
      if (messages.some((row) => row.role === "tool" && row.tool_call_id === "call-approve")) {
        return { content: "finished after approval", toolCalls: [], usage };
      }
      return {
        content: null,
        toolCalls: [{ id: "call-approve", name: "bash", arguments: { command: "echo hi > approval.txt", description: "write a file" } }],
        usage,
      };
    }
    if (text.includes("[Coordinator task")) {
      for (const [key, gate] of this.gates) {
        if (text.includes(key)) {
          const reply = await gate;
          return { content: reply, toolCalls: [], usage };
        }
      }
      return { content: "finished: wrote the requested output", toolCalls: [], usage };
    }
    return { content: "acknowledged", toolCalls: [], usage };
  }
}

async function startHub(provider: Provider, home: string, work: string): Promise<{
  hub: Awaited<ReturnType<typeof startServer>>["hub"];
  url: URL;
  close: () => Promise<void>;
}> {
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  const running = await startServer({ store: new SessionStore(home), provider, mcp: false });
  return {
    hub: running.hub,
    url: new URL(running.url),
    close: async () => {
      running.hub.close();
      running.http.close();
      running.http.closeAllConnections?.();
    },
  };
}

test("coordinator task tools: create runs a separate session, reports back, and accepts only verified work", async (t) => {
  const root = tempDir("nexon-task-e2e-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  const provider = new TaskProvider();
  const { hub, url, close } = await startHub(provider, home, work);
  t.after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  saveSettings({ default_mode: "autonomous", language: "en" }, home);
  const space = createSpace(home, { name: "Release", objective: "Ship the slice", projects: [work] });
  fs.writeFileSync(path.join(work, "input.txt"), "input\n", "utf8");
  fs.writeFileSync(path.join(work, "output.txt"), "hello\n", "utf8");
  fs.writeFileSync(path.join(work, "shot.png"), "png\n", "utf8");
  const service = hub.coordinatorTasks;
  const tool = (name: string, args: unknown) => runBuiltinTool(name, args, undefined, { tasks: { service } });

  // Outside the assistant conversation there is no task service: the runner refuses.
  const outside = await runBuiltinTool("task_create", { title: "x", brief: "y", done_when: "z" }, undefined, {});
  assert.equal(outside.ok, false);
  assert.match(outside.text, /assistant conversation/);

  const created = await tool("task_create", {
    title: "Write output",
    brief: "Create output.txt with hello.",
    user_words: "please write output.txt",
    done_when: "output.txt exists and says hello",
    project: work,
    space_id: space.id,
    attachments: ["input.txt"],
  });
  assert.equal(created.ok, true, created.text);
  const id = /task: (task_[a-f0-9]{16})/.exec(created.text)?.[1];
  assert.ok(id, created.text);
  assert.match(created.text, /status: (queued|running)/);

  await until(() => service.get(id as string)?.status === "done", "the task to report done");
  const task = service.get(id as string) as CoordinatorTask;
  assert.equal(task.closed, false);
  assert.equal(task.report?.status, "done");
  assert.match(task.last_reply, /wrote the requested output/);
  const record = hub.store.get(task.session_id as string);
  assert.ok(record, "the task owns a session");
  assert.equal(record.title, "Write output");
  assert.equal(record.cwd, work);
  assert.ok(spaceBundleSessions(home, space.id).includes(record.id), "the task session joins its space");

  // The task conversation saw the task context and attachments, and cannot dispatch further tasks.
  const taskCall = provider.seen.find((row) => row.text.includes("[Coordinator task"));
  assert.ok(taskCall, "the task session received the task prompt");
  assert.match(taskCall.text, /Write output/);
  assert.match(taskCall.text, /output\.txt exists and says hello/);
  assert.match(taskCall.text, /please write output\.txt/);
  assert.ok(taskCall.text.includes(fs.realpathSync.native(path.join(work, "input.txt"))), "the attachment path travels with the task");
  assert.ok(taskCall.tools.includes("read"), "the task keeps ordinary tools");
  assert.ok(!taskCall.tools.some((name) => name.startsWith("task_")), "a task session cannot dispatch tasks");
  assert.ok(!taskCall.tools.some((name) => name.startsWith("space_")), "a task session does not hold space tools");

  // The report reached the assistant conversation as a framed task message.
  await until(() => provider.seen.some((row) => row.text.includes("[Task report")), "the report in the assistant");
  const reportCall = provider.seen.find((row) => row.text.includes("[Task report"));
  assert.match(reportCall?.text ?? "", /wrote the requested output/);

  // The summary must be accepted only for a finished report; deliverables go to the task and the space.
  const accepted = await tool("task_summary", {
    task_id: id,
    conclusion: "output.txt exists and contains hello",
    accepted: true,
    deliverables: [path.join(work, "output.txt")],
    evidence: [path.join(work, "shot.png")],
  });
  assert.equal(accepted.ok, true, accepted.text);
  const closed = service.get(id as string) as CoordinatorTask;
  assert.equal(closed.closed, true);
  assert.equal(closed.summary?.accepted, true);
  assert.deepEqual(closed.summary?.deliverables.map((row) => row.path), [path.join(work, "output.txt")]);
  assert.deepEqual(closed.summary?.evidence.map((row) => row.path), [path.join(work, "shot.png")]);
  const library = listSpaceArtifacts(home, space.id);
  assert.deepEqual(library.map((row) => row.path), [path.join(work, "output.txt")]);
  assert.equal(library[0]?.kind, "deliverable");

  const audit = fs.readFileSync(path.join(home, "tasks-events.jsonl"), "utf8");
  for (const action of ["created", "started", "round_done", "reported", "accepted"]) {
    assert.ok(audit.includes(`"action":"${action}"`), `the audit log records ${action}`);
  }
  // The panel's list route carries the space name beside each task.
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  const listed = await (await fetch(`${url.origin}/api/tasks`, { headers })).json() as {
    tasks: Array<{ id: string; space_name?: string; status: string }>;
  };
  const row = listed.tasks.find((entry) => entry.id === id);
  assert.ok(row, "the tasks route lists the task");
  assert.equal(row.space_name, "Release");
  const overview = await (await fetch(`${url.origin}/api/state?cwd=${encodeURIComponent(work)}`, { headers })).json() as {
    sessions: Array<{ id: string }>;
    projects: Array<{ path: string; sessions: Array<{ id: string }> }>;
    dispatched?: Array<{ id: string; task_id?: string }>;
  };
  assert.equal(overview.dispatched?.find((entry) => entry.id === record.id)?.task_id, id, "the task session sits in the dispatched group");
  const projectSessions = overview.projects.find((project) => project.path === work)?.sessions ?? [];
  assert.equal(projectSessions.some((entry) => entry.id === record.id), false, "it is not mixed into the project list");
  assert.equal(overview.sessions.some((entry) => entry.id === record.id), false, "nor into the selected project's session list");
});

function spaceBundleSessions(home: string, id: string): string[] {
  return JSON.parse(fs.readFileSync(path.join(home, "spaces", id, "space.json"), "utf8")).sessions as string[];
}

test("task lifecycle: send continues a finished task, stop keeps it open, cancel and takeover close it", async (t) => {
  const root = tempDir("nexon-task-life-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  const provider = new TaskProvider();
  const { hub, close } = await startHub(provider, home, work);
  t.after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  saveSettings({ default_mode: "autonomous" }, home);
  const service = hub.coordinatorTasks;
  const tool = (name: string, args: unknown) => runBuiltinTool(name, args, undefined, { tasks: { service } });

  const created = await tool("task_create", {
    title: "Lifecycle", brief: "Do a round.", done_when: "round completes", project: work,
  });
  assert.equal(created.ok, true, created.text);
  const id = /task: (task_[a-f0-9]{16})/.exec(created.text)?.[1] as string;
  await until(() => service.get(id)?.status === "done", "first round done");

  // A finished (not accepted) task can be continued with a new round.
  const sent = await tool("task_send", { task_id: id, message: "Please add one more check." });
  assert.equal(sent.ok, true, sent.text);
  await until(() => service.get(id)?.status === "done" && (service.get(id)?.round ?? 0) === 2, "second round done");
  assert.equal(service.get(id)?.closed, false);

  // Stop on a running task keeps it open.
  const slow = await tool("task_create", {
    title: "Slow round", brief: "Wait on a gate.", done_when: "done", project: work,
  });
  const slowId = /task: (task_[a-f0-9]{16})/.exec(slow.text)?.[1] as string;
  await until(() => service.get(slowId)?.status === "running", "slow task running");
  let release: (text: string) => void = () => {};
  // Replace the next task call with a gated reply: the provider already answered "Slow round" once,
  // so start a new round that waits.
  provider.gates.set("Slow round", new Promise<string>((resolve) => { release = resolve; }));
  await tool("task_send", { task_id: slowId, message: "another pass" });
  await until(() => provider.seen.some((row) => row.text.includes("Slow round") && row.text.includes("another pass")), "gated round started");
  const stopped = await tool("task_stop", { task_id: slowId });
  assert.equal(stopped.ok, true, stopped.text);
  assert.match(stopped.text, /status: stopped/);
  assert.equal(service.get(slowId)?.closed, false);
  release("finished after stop");
  await new Promise((resolve) => setTimeout(resolve, 80));

  // Cancel is permanent: the task refuses more work.
  const cancelled = await tool("task_cancel", { task_id: slowId });
  assert.equal(cancelled.ok, true, cancelled.text);
  assert.equal(service.get(slowId)?.status, "cancelled");
  assert.equal(service.get(slowId)?.closed, true);
  const refused = await tool("task_send", { task_id: slowId, message: "resume?" });
  assert.equal(refused.ok, false);
  assert.match(refused.text, /closed|cancelled/);

  // Take over closes the task and returns its brief for the coordinator to continue itself.
  const taken = await tool("task_take_over", { task_id: id });
  assert.equal(taken.ok, true, taken.text);
  assert.match(taken.text, /stop_reason: taken_over/);
  assert.match(taken.text, /Brief:/);
  assert.equal(service.get(id)?.closed, true);
});

test("task slots: only running tasks take a slot, waiting tasks free it, and extra tasks queue in order", async (t) => {
  const root = tempDir("nexon-task-slots-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  saveSettings({ default_mode: "autonomous", task_slots: 2 }, home);
  const provider = new TaskProvider();
  const { hub, close } = await startHub(provider, home, work);
  t.after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  const service = hub.coordinatorTasks;
  const tool = (name: string, args: unknown) => runBuiltinTool(name, args, undefined, { tasks: { service } });
  assert.equal(DEFAULT_TASK_SLOTS, 20);

  const makeGate = (key: string) => {
    let release: (text: string) => void = () => {};
    provider.gates.set(key, new Promise<string>((resolve) => { release = resolve; }));
    return () => release("finished");
  };
  const releaseA = makeGate("Task A");
  const releaseB = makeGate("Task B");
  const releaseC = makeGate("Task C");

  const a = await tool("task_create", { title: "Task A", brief: "gate A", done_when: "a", project: work });
  const b = await tool("task_create", { title: "Task B", brief: "gate B", done_when: "b", project: work });
  const c = await tool("task_create", { title: "Task C", brief: "gate C", done_when: "c", project: work });
  const idA = /task: (task_[a-f0-9]{16})/.exec(a.text)?.[1] as string;
  const idB = /task: (task_[a-f0-9]{16})/.exec(b.text)?.[1] as string;
  const idC = /task: (task_[a-f0-9]{16})/.exec(c.text)?.[1] as string;
  await until(() => service.get(idA)?.status === "running" && service.get(idB)?.status === "running", "two tasks running");
  assert.equal(service.get(idC)?.status, "queued", "the third task waits for a slot");

  // A queued task cannot be accepted before it has reported.
  const early = await tool("task_summary", { task_id: idC, conclusion: "done", accepted: true });
  assert.equal(early.ok, false);
  assert.match(early.text, /not reported|finished/i);

  releaseA();
  await until(() => service.get(idA)?.status === "done", "task A done");
  await until(() => service.get(idC)?.status === "running", "task C starts after A frees its slot");
  releaseB();
  releaseC();
  await until(() => service.get(idB)?.status === "done" && service.get(idC)?.status === "done", "B and C done");
});

test("task approvals: a task waiting for the person frees its slot and the coordinator cannot answer for them", async (t) => {
  const root = tempDir("nexon-task-approval-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  saveSettings({ default_mode: "confirm", task_slots: 1 }, home);
  const provider = new TaskProvider();
  const { hub, close } = await startHub(provider, home, work);
  t.after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  const service = hub.coordinatorTasks;
  const tool = (name: string, args: unknown) => runBuiltinTool(name, args, undefined, { tasks: { service } });

  const first = await tool("task_create", {
    title: "Needs approval", brief: "needs approval to run bash", done_when: "command runs", project: work,
  });
  const idFirst = /task: (task_[a-f0-9]{16})/.exec(first.text)?.[1] as string;
  await until(() => service.get(idFirst)?.status === "waiting_approval", "the task waits for approval");
  const firstTask = service.get(idFirst) as CoordinatorTask;
  const controller = hub.controller(firstTask.session_id as string) as SessionController;
  assert.ok(controller.approvalPending > 0, "the task session holds the approval card");
  assert.equal(service.get(idFirst)?.closed, false);

  // With the single slot freed, another task runs; the waiting task did not block it.
  const second = await tool("task_create", {
    title: "Second task", brief: "plain reply", done_when: "done", project: work,
  });
  const idSecond = /task: (task_[a-f0-9]{16})/.exec(second.text)?.[1] as string;
  await until(() => service.get(idSecond)?.status === "done", "the second task ran while the first waited");
  assert.equal(service.get(idFirst)?.status, "waiting_approval", "the first task still waits for the person");

  // Only the person's answer resolves the card; the task then finishes.
  const pending = (controller as unknown as { approvals: Map<string, unknown> }).approvals;
  const approvalId = [...pending.keys()][0];
  assert.ok(approvalId, "an approval id exists");
  controller.approve(approvalId, "allow-once");
  await until(() => service.get(idFirst)?.status === "done", "the approved task finishes");
});

test("task security: untrusted, overlapping, credential and non-git targets are refused before any session exists", async (t) => {
  const root = tempDir("nexon-task-sec-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  const untrusted = path.join(root, "untrusted");
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(untrusted, { recursive: true });
  const provider = new TaskProvider();
  const { hub, close } = await startHub(provider, home, work);
  t.after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  saveSettings({ default_mode: "autonomous" }, home);
  const service = hub.coordinatorTasks;
  const tool = (name: string, args: unknown) => runBuiltinTool(name, args, undefined, { tasks: { service } });
  const before = hub.store.list().length;

  const badUntrusted = await tool("task_create", {
    title: "No trust", brief: "x", done_when: "y", project: untrusted,
  });
  assert.equal(badUntrusted.ok, false);
  assert.match(badUntrusted.text, /not trusted/i);

  fs.mkdirSync(path.join(home, "inside"), { recursive: true });
  const overlapping = await tool("task_create", {
    title: "Overlap", brief: "x", done_when: "y", project: path.join(home, "inside"),
  });
  assert.equal(overlapping.ok, false);
  assert.match(overlapping.text, /overlap/i);

  fs.writeFileSync(path.join(work, ".env"), "SECRET=1\n", "utf8");
  const credential = await tool("task_create", {
    title: "Credential", brief: "x", done_when: "y", project: work, attachments: [".env"],
  });
  assert.equal(credential.ok, false);
  assert.match(credential.text, /credential/i);

  const missing = await tool("task_create", {
    title: "Missing", brief: "x", done_when: "y", project: work, attachments: ["nope.txt"],
  });
  assert.equal(missing.ok, false);
  assert.match(missing.text, /does not exist/i);

  const noGit = await tool("task_create", {
    title: "Worktree", brief: "x", done_when: "y", project: work, worktree: true,
  });
  assert.equal(noGit.ok, false, noGit.text);

  assert.equal(hub.store.list().length, before, "no refused dispatch created a session");
  assert.equal(service.list().length, 0, "no refused dispatch created a task record");

  // Task tools follow the permission mode: reads are allowed, changes follow the write rule.
  assert.equal(decideBuiltinTool("task_summary", { task_id: "x" }, "plan").action, "allow");
  assert.equal(decideBuiltinTool("task_create", { title: "x" }, "plan").action, "deny");
  assert.equal(decideBuiltinTool("task_create", { title: "x" }, "confirm").action, "ask");
  assert.equal(decideBuiltinTool("task_create", { title: "x" }, "autonomous").action, "allow");
});

test("task restart recovery: running tasks stop, queued tasks resume in order, closed tasks stay closed", () => {
  const root = tempDir("nexon-task-restart-");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const base: CoordinatorTask = {
    id: "task_0000000000000001", title: "Running", brief: "b", user_words: "", done_when: "d",
    project: "/work", space_id: null, attachments: [], worktree: false, session_id: "sess-running",
    cwd: "/work", status: "running", closed: false, stop_reason: null, created_at: 1, updated_at: 1,
    queued_at: 1, started_at: 1, ended_at: null, round: 1, last_reply: "", report: null, summary: null,
    pending_messages: [],
  };
  const tasks: CoordinatorTask[] = [
    base,
    { ...base, id: "task_0000000000000002", title: "Queued", session_id: "sess-queued", status: "queued", queued_at: 2, started_at: null, round: 0 },
    { ...base, id: "task_0000000000000003", title: "Cancelled", session_id: "sess-cancelled", status: "cancelled", closed: true, stop_reason: "cancelled" },
    { ...base, id: "task_0000000000000004", title: "Done", session_id: "sess-done", status: "done", closed: true, summary: { conclusion: "ok", accepted: true, deliverables: [], evidence: [], at: 2 } },
  ];
  fs.writeFileSync(taskStorePath(home), JSON.stringify({ version: 1, tasks }), "utf8");
  const started: Array<{ id: string; text: string }> = [];
  const fake = (id: string) => ({
    id,
    subscribe: () => () => {},
    busy: false,
    approvalOnlyPending: 0,
    askPending: 0,
    state: () => ({ queued_messages: [] }),
    lastTurnReply: () => "",
    sendExternal: (text: string) => { started.push({ id, text }); return { result: "started" }; },
  } as unknown as SessionController);
  const service = new CoordinatorTaskService({
    home,
    store: new SessionStore(home),
    createSession: () => { throw new Error("unused"); },
    getRecord: () => null,
    patchSession: () => null,
    controller: (id) => id === "sess-queued" || id === "sess-running" ? fake(id) : null,
    assistant: () => ({ id: "assistant" }),
  }, { slots: 1 });
  try {
    const result = service.restartReconcile();
    assert.deepEqual(result.stopped, ["task_0000000000000001"]);
    const after = readTaskStore(home).data.tasks;
    const running = after.find((row) => row.id === "task_0000000000000001");
    assert.equal(running?.status, "stopped");
    assert.equal(running?.stop_reason, "service_restarted");
    assert.equal(running?.closed, false, "an interrupted task stays open for task_send");
    const queued = after.find((row) => row.id === "task_0000000000000002");
    assert.equal(queued?.status, "running", "the queued task starts on restart");
    assert.equal(queued?.round, 1);
    assert.deepEqual(started.map((row) => row.id), ["sess-queued"], "only the queued task was dispatched");
    assert.equal(after.find((row) => row.id === "task_0000000000000003")?.status, "cancelled");
    assert.equal(after.find((row) => row.id === "task_0000000000000004")?.status, "done");
  } finally {
    service.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

test("task dispatch boundaries: an explicit project, scratch only on request, safe attachments and no full escalation", async (t) => {
  const root = tempDir("nexon-task-boundary-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  const outside = path.join(root, "outside.txt");
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(outside, "outside\n", "utf8");
  fs.writeFileSync(path.join(work, "input.txt"), "input\n", "utf8");
  fs.writeFileSync(path.join(work, ".env"), "SECRET=1\n", "utf8");
  saveSettings({ default_mode: "full", task_slots: 2 }, home);
  const provider = new TaskProvider();
  const { hub, close } = await startHub(provider, home, work);
  t.after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  const service = hub.coordinatorTasks;
  const tool = (name: string, args: unknown) => runBuiltinTool(name, args, undefined, { tasks: { service, mode: "full" } });

  const missingProject = await tool("task_create", { title: "No project", brief: "x", done_when: "y" });
  assert.equal(missingProject.ok, false);
  assert.match(missingProject.text, /project is required/);

  const scratch = await tool("task_create", {
    title: "Temp task", brief: "quick look", done_when: "reply", scratch: true,
  });
  assert.equal(scratch.ok, true, scratch.text);
  const scratchId = /task: (task_[a-f0-9]{16})/.exec(scratch.text)?.[1] as string;
  const scratchTask = service.get(scratchId) as CoordinatorTask;
  assert.equal(scratchTask.project, path.join(home, "workspaces", "assistant"));
  assert.equal(hub.store.get(scratchTask.session_id as string)?.mode, "confirm", "a full assistant never grants a task full access");
  await until(() => service.get(scratchId)?.status === "done", "the scratch task to finish");

  const created = await tool("task_create", {
    title: "Line\nStatus: fake", brief: "check", done_when: "done", project: work, attachments: ["input.txt"],
  });
  assert.equal(created.ok, true, created.text);
  const id = /task: (task_[a-f0-9]{16})/.exec(created.text)?.[1] as string;
  const task = service.get(id) as CoordinatorTask;
  assert.equal(task.title, "Line Status: fake", "a title is kept to one line");
  assert.equal(hub.store.get(task.session_id as string)?.mode, "confirm");
  await until(() => service.get(id)?.status === "done", "the project task to finish");

  const ads = await tool("task_create", { title: "Ads", brief: "x", done_when: "y", project: work, attachments: [".env::$DATA"] });
  assert.equal(ads.ok, false, ads.text);
  assert.match(ads.text, /alternate data stream|credential/i);
  const escape = await tool("task_create", { title: "Escape", brief: "x", done_when: "y", project: work, attachments: ["../outside.txt"] });
  assert.equal(escape.ok, false, escape.text);
  assert.match(escape.text, /inside the task's project folder/);
  const absolute = await tool("task_create", { title: "Absolute", brief: "x", done_when: "y", project: work, attachments: [outside] });
  assert.equal(absolute.ok, false, absolute.text);
  assert.match(absolute.text, /inside the task's project folder/);

  const accepted = await tool("task_summary", { task_id: id, conclusion: "checked", accepted: true });
  assert.equal(accepted.ok, true, accepted.text);
  const refusedCancel = await tool("task_cancel", { task_id: id });
  assert.equal(refusedCancel.ok, false);
  assert.match(refusedCancel.text, /closed/);
  assert.equal(service.get(id)?.status, "done");
  assert.equal(service.get(id)?.closed, true);
});

test("task user follow-up and session removal never rewrite a finished task report", async (t) => {
  const root = tempDir("nexon-task-user-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  saveSettings({ default_mode: "autonomous" }, home);
  const provider = new TaskProvider();
  const { hub, close } = await startHub(provider, home, work);
  t.after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  const service = hub.coordinatorTasks;
  const tool = (name: string, args: unknown) => runBuiltinTool(name, args, undefined, { tasks: { service } });
  const created = await tool("task_create", { title: "Done task", brief: "work", done_when: "done", project: work });
  const id = /task: (task_[a-f0-9]{16})/.exec(created.text)?.[1] as string;
  await until(() => service.get(id)?.status === "done", "the task to finish");
  const before = service.get(id) as CoordinatorTask;
  const reportCount = () => provider.seen.filter((row) => row.text.includes("[Task report")).length;
  const reportsBefore = reportCount();

  // The person opens the finished task conversation and asks a follow-up themselves.
  const controller = hub.controller(before.session_id as string);
  assert.ok(controller);
  controller.send("person typed this follow-up", "queue");
  await until(() => provider.seen.some((row) => row.text.includes("person typed this follow-up")), "the user turn to run");
  await new Promise((resolve) => setTimeout(resolve, 120));
  const after = service.get(id) as CoordinatorTask;
  assert.equal(after.status, "done");
  assert.equal(after.last_reply, before.last_reply, "the user's turn is not the task's report");
  assert.equal(after.report?.text, before.report?.text);
  assert.equal(reportCount(), reportsBefore, "the assistant gets no duplicate task report");

  hub.deleteSession(before.session_id as string);
  const deleted = service.get(id) as CoordinatorTask;
  assert.equal(deleted.status, "failed");
  assert.equal(deleted.closed, true);
  assert.equal(deleted.stop_reason, "session_deleted");
});

test("a corrupt task store keeps the service starting and stays read-only", async () => {
  const home = tempDir("nexon-task-corrupt-");
  fs.writeFileSync(taskStorePath(home), "{not json", "utf8");
  const running = await startServer({ store: new SessionStore(home), provider: new TaskProvider(), mcp: false });
  const url = new URL(running.url);
  try {
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
    const response = await fetch(`${url.origin}/api/tasks`, { headers });
    assert.equal(response.status, 500);
    const body = await response.json() as { ok?: boolean; code?: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, "task-store-corrupt");
    assert.equal(fs.readFileSync(taskStorePath(home), "utf8"), "{not json", "the corrupt file is never overwritten");
    const assistant = await (await fetch(`${url.origin}/api/assistant`, { headers })).json() as { id: string };
    assert.equal((await fetch(`${url.origin}/api/sessions/${assistant.id}`, { headers })).status, 200, "the assistant conversation still opens");
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-task-corrupt-cwd-"));
    try {
      const ordinary = running.hub.store.create(cwd);
      assert.equal((await fetch(`${url.origin}/api/sessions/${ordinary.id}`, { headers })).status, 200, "an ordinary conversation still opens");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    }
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("task_send steer reaches a running task turn and keeps its round", async (t) => {
  const root = tempDir("nexon-task-steer-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  saveSettings({ default_mode: "confirm" }, home);
  let releaseFirst: () => void = () => {};
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let started = false;
  let secondCall = "";
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      const text = messages.map((row) => typeof row.content === "string" ? row.content : "").join("\n");
      if (text.includes("[Task report")) return { content: "checked", toolCalls: [], usage };
      if (text.includes("[Coordinator task")) {
        const calledEcho = messages.some((row) =>
          row.role === "assistant" && Array.isArray(row.tool_calls)
          && row.tool_calls.some((call) => call.id === "call-echo"));
        if (!calledEcho) {
          if (!started) { started = true; await firstGate; }
          return {
            content: null,
            toolCalls: [{ id: "call-echo", name: "bash", arguments: { command: "echo first", description: "echo" } }],
            usage,
          };
        }
        secondCall = text;
        return { content: "finished after steering", toolCalls: [], usage };
      }
      return { content: "acknowledged", toolCalls: [], usage };
    },
  };
  const { hub, close } = await startHub(provider, home, work);
  t.after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  const service = hub.coordinatorTasks;
  const tool = (name: string, args: unknown) => runBuiltinTool(name, args, undefined, { tasks: { service, mode: "autonomous" } });
  const created = await tool("task_create", { title: "Steerable", brief: "truth probe", done_when: "done", project: work });
  const id = /task: (task_[a-f0-9]{16})/.exec(created.text)?.[1] as string;
  await until(() => started && service.get(id)?.status === "running", "the task turn to start");
  const steered = await tool("task_send", { task_id: id, message: "adjust course now", delivery: "steer" });
  assert.equal(steered.ok, true, steered.text);
  releaseFirst();
  await until(() => service.get(id)?.status === "done", "the steered task to finish");
  assert.match(secondCall, /adjust course now/, "the steered message reached the running turn");
  assert.equal(service.get(id)?.round, 1, "steering does not start another round");
});

test("task model: inherits the assistant's model, honors an explicit model and refuses invalid choices", async (t) => {
  const root = tempDir("nexon-task-model-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  saveSettings({ default_mode: "autonomous" }, home);
  const alpha = saveProvider(home, {
    name: "Alpha", protocol: "openai-chat", apiBase: "https://alpha.example.test/v1",
    models: [{ id: "alpha-model" }],
  });
  const beta = saveProvider(home, {
    name: "Beta", protocol: "openai-chat", apiBase: "https://beta.example.test/v1",
    models: [{ id: "beta-model" }],
  });
  const provider = new TaskProvider();
  const { hub, close } = await startHub(provider, home, work);
  t.after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  const service = hub.coordinatorTasks;
  const tool = (args: unknown, inheritModel: { providerId: string; model: string }) =>
    runBuiltinTool("task_create", args, undefined, { tasks: { service, mode: "autonomous", inheritModel } });

  const inherited = await tool({
    title: "Inherited", brief: "work", done_when: "done", project: work,
  }, { providerId: alpha.id, model: "alpha-model" });
  assert.equal(inherited.ok, true, inherited.text);
  const inheritedId = /task: (task_[a-f0-9]{16})/.exec(inherited.text)?.[1] as string;
  const inheritedTask = service.get(inheritedId) as CoordinatorTask;
  assert.equal(inheritedTask.model, "alpha-model");
  assert.equal(inheritedTask.provider_id, alpha.id);
  const inheritedRecord = hub.store.get(inheritedTask.session_id as string);
  assert.equal(inheritedRecord?.model, "alpha-model");
  assert.equal(inheritedRecord?.provider_id, alpha.id);

  const explicit = await tool({
    title: "Explicit", brief: "work", done_when: "done", project: work,
    model: "beta-model", provider_id: beta.id,
  }, { providerId: alpha.id, model: "alpha-model" });
  assert.equal(explicit.ok, true, explicit.text);
  const explicitId = /task: (task_[a-f0-9]{16})/.exec(explicit.text)?.[1] as string;
  const explicitTask = service.get(explicitId) as CoordinatorTask;
  assert.equal(explicitTask.model, "beta-model");
  assert.equal(explicitTask.provider_id, beta.id);
  assert.equal(hub.store.get(explicitTask.session_id as string)?.provider_id, beta.id);

  const countBefore = service.list().length;
  const badModel = await tool({
    title: "Bad model", brief: "work", done_when: "done", project: work,
    model: "missing-model", provider_id: beta.id,
  }, { providerId: alpha.id, model: "alpha-model" });
  assert.equal(badModel.ok, false, badModel.text);
  assert.match(badModel.text, /not an enabled model/);
  const missingProvider = await tool({
    title: "Bad provider", brief: "work", done_when: "done", project: work,
    model: "beta-model", provider_id: "no-such-provider",
  }, { providerId: alpha.id, model: "alpha-model" });
  assert.equal(missingProvider.ok, false);
  assert.match(missingProvider.text, /does not exist/);
  assert.equal(service.list().length, countBefore, "an invalid model never creates a task or session");
});

test("coordinator end-to-end: a scripted assistant dispatches through task_create and receives the report", async (t) => {
  const root = tempDir("nexon-task-model-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  saveSettings({ default_mode: "autonomous", language: "en" }, home);
  const calls: Array<{ text: string; tools: string[] }> = [];
  const provider: Provider = {
    async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
      const text = conversationText(messages);
      calls.push({ text, tools: names(tools) });
      if (text.includes("[Coordinator task")) return { content: "task reply: wrote result.txt", toolCalls: [], usage };
      if (text.includes("[Task report")) return { content: "verified the report", toolCalls: [], usage };
      const calledTaskCreate = messages.some((row) =>
        row.role === "assistant" && Array.isArray(row.tool_calls)
        && row.tool_calls.some((tc) => tc.id === "call-task-1"));
      if (text.includes("dispatch this task") && !calledTaskCreate) {
        return {
          content: null,
          toolCalls: [{
            id: "call-task-1",
            name: "task_create",
            arguments: {
              title: "Scripted task",
              brief: "Write result.txt in the project.",
              user_words: "please write result.txt",
              done_when: "result.txt exists",
              project: work,
            },
          }],
          usage,
        };
      }
      return { content: "dispatched", toolCalls: [], usage };
    },
  };
  const { hub, close } = await startHub(provider, home, work);
  t.after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  const assistant = hub.assistant();
  const assistantController = hub.controller(assistant.id);
  assert.ok(assistantController);
  assistantController.configure("mode", "autonomous");
  assistantController.send("dispatch this task", "queue");
  await until(() => hub.coordinatorTasks.list().some((row) => row.status === "done"), "the task to finish");
  const task = hub.coordinatorTasks.list()[0];
  assert.ok(task);
  assert.equal(task.title, "Scripted task");
  await until(() => calls.some((row) => row.text.includes("[Task report")), "the report to reach the assistant");
  const assistantCall = calls.find((row) => row.text.includes("dispatch this task"));
  assert.ok(assistantCall?.tools.includes("task_create"), "the assistant is offered task_create");
  assert.ok(assistantCall?.tools.includes("space_list"), "the assistant is offered space tools");
  const taskCall = calls.find((row) => row.text.includes("[Coordinator task"));
  assert.ok(!taskCall?.tools.some((name) => name.startsWith("task_")), "the task session cannot dispatch tasks");
  const journal = assistantController.history();
  const reportEvent = journal.find((ev) => ev.type === "user" && (ev as { source?: string }).source === "task");
  assert.ok(reportEvent, "the report is recorded in the assistant conversation as a task message");
  assert.match(JSON.stringify(reportEvent), /task reply: wrote result\.txt/);
});

/** Deterministic task-session controller fake for turn-settlement tests. */
function settleHarness(prefix: string) {
  const root = tempDir(prefix);
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const task: CoordinatorTask = {
    id: "task_0000000000000011", title: "Settlement", brief: "b", user_words: "", done_when: "d",
    project: "/work", space_id: null, attachments: [], worktree: false, session_id: "sess-settle",
    cwd: "/work", status: "running", closed: false, stop_reason: null, created_at: 1, updated_at: 1,
    queued_at: 1, started_at: 1, ended_at: null, round: 1, last_reply: "", report: null, summary: null,
    pending_messages: [],
  };
  fs.writeFileSync(taskStorePath(home), JSON.stringify({ version: 1, tasks: [task] }), "utf8");
  let subscriber: ((event: unknown) => void) | null = null;
  let activeWork = true;
  let reply = "first reply";
  let replyFailures = 0;
  const controller = {
    id: "sess-settle",
    subscribe: (fn: (event: unknown) => void) => { subscriber = fn; return () => undefined; },
    busy: true,
    approvalOnlyPending: 0,
    askPending: 0,
    state: () => ({ queued_messages: [] }),
    lastTurnReply: () => {
      if (replyFailures > 0) {
        replyFailures -= 1;
        throw new Error("transient reply read failure");
      }
      return reply;
    },
    hasActiveWork: () => activeWork,
    sendExternal: () => ({ result: "started" }),
  } as unknown as SessionController;
  const service = new CoordinatorTaskService({
    home,
    store: new SessionStore(home),
    createSession: () => { throw new Error("unused"); },
    getRecord: () => null,
    patchSession: () => null,
    controller: (id) => id === "sess-settle" ? controller : null,
    assistant: () => ({ id: "assistant" }),
  }, { slots: 1, settlePoll: { fastMs: 2, slowMs: 2, idleMs: 5, fastPolls: 2, maxPolls: 4 } });
  service.attachController(controller);
  return {
    root,
    home,
    task,
    service,
    fire: (event: unknown) => subscriber?.(event),
    setActive: (value: boolean) => { activeWork = value; },
    setReply: (value: string) => { reply = value; },
    failReplies: (count: number) => { replyFailures = count; },
    roundDoneEvents: () => {
      try {
        return fs.readFileSync(path.join(home, "tasks-events.jsonl"), "utf8").trim().split("\n")
          .map((line) => JSON.parse(line) as { action: string; task_id: string })
          .filter((row) => row.task_id === task.id && row.action === "round_done").length;
      } catch {
        return 0;
      }
    },
    cleanup: () => {
      service.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    },
  };
}

test("task settlement waits out controller cleanup, keeps pending past the poll cap, and recovers without an extra event", async () => {
  const harness = settleHarness("nexon-task-settle-cap-");
  try {
    harness.fire({ type: "turn_end", status: "done" });
    // Polls run out while the controller still has cleanup work: the task must not settle yet.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(harness.service.get(harness.task.id)?.status, "running", "no premature settlement while the controller has work");
    assert.equal(harness.roundDoneEvents(), 0, "no report is delivered while cleanup runs");

    // The controller finishes with no further event (a long TurnEnd hook emits none): the slow
    // heartbeat still settles the kept pending turn.
    harness.setActive(false);
    harness.setReply("after cleanup");
    await until(() => harness.service.get(harness.task.id)?.status === "done", "the task to settle after the poll cap");
    assert.match(harness.service.get(harness.task.id)?.report?.text ?? "", /after cleanup/);
    assert.equal(harness.roundDoneEvents(), 1, "exactly one report");
  } finally {
    harness.cleanup();
  }
});

test("a settlement that fails while persisting keeps the pending turn status and retries", async () => {
  const harness = settleHarness("nexon-task-settle-retry-");
  try {
    harness.setActive(false);
    harness.setReply("recovered reply");
    harness.failReplies(1);
    harness.fire({ type: "turn_end", status: "done" });
    await until(() => harness.service.get(harness.task.id)?.status === "done", "the retried settlement to finish");
    assert.match(harness.service.get(harness.task.id)?.report?.text ?? "", /recovered reply/);
    assert.equal(harness.roundDoneEvents(), 1, "the retry settles the same turn once");
  } finally {
    harness.cleanup();
  }
});

test("a steered continuation overwrites the pending turn status and reports once with the latest reply", async () => {
  const harness = settleHarness("nexon-task-settle-steer-");
  try {
    harness.fire({ type: "turn_end", status: "done" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.service.get(harness.task.id)?.status, "running", "waits while the controller is finishing");

    // The controller handed the unread steer into another turn, which ended with a new reply.
    harness.setReply("steered continuation reply");
    harness.fire({ type: "turn_end", status: "done" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.service.get(harness.task.id)?.status, "running", "still waits for the continuation cleanup");

    harness.setActive(false);
    harness.fire({ type: "idle" });
    await until(() => harness.service.get(harness.task.id)?.status === "done", "the task to settle after the steered continuation");
    const report = harness.service.get(harness.task.id)?.report?.text ?? "";
    assert.match(report, /steered continuation reply/);
    assert.equal(harness.roundDoneEvents(), 1, "the round is reported once with the latest reply");
  } finally {
    harness.cleanup();
  }
});
