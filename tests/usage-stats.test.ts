import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Provider } from "../src/provider.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { aggregateUsage, localDateKey, type UsageReport } from "../src/usage.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJournalLines(dir: string, lines: Record<string, unknown>[]): void {
  fs.mkdirSync(path.join(dir, "log"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "log", "journal.jsonl"),
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
    "utf8",
  );
}

test("aggregateUsage computes cumulative tokens, 52-week heatmap, model split, date drilldown, and cache reuse", () => {
  const home = makeTempDir("nexon-usage-home-");
  const projA = makeTempDir("nexon-usage-proja-");
  try {
    const store = new SessionStore(home);
    const s1 = store.create(projA);
    store.patch(s1.id, { title: "Core Refactor", model: "claude-sonnet-4", provider_id: "anthropic" });
    const s2 = store.create(projA);
    store.patch(s2.id, { title: "Quick Fix", model: "gpt-5.2", provider_id: "openai" });

    // Anchor "now" at local noon on 2026-12-18 so day boundaries are deterministic.
    const now = new Date(2026, 11, 18, 12, 0, 0, 0).getTime();
    const secOf = (daysAgo: number) => (now - daysAgo * 86_400_000) / 1000;

    // Session 1: 1 legacy entry (no explicit model -> falls back to claude-sonnet-4),
    // 1 recent entry on another model (explicit gpt-5.2), and 1 old entry from 120 days ago.
    writeJournalLines(store.dir(s1.id), [
      {
        type: "model_call",
        at: secOf(120),
        usage: { promptTokens: 2000, completionTokens: 500, cachedPromptTokens: 1000 },
        durationMs: 1200,
      },
      {
        type: "model_call",
        at: secOf(1),
        model: "claude-sonnet-4",
        providerId: "anthropic",
        usage: { promptTokens: 1000, completionTokens: 200, cachedPromptTokens: 800 },
        durationMs: 800,
      },
      {
        type: "model_call",
        at: secOf(0),
        model: "gpt-5.2",
        providerId: "openai",
        usage: { promptTokens: 600, completionTokens: 150, cachedPromptTokens: 300 },
        durationMs: 500,
      },
    ]);

    // Session 2: today on gpt-5.2
    writeJournalLines(store.dir(s2.id), [
      {
        type: "model_call",
        at: secOf(0),
        model: "gpt-5.2",
        providerId: "openai",
        usage: { promptTokens: 400, completionTokens: 100, cachedPromptTokens: 200 },
        durationMs: 400,
      },
    ]);

    const rep30 = aggregateUsage(store, { range: "30", now });
    // Cumulative covers all time (including the 120d-old call):
    // input = 2000 + 1000 + 600 + 400 = 4000; output = 500 + 200 + 150 + 100 = 950 -> 4950
    assert.equal(rep30.cumulative.totalTokens, 4950);
    assert.equal(rep30.cumulative.calls, 4);
    assert.equal(rep30.cumulative.sessions, 2);
    assert.equal(rep30.cumulative.activeDays, 3);

    // Last 30 days excludes the 120d-old entry:
    // input = 2000, output = 450 -> 2450, cached = 1300 (65%)
    assert.equal(rep30.summary.totalTokens, 2450);
    assert.equal(rep30.summary.cachedTokens, 1300);
    assert.equal(rep30.summary.cacheHitRate, 65);
    assert.equal(rep30.summary.calls, 3);
    assert.equal(rep30.summary.activeDays, 2);
    assert.equal(rep30.summary.streakDays, 2);
    assert.equal(rep30.heatmap.length, 365);
    assert.equal(rep30.daily.length, 30);
    assert.deepEqual(rep30.availableModels.sort(), ["claude-sonnet-4", "gpt-5.2"]);

    // Models breakdown shows both models in window:
    assert.equal(rep30.models[0]?.model, "gpt-5.2");
    assert.equal(rep30.models[0]?.totalTokens, 1250); // 600+150 + 400+100
    assert.equal(rep30.models[1]?.model, "claude-sonnet-4");
    assert.equal(rep30.models[1]?.totalTokens, 1200);

    // Model filter updates cumulative + window + sessions while models list still lets user switch:
    const repModel = aggregateUsage(store, { range: "30", model: "claude-sonnet-4", now });
    assert.equal(repModel.cumulative.totalTokens, 2500 + 1200);
    assert.equal(repModel.summary.totalTokens, 1200);
    assert.equal(repModel.sessions.length, 1);

    // Single date drilldown isolates today only:
    const todayKey = localDateKey(now);
    const repDate = aggregateUsage(store, { range: "30", date: todayKey, now });
    assert.equal(repDate.summary.totalTokens, 1250);
    assert.equal(repDate.summary.calls, 2);
    // Cumulative stays all-time even during date drilldown:
    assert.equal(repDate.cumulative.totalTokens, 4950);

    // Cache file exists and updates cleanly when a journal grows:
    const cacheFile = path.join(home, "usage-cache.json");
    assert.equal(fs.existsSync(cacheFile), true);

    fs.appendFileSync(
      path.join(store.dir(s2.id), "log", "journal.jsonl"),
      JSON.stringify({
        type: "model_call",
        at: secOf(0),
        model: "gpt-5.2",
        usage: { promptTokens: 500, completionTokens: 50, cachedPromptTokens: 250 },
        durationMs: 300,
      }) + "\n",
      "utf8",
    );
    const afterAppend = aggregateUsage(store, { range: "all", now });
    assert.equal(afterAppend.cumulative.totalTokens, 4950 + 550);
    assert.equal(afterAppend.summary.totalTokens, 4950 + 550);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(projA, { recursive: true, force: true });
  }
});

test("HTTP GET /api/usage returns aggregated usage from live SessionController model_call events", async (t) => {
  const home = makeTempDir("nexon-usage-srv-home-");
  const project = makeTempDir("nexon-usage-srv-proj-");
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  });

  const provider: Provider = {
    async chat(_messages: ChatMessage[]): Promise<ModelReply> {
      return {
        content: "all counted",
        toolCalls: [],
        usage: { promptTokens: 320, completionTokens: 80, cachedPromptTokens: 160 },
      };
    },
  };

  const store = new SessionStore(home);
  const running = await startServer({ store, provider });
  t.after(() => {
    running.hub.close();
    running.http.close();
  });

  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const made = await (await fetch(`${origin}/api/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ cwd: project }),
  })).json() as { id: string };
  await fetch(`${origin}/api/sessions/${made.id}/trust`, { method: "POST", headers, body: "{}" });

  const sseRes = await fetch(`${origin}/api/sessions/${made.id}/events`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();

  await fetch(`${origin}/api/sessions/${made.id}/message`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "count my tokens" }),
  });

  let buf = "";
  let done = false;
  while (!done) {
    const { value, done: streamEnded } = await reader.read();
    if (streamEnded) break;
    buf += decoder.decode(value, { stream: true });
    if (buf.includes('"type":"idle"')) done = true;
  }
  await reader.cancel().catch(() => {});

  const usageRes = await fetch(`${origin}/api/usage?range=30`, { headers });
  assert.equal(usageRes.status, 200);
  const report = await usageRes.json() as UsageReport;
  assert.ok(report.cumulative.totalTokens >= 400, "all-time tokens include this turn");
  assert.ok(report.summary.calls >= 1);
  assert.equal(report.summary.cacheHitRate, 50);
  assert.equal(report.heatmap.length, 365);
  assert.ok(report.sessions.some((row) => row.id === made.id && row.totalTokens >= 400));
});
