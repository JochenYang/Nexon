import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { WebHub, startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import { decideBuiltinTool, hasBuiltinVerdict } from "../src/policy.js";
import { readTeamStore } from "../src/team.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { SETTINGS_LOCALES, settingsT } from "../desktop/renderer/src/settings/strings.js";

const USAGE = { promptTokens: 4, completionTokens: 2, cachedPromptTokens: 0 };
const tempDirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-c5-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ }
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

function toolNames(tools: unknown[]): string[] {
  return tools
    .map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
    .filter((name): name is string => typeof name === "string");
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

type Responder = (messages: ChatMessage[], tools: unknown[]) => ModelReply;

class Scripted implements Provider {
  calls: ChatMessage[][] = [];
  responder: Responder;
  constructor(responder?: Responder) {
    this.responder = responder ?? (() => ({ content: "lead ok", toolCalls: [], usage: USAGE }));
  }
  async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
    this.calls.push(structuredClone(messages));
    return this.responder(messages, tools);
  }
}

function makeHub(home: string, cwd: string, provider: Provider, userHome = tmpDir("user")): { hub: WebHub; store: SessionStore } {
  const store = new SessionStore(home);
  const hub = new WebHub({ store, provider, cwd, userHome });
  return { hub, store };
}

test("C5: unclaimed conclusions stay out of the Lead context; claiming delivers once and is idempotent", async () => {
  const home = tmpDir("home");
  const cwd = tmpDir("cwd");
  const provider = new Scripted();
  const { hub, store } = makeHub(home, cwd, provider);
  try {
    const lead = hub.create(cwd).id;
    hub.teams.startTeam(lead);
    const worker = hub.teams.createWorkers(lead, [{ role: "developer", label: "dev" }]).results[0].worker!;
    const workerContext = hub.teams.teamContextFor(worker.session_id)!;
    const leadJournal = path.join(store.dir(lead), "log", "journal.jsonl");

    const sent = await workerContext.call("send_to_lead", { message: "conclusion alpha", kind: "report" });
    assert.equal(sent.ok, true);
    const receipt = JSON.parse(sent.text) as {
      stored: boolean; pending: boolean; report_id: string; review: boolean;
    };
    assert.equal(receipt.stored, true);
    assert.equal(receipt.pending, true);
    assert.equal(receipt.review, false);
    assert.equal(hub.teams.listPendingReports(lead).count, 1, "the conclusion is stored pending");
    assert.equal(hub.teams.readTeamsPayload().teams[0].pending_reports_count, 1);

    // A normal Lead turn before the claim must not see the stored conclusion.
    hub.controller(lead).send("what is the status?", "queue");
    await until(() => provider.calls.length >= 1 && !hub.isBusy(lead), "lead turn settles");
    assert.equal(
      provider.calls.some((messages) => JSON.stringify(messages).includes("conclusion alpha")),
      false,
      "an unclaimed conclusion is not in the Lead's next request context",
    );
    const beforeClaim = journal(leadJournal).filter((event) => event.type === "user" && event.source === "worker");
    assert.equal(
      beforeClaim.some((event) => String(event.text).includes("conclusion alpha")),
      false,
      "an unclaimed conclusion is not appended to the Lead's conversation",
    );
    assert.ok(
      beforeClaim.length >= 1 && beforeClaim.every((event) => String(event.text).startsWith("[nexon] team notice:")),
      "the Lead is woken by a notice, and the notice carries no conclusion text",
    );

    const first = hub.teams.claimReports(lead);
    assert.equal(first.claimed.length, 1);
    assert.equal(first.claimed[0].id, receipt.report_id);
    assert.equal(first.claimed[0].status, "claimed");
    assert.equal(first.pending_count, 0);
    assert.equal(first.delivered, true);
    await until(
      () => provider.calls.some((messages) => JSON.stringify(messages).includes("conclusion alpha")) && !hub.isBusy(lead),
      "claimed conclusion reaches the Lead",
    );
    const delivered = journal(leadJournal).filter(
      (event) => event.type === "user" && event.source === "worker" && String(event.text).startsWith("[From Worker"),
    );
    assert.equal(delivered.length, 1);
    assert.match(String(delivered[0].text), /\[From Worker · developer · dev\] conclusion alpha/);
    assert.equal(hub.teams.readTeamsPayload().teams[0].pending_reports_count, 0);

    // Repeating the claim (all or by id) delivers nothing a second time.
    const callsAfterClaim = provider.calls.length;
    const again = hub.teams.claimReports(lead);
    const againById = hub.teams.claimReports(lead, [receipt.report_id]);
    assert.equal(again.claimed.length, 0);
    assert.equal(againById.claimed.length, 0);
    assert.ok(againById.already_claimed.includes(receipt.report_id));
    assert.equal(again.pending_count, 0);
    await wait(50);
    assert.equal(provider.calls.length, callsAfterClaim, "repeated claim does not start another delivery");
    assert.equal(
      journal(leadJournal).filter(
        (event) => event.type === "user" && event.source === "worker" && String(event.text).startsWith("[From Worker"),
      ).length,
      1,
      "the conclusion is delivered only once",
    );

    // The Lead model claims through its own tool; the tool result is the delivery.
    assert.ok(toolNames(hub.teams.teamContextFor(lead)!.definitions).includes("claim_reports"));
    await workerContext.call("send_to_lead", { message: "conclusion beta", kind: "report" });
    const toolClaim = await hub.teams.teamContextFor(lead)!.call("claim_reports", {});
    assert.equal(toolClaim.ok, true);
    const body = JSON.parse(toolClaim.text) as {
      claimed: Array<{ text: string; status: string }>; pending_count: number;
    };
    assert.equal(body.claimed.length, 1);
    assert.match(body.claimed[0].text, /conclusion beta/);
    assert.equal(body.claimed[0].status, "claimed");
    assert.equal(body.pending_count, 0);
    const toolAgain = await hub.teams.teamContextFor(lead)!.call("claim_reports", {});
    assert.equal((JSON.parse(toolAgain.text) as { claimed: unknown[] }).claimed.length, 0);
  } finally {
    hub.close();
  }
});

