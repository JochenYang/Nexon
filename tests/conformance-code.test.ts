import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  loadSavedScript,
  parseCodeArguments,
  runCodeProgram,
  SCRIPT_ALLOWLIST_FILE,
  type CodeToolOutcome,
  type SubcallFact,
} from "../src/code-runner.js";

const emptyTool = async (): Promise<CodeToolOutcome> => ({ ok: true, text: "" });

test("conformance code: golden result and structured sub-call facts are byte-stable", async () => {
  const outcome = await runCodeProgram(`
    const a = await tools.read({ path: "a" });
    const b = await tools.write({ path: "b", content: "b" });
    result = a + "|" + b;
  `, {
    workdir: os.tmpdir(),
    runTool: async (name) => {
      if (name === "read") {
        return { ok: true, text: "A", facts: { approval: "allowed", truncated: false } };
      }
      return {
        ok: true,
        text: "written",
        facts: { approval: "allowed", truncated: true, backgroundTaskId: "bg-abc123" },
      };
    },
  });
  const expectedFacts: SubcallFact[] = [
    { id: 1, name: "read", ok: true, approval: "allowed", truncated: false },
    { id: 2, name: "write", ok: true, approval: "allowed", truncated: true, backgroundTaskId: "bg-abc123" },
  ];
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.facts, expectedFacts);
  assert.equal(outcome.text, [
    "[code] done",
    "[subcalls]",
    JSON.stringify([
      { id: 1, name: "read", ok: true },
      { id: 2, name: "write", ok: true, truncated: true, backgroundTaskId: "bg-abc123" },
    ]),
    "[result]",
    "A|written",
  ].join("\n"));
});

test("conformance code: facts stay ordered by sub-call id when parallel reads finish out of order", async () => {
  const outcome = await runCodeProgram(`
    const p1 = tools.read({ path: "slow" });
    const p2 = tools.read({ path: "fast" });
    const values = await Promise.all([p1, p2]);
    result = values.join(",");
  `, {
    workdir: os.tmpdir(),
    maxConcurrent: 2,
    runTool: async (_name, args) => {
      const p = (args as { path?: string }).path;
      await new Promise((resolve) => setTimeout(resolve, p === "slow" ? 60 : 10));
      return { ok: true, text: String(p), facts: { approval: "not-required" } };
    },
  });
  assert.equal(outcome.ok, true, outcome.text);
  assert.deepEqual((outcome.facts ?? []).map((row) => row.id), [1, 2]);
  assert.deepEqual((outcome.facts ?? []).map((row) => row.name), ["read", "read"]);
  assert.match(outcome.text, /\[result\]\nslow,fast/);
  assert.match(outcome.text, /"id":1,"name":"read"[^}]*\},\{"id":2,"name":"read"/);
});

test("conformance code: configurable parallel cap, write/bash/MCP exclusivity and allowed tool surface", async () => {
  let activeReads = 0;
  let maxReads = 0;
  let activeSequential = 0;
  let maxSequential = 0;
  let sequentialRunning = false;
  let readDuringSequential = false;
  const seenNames: string[] = [];
  const outcome = await runCodeProgram(`
    const jobs = [];
    for (let i = 0; i < 4; i++) jobs.push(tools.read({ path: "r" + i }));
    jobs.push(tools.bash({ command: "echo b" }));
    jobs.push(tools["mcp__demo__ping"]({ n: 1 }));
    jobs.push(tools.read({ path: "after" }));
    const out = await Promise.all(jobs);
    result = out.length;
  `, {
    workdir: os.tmpdir(),
    timeoutMs: 5000,
    maxConcurrent: 2,
    allowedTools: ["read", "grep", "find", "write", "edit", "bash", "mcp__demo__ping"],
    runTool: async (name) => {
      seenNames.push(name);
      if (name === "read") {
        if (sequentialRunning) readDuringSequential = true;
        activeReads += 1;
        maxReads = Math.max(maxReads, activeReads);
        await new Promise((resolve) => setTimeout(resolve, 30));
        activeReads -= 1;
        return { ok: true, text: "read" };
      }
      activeSequential += 1;
      maxSequential = Math.max(maxSequential, activeSequential);
      sequentialRunning = true;
      await new Promise((resolve) => setTimeout(resolve, 30));
      sequentialRunning = false;
      activeSequential -= 1;
      return { ok: true, text: name === "bash" ? "bash-ok" : "pong" };
    },
  });
  assert.equal(outcome.ok, true, outcome.text);
  assert.match(outcome.text, /\[result\]\n7/);
  assert.ok(maxReads >= 2, `independent reads overlap (${maxReads})`);
  assert.ok(maxReads <= 2, `reads stay at the configured cap (${maxReads})`);
  assert.equal(maxSequential, 1, "bash and MCP calls never overlap anything");
  assert.equal(readDuringSequential, false, "a sequential call blocks later reads until it ends");
  assert.deepEqual(outcome.facts?.map((row) => row.name), [
    "read", "read", "read", "read", "bash", "mcp__demo__ping", "read",
  ]);
  assert.deepEqual(seenNames.sort(), ["bash", "mcp__demo__ping", "read", "read", "read", "read", "read"].sort());
});

