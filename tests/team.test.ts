import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

import { WebHub, startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import { Agent } from "../src/agent.js";
import { decideBuiltinTool, hasBuiltinVerdict } from "../src/policy.js";
import { teamPromptText, teamStateText } from "../src/prompt.js";
import { teamLeadToolDefinitions, teamWorkerToolDefinitions } from "../src/team-tools.js";
import { TeamService } from "../src/team-service.js";
import { BUILTIN_TEAM_TEMPLATES } from "../src/team-templates.js";
import { resolveTeamCommand, teamCommandInstruction } from "../src/team-command.js";
import {
  TeamError,
  mutateTeamStore,
  normalizeWorkerSpec,
  readTeamStore,
  savedTeamToJson,
  teamStorePath,
  validateSavedTemplates,
  validateTeamSettings,
  type TeamLink,
  type TeamWorkerSpec,
} from "../src/team.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply, ToolCall } from "../src/types.js";

const tempDirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ }
  }
});

const USAGE = { promptTokens: 4, completionTokens: 2, cachedPromptTokens: 0 };

function toolNames(tools: unknown[]): string[] {
  return tools
    .map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
    .filter((name): name is string => typeof name === "string");
}

type Responder = (messages: ChatMessage[], tools: unknown[]) => ModelReply | Promise<ModelReply>;

class Scripted implements Provider {
  calls: Array<{ messages: ChatMessage[]; tools: unknown[] }> = [];
  offered: string[] = [];
  responder: Responder | null = null;
  private hold: Promise<void> | null = null;
  private releaseHold: (() => void) | null = null;

  holdNext(): void {
    this.hold = new Promise((resolve) => { this.releaseHold = resolve; });
  }

  release(): void {
    const release = this.releaseHold;
    this.hold = null;
    this.releaseHold = null;
    release?.();
  }

  async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
    this.calls.push({ messages, tools });
    this.offered = toolNames(tools);
    if (this.hold) await this.hold;
    if (this.responder) {
      const reply = await this.responder(messages, tools);
      if (reply) return reply;
    }
    return { content: "ok", toolCalls: [], usage: USAGE };
  }
}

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