test("C5: pending conclusions survive a restart until the Lead claims them", async () => {
  const home = tmpDir("restart-home");
  const cwd = tmpDir("restart-cwd");
  const userHome = tmpDir("restart-user");
  let lead = "";
  {
    const provider = new Scripted();
    const { hub } = makeHub(home, cwd, provider, userHome);
    try {
      lead = hub.create(cwd).id;
      hub.teams.startTeam(lead);
      const worker = hub.teams.createWorkers(lead, [{ role: "developer", label: "persist" }]).results[0].worker!;
      const workerContext = hub.teams.teamContextFor(worker.session_id)!;
      assert.equal((await workerContext.call("send_to_lead", { message: "persisted conclusion", kind: "report" })).ok, true);
      assert.equal(hub.teams.listPendingReports(lead).count, 1);
      // Storing a conclusion wakes the Lead; let that turn finish before the hub is closed.
      await until(() => !hub.isBusy(lead), "the Lead settles after the notice");
    } finally {
      hub.close();
    }
  }
  const stored = readTeamStore(home).data.reports;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].status, "pending");
  assert.equal(stored[0].text, "persisted conclusion");

  const provider2 = new Scripted();
  const { hub: restarted } = makeHub(home, cwd, provider2, userHome);
  try {
    const pending = restarted.teams.listPendingReports(lead);
    assert.equal(pending.count, 1, "the pending conclusion is still listed after restart");
    const claimed = restarted.teams.claimReports(lead);
    assert.equal(claimed.claimed.length, 1);
    assert.equal(claimed.claimed[0].text, "persisted conclusion");
    await until(
      () => provider2.calls.some((messages) => JSON.stringify(messages).includes("persisted conclusion")) && !restarted.isBusy(lead),
      "claimed conclusion reaches the Lead after restart",
    );
    assert.equal(restarted.teams.listPendingReports(lead).count, 0);
  } finally {
    restarted.close();
  }
});

