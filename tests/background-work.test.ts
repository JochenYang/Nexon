import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  BACKGROUND_STATUS_PRIORITY, projectBackgroundWork, summarizeBackgroundWork,
} from "../src/background-work.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import { startServer } from "../src/server.js";
import { stopPath, writeRun, type SubagentRun, type SubagentSummary } from "../src/subagent-runs.js";
import type { BackgroundTaskRecord } from "../src/tasks.js";
import type { TeamReport, TeamView, TeamWorkerView } from "../src/team.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function worker(overrides: Partial<TeamWorkerView> & { id: string; session_id: string }): TeamWorkerView {
  const now = 2_000;
  return {
    role: "reviewer",
    label: overrides.id,
    status: "idle",
    focused: false,
    queued_count: 0,
    queued: [],
    model: "",
    provider_id: "",
    effort: "",
    mode: "confirm",
    cwd: "/work",
    worktree: false,
    worktree_branch: "",
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

test("background work projection unifies tasks, workers and subagents by priority and wait reason", () => {
  const runningTask: BackgroundTaskRecord = {
    id: "bg-aaa111", command: "npm run dev", description: "dev server",
    logPath: "/tmp/bg-aaa111.log", startedAt: 1_000, status: "running",
  };
  const stoppedTask: BackgroundTaskRecord = {
    id: "bg-bbb222", command: "sleep 1", description: "short sleep",
    logPath: "/tmp/bg-bbb222.log", startedAt: 500, endedAt: 1_500, exitCode: -1,
    status: "stopped", stopReason: "stopped_by_user", notified: false,
  };
  const subagents: SubagentSummary[] = [
    {
      id: "aaaaaaaaaaaa", name: "explore", description: "inspect repo", parent: null,
      startedAt: 10, status: "running", endedAt: null, durationMs: null, toolCalls: 3, modelCalls: 1,
    },
    {
      id: "bbbbbbbbbbbb", name: "reviewer", description: "review diff", parent: null,
      startedAt: 8, status: "done", endedAt: 12, durationMs: 4_000, toolCalls: 5, modelCalls: 2,
    },
  ];
  const team: TeamView = {
    id: "team-1",
    lead_session_id: "lead-session",
    status: "active",
    default_worker_mode: "inherit",
    created_at: 2_000,
    updated_at: 3_000,
    workers: [
      worker({ id: "w1", session_id: "s-worker-running", label: "implementer", role: "implementer", status: "running", updated_at: 4_000 }),
      worker({
        id: "w2", session_id: "s-worker-queued", label: "queued-helper", status: "idle",
        queued_count: 1, queued: [{ id: "q1", text: "next task", mode: "queue" }], updated_at: 3_500,
      }),
    ],
  };
  const reports: TeamReport[] = [
    {
      id: "rep-1", team_id: team.id, worker_id: "w1", session_id: "s-worker-running",
      role: "implementer", label: "implementer", kind: "report", text: "done part one",
      review: false, status: "pending", created_at: 4_100,
    },
  ];

  const items = projectBackgroundWork({
    sessionId: "lead-session",
    tasks: [runningTask, stoppedTask],
    subagents,
    teams: [team],
    reports,
    unread: ["bg-bbb222", "aaaaaaaaaaaa"],
  });

  assert.ok(items.length >= 5);
  // Waiting first, then running, then stopped/done by status priority.
  for (let index = 1; index < items.length; index += 1) {
    assert.ok(items[index - 1].status_priority <= items[index].status_priority,
      "items are sorted by status priority");
  }

  const queuedWorker = items.find((item) => item.id === "s-worker-queued")!;
  assert.equal(queuedWorker.kind, "worker");
  assert.equal(queuedWorker.status, "waiting");
  assert.equal(queuedWorker.status_priority, BACKGROUND_STATUS_PRIORITY.waiting);
  assert.equal(queuedWorker.wait_reason, "queued-message");
  assert.equal(queuedWorker.team_id, team.id);
  assert.equal(queuedWorker.stoppable, true);

  const runningWorker = items.find((item) => item.id === "s-worker-running")!;
  assert.equal(runningWorker.status, "running");
  assert.equal(runningWorker.wait_reason, "pending-report");
  assert.equal(runningWorker.session_id, "s-worker-running");

  const subagent = items.find((item) => item.id === "aaaaaaaaaaaa")!;
  assert.equal(subagent.kind, "subagent");
  assert.equal(subagent.status, "running");
  assert.equal(subagent.tool_count, 3);
  assert.equal(subagent.unread, true);
  assert.equal(subagent.started_at, 10_000, "subagent timestamps are normalized to milliseconds");

  const doneSubagent = items.find((item) => item.id === "bbbbbbbbbbbb")!;
  assert.equal(doneSubagent.tool_count, 5);
  assert.equal(doneSubagent.status, "done");

  const task = items.find((item) => item.id === "bg-aaa111")!;
  assert.equal(task.kind, "task");
  assert.equal(task.status, "running");
  assert.equal(task.label, "dev server");
  assert.equal(task.description, "npm run dev");
  assert.equal(task.wait_reason, null);
  assert.equal(task.tool_count, null);
  assert.equal(task.stoppable, true);

  const stopped = items.find((item) => item.id === "bg-bbb222")!;
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.unread, true);
  assert.equal(stopped.wait_reason, null, "a user-stopped task owes no completion notice");
  assert.equal(stopped.notice_owed, false);
  assert.equal(stopped.stoppable, false);

  const counts = summarizeBackgroundWork(items);
  assert.equal(counts.total, items.length);
  assert.equal(counts.waiting, 1);
  assert.equal(counts.running, 3);
  assert.equal(counts.by_kind.task, 2);
  assert.equal(counts.by_kind.worker, 2);
  assert.equal(counts.by_kind.subagent, 2);
  assert.equal(counts.unread, 2);
  assert.equal(counts.undelivered, 0, "unread results and user stops never count as undelivered notices");
});