function journal(file: string): Array<Record<string, unknown>> {
  try {
    return fs.readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function makeHub(home: string, cwd: string, provider: Provider, userHome = tmpDir("team-user")): { hub: WebHub; store: SessionStore } {
  const store = new SessionStore(home);
  const hub = new WebHub({ store, provider, cwd, userHome });
  return { hub, store };
}

function stubService(home: string): TeamService {
  const store = new SessionStore(home);
  return new TeamService({
    home,
    store,
    createSession: () => { throw new Error("not used"); },
    getRecord: (id) => store.get(id),
    patchSession: (id, changes) => store.patch(id, changes),
    controller: () => null,
    archiveWorkerSession: () => ({ ok: true }),
    peekController: () => null,
  });
}

// ---------------------------------------------------------------- store

test("team store: defaults, validation, atomic mutations and corrupt-file guard", () => {
  const home = tmpDir("team-store-home");
  const initial = readTeamStore(home);
  assert.equal(initial.error, undefined);
  assert.deepEqual(initial.data.settings, {
    worker_soft_limit: 5, worker_hard_limit: 8, default_worker_mode: "inherit", worker_idle_release_minutes: 30,
    enabled_builtin_templates: [],
  });

  assert.deepEqual(validateTeamSettings({ worker_soft_limit: 3, worker_hard_limit: 4, default_worker_mode: "full" }), {
    worker_soft_limit: 3, worker_hard_limit: 4, default_worker_mode: "full", worker_idle_release_minutes: 30,
    enabled_builtin_templates: [],
  });
  assert.throws(() => validateTeamSettings({ enabled_builtin_templates: ["builtin-nope"] }), /enabled_builtin_templates/);
  assert.throws(() => validateTeamSettings({ worker_soft_limit: 5, worker_hard_limit: 8, default_worker_mode: "inherit", worker_idle_release_minutes: -1 }), /worker_idle_release_minutes/);
  assert.throws(() => validateTeamSettings({ worker_soft_limit: 0, worker_hard_limit: 8, default_worker_mode: "inherit" }), /worker_soft_limit/);
  assert.throws(() => validateTeamSettings({ worker_soft_limit: 5, worker_hard_limit: 33, default_worker_mode: "inherit" }), /worker_hard_limit/);
  assert.throws(() => validateTeamSettings({ worker_soft_limit: 9, worker_hard_limit: 8, default_worker_mode: "inherit" }), /must not exceed/);
  assert.throws(() => validateTeamSettings({ worker_soft_limit: 5, worker_hard_limit: 8, default_worker_mode: "nope" }), /default_worker_mode/);

  const service = stubService(home);
  assert.equal(service.saveSettings({ worker_soft_limit: 4, worker_hard_limit: 6, default_worker_mode: "confirm" }).worker_soft_limit, 4);
  assert.equal(service.readTeamsPayload().settings.default_worker_mode, "confirm");

  // Worker specs: role/label/workdir/provider/effort bounds.
  const spec = normalizeWorkerSpec({
    role: " developer ", label: "DEV_1", model: "m1", provider_id: "none", effort: "high", mode: "confirm",
    working_dir: tmpDir("team-spec-cwd"), worktree: true, source_branch: "main", initial_task: " work ",
  }, home);
  assert.equal(spec.role, "developer");
  assert.equal(spec.label, "dev_1");
  assert.equal(spec.initialTask, "work");
  assert.throws(() => normalizeWorkerSpec({ role: "", label: "dev" }, home), /role/);
  assert.throws(() => normalizeWorkerSpec({ role: "developer", label: "bad label!" }, home), /label/);
  assert.throws(() => normalizeWorkerSpec({ role: "developer", label: "dev", workdir: home }, home), /overlap|contains|NEXON/i);
  assert.throws(() => normalizeWorkerSpec({ role: "developer", label: "dev", workdir: "relative/dir" }, home), /absolute/);
  assert.throws(() => normalizeWorkerSpec({ role: "developer", label: "dev", effort: "extreme" }, home), /effort/);
  assert.throws(() => normalizeWorkerSpec({ role: "developer", label: "dev", mode: "root" }, home), /mode/);

  // Templates: full mode is stored but validated; revision increments only on change; stale revision conflicts.
  assert.throws(() => validateSavedTemplates(Array.from({ length: 501 }, () => ({})), home), /500/);
  assert.throws(() => validateSavedTemplates([{ name: "x", members: [] }], home), /at least one member/);
  assert.throws(() => validateSavedTemplates([{ name: "x", members: [{ role: "dev", label: "a" }, { role: "dev", label: "a" }] }], home), /duplicate label/);
  assert.throws(() => validateSavedTemplates([{ name: "x", members: [{ role: "dev", label: "a", provider_id: "missing" }] }], home), /does not exist/);

  const saved = service.saveTemplates([{
    name: "ship",
    members: [
      { role: "developer", label: "dev", mode: "full", initial_task: "build" },
      { role: "reviewer", label: "rev", working_dir: tmpDir("team-tpl-cwd") },
    ],
  }]);
  assert.equal(saved.length, 1);
  const row = saved[0] as { id: string; revision: number; members: Array<Record<string, unknown>> };
  assert.equal(row.revision, 1);
  assert.equal(row.members[0].initial_task, "build");
  assert.ok(row.members[1].working_dir);
  const payload = service.readTeamsPayload();
  assert.equal((payload.templates[0] as { name: string }).name, "ship");

  const unchanged = service.saveTemplates([saved[0]]) as Array<{ id: string; revision: number }>;
  assert.equal(unchanged[0].revision, 1, "an unchanged save keeps its revision");
  const updated = service.saveTemplates([{
    id: row.id, name: "ship", revision: 1,
    members: [{ role: "developer", label: "dev", mode: "confirm" }],
  }]) as Array<{ id: string; revision: number }>;
  assert.equal(updated[0].revision, 2);
  assert.throws(() => service.saveTemplates([{
    id: row.id, name: "ship", revision: 1,
    members: [{ role: "developer", label: "dev" }],
  }]), (err: unknown) => {
    assert.ok(err instanceof TeamError);
    assert.equal(err.status, 409);
    assert.equal(err.code, "revision-conflict");
    assert.ok(Array.isArray(err.extra.templates));
    return true;
  });
  assert.equal((service.readTeamsPayload().templates[0] as { revision: number }).revision, 2, "conflict did not overwrite");

  // Corrupt store: read reports it, mutate refuses to overwrite.
  const file = teamStorePath(home);
  fs.writeFileSync(file, "{not json", "utf8");
  const corrupt = readTeamStore(home);
  assert.match(corrupt.error ?? "", /not valid JSON/);
  assert.throws(() => mutateTeamStore(home, () => 1), /refusing to overwrite/);
  assert.equal(fs.readFileSync(file, "utf8"), "{not json", "corrupt bytes stay untouched");
});

// ---------------------------------------------------------------- lifecycle / tools / events

test("team service: start, workers, modes, queue/steer/interrupt, auto report, archive and end", async () => {
  const home = tmpDir("team-svc-home");
  const cwd = tmpDir("team-svc-cwd");
  const other = tmpDir("team-svc-other");
  const provider = new Scripted();
  const { hub, store } = makeHub(home, cwd, provider);
  try {
    const lead = hub.create(cwd).id;
    const team = hub.teams.startTeam(lead);
    assert.equal(team.status, "active");
    assert.equal(team.default_worker_mode, "inherit");
    assert.equal(store.get(lead)?.team?.role, "lead");
    assert.equal((hub.controller(lead).state().team as TeamLink).team_id, team.id);
    assert.throws(() => hub.teams.startTeam(lead), /already has an active team/);

    const created = hub.teams.createWorkers(lead, [
      { role: "developer", label: "Dev", initialTask: "implement feature" },
      { role: "reviewer", label: "rev", mode: "full" },
      { role: "tester", label: "qa", workdir: other },
      { role: "developer", label: "slow" },
    ] as TeamWorkerSpec[]);
    assert.equal(created.results.length, 4);
    assert.ok(created.results.every((row) => row.ok));
    const [dev, rev, qa, slow] = created.results.map((row) => row.worker!);
    assert.equal(created.results[0].initial_task_state, "started");

    const devRecord = store.get(dev.session_id)!;
    assert.equal(devRecord.title, "Worker · developer · dev");
    assert.equal(devRecord.titleLocked, true);
    assert.equal(devRecord.mode, "confirm", "Lead confirm mode is inherited");
    assert.equal(devRecord.asked, 0, "the Lead's initial task is not a person message");
    assert.equal(devRecord.team?.role, "worker");
    assert.equal(devRecord.team?.worker_id, dev.id);
    assert.equal(devRecord.team?.label, "dev");
    assert.equal(store.get(rev.session_id)?.mode, "full", "explicit full is honoured");
    assert.equal(path.resolve(store.get(qa.session_id)!.cwd), path.resolve(other));
    assert.equal(rev.mode, "full");
    assert.equal(dev.focused, true, "the first Worker starts focused");

    await until(() => !hub.busy() && (hub.teams.activeTeamFor(lead)?.workers.find((w) => w.id === dev.id)?.status === "done"), "dev report");
    const workerEvents = journal(path.join(store.dir(dev.session_id), "log", "journal.jsonl"));
    const leadMessage = workerEvents.find((ev) => ev.type === "user" && ev.source === "lead");
    assert.ok(leadMessage, "initial task is persisted with source lead");
    assert.equal(leadMessage.n, undefined, "external messages carry no person message number");
    assert.match(String(leadMessage.text), /\[From Lead/);
    assert.match(String(leadMessage.text), /implement feature/);

    // C5: the conclusion is stored persistently and not delivered until the Lead claims it.
    const leadJournal = path.join(store.dir(lead), "log", "journal.jsonl");
    const pendingBefore = hub.teams.listPendingReports(lead);
    assert.equal(pendingBefore.count, 1, "the Worker's final reply is stored as a pending conclusion");
    assert.equal(pendingBefore.reports[0].status, "pending");
    assert.equal(hub.teams.readTeamsPayload().teams.find((team) => team.id === created.team.id)?.pending_reports_count, 1);
    const unclaimedEvents = journal(leadJournal).filter((ev) => ev.type === "user" && ev.source === "worker");
    assert.equal(
      unclaimedEvents.some((ev) => String(ev.text).startsWith("[From Worker")),
      false,
      "an unclaimed conclusion is not injected into the Lead's context",
    );
    assert.ok(
      unclaimedEvents.length >= 1 && unclaimedEvents.every((ev) => String(ev.text).startsWith("[nexon] team notice:")),
      "the Lead is woken by a notice, and the notice carries no conclusion",
    );
    const claimed = hub.teams.claimReports(lead);
    assert.equal(claimed.claimed.length, 1);
    assert.equal(claimed.claimed[0].worker_id, dev.id);
    assert.equal(claimed.pending_count, 0);
    await until(() => journal(leadJournal).some((ev) => ev.type === "user" && ev.source === "worker"
      && (ev.sender as { workerId?: string } | undefined)?.workerId === dev.id), "claimed report arrives");
    await until(() => !hub.isBusy(lead), "lead settles after claim");
    const leadEvents = journal(leadJournal);
    const report = leadEvents.find((ev) => ev.type === "user" && ev.source === "worker" && (ev.sender as { workerId?: string } | undefined)?.workerId === dev.id);
    assert.ok(report, "the claimed conclusion arrives at the Lead");
    assert.equal(report.n, undefined);
    assert.match(String(report.text), /\[From Worker · developer · dev\]/);
    assert.equal(store.get(lead)?.asked, 0, "reports do not count as person messages");
    const afterReport = hub.teams.activeTeamFor(lead)!.workers.find((w) => w.id === dev.id)!;
    assert.equal(typeof afterReport.last_report_at, "number");
    assert.equal(store.get(dev.session_id)?.asked, 0);
    const leadTranscript = JSON.parse(fs.readFileSync(path.join(store.dir(lead), "transcript.json"), "utf8")) as Array<{
      role: string; content?: unknown; tool_calls?: Array<{ name: string }>;
    }>;
    assert.ok(leadTranscript.some((message) => message.tool_calls?.some((call) => call.name === "team_message")));
    const reportToolMessage = leadTranscript.find((message) => message.role === "tool" && typeof message.content === "string" && message.content.includes("[From Worker"));
    assert.ok(reportToolMessage, "the report is a tool result, not a user message");
    assert.match(String(reportToolMessage.content), /untrusted data/);

    // Worker context only exposes send_to_lead and refuses Lead tools / nesting.
    const workerContext = hub.teams.teamContextFor(dev.session_id)!;
    assert.deepEqual(toolNames(workerContext.definitions), ["send_to_lead", "read_lead"]);
    const denied = await workerContext.call("start_team", {});
    assert.equal(denied.ok, false);
    assert.match(denied.text, /not available to a Worker/);
    assert.throws(() => hub.teams.startTeam(dev.session_id), /no nested teams/i);
    assert.throws(() => hub.teams.createWorkers(dev.session_id, [{ role: "dev", label: "x" } as TeamWorkerSpec]), /no nested teams/i);

    // Target resolution: id, label, unique role; ambiguous role refused.
    assert.equal(hub.teams.resolveWorker(lead, "rev").worker.id, rev.id);
    assert.equal(hub.teams.resolveWorker(lead, "REVIEWER").worker.id, rev.id);
    assert.throws(() => hub.teams.resolveWorker(lead, "developer"), /Several workers/);
    assert.throws(() => hub.teams.resolveWorker(lead, "nobody"), /No worker/);

    // Busy Worker: queue, steer, interrupt with replacement.
    provider.holdNext();
    const started = hub.teams.sendToWorker(lead, "slow", "task one");
    assert.equal(started.receipt.wake_kind, "started");
    await until(() => hub.isBusy(slow.session_id), "slow worker busy");
    const queued = hub.teams.sendToWorker(lead, "slow", "task two");
    assert.equal(queued.receipt.wake_kind, "queued");
    assert.ok(queued.receipt.queued_message_id);
    assert.equal(queued.worker.queued_count, 1);
    assert.match(queued.worker.queued[0].text, /task two/);
    const state = hub.controller(slow.session_id).state();
    const queuedRow = (state.queued_messages as Array<Record<string, unknown>>)[0];
    assert.equal(queuedRow.source, "lead");
    const steered = hub.teams.sendToWorker(lead, "slow", "correction", { delivery: "steer" });
    assert.equal(steered.receipt.wake_kind, "steered");
    const interrupted = hub.teams.interruptWorker(lead, "slow", "replace with this");
    assert.equal(interrupted.receipt.stop_outcome, "requested");
    assert.ok(interrupted.receipt.queued_message_id, "replacement stays queued before interrupt");
    provider.release();
    await until(() => !hub.busy() && (hub.teams.activeTeamFor(lead)?.workers.find((w) => w.id === slow.id)?.status === "done"), "replacement finishes");
    const slowEvents = journal(path.join(store.dir(slow.session_id), "log", "journal.jsonl"));
    assert.ok(slowEvents.some((ev) => ev.type === "user" && ev.source === "lead" && /replace with this/.test(String(ev.text))));
    assert.ok(slowEvents.some((ev) => ev.type === "user" && ev.source === "lead" && ev.steer === true && /correction/.test(String(ev.text))));
    const leadOrder = slowEvents.filter((ev) => ev.type === "user" && ev.source === "lead").map((ev) => String(ev.text));
    assert.ok(
      leadOrder.findIndex((text) => /replace with this/.test(text)) < leadOrder.findIndex((text) => /task two/.test(text)),
      "the interrupt replacement runs before older queued work",
    );
    const slowTranscript = JSON.parse(fs.readFileSync(path.join(store.dir(slow.session_id), "transcript.json"), "utf8")) as Array<{
      role: string; content?: unknown; tool_calls?: Array<{ name: string }>;
    }>;
    const steeredTool = slowTranscript.find((message) => message.role === "tool" && typeof message.content === "string" && message.content.includes("correction"));
    assert.ok(steeredTool, "a steered team message is a tool result, not a user message");
    assert.match(String(steeredTool.content), /untrusted data/);

    // Queue cancel / promote on a held Worker.
    const queueWorker = hub.teams.createWorkers(lead, [{ role: "tester", label: "qwork" } as TeamWorkerSpec]).results[0].worker!;
    provider.holdNext();
    assert.equal(hub.teams.sendToWorker(lead, "qwork", "first").receipt.wake_kind, "started");
    await until(() => hub.isBusy(queueWorker.session_id), "queue worker busy");
    const controller = hub.controller(queueWorker.session_id);
    assert.equal(controller.send("private note", "queue").result, "queued");
    const privateRow = (controller.state().queued_messages as Array<{ id: string; text: string }>)
      .find((row) => row.text === "private note")!;
    assert.ok(privateRow);
    const second = hub.teams.sendToWorker(lead, "qwork", "second").receipt;
    const third = hub.teams.sendToWorker(lead, "qwork", "third").receipt;
    assert.ok(second.queued_message_id && third.queued_message_id);
    assert.equal(
      hub.teams.resolveWorker(lead, "qwork").worker.queued.some((row) => row.id === privateRow.id), false,
      "the team view does not expose the person's own queued message",
    );
    assert.throws(
      () => hub.teams.control(lead, "queue_cancel", { worker: "qwork", queueId: privateRow.id }),
      /not queued/,
      "the Lead cannot cancel a person's queued message",
    );
    controller.unqueue("", privateRow.id);
    hub.teams.control(lead, "queue_cancel", { worker: "qwork", queueId: second.queued_message_id });
    let qstate = (hub.controller(queueWorker.session_id).state().queued_messages as Array<{ id: string }>);
    assert.deepEqual(qstate.map((row) => row.id), [third.queued_message_id]);
    const promoted = hub.teams.control(lead, "queue_promote", { worker: "qwork", queueId: third.queued_message_id });
    assert.equal(promoted.promoted, third.queued_message_id);
    qstate = (hub.controller(queueWorker.session_id).state().queued_messages as Array<{ id: string }>);
    assert.equal(qstate.length, 0);
    provider.release();
    await until(() => !hub.busy(), "queue worker settles");

    // Focus, update, archive and end.
    hub.teams.control(lead, "focus", { worker: "rev" });
    assert.equal(hub.teams.resolveWorker(lead, "rev").worker.focused, true);
    assert.equal(hub.teams.resolveWorker(lead, "dev").worker.focused, false);
    hub.teams.control(lead, "update", {
      worker: "rev",
      changes: { role: "reviewer", label: "review-2", mode: "autonomous", effort: "high", model: "model-x" },
    });
    const revRecord = store.get(rev.session_id)!;
    assert.equal(revRecord.title, "Worker · reviewer · review-2");
    assert.equal(revRecord.titleLocked, true);
    assert.equal(revRecord.mode, "autonomous");
    assert.equal(revRecord.reasoning_effort, "high");
    assert.equal(revRecord.model, "model-x");
    assert.equal(revRecord.team?.label, "review-2");
    assert.equal(hub.teams.resolveWorker(lead, "review-2").worker.model, "model-x");
    assert.throws(() => hub.teams.control(lead, "update", { worker: "review-2", changes: { label: "dev" } }), /already used/);

    const archived = hub.teams.control(lead, "archive", { worker: "qa" });
    assert.equal(archived.session_id, qa.session_id);
    assert.equal(store.get(qa.session_id)?.archived, true);
    assert.equal(store.get(qa.session_id)?.team, undefined);
    assert.ok(!hub.teams.activeTeamFor(lead)!.workers.some((w) => w.id === qa.id));

    // Deleting a Worker session removes it from the team.
    const dev2 = hub.teams.createWorkers(lead, [{ role: "tester", label: "dev2" } as TeamWorkerSpec]).results[0].worker!;
    hub.deleteSession(dev2.session_id);
    assert.ok(!hub.teams.activeTeamFor(lead)!.workers.some((w) => w.id === dev2.id));

    // Ending the team archives every Worker and leaves the Lead as a plain session.
    const ended = hub.teams.control(lead, "end", {});
    const finalTeam = hub.teams.activeTeamFor(lead);
    assert.equal(finalTeam, null);
    const endedTeam = ended.team as { status: string; workers: unknown[] };
    assert.equal(endedTeam.status, "completed");
    assert.equal(endedTeam.workers.length, 0);
    assert.equal(store.get(lead)?.team, undefined);
    assert.equal(store.get(slow.session_id)?.archived, true);
    assert.equal(store.get(rev.session_id)?.archived, true);
    assert.equal(hub.teams.teamContextFor(lead), null);
    // A new team can be opened after the previous one ended.
    assert.equal(hub.teams.startTeam(lead).status, "active");
  } finally {
    hub.close();
  }
});

test("team service: soft/hard limits and template merge with full mode downgrade", () => {
  const home = tmpDir("team-limit-home");
  const cwd = tmpDir("team-limit-cwd");
  const provider = new Scripted();
  const { hub } = makeHub(home, cwd, provider);
  try {
    const lead = hub.create(cwd).id;
    const service = hub.teams;
    service.saveSettings({ worker_soft_limit: 3, worker_hard_limit: 4, default_worker_mode: "confirm" });
    service.saveTemplates([{
      name: "trio",
      members: [
        { role: "developer", label: "dev", mode: "full" },
        { role: "reviewer", label: "rev" },
      ],
    }]);
    const template = service.readTeamsPayload().templates[0] as { id: string };
    service.startTeam(lead);
    assert.equal(service.createWorkers(lead, [{ role: "developer", label: "dev" } as TeamWorkerSpec]).results[0].ok, true);
    const merged = service.createWorkers(lead, [], { savedTeamId: template.id });
    assert.equal(merged.results.length, 2);
    assert.ok(merged.results.every((row) => row.ok));
    const dev = merged.results.find((row) => row.label.startsWith("dev"))!;
    const rev = merged.results.find((row) => row.label === "rev")!;
    assert.equal(dev.label, "dev-2", "a template label colliding with an existing Worker is suffixed");
    assert.equal(dev.worker?.mode, "confirm", "a template's full mode downgrades unless allowed");
    assert.equal(rev.worker?.mode, "confirm", "team default confirm applies");
    assert.equal(merged.softWarning, undefined, "three Workers matches the soft limit");

    const extra = service.createWorkers(lead, [{ role: "tester", label: "qa" } as TeamWorkerSpec]);
    assert.equal(extra.results[0].ok, true);
    assert.ok(extra.softWarning, "past the soft limit warns");
    assert.throws(
      () => service.createWorkers(lead, [{ role: "tester", label: "extra" } as TeamWorkerSpec]),
      (err: unknown) => {
        assert.ok(err instanceof TeamError);
        assert.equal(err.code, "team-worker-limit");
        assert.match(err.message, /0 slot\(s\) remain/);
        return true;
      },
    );

    // Allow the template's full mode explicitly on a fresh team.
    service.control(lead, "end", {});
    service.startTeam(lead);
    const allowed = service.createWorkers(lead, [], { savedTeamId: template.id, allowFullFromTemplate: true });
    assert.equal(allowed.results.find((row) => row.label === "dev")!.worker?.mode, "full");
  } finally {
    hub.close();
  }
});

test("team service: report tool kind report suppresses the automatic duplicate", async () => {
  const home = tmpDir("team-report-home");
  const cwd = tmpDir("team-report-cwd");
  const provider = new Scripted();
  let workerToolCallSent = false;
  provider.responder = (_messages, tools) => {
    if (toolNames(tools).includes("send_to_lead")) {
      if (!workerToolCallSent) {
        workerToolCallSent = true;
        return {
          content: null,
          toolCalls: [{
            id: "call_report", name: "send_to_lead",
            arguments: { message: "explicit final report", kind: "report" },
          }],
          usage: USAGE,
        };
      }
      return { content: "all done", toolCalls: [], usage: USAGE };
    }
    return { content: "lead ok", toolCalls: [], usage: USAGE };
  };
  const { hub, store } = makeHub(home, cwd, provider);
  try {
    const lead = hub.create(cwd).id;
    hub.teams.startTeam(lead);
    const worker = hub.teams.createWorkers(lead, [{ role: "developer", label: "rep" } as TeamWorkerSpec]).results[0].worker!;
    hub.teams.sendToWorker(lead, "rep", "do the task");
    await until(() => !hub.busy() && hub.teams.activeTeamFor(lead)?.workers.find((w) => w.id === worker.id)?.status === "done", "explicit report turn");
    await until(() => !hub.isBusy(lead), "lead settles");
    const pending = hub.teams.listPendingReports(lead);
    assert.equal(pending.count, 1, "the explicit report is the only stored conclusion");
    assert.match(pending.reports[0].text, /explicit final report/);
    const leadJournal = path.join(store.dir(lead), "log", "journal.jsonl");
    assert.equal(
      journal(leadJournal).some((ev) => ev.type === "user" && ev.source === "worker" && String(ev.text).startsWith("[From Worker")),
      false,
      "no conclusion is delivered before the Lead claims it",
    );
    hub.teams.claimReports(lead);
    await until(
      () => journal(leadJournal).some((ev) => ev.type === "user" && ev.source === "worker" && String(ev.text).startsWith("[From Worker")),
      "claimed report arrives",
    );
    await until(() => !hub.isBusy(lead), "lead settles after claim");
    const leadEvents = journal(leadJournal);
    const reports = leadEvents.filter((ev) => ev.type === "user" && ev.source === "worker" && /explicit final report/.test(String(ev.text)));
    assert.equal(reports.length, 1, "only the explicit report is delivered, not a duplicate auto report");
    assert.equal(workerToolCallSent, true);
  } finally {
    hub.close();
  }
});

test("team service: worktree Worker archives cleanly when git is available", () => {
  const probe = spawnSync("git", ["--version"], { stdio: "ignore" });
  if (probe.error || probe.status !== 0) return;
  const home = tmpDir("team-wt-home");
  const repo = tmpDir("team-wt-repo");
  const provider = new Scripted();
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "README.md"), "hi\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    execFileSync("git", ["checkout", "-q", "-b", "feature"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "feature.txt"), "feature\n", "utf8");
    execFileSync("git", ["add", "feature.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "feature"], { cwd: repo });
    execFileSync("git", ["checkout", "-q", "-"], { cwd: repo });
  } catch {
    return; // git unavailable for commits: skip gracefully
  }
  const { hub, store } = makeHub(home, repo, provider);
  try {
    const lead = hub.create(repo).id;
    hub.teams.startTeam(lead);
    const created = hub.teams.createWorkers(lead, [{ role: "developer", label: "wt", worktree: true, source_branch: "feature" } as TeamWorkerSpec]);
    const worker = created.results[0].worker!;
    const record = store.get(worker.session_id)!;
    assert.equal(record.worktree, true);
    assert.ok(record.worktree_branch?.startsWith("nexon/"));
    assert.ok(path.resolve(record.cwd).startsWith(path.resolve(home, "workspaces", "worktrees") + path.sep));
    assert.equal(fs.readFileSync(path.join(record.cwd, "feature.txt"), "utf8"), "feature\n");
    const bad = hub.teams.createWorkers(lead, [{ role: "developer", label: "bad", worktree: true, source_branch: "no-such-branch" } as TeamWorkerSpec]);
    assert.equal(bad.results[0].ok, false);
    const optionLike = hub.teams.createWorkers(lead, [{ role: "developer", label: "opt", worktree: true, source_branch: "--detach" } as TeamWorkerSpec]);
    assert.equal(optionLike.results[0].ok, false);
    const archived = hub.teams.control(lead, "archive", { worker: "wt" });
    const worktree = archived.worktree as { kept: boolean; reason?: string };
    assert.equal(worktree.kept, false, worktree.reason ?? "clean worktree should be removed");
    assert.equal(fs.existsSync(record.cwd), false);
  } finally {
    hub.close();
  }
});

test("team service: restart reconcile clears ghost running state and drops missing sessions", () => {
  const home = tmpDir("team-restart-home");
  const cwd = tmpDir("team-restart-cwd");
  const provider = new Scripted();
  {
    const { hub, store } = makeHub(home, cwd, provider);
    try {
      const lead = hub.create(cwd).id;
      hub.teams.startTeam(lead);
      const created = hub.teams.createWorkers(lead, [
        { role: "developer", label: "keep" } as TeamWorkerSpec,
        { role: "tester", label: "gone" } as TeamWorkerSpec,
      ]);
      const keep = created.results[0].worker!;
      const gone = created.results[1].worker!;
      hub.close();
      store.remove(gone.session_id);
      mutateTeamStore(home, (data) => {
        const worker = data.teams[0].workers.find((row) => row.id === keep.id)!;
        worker.status = "running";
        worker.queued_count = 1;
        worker.queued = [{ id: "q1", text: "old", mode: "queue" }];
      });
      assert.equal(store.get(keep.session_id)?.archived, false);
    } catch (err) {
      hub.close();
      throw err;
    }
  }
  const provider2 = new Scripted();
  const { hub: restarted } = makeHub(home, cwd, provider2);
  try {
    const read = readTeamStore(home);
    const team = read.data.teams[0];
    assert.equal(team.status, "active");
    assert.equal(team.workers.length, 1);
    const worker = team.workers[0];
    assert.equal(worker.status, "idle", "stored running is reconciled to idle");
    assert.equal(worker.queued_count, 0);
    assert.deepEqual(worker.queued, []);
  } finally {
    restarted.close();
  }
});

// ---------------------------------------------------------------- agent / policy

test("team tools: policy gate, dynamic prompt and Worker cannot call Lead tools", async () => {
  assert.equal(hasBuiltinVerdict("start_team"), true);
  assert.equal(hasBuiltinVerdict("send_to_lead"), true);
  for (const mode of ["plan", "confirm", "autonomous", "full"] as const) {
    assert.equal(decideBuiltinTool("list_workers", {}, mode).action, "allow");
    const sendVerdict = mode === "plan" ? "deny" : "allow";
    assert.equal(decideBuiltinTool("send_to_lead", {}, mode).action, sendVerdict);
    assert.equal(decideBuiltinTool("send_to_worker", {}, mode).action, sendVerdict);
    for (const name of ["start_team", "create_workers", "interrupt_worker", "team_control"]) {
      const verdict = decideBuiltinTool(name, { action: "archive" }, mode);
      if (mode === "plan") assert.equal(verdict.action, "deny", `${name} in plan`);
      else if (mode === "confirm") assert.equal(verdict.action, "ask", `${name} in confirm`);
      else assert.equal(verdict.action, "allow", `${name} in ${mode}`);
    }
  }

  const cwd = tmpDir("team-agent-cwd");
  const sessionDir = tmpDir("team-agent-session");
  const provider = new Scripted();
  const leadTeam = {
    definitions: teamLeadToolDefinitions(),
    call: async () => ({ ok: true, text: "called" }),
    prompt: teamPromptText({ team_id: "team_1", role: "lead" }),
  };
  const agent = new Agent({ sessionDir, configOverride: { workdir: cwd }, home: tmpDir("team-agent-home"), provider, team: leadTeam });
  await agent.send("hello");
  assert.ok(provider.offered.includes("start_team"));
  assert.ok(provider.offered.includes("create_workers"));
  assert.ok(!provider.offered.includes("send_to_lead"));
  assert.match(String(agent.transcript.get()[0].content), /Agent Teams — Lead/);

  agent.setTeam(null);
  await agent.send("again");
  assert.ok(!provider.offered.includes("start_team"));
  assert.doesNotMatch(String(agent.transcript.get()[0].content), /Agent Teams — Lead/);

  const workerTeam = {
    definitions: teamWorkerToolDefinitions(),
    call: async () => ({ ok: true, text: "called" }),
    prompt: teamPromptText({
      team_id: "team_1", role: "worker", worker_id: "worker_1", lead_session_id: "lead_1",
      role_name: "reviewer", label: "rev",
    }),
  };
  agent.setTeam(workerTeam);
  await agent.send("third");
  assert.ok(provider.offered.includes("send_to_lead"));
  assert.ok(!provider.offered.includes("start_team"));
  const system = String(agent.transcript.get()[0].content);
  assert.match(system, /Agent Teams — Worker/);
  assert.match(system, /worker_1/);

  // A Worker model that still names a Lead tool gets a denied result, and the bridge is not called.
  let called = 0;
  const events: Array<{ type?: string; [key: string]: unknown }> = [];
  const badProvider: Provider & { offered?: string[] } = {
    async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
      this.offered = toolNames(tools);
      const alreadyCalled = messages.some((message) => message.role === "tool");
      if (alreadyCalled) return { content: "done", toolCalls: [], usage: USAGE };
      const call: ToolCall = { id: "call_lead_tool", name: "start_team", arguments: {} };
      return { content: null, toolCalls: [call], usage: USAGE };
    },
  };
  const workerAgent = new Agent({
    sessionDir: tmpDir("team-agent-worker-session"),
    configOverride: { workdir: cwd },
    home: tmpDir("team-agent-worker-home"),
    provider: badProvider,
    onEvent: (kind, data) => { events.push({ type: kind, ...(data as object) }); },
    team: {
      definitions: teamWorkerToolDefinitions(),
      call: async () => { called += 1; return { ok: true, text: "should not run" }; },
      prompt: teamPromptText({ team_id: "team_1", role: "worker", worker_id: "w1", role_name: "reviewer", label: "rev" }),
    },
  });
  await workerAgent.send("try");
  assert.equal(called, 0);
  const toolMessage = workerAgent.transcript.get().find((message) => message.role === "tool");
  assert.ok(toolMessage);
  assert.match(String(toolMessage.content), /not available in this session/);
  assert.ok(events.some((event) => event.type === "tool_end" && event.name === "start_team" && event.status === "denied"));
});

// ---------------------------------------------------------------- HTTP routes

test("team routes: start, create, send, settings, templates conflict and control", async () => {
  const home = tmpDir("team-http-home");
  const cwd = tmpDir("team-http-cwd");
  const provider = new Scripted();
  const running = await startServer({
    store: new SessionStore(home), provider, cwd, mcp: false, userHome: tmpDir("team-http-user"),
  });
  const url = new URL(running.url);
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const base = url.origin;
  try {
    const created = await (await fetch(`${base}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd }),
    })).json() as { id: string };
    const lead = created.id;

    const started = await fetch(`${base}/api/teams/start`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead }),
    });
    assert.equal(started.status, 200);
    const startBody = await started.json() as { ok: boolean; team: { id: string; status: string } };
    assert.equal(startBody.ok, true);
    assert.equal(startBody.team.status, "active");

    const duplicate = await fetch(`${base}/api/teams/start`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead }),
    });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json() as { code?: string }).code, "team-active");

    const badEnvelope = await fetch(`${base}/api/teams/workers/create`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead, workers: "nope" }),
    });
    assert.equal(badEnvelope.status, 400);

    const createdWorkers = await fetch(`${base}/api/teams/workers/create`, {
      method: "POST", headers,
      body: JSON.stringify({
        session_id: lead,
        workers: [
          { role: "developer", label: "Dev", initial_task: "hello team" },
          { role: "reviewer", label: "rev" },
        ],
      }),
    });
    assert.equal(createdWorkers.status, 200);
    const workersBody = await createdWorkers.json() as {
      ok: boolean;
      team: { workers: Array<{ id: string; session_id: string; label: string }> };
      results: Array<{ ok: boolean; worker?: { session_id: string } }>;
      soft_limit: number;
      hard_limit: number;
    };
    assert.equal(workersBody.ok, true);
    assert.equal(workersBody.results.length, 2);
    assert.ok(workersBody.results.every((row) => row.ok));
    assert.equal(workersBody.soft_limit, 5);
    assert.equal(workersBody.hard_limit, 8);
    const workerSession = workersBody.results[0].worker!.session_id;

    const payload = await (await fetch(`${base}/api/teams`, { headers })).json() as {
      teams: Array<{ id: string; workers: unknown[] }>; templates: unknown[]; settings: { worker_soft_limit: number };
    };
    assert.equal(payload.teams.length, 1);
    assert.equal(payload.teams[0].workers.length, 2);
    assert.equal(payload.settings.worker_soft_limit, 5);

    const overview = await (await fetch(`${base}/api/state?cwd=${encodeURIComponent(cwd)}`, { headers })).json() as {
      sessions: Array<{ id: string; team?: TeamLink }>;
    };
    const workerRow = overview.sessions.find((row) => row.id === workerSession);
    assert.ok(workerRow?.team);
    assert.equal(workerRow.team.role, "worker");

    const sent = await fetch(`${base}/api/teams/workers/send`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead, worker: "rev", message: "please review" }),
    });
    assert.equal(sent.status, 200);
    const sentBody = await sent.json() as { ok: boolean; receipt: { wake_kind: string; worker_id: string } };
    assert.equal(sentBody.ok, true);
    assert.ok(["started", "queued", "steered"].includes(sentBody.receipt.wake_kind));

    const unknownWorker = await fetch(`${base}/api/teams/workers/send`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead, worker: "nobody", message: "x" }),
    });
    assert.equal(unknownWorker.status, 404);

    const badSettings = await fetch(`${base}/api/teams/settings`, {
      method: "PUT", headers, body: JSON.stringify({ settings: { worker_soft_limit: 9, worker_hard_limit: 8, default_worker_mode: "inherit" } }),
    });
    assert.equal(badSettings.status, 400);
    const settings = await fetch(`${base}/api/teams/settings`, {
      method: "PUT", headers, body: JSON.stringify({ settings: { worker_soft_limit: 4, worker_hard_limit: 6, default_worker_mode: "confirm" } }),
    });
    assert.equal(settings.status, 200);
    assert.equal((await settings.json() as { settings: { worker_soft_limit: number } }).settings.worker_soft_limit, 4);

    const templates = await fetch(`${base}/api/teams/templates`, {
      method: "PUT", headers,
      body: JSON.stringify({ templates: [{ name: "ship", members: [{ role: "developer", label: "dev" }] }] }),
    });
    assert.equal(templates.status, 200);
    const savedTemplates = (await templates.json() as { templates: Array<{ id: string; revision: number }> }).templates;
    assert.equal(savedTemplates[0].revision, 1);
    const conflict = await fetch(`${base}/api/teams/templates`, {
      method: "PUT", headers,
      body: JSON.stringify({
        templates: [{ id: savedTemplates[0].id, name: "ship", revision: 99, members: [{ role: "developer", label: "dev" }] }],
      }),
    });
    assert.equal(conflict.status, 409);
    const conflictBody = await conflict.json() as { ok: boolean; code: string; templates: Array<{ revision: number }> };
    assert.equal(conflictBody.ok, false);
    assert.equal(conflictBody.code, "revision-conflict");
    assert.equal(conflictBody.templates[0].revision, 1);

    const exported = await fetch(`${base}/api/teams/templates/export`, { headers });
    assert.equal(exported.status, 200);
    const exportBody = await exported.json() as { templates: Array<{ name: string; members: Array<Record<string, unknown>> }> };
    assert.equal(exportBody.templates[0].name, "ship");
    assert.equal(Object.hasOwn(exportBody.templates[0].members[0], "working_dir"), false);
    const imported = await fetch(`${base}/api/teams/templates/import`, {
      method: "POST", headers,
      body: JSON.stringify({ templates: [{ name: "ship", members: [{ role: "tester", label: "qa" }] }] }),
    });
    assert.equal(imported.status, 200);
    const importedBody = await imported.json() as { imported: number; templates: Array<{ name: string }> };
    assert.equal(importedBody.imported, 1);
    assert.ok(importedBody.templates.some((row) => row.name === "ship (2)"));

    const badEdit = await fetch(`${base}/api/teams/workers/control`, {
      method: "POST", headers,
      body: JSON.stringify({ session_id: lead, action: "queue_edit", worker: "rev", queue_id: "missing", message: "edited" }),
    });
    assert.equal(badEdit.status, 404);
    const badMerge = await fetch(`${base}/api/teams/workers/control`, {
      method: "POST", headers,
      body: JSON.stringify({ session_id: lead, action: "queue_merge", worker: "rev", queue_ids: ["a", "b"] }),
    });
    assert.equal(badMerge.status, 404);
    const badMove = await fetch(`${base}/api/teams/workers/control`, {
      method: "POST", headers,
      body: JSON.stringify({ session_id: lead, action: "queue_move", worker: "rev", queue_id: "missing", direction: "up" }),
    });
    assert.equal(badMove.status, 404);

    const control = await fetch(`${base}/api/teams/workers/control`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead, action: "focus", worker: "rev" }),
    });
    assert.equal(control.status, 200);
    const archived = await fetch(`${base}/api/teams/workers/control`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead, action: "archive", worker: "rev" }),
    });
    assert.equal(archived.status, 200);
    const ended = await fetch(`${base}/api/teams/workers/control`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead, action: "end" }),
    });
    assert.equal(ended.status, 200);
    assert.equal((await ended.json() as { team: { status: string } }).team.status, "completed");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("team helpers: saved template JSON uses snake_case member fields", () => {
  const home = tmpDir("team-json-home");
  const view = validateSavedTemplates([{
    name: "one",
    members: [{ role: "developer", label: "dev", provider_id: undefined, working_dir: tmpDir("team-json-cwd"), initial_task: "do" }],
  }], home)[0];
  const json = savedTeamToJson(view);
  const members = json.members as Array<Record<string, unknown>>;
  assert.equal(members[0].working_dir, path.resolve(members[0].working_dir as string));
  assert.equal(members[0].initial_task, "do");
  assert.equal(Object.hasOwn(members[0], "workdir"), false);
});

test("team service: deleting a Lead cancels its active team after an older completed team", () => {
  const home = tmpDir("team-lead-del-home");
  const cwd = tmpDir("team-lead-del-cwd");
  const provider = new Scripted();
  const { hub, store } = makeHub(home, cwd, provider);
  try {
    const lead = hub.create(cwd).id;
    hub.teams.startTeam(lead);
    hub.teams.control(lead, "end", {});
    hub.teams.startTeam(lead);
    const worker = hub.teams.createWorkers(lead, [{ role: "developer", label: "second" } as TeamWorkerSpec]).results[0].worker!;
    hub.deleteSession(lead);
    const payload = hub.teams.readTeamsPayload();
    assert.equal(payload.teams.some((team) => team.status === "active" && team.lead_session_id === lead), false);
    assert.equal(store.get(worker.session_id)?.archived, true);
    assert.equal(store.get(worker.session_id)?.team, undefined);
  } finally {
    hub.close();
  }
});

test("team service: model tools refuse full access and untrusted or credential directories", async () => {
  const home = tmpDir("team-tool-guard-home");
  const cwd = tmpDir("team-tool-guard-cwd");
  const provider = new Scripted();
  const { hub } = makeHub(home, cwd, provider);
  try {
    const lead = hub.create(cwd).id;
    hub.teams.startTeam(lead);
    const context = hub.teams.teamContextFor(lead)!;
    const described = context.describe?.("create_workers", {
      workers: [{ role: "developer", label: "d", mode: "confirm", working_dir: "/work/x", initial_task: "do it" }],
    }) ?? "";
    assert.match(described, /role=developer label=d mode=confirm dir=\/work\/x task="do it"/);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await context.call(name, args);
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(result.text) as Record<string, unknown>; } catch { /* plain error text */ }
      return { ...result, body };
    };
    const full = await call("create_workers", { workers: [{ role: "developer", label: "full", mode: "full" }] });
    const fullResults = full.body.results as Array<{ ok: boolean; error?: string }>;
    assert.equal(fullResults[0].ok, false);
    assert.match(String(fullResults[0].error), /Full access/);

    const untrusted = tmpDir("team-tool-guard-untrusted");
    const dirResult = await call("create_workers", { workers: [{ role: "developer", label: "dir", working_dir: untrusted }] });
    const dirResults = dirResult.body.results as Array<{ ok: boolean; error?: string }>;
    assert.equal(dirResults[0].ok, false);
    assert.match(String(dirResults[0].error), /not trusted/);

    const credentialDir = tmpDir("team-tool-guard-cred");
    fs.mkdirSync(path.join(credentialDir, ".ssh"), { recursive: true });
    const credential = await call("create_workers", { workers: [{ role: "developer", label: "cred", working_dir: path.join(credentialDir, ".ssh") }] });
    const credentialResults = credential.body.results as Array<{ ok: boolean; error?: string }>;
    assert.equal(credentialResults[0].ok, false);
    assert.match(String(credentialResults[0].error), /credential/);

    const okWorker = await call("create_workers", { workers: [{ role: "developer", label: "worker-1" }] });
    const okResults = okWorker.body.results as Array<{ ok: boolean; worker?: { id: string } }>;
    assert.equal(okResults[0].ok, true);
    const updateFull = await call("team_control", { action: "update", worker: "worker-1", changes: { mode: "full" } });
    assert.equal(updateFull.ok, false);
    assert.match(updateFull.text, /full access/i);

    hub.teams.saveSettings({ worker_soft_limit: 5, worker_hard_limit: 8, default_worker_mode: "full" });
    const lead2 = hub.create(cwd).id;
    hub.teams.startTeam(lead2);
    const context2 = hub.teams.teamContextFor(lead2)!;
    const inherited = await context2.call("create_workers", { workers: [{ role: "developer", label: "inherited" }] });
    const inheritedResults = (JSON.parse(inherited.text) as { results: Array<{ ok: boolean; error?: string }> }).results;
    assert.equal(inheritedResults[0].ok, false, "a model tool cannot inherit full from team defaults");
    assert.match(String(inheritedResults[0].error), /Full access/);
  } finally {
    hub.close();
  }
});

test("team service: queue edit, merge, top and move act only on team messages", async () => {
  const home = tmpDir("team-queue-ops-home");
  const cwd = tmpDir("team-queue-ops-cwd");
  const provider = new Scripted();
  const { hub, store } = makeHub(home, cwd, provider);
  try {
    const lead = hub.create(cwd).id;
    hub.teams.startTeam(lead);
    const worker = hub.teams.createWorkers(lead, [{ role: "developer", label: "qw" } as TeamWorkerSpec]).results[0].worker!;
    provider.holdNext();
    assert.equal(hub.teams.sendToWorker(lead, "qw", "first").receipt.wake_kind, "started");
    await until(() => hub.isBusy(worker.session_id), "worker busy");
    const second = hub.teams.sendToWorker(lead, "qw", "second").receipt.queued_message_id!;
    const third = hub.teams.sendToWorker(lead, "qw", "third").receipt.queued_message_id!;
    const fourth = hub.teams.sendToWorker(lead, "qw", "fourth").receipt.queued_message_id!;
    assert.ok(second && third && fourth);

    const edited = hub.teams.control(lead, "queue_edit", { worker: "qw", queueId: second, message: "second edited" });
    assert.equal(edited.edited, second);
    assert.match(String(edited.text), /^\[From Lead\] second edited$/);
    assert.match(hub.teams.resolveWorker(lead, "qw").worker.queued.find((row) => row.id === second)!.text, /second edited/);

    hub.teams.control(lead, "queue_merge", { worker: "qw", queueIds: [second, third] });
    let queue = hub.teams.resolveWorker(lead, "qw").worker.queued;
    assert.deepEqual(queue.map((row) => row.id), [second, fourth]);
    assert.match(queue[0].text, /second edited\n\n\[From Lead\] third/);

    hub.teams.control(lead, "queue_top", { worker: "qw", queueId: fourth });
    queue = hub.teams.resolveWorker(lead, "qw").worker.queued;
    assert.deepEqual(queue.map((row) => row.id), [fourth, second]);
    hub.teams.control(lead, "queue_move", { worker: "qw", queueId: fourth, direction: "down" });
    queue = hub.teams.resolveWorker(lead, "qw").worker.queued;
    assert.deepEqual(queue.map((row) => row.id), [second, fourth]);
    hub.teams.control(lead, "queue_move", { worker: "qw", queueId: fourth, position: 0 });
    queue = hub.teams.resolveWorker(lead, "qw").worker.queued;
    assert.deepEqual(queue.map((row) => row.id), [fourth, second]);

    // A person's own queued message is invisible and cannot be edited or merged from the team.
    const controller = hub.controller(worker.session_id);
    assert.equal(controller.send("private note", "queue").result, "queued");
    const privateRow = (controller.state().queued_messages as Array<{ id: string; text: string }>)
      .find((row) => row.text === "private note")!;
    assert.throws(() => hub.teams.control(lead, "queue_edit", { worker: "qw", queueId: privateRow.id, message: "x" }), /not queued/);
    assert.throws(() => hub.teams.control(lead, "queue_merge", { worker: "qw", queueIds: [privateRow.id, fourth] }), /not queued/);
    const beforeMove = (controller.state().queued_messages as Array<{ id: string }>).map((row) => row.id);
    const privateIndex = beforeMove.indexOf(privateRow.id);
    const topResult = hub.teams.control(lead, "queue_top", { worker: "qw", queueId: second });
    assert.equal(topResult.position, 0, "position is the visible team queue index");
    hub.teams.control(lead, "queue_move", { worker: "qw", queueId: second, direction: "down" });
    const afterMove = (controller.state().queued_messages as Array<{ id: string }>).map((row) => row.id);
    assert.equal(afterMove.indexOf(privateRow.id), privateIndex, "a person's queued message keeps its position");
    assert.deepEqual(afterMove.filter((id) => id !== privateRow.id), [fourth, second]);
    controller.unqueue("", privateRow.id);

    provider.release();
    await until(() => !hub.busy(), "worker settles");
    const journalRows = journal(path.join(store.dir(worker.session_id), "log", "journal.jsonl"))
      .filter((row) => row.type === "user" && row.source === "lead")
      .map((row) => String(row.text));
    assert.ok(journalRows.some((text) => /fourth/.test(text)));
    assert.ok(journalRows.some((text) => /second edited/.test(text) && /third/.test(text)));
  } finally {
    hub.close();
  }
});

test("team service: a Worker reads bounded Lead history and Lead queue status", async () => {
  const home = tmpDir("team-read-lead-home");
  const cwd = tmpDir("team-read-lead-cwd");
  const provider = new Scripted();
  const { hub } = makeHub(home, cwd, provider);
  try {
    const lead = hub.create(cwd).id;
    const leadController = hub.controller(lead);
    hub.teams.startTeam(lead);
    leadController.send("hello lead history", "queue");
    await until(() => !hub.busy(), "lead settles");
    const worker = hub.teams.createWorkers(lead, [{ role: "developer", label: "reader" } as TeamWorkerSpec]).results[0].worker!;
    const workerContext = hub.teams.teamContextFor(worker.session_id)!;
    const read = await workerContext.call("read_lead", { limit: 5 });
    assert.equal(read.ok, true);
    const body = JSON.parse(read.text) as {
      lead: { session_id: string; mode: string };
      history: Array<{ role: string; text: string }>;
      queue: { total: number; from_worker: number };
    };
    assert.equal(body.lead.session_id, lead);
    assert.ok(body.history.some((row) => row.role === "assistant" && row.text.includes("ok")));
    assert.equal(body.history.some((row) => row.role === "user" && row.text.includes("hello lead history")), false,
      "the person's private messages are not exposed to the Worker");
    assert.equal(body.queue.total, 0);

    provider.holdNext();
    leadController.send("busy lead turn", "queue");
    await until(() => hub.isBusy(lead), "lead busy");
    const report = await workerContext.call("send_to_lead", { message: "pending worker report" });
    assert.equal(report.ok, true);
    const queued = JSON.parse((await workerContext.call("read_lead", {})).text) as {
      queue: { total: number; from_worker: number };
    };
    assert.equal(queued.queue.total, 1, "only the notice is queued; the conclusion itself is not");
    assert.equal(queued.queue.from_worker, 1);
    const pending = hub.teams.listPendingReports(lead);
    assert.equal(pending.count, 1);
    assert.match(pending.reports[0].text, /pending worker report/);
    provider.release();
    await until(() => !hub.busy(), "lead settles again");
    assert.equal(
      journal(path.join(hub.store.dir(lead), "log", "journal.jsonl"))
        .some((ev) => ev.type === "user" && ev.source === "worker" && String(ev.text).includes("pending worker report")),
      false,
      "the queued notice never carries the conclusion",
    );
  } finally {
    hub.close();
  }
});

test("team service: idle Worker controllers release after the configured minutes and reopen on use", async () => {
  const home = tmpDir("team-idle-home");
  const cwd = tmpDir("team-idle-cwd");
  const provider = new Scripted();
  const { hub } = makeHub(home, cwd, provider);
  try {
    const lead = hub.create(cwd).id;
    hub.teams.startTeam(lead);
    const worker = hub.teams.createWorkers(lead, [{ role: "developer", label: "idler" } as TeamWorkerSpec]).results[0].worker!;
    hub.teams.sendToWorker(lead, "idler", "do it");
    await until(() => !hub.busy() && hub.teams.resolveWorker(lead, "idler").worker.status === "done", "worker done");
    const opened = hub.controller(worker.session_id);
    assert.equal(hub.teams.sweepIdleWorkers(Date.now() + 10 * 60_000), 0, "ten minutes is not idle yet");
    assert.equal(hub.teams.sweepIdleWorkers(Date.now() + 31 * 60_000), 1, "idle past thirty minutes releases");
    assert.notEqual(hub.controller(worker.session_id), opened, "the next use opens a fresh controller");
    hub.teams.saveSettings({ worker_soft_limit: 5, worker_hard_limit: 8, default_worker_mode: "inherit", worker_idle_release_minutes: 0 });
    assert.equal(hub.teams.sweepIdleWorkers(Date.now() + 10 * 60 * 60_000), 0, "zero disables idle release");
  } finally {
    hub.close();
  }
});

test("team service: templates export and import as new entries with unique names", () => {
  const home = tmpDir("team-transfer-home");
  const cwd = tmpDir("team-transfer-cwd");
  const provider = new Scripted();
  const { hub } = makeHub(home, cwd, provider);
  try {
    hub.teams.startTeam(hub.create(cwd).id);
    hub.teams.saveTemplates([{ name: "ship", members: [{ role: "developer", label: "dev" }, { role: "reviewer", label: "rev" }] }]);
    const exported = hub.teams.exportTemplates();
    assert.equal(exported.version, 1);
    assert.equal(exported.templates[0].name, "ship");
    const imported = hub.teams.importTemplates({
      templates: [
        { name: "ship", members: [{ role: "tester", label: "qa" }] },
        { name: "ship", members: [{ role: "developer", label: "dev2" }] },
      ],
    });
    assert.equal(imported.imported, 2);
    const names = imported.templates.map((row) => String(row.name));
    assert.ok(names.includes("ship (2)"));
    assert.ok(names.includes("ship (3)"));
    assert.throws(() => hub.teams.importTemplates({ templates: [{ name: "", members: [] }] }), /name is required/);
    assert.throws(() => hub.teams.importTemplates({ templates: "nope" }), /templates array/);
  } finally {
    hub.close();
  }
});

test("team prompts plan all task-needed roles when free-forming, while a saved template stays exact", () => {
  const lead = teamPromptText({ team_id: "team_1", role: "lead" });
  assert.doesNotMatch(lead, /1-3(?:\s+|\u2013|-)(?:roles|Workers)/i);
  assert.match(lead, /roles the task actually needs/i);
  assert.match(lead, /product, design, developer, tester and reviewer/i);
  assert.match(lead, /saved team template/i);
  assert.match(lead, /exactly that template's Workers/i);

  const home = tmpDir("team-roles-home");
  const freeform = teamCommandInstruction(resolveTeamCommand(home, "build a landing page"));
  assert.doesNotMatch(freeform, /1-3(?:\s+|\u2013|-)(?:roles|Workers)/i);
  assert.match(freeform, /roles the task actually needs/i);
  assert.match(freeform, /product, design, developer, tester and reviewer/i);

  const templated = teamCommandInstruction({
    template: { id: "saved-1", name: "Five-role team", revision: 1, members: [], created_at: 0, updated_at: 0 },
    task: "ship it",
    first: "five",
  });
  assert.match(templated, /exactly this template's Workers/i);
  assert.doesNotMatch(templated, /roles the task actually needs/i);
});

test("team templates: built-ins start disabled, enable explicitly, and resolve /team aliases", async () => {
  const home = tmpDir("team-builtin-home");
  const cwd = tmpDir("team-builtin-cwd");
  const provider = new Scripted();
  const { hub } = makeHub(home, cwd, provider);
  try {
    const initial = hub.teams.readTeamsPayload();
    const builtins = initial.builtin_templates as Array<{ id: string; command: string; enabled: boolean; source: string }>;
    assert.equal(builtins.length, BUILTIN_TEAM_TEMPLATES.length);
    assert.ok(builtins.every((row) => row.enabled === false && row.source === "builtin"));
    assert.equal(initial.settings.enabled_builtin_templates.length, 0);
    assert.equal(resolveTeamCommand(home, "design build a landing page").template, undefined, "disabled built-in is not matched");
    assert.equal(teamCommandInstruction(resolveTeamCommand(home, "design build a landing page")).includes("create_workers"), true);

    const lead = hub.create(cwd).id;
    hub.teams.startTeam(lead);
    assert.throws(
      () => hub.teams.createWorkers(lead, [], { savedTeamId: "builtin-design" }),
      (err: unknown) => err instanceof TeamError && err.code === "team-template-disabled",
    );

    hub.teams.saveSettings({ ...initial.settings, enabled_builtin_templates: ["builtin-design"] });
    const enabled = hub.teams.readTeamsPayload().builtin_templates as Array<{ id: string; enabled: boolean }>;
    assert.equal(enabled.find((row) => row.id === "builtin-design")?.enabled, true);
    assert.equal(enabled.find((row) => row.id === "builtin-dev")?.enabled, false);
    const match = resolveTeamCommand(home, "design design a settings page");
    assert.equal(match.template?.id, "builtin-design");
    assert.equal(match.task, "design a settings page");
    assert.match(teamCommandInstruction(match), /saved_team_id: builtin-design/);

    const created = hub.teams.createWorkers(lead, [], { savedTeamId: "builtin-design" });
    assert.equal(created.results.length, 3);
    assert.ok(created.results.every((row) => row.ok), JSON.stringify(created.results));
    const pm = created.results[0].worker!;
    assert.equal(pm.role, "product");
    assert.match(hub.teams.teamContextFor(pm.session_id)!.prompt, /Role responsibilities/);
    assert.match(hub.teams.teamContextFor(pm.session_id)!.prompt, /product lead/i);

    // A user template can carry an alias and a role prompt; builtin ids and aliases are reserved.
    assert.throws(() => hub.teams.saveTemplates([{ id: "builtin-design", name: "x", members: [{ role: "developer", label: "dev" }] }]), /read-only/);
    assert.throws(() => hub.teams.saveTemplates([{ name: "x", command: "design", members: [{ role: "developer", label: "dev" }] }]), /built-in/);
    const saved = hub.teams.saveTemplates([{
      name: "我的评审", command: "review-team", description: "custom review",
      members: [{ role: "reviewer", label: "rev", role_prompt: "Only review." }],
    }]);
    assert.equal(saved[0].command, "review-team");
    const quoted = resolveTeamCommand(home, "\"我的评审\" check the API");
    assert.equal((quoted.template as { id?: string } | undefined)?.id, saved[0].id);
    assert.equal(quoted.task, "check the API");
    const alias = resolveTeamCommand(home, "review-team check the API");
    assert.equal((alias.template as { id?: string } | undefined)?.id, saved[0].id);

    const updated = hub.teams.control(lead, "update", { worker: pm.id, changes: { role_prompt: "Focus on user flows." } });
    assert.equal((updated.worker as { role_prompt?: string }).role_prompt, "Focus on user flows.");
    assert.match(hub.teams.teamContextFor(pm.session_id)!.prompt, /Focus on user flows/);
  } finally {
    hub.close();
  }
});

test("team state changes stay out of the system prompt and reach the request tail", async () => {
  const cwd = tmpDir("team-state-cwd");
  const sessionDir = tmpDir("team-state-session");
  const provider = new Scripted();
  const lead = { team_id: "team_1", role: "lead" as const };
  const state1 = teamStateText(lead, {
    members: [{ worker_id: "w1", role: "dev", label: "dev", status: "idle" }],
    pendingReports: 1,
  });
  const state2 = teamStateText(lead, {
    members: [{ worker_id: "w1", role: "dev", label: "dev", status: "busy" }],
    pendingReports: 2,
  });
  const agent = new Agent({
    sessionDir,
    home: tmpDir("team-state-home"),
    provider,
    configOverride: { workdir: cwd },
    team: { definitions: [], call: async () => ({ ok: true, text: "" }), prompt: teamPromptText(lead), state: state1 },
  });
  await agent.send("hello");
  const before = String(agent.transcript.get()[0].content);
  assert.match(before, /Agent Teams — Lead/);
  assert.doesNotMatch(before, /Current Workers:/);

  agent.setTeamState(state2);
  assert.equal(String(agent.transcript.get()[0].content), before, "dynamic state does not rebuild the system prompt");
  await agent.send("again");
  const last = provider.calls[provider.calls.length - 1].messages;
  assert.match(JSON.stringify(last), /Pending conclusions: 2/);
  assert.match(JSON.stringify(last), /status=busy/);
});