test("C5: a review task's conclusion is gated on stored then claimed", async () => {
  const home = tmpDir("review-home");
  const cwd = tmpDir("review-cwd");
  const provider = new Scripted((_messages, tools) => {
    if (toolNames(tools).includes("send_to_lead")) {
      return { content: "review conclusion: no blocking findings", toolCalls: [], usage: USAGE };
    }
    return { content: "lead ok", toolCalls: [], usage: USAGE };
  });
  const { hub, store } = makeHub(home, cwd, provider);
  try {
    const lead = hub.create(cwd).id;
    hub.teams.startTeam(lead);
    const worker = hub.teams.createWorkers(lead, [{ role: "reviewer", label: "rev" }]).results[0].worker!;
    hub.teams.sendToWorker(lead, "rev", "review the patch");
    await until(
      () => hub.teams.activeTeamFor(lead)?.workers.find((row) => row.id === worker.id)?.status === "done"
        && hub.teams.listPendingReports(lead).count === 1,
      "review conclusion stored",
    );
    const pending = hub.teams.listPendingReports(lead);
    assert.equal(pending.count, 1);
    assert.equal(pending.reports[0].review, true, "a reviewer Worker's conclusion is marked as a review conclusion");
    assert.equal(pending.reports[0].status, "pending");
    assert.equal(pending.reports[0].kind, "report");
    assert.match(pending.reports[0].text, /no blocking findings/);
    assert.equal(
      provider.calls.some((messages) => JSON.stringify(messages).includes("no blocking findings")),
      false,
      "the review conclusion is not in the Lead's context before it is claimed",
    );
    const leadJournal = path.join(store.dir(lead), "log", "journal.jsonl");
    assert.equal(
      journal(leadJournal).some(
        (event) => event.type === "user" && event.source === "worker" && String(event.text).includes("no blocking findings"),
      ),
      false,
      "only a notice, never the conclusion, reaches the Lead before the claim",
    );
    assert.match(hub.teams.teamContextFor(lead)!.state ?? "", /Pending conclusions: 1/);

    const claimed = hub.teams.claimReports(lead);
    assert.equal(claimed.claimed.length, 1);
    assert.equal(claimed.claimed[0].review, true);
    assert.equal(claimed.claimed[0].status, "claimed");
    await until(
      () => provider.calls.some((messages) => JSON.stringify(messages).includes("no blocking findings")) && !hub.isBusy(lead),
      "review conclusion reaches the Lead after claim",
    );
    const stored = readTeamStore(home).data.reports.find((row) => row.id === claimed.claimed[0].id)!;
    assert.equal(stored.status, "claimed");
    assert.equal(typeof stored.claimed_at, "number");
  } finally {
    hub.close();
  }
});

