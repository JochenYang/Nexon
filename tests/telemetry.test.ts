import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  EvalError, runEval, scriptedArm, serializeEvalReport, type EvalSpec,
} from "../src/eval-runner.js";
import {
  MemoryTelemetryCollector, NoopTelemetryCollector, TELEMETRY_UPLOAD_SCHEMA,
  TelemetryContext, projectTelemetryForUpload, recordEvent, withSpan,
} from "../src/telemetry.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

test("telemetry: noop collector and missing context are safe no-ops, errors still propagate", () => {
  const ctx = new TelemetryContext({ collector: new NoopTelemetryCollector(), now: () => 1 });
  assert.equal(ctx.collector instanceof NoopTelemetryCollector, true, "noop is the default when injected");
  assert.equal(withSpan(ctx, "turn", "turn", () => 42), 42);
  const noopEvent = recordEvent(ctx, "retry", "attempt", { attempt: 1 });
  assert.equal(noopEvent?.kind, "retry");
  assert.equal(withSpan(undefined, "turn", "turn", () => "ok"), "ok");
  assert.equal(recordEvent(undefined, "tool", "tool", { tool: "bash" }), null);
  assert.throws(() => withSpan(ctx, "tool", "bash", () => { throw new Error("boom"); }), /boom/);
  assert.equal(new TelemetryContext().collector instanceof NoopTelemetryCollector, true);
});

test("telemetry: explicit span tree links turn/tool/compact/retry, records events and sanitizes errors", () => {
  let clock = 1000;
  let id = 0;
  const collector = new MemoryTelemetryCollector();
  const ctx = new TelemetryContext({
    collector,
    now: () => clock,
    newId: () => `s${++id}`,
  });

  const turn = ctx.startSpan("turn", "turn", { attributes: { model: "test-model", prompt: "secret prompt" } });
  clock = 1010;
  const toolResult = withSpan(ctx, "tool", "bash", () => {
    clock = 1030;
    return "ran";
  }, { parent: turn, attributes: { tool: "bash", ok: true, api_key: "sk-secret-should-not-leak" } });
  assert.equal(toolResult, "ran");
  clock = 1035;
  withSpan(ctx, "compact", "compact", () => {
    clock = 1040;
    return true;
  }, { parent: turn, attributes: { removed: 4, before_tokens: 100, after_tokens: 40 } });
  clock = 1045;
  const retry = ctx.startSpan("retry", "provider retry", { parent: turn, attributes: { attempt: 1 } });
  clock = 1050;
  retry.end("error", { status: "failed" }, new Error("Bearer abcdefghijklmnop sk-1234567890abcdef"));
  clock = 1060;
  recordEvent(ctx, "retry", "scheduled", { attempt: 2 }, { parent: turn });
  recordEvent(ctx, "retry", "standalone", { attempt: 3 });
  clock = 1070;
  turn.end("ok");

  const roots = collector.tree();
  assert.equal(roots.length, 1);
  const [root] = roots;
  assert.equal(root.span.kind, "turn");
  assert.equal(root.span.id, "s1");
  assert.equal(root.span.parentId, null);
  assert.equal(root.span.startedAt, 1000);
  assert.equal(root.span.endedAt, 1070);
  assert.equal(root.span.durationMs, 70);
  assert.equal(root.span.status, "ok");
  assert.deepEqual(root.children.map((node) => node.span.kind), ["tool", "compact", "retry"]);

  const toolNode = root.children[0];
  assert.equal(toolNode.span.id, "s2");
  assert.equal(toolNode.span.parentId, "s1");
  assert.equal(toolNode.span.durationMs, 20);
  assert.equal(toolNode.span.attributes.tool, "bash");
  assert.equal(toolNode.span.attributes.api_key, "sk-secret-should-not-leak", "local attributes are normalized but not hardened");

  const compactNode = root.children[1];
  assert.equal(compactNode.span.durationMs, 5);
  assert.equal(compactNode.span.attributes.removed, 4);

  const retryNode = root.children[2];
  assert.equal(retryNode.span.status, "error");
  assert.equal(retryNode.span.durationMs, 5);
  assert.ok(retryNode.span.error);
  assert.match(retryNode.span.error!, /\[redacted\]/);
  assert.ok(!retryNode.span.error!.includes("sk-1234567890abcdef"));
  assert.ok(!retryNode.span.error!.includes("abcdefghijklmnop"));

  const rootEvents = collector.listSpans().find((span) => span.id === "s1")?.events ?? [];
  assert.deepEqual(rootEvents.map((event) => event.name), ["scheduled"]);
  assert.equal(rootEvents[0].spanId, "s1");
  const standalone = collector.events().find((event) => event.name === "standalone");
  assert.equal(standalone?.spanId, null);

  // Returned spans are copies: mutating them cannot change collector state.
  const copy = collector.listSpans()[0];
  copy.attributes.model = "mutated";
  assert.equal(collector.listSpans()[0].attributes.model, "test-model");

  const orphan = ctx.startSpan("tool", "orphan", { parent: "missing-parent" });
  orphan.end("ok");
  assert.equal(collector.tree().some((node) => node.span.name === "orphan"), true, "unknown parent becomes a root");
});