test("background work: only a task whose completion notice is owed counts as undelivered, not unread results", () => {
  const task = (id: string, extra: Partial<BackgroundTaskRecord>): BackgroundTaskRecord => ({
    id, command: "true", description: id, logPath: `/tmp/${id}.log`, startedAt: 1_000, endedAt: 2_000, status: "exited", ...extra,
  });
  const items = projectBackgroundWork({
    tasks: [
      task("bg-owed001", { notified: false, stopReason: "exited" }),
      task("bg-read001", { notified: false, delivered: true, stopReason: "exited" }),
      task("bg-sent001", { notified: true, stopReason: "exited" }),
      task("bg-user001", { notified: false, status: "stopped", stopReason: "stopped_by_user" }),
      task("bg-model01", { notified: false, status: "stopped", stopReason: "stopped_by_model" }),
    ],
    unread: ["bg-read001", "bg-user001"],
  });
  const byId = new Map(items.map((item) => [item.id, item]));
  assert.equal(byId.get("bg-owed001")?.notice_owed, true);
  assert.equal(byId.get("bg-read001")?.notice_owed, false, "output the model already read owes nothing");
  assert.equal(byId.get("bg-sent001")?.notice_owed, false);
  assert.equal(byId.get("bg-user001")?.notice_owed, false, "a user stop owes nothing even when its result is unread");
  assert.equal(byId.get("bg-model01")?.notice_owed, true, "a model stop is still announced to the model");
  assert.equal(byId.get("bg-read001")?.unread, true, "the unread result flag itself stays for the panel");
  const counts = summarizeBackgroundWork(items);
  assert.equal(counts.undelivered, 2, "only the normal exit and the model stop still await their notice");
  assert.equal(counts.unread, 2, "unread results are counted in their own field");
});

class BashBackgroundProvider implements Provider {
  private calls = 0;
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    this.calls += 1;
    if (this.calls === 1) {
      return {
        content: null,
        toolCalls: [{ id: "call-bg-1", name: "bash", arguments: {
          command: "sleep 5", description: "long sleep", run_in_background: true,
        } }],
        usage,
      };
    }
    return { content: "started the background task", toolCalls: [], usage };
  }
}

