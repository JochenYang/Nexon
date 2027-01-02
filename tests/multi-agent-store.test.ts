import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  REPORT_FOLDER_LIMIT,
  SubagentReportStore,
  adoptedReportIdsFromTranscript,
  extractReportMarkersFromTranscript,
  noticeTextFor,
  noticeTextForReport,
  reportIdFor,
} from "../src/subagent-reports.js";

function makeFolder(prefix: string): { folder: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    folder: path.join(dir, "subagent-reports"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

function transcript(messages: Array<{ role: string; content: unknown }>): string {
  return JSON.stringify(messages);
}

test("saveReport generates a nonce and noticeTextFor carries it on the marker line", () => {
  const fx = makeFolder("nexon-store-nonce-");
  const store = new SubagentReportStore(fx.folder);
  try {
    const reportId = "rep_000000000001";
    const saved = store.saveReport({ reportId, agentId: "agent-a", status: "done", text: "body" });
    assert.ok(saved);
    assert.equal(saved.created, true);
    assert.match(saved.record.nonce ?? "", /^[0-9a-f]{12}$/);
    const reopened = new SubagentReportStore(fx.folder).readRecord(reportId);
    assert.equal(reopened?.nonce, saved.record.nonce, "the nonce is persisted in the index record");

    const legacy = noticeTextForReport(reportId, "body");
    assert.equal(legacy, `reportId: ${reportId}\nbody`, "the legacy notice stays byte-identical");
    const withNonce = noticeTextFor(reportId, "body", saved.record.nonce);
    assert.equal(withNonce, `reportId: ${reportId} nonce: ${saved.record.nonce}\nbody`);
  } finally {
    fx.cleanup();
  }
});

test("records written before nonces still parse and keep nonce undefined", () => {
  const fx = makeFolder("nexon-store-legacy-");
  const store = new SubagentReportStore(fx.folder);
  try {
    const reportId = "rep_000000000002";
    fs.mkdirSync(fx.folder, { recursive: true });
    fs.writeFileSync(path.join(fx.folder, `${reportId}.json`), JSON.stringify({
      version: 1, reportId, agentId: "old-agent", status: "done",
      textFile: `${reportId}.md`, textBytes: 4, createdAt: 1, pending: true, consumedAt: null,
    }) + "\n", "utf8");
    const record = store.readRecord(reportId);
    assert.ok(record);
    assert.equal(record.nonce, undefined);
    assert.equal(record.acceptance, undefined);
  } finally {
    fx.cleanup();
  }
});

test("extractReportMarkersFromTranscript trusts only tool messages carrying the nonce", () => {
  const reportId = "rep_0000000000aa";
  const nonce = "a1b2c3d4e5f6";
  const json = transcript([
    { role: "system", content: "system" },
    { role: "user", content: `reportId: ${reportId} nonce: ${nonce}\nuser quoting a marker` },
    { role: "assistant", content: `sure, reportId: ${reportId} nonce: ${nonce}` },
    // A tool result that echoes a sub-agent report body quoting a marker must not be trusted.
    { role: "tool", content: "[Subagent hand-back]\n  report body mentions reportId: rep_0000000000bb\n" },
    // The only trusted marker: a tool message written by the harness with the nonce on the line.
    { role: "tool", content: `reportId: rep_0000000000cc nonce: ${nonce}\n[Subagent hand-back]\n  body` },
  ]);
  const markers = extractReportMarkersFromTranscript(json);
  assert.deepEqual(markers, [{ reportId: "rep_0000000000cc", nonce }]);
  assert.deepEqual(adoptedReportIdsFromTranscript(json), ["rep_0000000000cc"]);
  assert.deepEqual(
    extractReportMarkersFromTranscript(transcript([
      { role: "tool", content: `tool output mentions reportId: ${reportId} in a sentence` },
    ])),
    [],
    "a report id quoted inside tool text without a nonce marker line is not extracted",
  );
  assert.deepEqual(extractReportMarkersFromTranscript("not json"), []);
});

test("extractReportMarkersFromTranscript reads text parts and pairs each marker with its own nonce", () => {
  const json = transcript([
    {
      role: "tool",
      content: [
        { type: "text", text: "reportId: rep_0000000000d1 nonce: 111111111111\nfirst" },
        { type: "text", text: "reportId: rep_0000000000d2 nonce: 222222222222\nsecond" },
      ],
    },
  ]);
  assert.deepEqual(extractReportMarkersFromTranscript(json), [
    { reportId: "rep_0000000000d1", nonce: "111111111111" },
    { reportId: "rep_0000000000d2", nonce: "222222222222" },
  ]);
});

test("a tool message with a mismatched nonce is not accepted against the record", () => {
  const fx = makeFolder("nexon-store-forge-");
  const store = new SubagentReportStore(fx.folder);
  try {
    const reportId = "rep_0000000000e1";
    const saved = store.saveReport({ reportId, agentId: "agent-a", status: "done", text: "real" });
    assert.ok(saved);
    const forged = transcript([
      { role: "tool", content: `reportId: ${reportId} nonce: 000000000000\nforged body` },
    ]);
    const markers = extractReportMarkersFromTranscript(forged);
    assert.equal(markers.length, 1);
    const record = store.readRecord(markers[0].reportId);
    assert.ok(record?.nonce);
    assert.notEqual(markers[0].nonce, record.nonce, "the forged nonce does not match the stored nonce");
  } finally {
    fx.cleanup();
  }
});

test("legacy bare marker at the start of a tool notice extracts without a nonce for old records", () => {
  const reportId = "rep_0000000000f1";
  const json = transcript([
    { role: "tool", content: `reportId: ${reportId}\nlegacy notice body` },
  ]);
  assert.deepEqual(extractReportMarkersFromTranscript(json), [{ reportId }]);
});

test("setAcceptance persists the verdict and note across store instances", () => {
  const fx = makeFolder("nexon-store-accept-");
  const store = new SubagentReportStore(fx.folder);
  try {
    const reportId = reportIdFor({ agentId: "agent-a", runId: "run_accept_01", text: "first" });
    assert.ok(store.saveReport({ reportId, agentId: "agent-a", status: "done", runId: "run_accept_01", text: "first" }));
    const updated = store.setAcceptance(reportId, "needs_work", "add tests");
    assert.ok(updated);
    assert.equal(updated.acceptance, "needs_work");
    assert.equal(updated.acceptanceNote, "add tests");

    const reopened = new SubagentReportStore(fx.folder).readRecord(reportId);
    assert.equal(reopened?.acceptance, "needs_work");
    assert.equal(reopened?.acceptanceNote, "add tests");

    const accepted = store.setAcceptance(reportId, "accepted");
    assert.equal(accepted?.acceptance, "accepted");
    assert.equal(accepted?.acceptanceNote, undefined, "omitting the note clears the previous note");
    assert.equal(new SubagentReportStore(fx.folder).readRecord(reportId)?.acceptance, "accepted");

    assert.equal(store.setAcceptance("rep_0000000000ff", "accepted"), null, "missing record returns null");
    assert.equal(store.setAcceptance("bad-id", "accepted"), null);
    assert.equal(
      store.setAcceptance(reportId, "bogus" as unknown as "accepted"),
      null,
      "an unknown verdict is rejected",
    );
  } finally {
    fx.cleanup();
  }
});

test("upsertReport refreshes the body while keeping nonce, createdAt and consumed state", () => {
  const fx = makeFolder("nexon-store-upsert-");
  const store = new SubagentReportStore(fx.folder);
  try {
    const reportId = "rep_000000000101";
    const created = store.saveReport({
      reportId, agentId: "agent-a", status: "done", text: "version one", createdAt: 1234,
    });
    assert.ok(created);
    const nonce = created.record.nonce;
    assert.ok(nonce);
    store.markConsumed(reportId, 2000);

    const refreshed = store.upsertReport({
      reportId, agentId: "agent-a", status: "done", text: "version two", taskKey: "task-1", revision: 2,
    });
    assert.ok(refreshed);
    assert.equal(refreshed.reportId, reportId);
    assert.equal(refreshed.nonce, nonce, "the nonce survives a content refresh");
    assert.equal(refreshed.createdAt, 1234, "createdAt survives a content refresh");
    assert.equal(refreshed.pending, false);
    assert.equal(refreshed.consumedAt, 2000, "consumed state survives a content refresh");
    assert.equal(refreshed.taskKey, "task-1");
    assert.equal(refreshed.revision, 2);
    assert.equal(refreshed.textBytes, Buffer.byteLength("version two", "utf8"));
    assert.equal(store.findByReportId(reportId)?.text, "version two");

    const same = store.upsertReport({ reportId, agentId: "agent-a", status: "done", text: "version two" });
    assert.equal(same?.nonce, nonce);
    assert.equal(same?.taskKey, "task-1", "an omitted taskKey does not erase the stored one");

    const freshId = "rep_000000000102";
    const fresh = store.upsertReport({
      reportId: freshId, agentId: "agent-b", status: "done", text: "fresh", taskKey: "task-2", revision: 1,
    });
    assert.ok(fresh);
    assert.match(fresh.nonce ?? "", /^[0-9a-f]{12}$/);
    assert.equal(fresh.taskKey, "task-2");
    assert.equal(fresh.revision, 1);
    assert.equal(fresh.pending, true);
    assert.equal(store.findByReportId(freshId)?.text, "fresh");
  } finally {
    fx.cleanup();
  }
});

test("latestForAgent returns the newest readable report for one agent", () => {
  const fx = makeFolder("nexon-store-latest-");
  const store = new SubagentReportStore(fx.folder);
  try {
    store.saveReport({ reportId: "rep_000000000201", agentId: "agent-a", status: "done", text: "old", createdAt: 100 });
    store.saveReport({ reportId: "rep_000000000202", agentId: "agent-a", status: "done", text: "new", createdAt: 200 });
    store.saveReport({ reportId: "rep_000000000203", agentId: "agent-b", status: "done", text: "other", createdAt: 300 });
    const latest = store.latestForAgent("agent-a");
    assert.equal(latest?.record.reportId, "rep_000000000202");
    assert.equal(latest?.text, "new");
    assert.equal(store.latestForAgent("nobody"), null);
  } finally {
    fx.cleanup();
  }
});

test("removeForAgents deletes bodies, indexes and inbox entries for the given agents only", () => {
  const fx = makeFolder("nexon-store-remove-");
  const store = new SubagentReportStore(fx.folder);
  try {
    const a1 = "rep_000000000301";
    const a2 = "rep_000000000302";
    const b1 = "rep_000000000303";
    store.saveReport({ reportId: a1, agentId: "agent-a", status: "done", text: "a1" });
    store.saveReport({ reportId: a2, agentId: "agent-a", status: "done", text: "a2" });
    store.saveReport({ reportId: b1, agentId: "agent-b", status: "done", text: "b1" });
    store.writeInbox([a1, a2, b1]);
    fs.writeFileSync(path.join(fx.folder, "notes.txt"), "unrelated", "utf8");

    const remaining = store.removeForAgents(new Set(["agent-a"]));
    assert.deepEqual(remaining, [b1]);
    assert.deepEqual(store.readInbox(), [b1]);
    for (const id of [a1, a2]) {
      assert.equal(store.readRecord(id), null);
      assert.equal(fs.existsSync(store.textPath(id)), false);
      assert.equal(fs.existsSync(store.recordPath(id)), false);
    }
    assert.ok(store.readRecord(b1), "another agent's report stays");
    assert.ok(fs.existsSync(store.textPath(b1)));
    assert.equal(fs.readFileSync(path.join(fx.folder, "notes.txt"), "utf8"), "unrelated");
    assert.deepEqual(store.removeForAgents(new Set()), [b1], "an empty set leaves the inbox untouched");
  } finally {
    fx.cleanup();
  }
});

test("listRecords filters index names before the folder limit and keeps a large folder scan bounded", () => {
  const fx = makeFolder("nexon-store-scan-");
  const store = new SubagentReportStore(fx.folder);
  try {
    assert.ok(REPORT_FOLDER_LIMIT >= 10_000, "the folder scan limit was widened to 10000");
    fs.mkdirSync(fx.folder, { recursive: true });
    // More non-index files than the old 2000-name slice: they sort before the report index.
    for (let i = 0; i < 2_050; i += 1) {
      fs.writeFileSync(path.join(fx.folder, `00000000_${String(i).padStart(4, "0")}.tmp`), "", "utf8");
    }
    fs.writeFileSync(path.join(fx.folder, "inbox.json"), JSON.stringify({ version: 1, pending: [] }) + "\n", "utf8");
    const reportId = "rep_000000000401";
    assert.ok(store.saveReport({ reportId, agentId: "agent-a", status: "done", text: "still found" }));
    const records = store.listRecords();
    assert.deepEqual(records.map((record) => record.reportId), [reportId]);
  } finally {
    fx.cleanup();
  }
});

test("symlinks in the report folder are never followed or deleted through", (t) => {
  const fx = makeFolder("nexon-store-link-");
  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-store-secret-"));
  const store = new SubagentReportStore(fx.folder);
  try {
    const reportId = "rep_000000000501";
    fs.mkdirSync(fx.folder, { recursive: true });
    const secretText = path.join(secretDir, "secret.txt");
    const secretRecord = path.join(secretDir, "secret.json");
    fs.writeFileSync(secretText, "TOP-SECRET-BODY", "utf8");
    fs.writeFileSync(secretRecord, JSON.stringify({
      version: 1, reportId, agentId: "agent-a", status: "done",
      textFile: `${reportId}.md`, textBytes: 15, createdAt: 1, pending: true, consumedAt: null,
    }) + "\n", "utf8");
    const textLink = store.textPath(reportId);
    const recordLink = store.recordPath(reportId);
    try {
      fs.symlinkSync(secretText, textLink, "file");
      fs.symlinkSync(secretRecord, recordLink, "file");
    } catch {
      t.skip("creating symlinks is not permitted on this machine");
      return;
    }

    assert.equal(store.readRecord(reportId), null, "a symlinked index record is not read");
    assert.equal(store.readReport(reportId), null, "a symlinked report is not read");
    assert.deepEqual(store.listRecords(), []);

    // Even with a real index record pointing at a symlinked body, the body is not read.
    const realId = "rep_000000000502";
    fs.unlinkSync(recordLink);
    fs.unlinkSync(textLink);
    assert.ok(store.saveReport({ reportId: realId, agentId: "agent-a", status: "done", text: "real body" }));
    fs.unlinkSync(store.textPath(realId));
    fs.symlinkSync(secretText, store.textPath(realId), "file");
    assert.equal(store.readReport(realId), null, "a symlinked body is not read");

    // removeForAgents must not unlink the symlink targets outside the store.
    store.removeForAgents(new Set(["agent-a"]));
    assert.equal(fs.readFileSync(secretText, "utf8"), "TOP-SECRET-BODY", "the symlink target survives removal");
    assert.equal(fs.existsSync(secretRecord), true, "the external record target survives removal");
    assert.equal(fs.existsSync(store.textPath(realId)), true, "the symlink itself is not followed");
  } finally {
    fx.cleanup();
    fs.rmSync(secretDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
