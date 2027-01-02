import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, trustFolder } from "../src/session.js";
import {
  SubagentReportStore, reportIdFor,
} from "../src/subagent-reports.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 5, completionTokens: 5, cachedPromptTokens: 0 };

function reply(content: string): ModelReply {
  return { content, toolCalls: [], usage };
}

function textOf(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  }
  return "";
}

function messagesText(messages: ChatMessage[]): string {
  return messages.map(textOf).join("\n");
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(ready: () => boolean, what: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function makeFixture(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  const store = new SessionStore(home);
  const record = store.create(cwd);
  return {
    dir,
    home,
    cwd,
    store,
    record,
    reportFolder: path.join(store.dir(record.id), "log", "subagent-reports"),
    journal: path.join(store.dir(record.id), "log", "journal.jsonl"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

class RecordingProvider implements Provider {
  seen: ChatMessage[][] = [];
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    if (isControllerCall(messages)) return reply("");
    this.seen.push(structuredClone(messages));
    return reply(`ack ${this.seen.length}`);
  }
}

type ReportMeta = { agentId: string; status: string; runId?: string };

type ControllerInternals = {
  pendingAgentReports: string[];
  adoptedReportIds: Set<string>;
  reportCapacity: number;
  reportPaused: boolean;
  reportStore: SubagentReportStore;
  pumpSubagentReports: () => void;
  agent: {
    onBackgroundAgentDone: ((text: string, meta?: ReportMeta) => void) | null;
  };
};

function reportCallback(controller: SessionController): (text: string, meta: ReportMeta) => void {
  const internal = controller as unknown as ControllerInternals;
  const callback = internal.agent.onBackgroundAgentDone;
  assert.ok(callback, "controller wires onBackgroundAgentDone");
  return callback;
}

function reportMarkers(text: string): string[] {
  const found = new Set<string>();
  const pattern = /reportId:\s*(rep_[0-9a-f]{12})/g;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) found.add(match[1]);
  return [...found];
}

test("W3: 25 reports arriving while the parent is busy are all adopted once with unique report ids", async () => {
  const fx = makeFixture("nexon-ma-reports-busy-");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  class BlockingProvider implements Provider {
    seen: ChatMessage[][] = [];
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return reply("");
      this.seen.push(structuredClone(messages));
      if (this.seen.length === 1) await gate;
      return reply(`ack ${this.seen.length}`);
    }
  }
  const provider = new BlockingProvider();
  const controller = new SessionController({
    id: fx.record.id, cwd: fx.record.cwd, store: fx.store, provider,
  });
  const events: UiEvent[] = [];
  controller.subscribe((event) => { events.push(event); });
  try {
    assert.equal(controller.send("first").result, "sent");
    await until(() => provider.seen.length === 1, "the first model call to block");
    const callback = reportCallback(controller);
    const tokens: string[] = [];
    for (let i = 1; i <= 25; i += 1) {
      const token = `REPORT-TOKEN-${String(i).padStart(2, "0")}`;
      tokens.push(token);
      const meta: ReportMeta = {
        agentId: `0000000000${String(i).padStart(2, "0")}`,
        status: "done",
        ...(i % 2 === 1 ? { runId: `run_${String(i).padStart(8, "0")}` } : {}),
      };
      callback(`[Subagent hand-back] status: done\n  ${token}`, meta);
    }
    const internal = controller as unknown as ControllerInternals;
    assert.equal(internal.pendingAgentReports.length, 25, "all 25 report ids are held while busy");

    release();
    await until(() => {
      const all = provider.seen.map((messages) => messagesText(messages)).join("\n");
      return tokens.every((token) => all.includes(token));
    }, "all 25 reports to reach a provider request");
    await until(() => internal.pendingAgentReports.length === 0, "the parent inbox to drain");
    await until(() => events.filter((event) => event.type === "idle").length >= 2, "the grouped report turn to end");
    assert.equal(provider.seen.length, 2, "all 25 reports are grouped into one notice turn after the first turn");

    const all = provider.seen.map((messages) => messagesText(messages)).join("\n");
    const missing = tokens.filter((token) => !all.includes(token));
    assert.deepEqual(missing, [], `missing ${missing.length} report(s): ${missing.join(", ")}`);
    const markers = reportMarkers(all);
    assert.equal(markers.length, 25, "the provider saw exactly 25 unique report markers");
    for (const reportId of markers) {
      assert.match(reportId, /^rep_[0-9a-f]{12}$/);
    }
    const notices = events.filter((event) => event.type === "subagent_notice");
    const noticeIds = notices.map((event) => String(event.reportId ?? ""));
    assert.equal(notices.length, 25, "each report has its notice event once");
    assert.equal(new Set(noticeIds).size, 25, "no report was adopted twice");
    for (const reportId of noticeIds) assert.ok(markers.includes(reportId), "notice marker matches provider text");

    const store = internal.reportStore;
    assert.deepEqual(store.readInbox(), [], "pending inbox is empty after adoption");
    const records = store.listRecords();
    assert.equal(records.length, 25, "25 durable report records exist");
    for (const record of records) {
      assert.equal(record.pending, false);
      assert.equal(typeof record.consumedAt, "number");
      assert.equal(record.textFile, `${record.reportId}.md`);
      assert.ok(record.textBytes > 0);
      assert.ok(record.createdAt > 0);
      assert.ok(fs.existsSync(store.textPath(record.reportId)), "report body is stored separately");
    }
    const withRun = records.filter((record) => record.runId !== undefined);
    assert.equal(withRun.length, 13, "runId is carried into the index record when the callback has one");
  } finally {
    controller.close();
    fx.cleanup();
  }
});

test("W3: a repeated callback for the same report id is queued and adopted only once", async () => {
  const fx = makeFixture("nexon-ma-reports-dup-");
  const provider = new RecordingProvider();
  const controller = new SessionController({
    id: fx.record.id, cwd: fx.record.cwd, store: fx.store, provider,
  });
  const events: UiEvent[] = [];
  controller.subscribe((event) => { events.push(event); });
  try {
    const internal = controller as unknown as ControllerInternals;
    const callback = reportCallback(controller);
    const meta: ReportMeta = { agentId: "aaaaaaaaaaaa", status: "done", runId: "run_dup00001" };
    const text = "[Subagent hand-back]\n  DUPLICATE-REPORT-TOKEN";
    const reportId = reportIdFor({ agentId: meta.agentId, runId: meta.runId, text });
    callback(text, meta);
    callback(text, meta);
    callback(text, meta);
    await until(() => provider.seen.length === 1, "the single report turn");
    await until(() => internal.pendingAgentReports.length === 0, "the report to be consumed");
    await sleep(100);
    // A retry after confirmation must also be ignored.
    callback(text, meta);

    const all = provider.seen.map((messages) => messagesText(messages)).join("\n");
    assert.ok(all.includes("DUPLICATE-REPORT-TOKEN"), "the report reached the model once");
    assert.equal(reportMarkers(all).filter((id) => id === reportId).length, 1);
    const notices = events.filter((event) => event.type === "subagent_notice");
    assert.equal(notices.length, 1, "only one notice turn ran for the repeated report id");
    assert.equal(notices[0].reportId, reportId);
    assert.equal(internal.reportStore.listRecords().length, 1, "one durable record exists");
    assert.equal(internal.reportStore.readInbox().length, 0, "inbox stays empty");
  } finally {
    controller.close();
    fx.cleanup();
  }
});

test("W3 window (a): a report persisted before a crash is adopted once after reopening, then not again", async () => {
  const fx = makeFixture("nexon-ma-reports-window-a-");
  const store = new SubagentReportStore(fx.reportFolder);
  const queuedText = "[Subagent hand-back]\n  WINDOW-A-QUEUED";
  const queuedId = reportIdFor({ agentId: "bbbbbbbbbbbb", runId: "run_win00001", text: queuedText });
  const recordOnlyText = "[Subagent hand-back]\n  WINDOW-A-RECORD-ONLY";
  const recordOnlyId = reportIdFor({ agentId: "cccccccccccc", text: recordOnlyText });
  // Crash window: body + index committed but no inbox update yet.
  assert.ok(store.saveReport({
    reportId: queuedId, agentId: "bbbbbbbbbbbb", status: "done", runId: "run_win00001", text: queuedText,
  }));
  assert.ok(store.saveReport({
    reportId: recordOnlyId, agentId: "cccccccccccc", status: "done", text: recordOnlyText,
  }));
  store.writeInbox([queuedId]);

  const provider = new RecordingProvider();
  const reopened = new SessionController({
    id: fx.record.id, cwd: fx.record.cwd, store: fx.store, provider,
  });
  const events: UiEvent[] = [];
  reopened.subscribe((event) => { events.push(event); });
  try {
    await until(() => {
      const all = provider.seen.map((messages) => messagesText(messages)).join("\n");
      return all.includes("WINDOW-A-QUEUED") && all.includes("WINDOW-A-RECORD-ONLY");
    }, "both persisted reports to be delivered after reopening");
    const all = provider.seen.map((messages) => messagesText(messages)).join("\n");
    const markers = reportMarkers(all);
    assert.ok(markers.includes(queuedId), "the journal/transcript carries the queued report marker");
    assert.ok(markers.includes(recordOnlyId), "the record-only report marker was found and reconciled");
    assert.equal(events.filter((event) => event.type === "subagent_notice").length, 2);
    assert.deepEqual(store.readInbox(), [], "the inbox is drained after adoption");
    const records = new Map(store.listRecords().map((record) => [record.reportId, record]));
    assert.equal(records.get(queuedId)?.consumedAt !== null, true);
    assert.equal(records.get(recordOnlyId)?.consumedAt !== null, true);
  } finally {
    reopened.close();
  }

  // Confirmation survived: a further reconnect must not wake the model again.
  const laterProvider = new RecordingProvider();
  const later = new SessionController({
    id: fx.record.id, cwd: fx.record.cwd, store: fx.store, provider: laterProvider,
  });
  try {
    await sleep(200);
    assert.equal(laterProvider.seen.length, 0, "a consumed report does not wake a reopened controller");
    const internal = later as unknown as ControllerInternals;
    assert.equal(internal.pendingAgentReports.length, 0);
  } finally {
    later.close();
    fx.cleanup();
  }
});

test("W3 window (b): a report whose marker is already in the transcript is not adopted again", async () => {
  const fx = makeFixture("nexon-ma-reports-window-b-");
  const store = new SubagentReportStore(fx.reportFolder);
  const text = "[Subagent hand-back]\n  WINDOW-B-TOKEN";
  const reportId = reportIdFor({ agentId: "dddddddddddd", runId: "run_win00002", text });
  const savedRec = store.saveReport({
    reportId, agentId: "dddddddddddd", status: "done", runId: "run_win00002", text,
  });
  assert.ok(savedRec);
  store.writeInbox([reportId]);
  // Simulate the crash after the notice tool message (with its nonce) was saved into the
  // transcript, before confirmation. A marker without the matching nonce is not trusted.
  const transcript = path.join(fx.store.dir(fx.record.id), "transcript.json");
  fs.writeFileSync(transcript, JSON.stringify([
    { role: "system", content: "system" },
    { role: "assistant", content: null, tool_calls: [{ id: "sa_notice_b", name: "team_message", arguments: {} }] },
    { role: "tool", tool_call_id: "sa_notice_b", content: `reportId: ${reportId} nonce: ${savedRec.record.nonce}\n${text}` },
    { role: "assistant", content: "ack" },
  ]) + "\n", "utf8");

  const provider = new RecordingProvider();
  const controller = new SessionController({
    id: fx.record.id, cwd: fx.record.cwd, store: fx.store, provider,
  });
  try {
    await sleep(250);
    assert.equal(provider.seen.length, 0, "a report already present in the transcript is not delivered again");
    const internal = controller as unknown as ControllerInternals;
    assert.equal(internal.pendingAgentReports.length, 0);
    assert.deepEqual(store.readInbox(), [], "the adopted report is removed from the inbox");
    const record = store.readRecord(reportId);
    assert.equal(record?.pending, false, "the index record is marked consumed");
    assert.equal(typeof record?.consumedAt, "number");
  } finally {
    controller.close();
    fx.cleanup();
  }
});

test("W3 window (b2): a journal notice event without the transcript content does not consume the report", async () => {
  const fx = makeFixture("nexon-ma-reports-window-b2-");
  const store = new SubagentReportStore(fx.reportFolder);
  const text = "[Subagent hand-back]\n  WINDOW-B2-TOKEN";
  const reportId = reportIdFor({ agentId: "eeeeeeeeeeee", runId: "run_win00003", text });
  assert.ok(store.saveReport({
    reportId, agentId: "eeeeeeeeeeee", status: "done", runId: "run_win00003", text,
  }));
  store.writeInbox([reportId]);
  // A crash after the notice event reached the journal but before the transcript saved the report:
  // the event alone is not adoption, so the report must be delivered again.
  fs.mkdirSync(path.dirname(fx.journal), { recursive: true });
  fs.appendFileSync(
    fx.journal,
    JSON.stringify({ type: "subagent_notice", reportId, at: Date.now() / 1000, state: {} }) + "\n",
    "utf8",
  );

  const provider = new RecordingProvider();
  const controller = new SessionController({
    id: fx.record.id, cwd: fx.record.cwd, store: fx.store, provider,
  });
  try {
    await until(() => provider.seen.length >= 1, "the uncommitted report to be delivered again");
    const all = provider.seen.map((messages) => messagesText(messages)).join("\n");
    assert.ok(all.includes("WINDOW-B2-TOKEN"), "the report content reached the model");
    await until(() => (controller as unknown as ControllerInternals).pendingAgentReports.length === 0, "the report to be consumed");
    const record = store.readRecord(reportId);
    assert.equal(record?.pending, false);
  } finally {
    controller.close();
    fx.cleanup();
  }
});

test("W3 capacity: reaching the limit pauses dispatch with a visible event and never drops the oldest", async () => {
  const fx = makeFixture("nexon-ma-reports-cap-");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  class BlockingProvider implements Provider {
    seen: ChatMessage[][] = [];
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      if (isControllerCall(messages)) return reply("");
      this.seen.push(structuredClone(messages));
      if (this.seen.length === 1) await gate;
      return reply(`ack ${this.seen.length}`);
    }
  }
  const provider = new BlockingProvider();
  const controller = new SessionController({
    id: fx.record.id, cwd: fx.record.cwd, store: fx.store, provider,
  });
  const events: UiEvent[] = [];
  controller.subscribe((event) => { events.push(event); });
  try {
    assert.equal(controller.send("first").result, "sent");
    await until(() => provider.seen.length === 1, "the first model call to block");
    const internal = controller as unknown as ControllerInternals;
    internal.reportCapacity = 3;
    const callback = reportCallback(controller);
    const texts: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const text = `[Subagent hand-back]\n  CAP-TOKEN-${i}`;
      texts.push(text);
      callback(text, { agentId: `eeeeeeeeeee${i}`, status: "done" });
    }
    const oldestId = reportIdFor({ agentId: "eeeeeeeeeee1", text: texts[0] });
    assert.equal(internal.pendingAgentReports.length, 5, "no queued report is dropped past capacity");
    assert.equal(internal.pendingAgentReports[0], oldestId, "the oldest report stays first");
    const paused = events.find((event) => event.type === "subagent_reports_paused");
    assert.ok(paused, "reaching capacity emits a visible pause hint");
    assert.equal(paused.pending, 3);
    assert.equal(paused.capacity, 3);
    assert.equal(controller.state().subagent_reports_paused, true);
    assert.equal(controller.state().subagent_reports_pending, 5);

    // While the inbox is at capacity a new sub-agent dispatch is refused, not queued.
    const agentInternal = internal.agent as unknown as {
      executeAgentTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<ChatMessage>;
    };
    const denied = await agentInternal.executeAgentTool({
      id: "call_capacity_paused", name: "agent",
      arguments: { description: "blocked by inbox", prompt: "child task", subagent_type: "explore", run_in_background: false },
    });
    assert.match(String(denied.content), /not run.*inbox is full/i, "capacity pauses new admission");

    release();
    await until(() => {
      const all = provider.seen.map((messages) => messagesText(messages)).join("\n");
      return [1, 2, 3, 4, 5].every((i) => all.includes(`CAP-TOKEN-${i}`));
    }, "all five reports to be adopted, including the oldest");
    await until(() => internal.pendingAgentReports.length === 0, "the inbox to drain");
    assert.equal(controller.state().subagent_reports_paused, false);
  } finally {
    controller.close();
    fx.cleanup();
  }
});

test("W3 resetConversation clears persisted reports and the pending inbox", async () => {
  const fx = makeFixture("nexon-ma-reports-reset-");
  const provider = new RecordingProvider();
  const controller = new SessionController({
    id: fx.record.id, cwd: fx.record.cwd, store: fx.store, provider,
  });
  try {
    const internal = controller as unknown as ControllerInternals;
    const callback = reportCallback(controller);
    // Hold the report while the controller is marked busy so it stays queued.
    controller.busy = true;
    callback("[Subagent hand-back]\n  RESET-TOKEN", { agentId: "ffffffffffff", status: "done" });
    assert.equal(internal.pendingAgentReports.length, 1);
    assert.ok(fs.existsSync(fx.reportFolder), "the report folder exists before clearing");
    controller.busy = false;
    const cleared = controller.resetConversation();
    assert.equal(cleared.ok, true, "reset succeeds when only reports are queued");
    assert.equal(fs.existsSync(fx.reportFolder), false, "clearing removes the report folder");
    assert.equal(internal.pendingAgentReports.length, 0);
    assert.equal(controller.state().subagent_reports_pending, 0);
  } finally {
    controller.busy = false;
    controller.close();
    fx.cleanup();
  }
});