class DoneProvider implements Provider {
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    return { content: "done", toolCalls: [], usage };
  }
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("user stop cascades across background tasks and subagents, suppresses notices and keeps results unread", async (t) => {
  const dir = tmp("nexon-bg-stop-");
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const record = store.create(work);
  const controller = new SessionController({
    id: record.id, cwd: record.cwd, store, provider: new BashBackgroundProvider(),
  });
  let watcher: NodeJS.Timeout | null = null;
  t.after(() => {
    if (watcher) clearInterval(watcher);
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  controller.trust();
  controller.configure("mode", "full");

  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((ev) => {
      if (ev.type === "idle") {
        off();
        resolve();
      }
    });
  });
  assert.equal(controller.send("start a background command").result, "sent");
  await idle;

  const running = controller.taskList().find((task) => task.status === "running");
  assert.ok(running, "the background command is running after the turn");

  // Register a running sub-agent the way a spawned process would, then let the controller see it.
  const folder = path.join(store.dir(record.id), "log", "subagents");
  const run: SubagentRun = {
    id: "abcdef123456", name: "explore", description: "scan files", parent: null,
    pid: process.pid, startedAt: Date.now() / 1000, status: "running",
    endedAt: null, durationMs: null, toolCalls: 2, modelCalls: 1,
  };
  assert.equal(writeRun(folder, run), true);
  (controller as unknown as { refreshSubagents(): void }).refreshSubagents();

  // Stand in for the run process noticing the stop request and writing its ending.
  watcher = setInterval(() => {
    if (!fs.existsSync(stopPath(folder, run.id))) return;
    if (watcher) clearInterval(watcher);
    watcher = null;
    writeRun(folder, { ...run, status: "stopped", endedAt: Date.now() / 1000 });
  }, 20);
  watcher.unref?.();

  const before = controller.backgroundWork();
  assert.equal(before.items.find((item) => item.id === run.id)?.status, "running");
  assert.equal(before.items.find((item) => item.id === running.id)?.status, "running");

  const stopped = await controller.stopBackgroundWork();
  assert.deepEqual(stopped.tasks, [running.id]);
  assert.deepEqual(stopped.subagents, [run.id]);

  const after = controller.backgroundWork();
  const stoppedTask = after.items.find((item) => item.id === running.id);
  assert.equal(stoppedTask?.status, "stopped");
  assert.equal(stoppedTask?.unread, true);
  assert.equal(stoppedTask?.notice_owed, false);
  assert.equal(after.counts.undelivered, 0, "the status chip never reports user-stopped tasks as undelivered notices");
  const stoppedSubagent = after.items.find((item) => item.id === run.id);
  assert.equal(stoppedSubagent?.status, "stopped");
  assert.equal(stoppedSubagent?.unread, true);
  assert.ok(controller.unreadWorkIds().includes(running.id));
  assert.ok(controller.unreadWorkIds().includes(run.id));

  const state = controller.state() as {
    unread_background: string[];
    background_work: { counts: { unread: number } };
  };
  assert.ok(state.unread_background.includes(running.id));
  assert.ok(state.unread_background.includes(run.id));
  assert.ok(state.background_work.counts.unread >= 2);

  const journal = fs.readFileSync(path.join(store.dir(record.id), "log", "journal.jsonl"), "utf8");
  assert.match(journal, /"background_unread"/);
  assert.ok(journal.includes(running.id));
  assert.ok(journal.includes(run.id));

  // Stopped tasks never reach the model as a completion notice.
  await new Promise((resolve) => setTimeout(resolve, 120));
  const notices = controller.history().filter((ev) => ev.type === "user"
    && typeof ev.text === "string" && ev.text.includes("background task"));
  assert.equal(notices.length, 0, "a user-stopped task notice is suppressed");
  const taskRecord = controller.taskList().find((task) => task.id === running.id);
  assert.equal(taskRecord?.stopReason, "stopped_by_user");
  assert.equal(taskRecord?.notified, false);

  const read = controller.markWorkRead([running.id]);
  assert.deepEqual(read, [running.id]);
  assert.equal(controller.backgroundWork().items.find((item) => item.id === running.id)?.unread, false);
  assert.equal(controller.unreadWorkIds().includes(run.id), true);
});

test("hub cascade stop interrupts team workers, exposes them in state and keeps them unread", async (t) => {
  const dir = tmp("nexon-bg-hub-");
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const running = await startServer({ store, mcp: false, provider: new DoneProvider() });
  t.after(() => {
    running.hub.close();
    running.http.close();
    running.http.closeAllConnections?.();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  const lead = store.create(work);
  store.patch(lead.id, { mode: "full" });
  running.hub.controller(lead.id)?.trust();
  running.hub.teams.startTeam(lead.id);
  const created = running.hub.teams.createWorkers(lead.id, [{ role: "reviewer", label: "r1" }]);
  const workerSession = created.results.find((row) => row.ok)?.session_id;
  assert.ok(workerSession, "the worker session was created");
  const workerController = running.hub.controller(workerSession);
  assert.ok(workerController);
  workerController.busy = true;

  const before = running.hub.backgroundWork(lead.id);
  const workerItem = before.items.find((item) => item.kind === "worker" && item.session_id === workerSession);
  assert.ok(workerItem, "team workers are part of the unified projection");
  assert.equal(workerItem.id, workerSession);

  const result = await running.hub.stopBackgroundWork(lead.id);
  assert.deepEqual(result.stopped.workers, [workerSession]);
  assert.equal(workerController.stopping, true, "the worker turn was asked to stop");

  const response = await fetch(`${new URL(running.url).origin}/api/sessions/${lead.id}/background-work`, {
    headers: { Authorization: `Bearer ${new URL(running.url).searchParams.get("token")}` },
  }).then((r) => r.json()) as { items: { id: string; kind: string; unread: boolean }[]; counts: { total: number } };
  const projected = response.items.find((item) => item.id === workerSession && item.kind === "worker");
  assert.ok(projected);
  assert.equal(projected.unread, true);
  assert.ok(response.counts.total >= 1);

  workerController.busy = false;
  const stopped = await fetch(`${new URL(running.url).origin}/api/sessions/${lead.id}/background-work/stop`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${new URL(running.url).searchParams.get("token")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({}),
  }).then((r) => r.json()) as { ok: boolean; stopped: { workers: string[] } };
  assert.equal(stopped.ok, true);
  assert.deepEqual(stopped.stopped.workers, [], "an idle worker is not reported as stopped");
});