test("telemetry: async spans end on success and error, and repeated end calls are ignored", async () => {
  const collector = new MemoryTelemetryCollector();
  let clock = 0;
  const ctx = new TelemetryContext({ collector, now: () => clock, newId: () => "async-span" });
  clock = 10;
  const value = await withSpan(ctx, "turn", "async ok", async () => {
    clock = 25;
    return "done";
  });
  assert.equal(value, "done");
  const okSpan = collector.listSpans().find((span) => span.name === "async ok");
  assert.equal(okSpan?.status, "ok");
  assert.equal(okSpan?.durationMs, 15);

  clock = 30;
  await assert.rejects(
    withSpan(ctx, "tool", "async fail", async () => {
      clock = 45;
      throw new Error("tool exploded");
    }) as Promise<unknown>,
    /tool exploded/,
  );
  const failSpan = collector.listSpans().find((span) => span.name === "async fail");
  assert.equal(failSpan?.status, "error");
  assert.match(failSpan?.error ?? "", /tool exploded/);

  const handle = ctx.startSpan("retry", "ended twice");
  handle.end("ok");
  handle.end("error", undefined, "ignored");
  const spans = collector.listSpans().filter((span) => span.name === "ended twice");
  assert.equal(spans.length, 1);
  assert.equal(spans[0].status, "ok");
});