test("C5: pending-list and claim routes use the token auth and deliver once", async () => {
  const home = tmpDir("http-home");
  const cwd = tmpDir("http-cwd");
  const provider = new Scripted();
  const running = await startServer({
    store: new SessionStore(home), provider, cwd, mcp: false, userHome: tmpDir("http-user"),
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
    assert.equal((await fetch(`${base}/api/teams/start`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead }),
    })).status, 200);
    const workersBody = await (await fetch(`${base}/api/teams/workers/create`, {
      method: "POST", headers,
      body: JSON.stringify({ session_id: lead, workers: [{ role: "developer", label: "dev" }] }),
    })).json() as { ok: boolean; results: Array<{ ok: boolean; worker?: { session_id: string } }> };
    assert.equal(workersBody.ok, true);
    const workerSession = workersBody.results[0].worker!.session_id;
    const sent = await running.hub.teams.teamContextFor(workerSession)!.call("send_to_lead", {
      message: "route conclusion", kind: "report",
    });
    assert.equal(sent.ok, true);

    const unauthenticated = await fetch(`${base}/api/teams/reports?session_id=${encodeURIComponent(lead)}`);
    assert.equal(unauthenticated.status, 403, "the pending-list route requires the page token");

    const listed = await fetch(`${base}/api/teams/reports?session_id=${encodeURIComponent(lead)}`, { headers });
    assert.equal(listed.status, 200);
    const listBody = await listed.json() as { team_id: string; count: number; reports: Array<{ id: string; text: string }> };
    assert.equal(listBody.count, 1);
    assert.equal(listBody.reports[0].text, "route conclusion");
    const reportId = listBody.reports[0].id;

    const payload = await (await fetch(`${base}/api/teams`, { headers })).json() as {
      teams: Array<{ pending_reports_count?: number }>;
    };
    assert.equal(payload.teams[0].pending_reports_count, 1);

    const badClaim = await fetch(`${base}/api/teams/reports/claim`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead, report_ids: [""] }),
    });
    assert.equal(badClaim.status, 400);

    const claimed = await fetch(`${base}/api/teams/reports/claim`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead }),
    });
    assert.equal(claimed.status, 200);
    const claimBody = await claimed.json() as {
      ok: boolean; claimed: Array<{ id: string; status: string }>; pending_count: number; delivered: boolean;
    };
    assert.equal(claimBody.ok, true);
    assert.equal(claimBody.claimed.length, 1);
    assert.equal(claimBody.claimed[0].id, reportId);
    assert.equal(claimBody.claimed[0].status, "claimed");
    assert.equal(claimBody.pending_count, 0);
    assert.equal(claimBody.delivered, true);
    await until(() => !running.hub.isBusy(lead), "lead settles after route claim");

    const repeated = await fetch(`${base}/api/teams/reports/claim`, {
      method: "POST", headers, body: JSON.stringify({ session_id: lead, report_ids: [reportId] }),
    });
    const repeatedBody = await repeated.json() as {
      ok: boolean; claimed: unknown[]; already_claimed: string[]; pending_count: number;
    };
    assert.equal(repeated.status, 200);
    assert.equal(repeatedBody.claimed.length, 0);
    assert.ok(repeatedBody.already_claimed.includes(reportId));
    assert.equal(repeatedBody.pending_count, 0);

    const listedAfter = await (await fetch(`${base}/api/teams/reports?session_id=${encodeURIComponent(lead)}`, { headers })).json() as { count: number };
    assert.equal(listedAfter.count, 0);
    const payloadAfter = await (await fetch(`${base}/api/teams`, { headers })).json() as {
      teams: Array<{ pending_reports_count?: number }>;
    };
    assert.equal(payloadAfter.teams[0].pending_reports_count, 0);
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("C5: pending-conclusion strings ship in all six locales and claim is policy-gated", () => {
  assert.deepEqual([...SETTINGS_LOCALES], ["en", "zh-CN", "ja", "ko", "fr", "es"]);
  for (const locale of SETTINGS_LOCALES) {
    assert.match(settingsT(locale, "teamPendingConclusions", { count: 3 }), /3/);
    assert.notEqual(settingsT(locale, "teamPendingConclusions", { count: 3 }), "teamPendingConclusions");
    assert.notEqual(settingsT(locale, "teamClaimConclusions"), "teamClaimConclusions");
  }
  assert.equal(settingsT("zh-CN", "teamPendingConclusions", { count: 3 }), "有 3 条结论待领取");

  assert.equal(hasBuiltinVerdict("claim_reports"), true);
  assert.equal(decideBuiltinTool("claim_reports", {}, "plan").action, "deny");
  for (const mode of ["confirm", "autonomous", "full"] as const) {
    assert.equal(decideBuiltinTool("claim_reports", {}, mode).action, "allow");
  }
});
