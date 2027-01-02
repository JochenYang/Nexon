import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const runGatesPath = path.join(repoRoot, "scripts", "run-gates.mjs");
const perfGatePath = path.join(repoRoot, "scripts", "perf-gate.mjs");

interface NodeResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runNode(args: string[], cwd = repoRoot): NodeResult {
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: process.env,
    encoding: "utf8",
    timeout: 120000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test("run-gates lists gates by name and rejects unknown names with exit code 2", () => {
  const list = runNode([runGatesPath, "--list"]);
  assert.equal(list.status, 0, list.stderr);
  const names = list.stdout.trim().split(/\r?\n/).map((line) => line.split("\t")[0]);
  assert.deepEqual(names, ["static", "types", "config-validation", "harness-gates", "deps", "deps-pinned", "structure"]);

  const json = runNode([runGatesPath, "--list", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const entries = JSON.parse(json.stdout) as Array<{ name: string; description: string }>;
  assert.deepEqual(entries.map((entry) => entry.name), names);
  assert.ok(entries.every((entry) => entry.description.length > 0));

  const unknown = runNode([runGatesPath, "not-a-gate"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /not-a-gate/);
  assert.match(unknown.stderr, /config-validation/);
});

test("run-gates executes a named gate and reports PASS with exit code 0", () => {
  const result = runNode([runGatesPath, "--only", "static"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /RUN static/);
  assert.match(result.stdout, /PASS static/);
  assert.match(result.stdout, /gates: 1 passed/);
});

test("run-gates registers the structure gate and it passes on the repository", () => {
  const result = runNode([runGatesPath, "--only", "structure"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /RUN structure/);
  assert.match(result.stdout, /PASS structure/);
});

test("run-gates aggregates by name and stops at the first failure", async () => {
  const mod = await import(pathToFileURL(runGatesPath).href) as {
    runGates: (options: Record<string, unknown>) => {
      ok: boolean;
      exitCode: number;
      failed: string | null;
      ran: Array<{ name: string; ok: boolean }>;
      skipped: string[];
    };
  };
  const calls: string[] = [];
  const gates = [
    { name: "first", description: "passes", run: () => { calls.push("first"); return { ok: true, exitCode: 0 }; } },
    { name: "second", description: "fails", run: () => { calls.push("second"); return { ok: false, exitCode: 7 }; } },
    { name: "third", description: "must not run", run: () => { calls.push("third"); return { ok: true, exitCode: 0 }; } },
  ];
  const lines: string[] = [];
  const result = mod.runGates({
    gates,
    names: ["first", "second", "third"],
    log: (line: string) => lines.push(line),
    error: (line: string) => lines.push(line),
  });
  assert.deepEqual(calls, ["first", "second"], "the third gate must not run after a failure");
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.failed, "second");
  assert.deepEqual(result.ran.map((entry) => entry.name), ["first", "second"]);
  assert.deepEqual(result.skipped, ["third"]);
  assert.ok(lines.some((line) => line.includes("FAIL second (exit 7)")));

  calls.length = 0;
  const only = mod.runGates({
    gates,
    names: ["third", "first"],
    log: () => {},
    error: () => {},
  });
  assert.equal(only.ok, true);
  assert.deepEqual(calls, ["third", "first"], "explicit order is preserved and only named gates run");
});

test("perf gate lists paths, writes comparable JSON and uses independent child processes", () => {
  const list = runNode([perfGatePath, "--list"]);
  assert.equal(list.status, 0, list.stderr);
  const names = list.stdout.trim().split(/\r?\n/).map((line) => line.split("\t")[0]);
  assert.deepEqual(names, [
    "command-policy",
    "context-budget",
    "config-load",
    "session-open",
    "stream-long-session",
    "context-long",
    "tool-output",
    "overview-scale",
    "worker-lifecycle",
  ]);

  const dir = tempDir("nexon-perf-gate-");
  try {
    const out = path.join(dir, "all.json");
    const all = runNode([perfGatePath, "--seed", "123", "--out", out]);
    assert.equal(all.status, 0, all.stderr);
    const report = JSON.parse(all.stdout) as {
      seed: number;
      unit: string;
      paths: Array<{
        name: string;
        iterations: number;
        ms: number;
        checksum: string;
        pid: number;
        memoryAfter?: { rss: number; heapUsed: number; external: number };
      }>;
    };
    assert.equal(report.seed, 123);
    assert.equal(report.unit, "ms");
    assert.deepEqual(report.paths.map((entry) => entry.name), names);
    for (const entry of report.paths) {
      assert.ok(entry.iterations > 0, `${entry.name} iterations`);
      assert.equal(typeof entry.ms, "number");
      assert.ok(Number.isFinite(entry.ms) && entry.ms >= 0, `${entry.name} ms=${entry.ms}`);
      assert.match(entry.checksum, /^[a-f0-9]{64}$/);
      assert.notEqual(entry.pid, process.pid, `${entry.name} must run in a child process`);
      assert.ok(entry.memoryAfter && typeof entry.memoryAfter === "object", `${entry.name} memoryAfter`);
      for (const key of ["rss", "heapUsed", "external"] as const) {
        const value = entry.memoryAfter[key];
        assert.equal(typeof value, "number", `${entry.name} memoryAfter.${key}`);
        assert.ok(Number.isFinite(value) && value >= 0, `${entry.name} memoryAfter.${key}=${value}`);
      }
    }
    assert.equal(
      new Set(report.paths.map((entry) => entry.pid)).size,
      report.paths.length,
      "each path gets its own child process",
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), report, "report is written to disk as JSON");

    const againOut = path.join(dir, "again.json");
    const stableNames = ["context-budget", "context-long", "session-open", "overview-scale"];
    const again = runNode([perfGatePath, "--only", stableNames.join(","), "--seed", "123", "--out", againOut]);
    assert.equal(again.status, 0, again.stderr);
    const againReport = JSON.parse(again.stdout) as typeof report;
    assert.equal(againReport.paths.length, stableNames.length);
    for (const name of stableNames) {
      const first = report.paths.find((entry) => entry.name === name);
      const repeated = againReport.paths.find((entry) => entry.name === name);
      assert.equal(repeated?.checksum, first?.checksum, `fixed seed yields a stable checksum for ${name}`);
      assert.notEqual(repeated?.pid, first?.pid);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(againOut, "utf8")), againReport);

    const unknown = runNode([perfGatePath, "--only", "nope"]);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /nope/);
  } finally {
    cleanup(dir);
  }
});