test("telemetry upload projection: opt-in per channel, fixed allowlist and deterministic count schema", () => {
  let clock = 0;
  const collector = new MemoryTelemetryCollector();
  const ctx = new TelemetryContext({ collector, now: () => clock, newId: (() => { let n = 0; return () => `p${++n}`; })() });
  const turn = ctx.startSpan("turn", "turn", { attributes: { model: "m1", status: "ok", prompt: "SECRET PROMPT", api_key: "sk-secret" } });
  clock = 5;
  withSpan(ctx, "tool", "bash", () => {
    clock = 8;
  }, { parent: turn, attributes: { tool: "bash", ok: true, output: "SECRET OUTPUT" } });
  clock = 10;
  const compact = ctx.startSpan("compact", "compact", { parent: turn, attributes: { removed: 3, before_tokens: 90, after_tokens: 50, transcript: "SECRET" } });
  clock = 12;
  compact.end("ok");
  clock = 15;
  const retry = ctx.startSpan("retry", "retry", { parent: turn, attributes: { attempt: 2, reason: "rate-limit", token: "SECRET" } });
  clock = 16;
  retry.end("error", undefined, "provider failed with Bearer abcdefghijklmnop");
  ctx.recordEvent("retry", "scheduled", { attempt: 1 });
  turn.end("ok");

  assert.equal(projectTelemetryForUpload(collector), null);
  assert.equal(projectTelemetryForUpload(collector, { channel: "counts", optIn: false }), null);
  assert.equal(projectTelemetryForUpload(collector, { optIn: true }), null);
  const first = projectTelemetryForUpload(collector, { channel: "counts", optIn: true });
  assert.ok(first);
  assert.equal(first.schema_version, 1);
  assert.equal(first.channel, "counts");
  assert.deepEqual(first.counts, { turn: 1, tool: 1, compact: 1, retry: 1 });
  assert.deepEqual(first.events, { turn: 0, tool: 0, compact: 0, retry: 1 });
  assert.equal(first.errors, 1);
  assert.deepEqual(first.attributes, [
    { kind: "compact", key: "after_tokens", value: 50 },
    { kind: "compact", key: "before_tokens", value: 90 },
    { kind: "compact", key: "removed", value: 3 },
    { kind: "retry", key: "attempt", value: 2 },
    { kind: "retry", key: "reason", value: "rate-limit" },
    { kind: "tool", key: "ok", value: true },
    { kind: "tool", key: "tool", value: "bash" },
    { kind: "turn", key: "model", value: "m1" },
    { kind: "turn", key: "status", value: "ok" },
  ]);
  const serialized = JSON.stringify(first);
  assert.ok(!serialized.includes("SECRET"));
  assert.ok(!serialized.includes("sk-secret"));
  assert.ok(!serialized.includes("abcdefghijklmnop"));

  const second = projectTelemetryForUpload(collector, { channel: "counts", optIn: true });
  assert.deepEqual(second, first);
  assert.equal(JSON.stringify(second), serialized, "projection is deterministic");

  assert.equal(TELEMETRY_UPLOAD_SCHEMA.schema_version, 1);
  assert.ok(TELEMETRY_UPLOAD_SCHEMA.fields.includes("schema_version"));
  assert.ok(TELEMETRY_UPLOAD_SCHEMA.channels.includes("counts"));
  assert.deepEqual(TELEMETRY_UPLOAD_SCHEMA.attributes.tool, ["tool", "ok", "status"]);
});

const EVAL_SPEC: EvalSpec = {
  tasks: [
    { id: "t1", prompt: "say four", expect: "4" },
    { id: "t2", prompt: "name a shell tool", expect_contains: "bash" },
    { id: "t3", prompt: "say done" },
  ],
  arms: [
    scriptedArm("baseline", {
      t1: "4",
      t2: "read and grep",
      t3: { content: "done", usage: { promptTokens: 10, completionTokens: 2 } },
    }, { model: "scripted-baseline" }),
    scriptedArm("candidate", {
      t1: "5",
      t2: "bash read grep",
      t3: "",
    }, { model: "scripted-candidate" }),
  ],
  pairs: [{ left: "baseline", right: "candidate" }],
};

test("eval runner: paired scripted arms produce a deterministic report with scores and changed tasks", async () => {
  const report = await runEval(EVAL_SPEC);
  assert.equal(report.schema_version, 1);
  assert.deepEqual(report.summary, { tasks: 3, arms: 2, pairs: 1, results: 6, errors: 3 });
  assert.deepEqual(report.tasks.map((row) => `${row.arm}:${row.task_id}:${row.score}`), [
    "baseline:t1:1", "baseline:t2:0", "baseline:t3:1",
    "candidate:t1:0", "candidate:t2:1", "candidate:t3:0",
  ]);
  assert.equal(report.tasks.find((row) => row.arm === "baseline" && row.task_id === "t3")?.usage?.promptTokens, 10);

  const [pair] = report.pairs;
  assert.equal(pair.left, "baseline");
  assert.equal(pair.right, "candidate");
  assert.equal(pair.left_score, 2);
  assert.equal(pair.right_score, 1);
  assert.equal(pair.delta, -1);
  assert.deepEqual(pair.wins, { left: 2, right: 1, ties: 0 });
  assert.deepEqual(pair.changed.map((row) => row.task_id), ["t1", "t2", "t3"]);

  const firstJson = serializeEvalReport(report);
  const secondJson = serializeEvalReport(await runEval(EVAL_SPEC));
  assert.equal(firstJson, secondJson, "same spec serializes byte-for-byte identically");
  assert.deepEqual(JSON.parse(firstJson), report);
  assert.ok(!firstJson.includes("timestamp"));
  assert.ok(!firstJson.includes("duration"));
});