test("conformance code: the configured tool surface limits which tools exist inside code", async () => {
  const outcome = await runCodeProgram(`result = typeof tools.bash + "," + typeof tools.read;`, {
    workdir: os.tmpdir(),
    allowedTools: ["read"],
    runTool: emptyTool,
  });
  assert.equal(outcome.ok, true, outcome.text);
  assert.match(outcome.text, /\[result\]\nundefined,function/);
});

test("conformance code: bridge byte budget stops both outbound and inbound overruns with a structured error", async () => {
  const outbound = await runCodeProgram(`result = await tools.read({ path: "big" });`, {
    workdir: os.tmpdir(),
    bridgeByteBudget: 2048,
    timeoutMs: 5000,
    runTool: async () => ({ ok: true, text: "x".repeat(5000) }),
  });
  assert.equal(outbound.ok, false);
  assert.equal(outbound.errorCode, "bridge_budget_exceeded");
  assert.match(outbound.text, /^\[code\] the bridge byte budget \(2048 bytes\) was exceeded; the program was stopped\./);

  const inbound = await runCodeProgram(`result = "y".repeat(5000);`, {
    workdir: os.tmpdir(),
    bridgeByteBudget: 2048,
    timeoutMs: 5000,
    runTool: emptyTool,
  });
  assert.equal(inbound.ok, false);
  assert.equal(inbound.errorCode, "bridge_budget_exceeded");
  assert.match(inbound.text, /bridge byte budget/);
});

test("conformance code: structured denial facts and error code reach both the result and the program error", async () => {
  const outcome = await runCodeProgram(`
    let code = "none";
    let approval = "none";
    try {
      await tools.write({ path: "x.txt", content: "no" });
    } catch (err) {
      code = err.code || "none";
      approval = err.facts && err.facts.approval ? err.facts.approval : "none";
    }
    result = code + ":" + approval;
  `, {
    workdir: os.tmpdir(),
    runTool: async () => ({
      ok: false,
      text: "[nexon] tool not run: user refused",
      facts: { approval: "denied", truncated: false, errorCode: "tool-denied" },
    }),
  });
  assert.equal(outcome.ok, true, outcome.text);
  assert.match(outcome.text, /\[result\]\ntool-denied:denied/);
  assert.deepEqual(outcome.facts, [
    { id: 1, name: "write", ok: false, approval: "denied", truncated: false, errorCode: "tool-denied" },
  ]);
});

test("conformance code: saved scripts verify allowlist hashes and reject traversal or bad locations", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-conformance-scripts-"));
  try {
    const scripts = path.join(root, "scripts");
    fs.mkdirSync(scripts, { recursive: true });
    const body = `result = args.n + 1;`;
    const digest = crypto.createHash("sha256").update(body, "utf8").digest("hex");
    fs.writeFileSync(path.join(scripts, "inc.js"), body, "utf8");
    fs.writeFileSync(path.join(scripts, SCRIPT_ALLOWLIST_FILE), JSON.stringify({
      scripts: { "inc.js": digest },
    }), "utf8");
    const roots = [{ root: scripts, source: "user" }];

    const parsed = parseCodeArguments({ path: "inc.js", args: { n: 41 }, rationale: "increment" });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.path, "inc.js");
    assert.deepEqual(parsed.args, { n: 41 });
    const loaded = loadSavedScript(parsed.path!, roots);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    assert.equal(loaded.sha256, digest);
    const run = await runCodeProgram(loaded.code, {
      workdir: os.tmpdir(),
      ...(parsed.args !== undefined ? { args: parsed.args } : {}),
      runTool: emptyTool,
    });
    assert.equal(run.ok, true, run.text);
    assert.match(run.text, /\[result\]\n42/);

    assert.deepEqual(loadSavedScript("../escape.js", roots).ok, false);
    assert.equal((loadSavedScript("../escape.js", roots) as { errorCode: string }).errorCode, "outside_root");
    assert.equal((loadSavedScript("/etc/passwd", roots) as { errorCode: string }).errorCode, "outside_root");
    assert.equal((loadSavedScript("missing.js", roots) as { errorCode: string }).errorCode, "not_allowlisted");

    fs.writeFileSync(path.join(scripts, "inc.js"), `${body}\n`, "utf8");
    const tampered = loadSavedScript("inc.js", roots);
    assert.equal(tampered.ok, false);
    assert.equal((tampered as { errorCode: string }).errorCode, "sha256_mismatch");
    assert.match((tampered as { reason: string }).reason, /failed sha256 verification/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