test("eval runner: missing paired arm and missing scripted reply fail explicitly", async () => {
  const missingArmSpec: EvalSpec = {
    tasks: [{ id: "t1", prompt: "x", expect: "x" }],
    arms: [scriptedArm("baseline", { t1: "x" })],
    pairs: [{ left: "baseline", right: "ghost" }],
  };
  await assert.rejects(
    runEval(missingArmSpec),
    (err: unknown) => err instanceof EvalError && err.code === "missing_arm" && /ghost/.test(err.message),
  );

  const missingReplySpec: EvalSpec = {
    tasks: [{ id: "t1", prompt: "x", expect: "x" }, { id: "t2", prompt: "y", expect: "y" }],
    arms: [scriptedArm("baseline", { t1: "x" })],
    pairs: [],
  };
  await assert.rejects(
    runEval(missingReplySpec),
    (err: unknown) => err instanceof EvalError && err.code === "missing_reply" && /t2/.test(err.message),
  );

  await assert.rejects(
    runEval({
      tasks: [{ id: "t1", prompt: "x", expect: "x" }],
      arms: [scriptedArm("baseline", { t1: "x" })],
      pairs: [{ left: "baseline", right: "baseline" }],
    }),
    (err: unknown) => err instanceof EvalError && err.code === "invalid_spec",
  );
});

test("eval runner: scripted and thrown provider errors are reported per task without hiding arm results", async () => {
  const spec: EvalSpec = {
    tasks: [{ id: "t1", prompt: "x", expect: "x" }],
    arms: [
      scriptedArm("scripted-error", { t1: { content: "x", error: "upstream failed" } }),
      {
        name: "throwing",
        reply: () => { throw new Error("provider crashed"); },
      },
    ],
    pairs: [{ left: "scripted-error", right: "throwing" }],
  };
  const report = await runEval(spec);
  assert.equal(report.tasks.length, 2);
  assert.equal(report.tasks[0].score, 0);
  assert.match(report.tasks[0].error ?? "", /upstream failed/);
  assert.equal(report.tasks[1].score, 0);
  assert.match(report.tasks[1].error ?? "", /provider crashed/);
  assert.equal(report.pairs[0].wins.ties, 1);
});

test("eval CLI: node scripts/evals/run-eval.mjs --out writes a deterministic JSON report", () => {
  const root = tmp("nexon-eval-cli-");
  const script = fileURLToPath(new URL("../scripts/evals/run-eval.mjs", import.meta.url));
  try {
    const firstOut = path.join(root, "one", "report.json");
    const secondOut = path.join(root, "two", "report.json");
    for (const out of [firstOut, secondOut]) {
      const run = spawnSync(process.execPath, [script, "--out", out], { encoding: "utf8", timeout: 30_000 });
      assert.equal(run.status, 0, `stderr: ${run.stderr}\nstdout: ${run.stdout}`);
      assert.equal(fs.existsSync(out), true);
    }
    const first = fs.readFileSync(firstOut, "utf8");
    const second = fs.readFileSync(secondOut, "utf8");
    assert.equal(first, second);
    const report = JSON.parse(first) as { schema_version: number; pairs: Array<{ left: string; right: string }>; summary: { tasks: number } };
    assert.equal(report.schema_version, 1);
    assert.equal(report.summary.tasks > 0, true);
    assert.equal(report.pairs[0].left, "baseline");
    assert.equal(report.pairs[0].right, "candidate");

    const bad = spawnSync(process.execPath, [script, "--unknown"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(bad.status, 2);
  } finally {
    cleanup(root);
  }
});
