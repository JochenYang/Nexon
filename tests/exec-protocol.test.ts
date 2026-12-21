import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  EXEC_SCHEMA_VERSION, EXIT_CODES, isExecResult, makeExecEvent, makeExecResult, mapExecEvent,
  serializeExecLine, validateExecOutput, validateExecSchema,
} from "../src/exec-protocol.js";

const repoRoot = path.resolve(import.meta.dirname, "..");

function tempDir(prefix = "nexon-exec-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], home: string, extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NEXON_HOME: home,
        NEXON_TEST_KEY: "test-key",
        NEXON_WORKER_MODEL: "",
        NEXON_WORKER_PROVIDER: "",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

interface ModelServer {
  url: string;
  requests: number;
  close: () => Promise<void>;
}

/** A local OpenAI-compatible endpoint that answers every request with the given reply text. */
async function modelServer(reply: string): Promise<ModelServer> {
  let requests = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      requests += 1;
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { /* answered below */ }
      if (parsed.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: reply }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    get requests() { return requests; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function failingServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "bad request" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeConfig(home: string, url: string, model = "test-model"): void {
  fs.writeFileSync(
    path.join(home, "config.json"),
    JSON.stringify({ apiBase: `${url}/v1`, apiKeyEnv: "NEXON_TEST_KEY", model }),
    "utf8",
  );
}

function parseLines(stdout: string): Array<Record<string, unknown>> {
  return stdout.split(/\r?\n/).filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
}

// ---------------------------------------------------------------------------
// protocol shapes and pure helpers
// ---------------------------------------------------------------------------

test("protocol: result and event envelopes have stable versions and nullable fields", () => {
  assert.equal(EXEC_SCHEMA_VERSION, 1);
  assert.deepEqual(EXIT_CODES, {
    OK: 0, RUN_FAILED: 1, USAGE: 2, FOLDER_REFUSED: 3, TAMPER_RECORD_FAILED: 4,
    OUTPUT_SCHEMA_MISMATCH: 5, OUTPUT_WRITE_FAILED: 6,
  });

  const empty = makeExecResult({ runId: "run_1" });
  assert.equal(empty.schemaVersion, 1);
  assert.equal(empty.type, "result");
  assert.equal(empty.runId, "run_1");
  assert.equal(empty.sessionId, null);
  assert.equal(empty.turnId, null);
  assert.equal(empty.status, "error");
  assert.equal(empty.ok, false);
  assert.equal(empty.output, "");
  assert.equal(empty.error, null);
  assert.equal(empty.model, null);
  assert.equal(empty.provider, null);
  assert.equal(empty.usage, null);
  assert.equal(empty.durationMs, 0);
  assert.equal(empty.turns, null);
  assert.equal(empty.bashCalls, null);
  assert.equal(empty.toolCalls, null);
  assert.equal(empty.exitCode, 0);
  assert.equal(empty.startedAt, null);
  assert.equal(isExecResult(empty), true);
  assert.equal(isExecResult({ ...empty, type: "event" }), false);

  const done = makeExecResult({ runId: "run_2", sessionId: "s", turnId: "t", status: "done", output: "hi" });
  assert.equal(done.ok, true);
  assert.equal(done.output, "hi");

  const event = makeExecEvent({ event: "text_delta", runId: "run_1", seq: 1, data: { delta: "hi" }, at: 123 });
  assert.equal(event.schemaVersion, 1);
  assert.equal(event.type, "event");
  assert.equal(event.event, "text_delta");
  assert.equal(event.runId, "run_1");
  assert.equal(event.sessionId, null);
  assert.equal(event.turnId, null);
  assert.equal(event.seq, 1);
  assert.equal(event.at, 123);
  assert.deepEqual(event.data, { delta: "hi" });

  assert.deepEqual(mapExecEvent("text", { delta: "x" }), { event: "text_delta", data: { delta: "x" } });
  assert.deepEqual(mapExecEvent("reasoning", { delta: "x" }), { event: "reasoning_delta", data: { delta: "x" } });
  assert.equal(mapExecEvent("stream", { type: "delta", text: "x" }), null);
  assert.deepEqual(mapExecEvent("future_kind", { a: 1 }), {
    event: "unknown",
    data: { kind: "future_kind", data: { a: 1 } },
  });

  const line = serializeExecLine(done);
  assert.ok(line.endsWith("\n"));
  assert.equal(line.trim().split("\n").length, 1);
  assert.deepEqual(JSON.parse(line), done);
});

test("validateExecOutput: matching JSON passes; empty, invalid JSON, mismatch and bad schemas fail", () => {
  const schema = {
    type: "object",
    required: ["answer", "count"],
    additionalProperties: false,
    properties: {
      answer: { type: "string", minLength: 1 },
      count: { type: "integer", minimum: 0, maximum: 10 },
      tags: { type: "array", items: { type: "string" }, maxItems: 2, uniqueItems: true },
      mode: { enum: ["a", "b"] },
    },
  };

  const valid = validateExecOutput('{"answer":"ok","count":2,"tags":["x"]}', schema);
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.value, { answer: "ok", count: 2, tags: ["x"] });

  const empty = validateExecOutput("   ", schema);
  assert.equal(empty.ok, false);
  assert.equal(empty.errors[0]?.keyword, "empty_output");

  const badJson = validateExecOutput("not json", schema);
  assert.equal(badJson.ok, false);
  assert.equal(badJson.errors[0]?.keyword, "invalid_json");

  const wrongType = validateExecOutput('{"answer":"ok","count":"2"}', schema);
  assert.equal(wrongType.ok, false);
  assert.ok(wrongType.errors.some((error) => error.path === "$.count" && error.keyword === "type"));

  const missing = validateExecOutput('{"answer":"ok"}', schema);
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((error) => error.path === "$.count" && error.keyword === "required"));

  const extra = validateExecOutput('{"answer":"ok","count":2,"extra":true}', schema);
  assert.equal(extra.ok, false);
  assert.ok(extra.errors.some((error) => error.path === "$.extra" && error.keyword === "additionalProperties"));

  const invalidSchema = validateExecOutput('{"answer":"ok"}', { type: "bogus" });
  assert.equal(invalidSchema.ok, false);
  assert.equal(invalidSchema.errors[0]?.keyword, "invalid_schema");

  assert.ok(validateExecSchema({ type: "object", properties: { a: { type: "string" } } }).length === 0);
  assert.ok(validateExecSchema({ type: "bogus" }).some((error) => error.keyword === "schema_type"));
  assert.ok(validateExecSchema({ required: "x" }).some((error) => error.keyword === "schema_required"));
  assert.ok(validateExecSchema({ pattern: "(" }).some((error) => error.keyword === "schema_pattern"));
  assert.ok(validateExecSchema({ unknownKeyword: true }).some((error) => error.keyword === "unsupported_keyword"));
  assert.ok(validateExecSchema({ items: [] }).some((error) => error.keyword === "schema_items"));
});

// ---------------------------------------------------------------------------
// CLI protocol paths
// ---------------------------------------------------------------------------

test("cli: exec stream-json emits JSONL events followed by one result envelope", async () => {
  const server = await modelServer("done");
  const home = tempDir();
  const work = tempDir("nexon-exec-work-");
  try {
    writeConfig(home, server.url);
    const session = path.join(home, "s1");
    const run = await runCli(
      ["exec", "Reply with done.", "--workdir", work, "--trust", "--quiet", "--session", session, "--output-format", "stream-json"],
      home,
    );
    assert.equal(run.status, 0, run.stderr);
    const lines = parseLines(run.stdout);
    assert.ok(lines.length >= 2, "expected event lines and a final result");
    assert.equal(lines.at(-1)?.type, "result");
    assert.equal(lines.filter((line) => line.type === "result").length, 1, "only the last line is a result envelope");
    assert.ok(lines.slice(0, -1).every((line) => line.type === "event"), "every earlier line is an event");

    const result = lines.at(-1) as unknown as Record<string, unknown>;
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.runId, lines[0]?.runId);
    assert.equal(result.sessionId, "s1");
    assert.equal(typeof result.turnId, "string");
    assert.equal(result.status, "done");
    assert.equal(result.ok, true);
    assert.equal(result.output, "done");
    assert.equal(result.error, null);
    assert.equal(result.model, "test-model");
    assert.equal(result.provider, null);
    assert.equal(result.exitCode, 0);
    assert.equal(typeof result.durationMs, "number");
    assert.ok((result.durationMs as number) >= 0);
    assert.equal(typeof result.startedAt, "string");
    assert.equal(typeof result.turns, "number");
    const usage = result.usage as Record<string, unknown>;
    assert.equal(typeof usage.inputTokens, "number");
    assert.equal(typeof usage.outputTokens, "number");
    assert.equal(typeof usage.costUsd, "number");

    const events = lines.slice(0, -1);
    const names = events.map((event) => event.event);
    assert.ok(names.includes("run_started"), `missing run_started: ${names.join(",")}`);
    assert.ok(names.includes("model_start"), `missing model_start: ${names.join(",")}`);
    assert.ok(names.includes("text_delta"), `missing text_delta: ${names.join(",")}`);
    assert.ok(names.includes("model_call"), `missing model_call: ${names.join(",")}`);
    assert.ok(names.includes("turn_end"), `missing turn_end: ${names.join(",")}`);
    let lastSeq = 0;
    for (const event of events) {
      assert.equal(event.schemaVersion, 1);
      assert.equal(event.type, "event");
      assert.equal(event.runId, result.runId);
      assert.equal(event.sessionId, "s1");
      assert.equal(event.turnId, result.turnId);
      assert.equal(typeof event.at, "number");
      assert.ok((event.seq as number) > lastSeq, "event seq increases");
      lastSeq = event.seq as number;
    }
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("cli: json output is a single envelope and text output stays compatible", async () => {
  const server = await modelServer("done");
  const home = tempDir();
  const work = tempDir("nexon-exec-work-");
  try {
    writeConfig(home, server.url);
    const base = ["--workdir", work, "--trust", "--quiet"];
    const jsonRun = await runCli(
      ["exec", "Reply with done.", ...base, "--session", path.join(home, "json-session"), "--output-format", "json"],
      home,
    );
    assert.equal(jsonRun.status, 0, jsonRun.stderr);
    const lines = parseLines(jsonRun.stdout);
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.type, "result");
    assert.equal(lines[0]?.output, "done");
    assert.equal(lines[0]?.ok, true);
    assert.equal(lines[0]?.sessionId, "json-session");

    const textRun = await runCli(
      ["exec", "Reply with done.", ...base, "--session", path.join(home, "text-session")],
      home,
    );
    assert.equal(textRun.status, 0, textRun.stderr);
    assert.equal(textRun.stdout, "done\n");

    // The same flags also work on the plain task path, not only the `exec` subcommand.
    const plainRun = await runCli(
      ["Reply with done.", ...base, "--session", path.join(home, "plain-session"), "--output-format", "json"],
      home,
    );
    assert.equal(plainRun.status, 0, plainRun.stderr);
    const plainLines = parseLines(plainRun.stdout);
    assert.equal(plainLines.length, 1);
    assert.equal(plainLines[0]?.output, "done");
    assert.equal(plainLines[0]?.sessionId, "plain-session");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("cli: --output-schema validates the final JSON answer and reports mismatch with exit 5", async () => {
  const server = await modelServer('{"answer":"ok","count":2}');
  const home = tempDir();
  const work = tempDir("nexon-exec-work-");
  try {
    writeConfig(home, server.url);
    const schemaFile = path.join(home, "schema.json");
    fs.writeFileSync(schemaFile, JSON.stringify({
      type: "object",
      required: ["answer", "count"],
      additionalProperties: false,
      properties: {
        answer: { type: "string" },
        count: { type: "integer", minimum: 0 },
      },
    }), "utf8");
    const base = ["--workdir", work, "--trust", "--quiet", "--output-format", "json"];

    const okRun = await runCli(
      ["exec", "Reply with JSON.", ...base, "--session", path.join(home, "schema-ok"), "--output-schema", schemaFile],
      home,
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    const okResult = parseLines(okRun.stdout).at(-1) as Record<string, unknown>;
    assert.equal(okResult.ok, true);
    assert.equal(okResult.output, '{"answer":"ok","count":2}');
    assert.equal(okResult.error, null);

    const mismatchSchema = JSON.stringify({
      type: "object",
      required: ["answer", "count"],
      properties: {
        answer: { type: "string" },
        count: { type: "string" },
      },
    });
    const badRun = await runCli(
      ["exec", "Reply with JSON.", ...base, "--session", path.join(home, "schema-bad"), "--output-schema", mismatchSchema],
      home,
    );
    assert.equal(badRun.status, 5, badRun.stderr);
    const badResult = parseLines(badRun.stdout).at(-1) as Record<string, unknown>;
    assert.equal(badResult.ok, false);
    assert.equal(badResult.status, "done");
    assert.equal(badResult.exitCode, 5);
    const error = badResult.error as { code: string; message: string; details?: { errors?: Array<{ path: string; keyword: string }> } };
    assert.equal(error.code, "output_schema_mismatch");
    assert.ok(error.details?.errors?.some((entry) => entry.path === "$.count" && entry.keyword === "type"));
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("cli: --output-schema reports invalid JSON output as a schema mismatch", async () => {
  const server = await modelServer("done");
  const home = tempDir();
  const work = tempDir("nexon-exec-work-");
  try {
    writeConfig(home, server.url);
    const run = await runCli(
      [
        "exec", "Reply with done.", "--workdir", work, "--trust", "--quiet",
        "--session", path.join(home, "schema-json"), "--output-format", "json",
        "--output-schema", '{"type":"object"}',
      ],
      home,
    );
    assert.equal(run.status, 5, run.stderr);
    const result = parseLines(run.stdout).at(-1) as Record<string, unknown>;
    assert.equal(result.ok, false);
    const error = result.error as { code: string; details?: { errors?: Array<{ keyword: string }> } };
    assert.equal(error.code, "output_schema_mismatch");
    assert.equal(error.details?.errors?.[0]?.keyword, "invalid_json");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("cli: an invalid --output-schema is a structured usage error before any model call", async () => {
  const server = await modelServer("done");
  const home = tempDir();
  const work = tempDir("nexon-exec-work-");
  try {
    writeConfig(home, server.url);
    const base = ["exec", "Reply.", "--workdir", work, "--trust", "--quiet", "--output-format", "json"];
    for (const schema of ["{not json", '{"type":"bogus"}', path.join(home, "missing-schema.json")]) {
      const run = await runCli([...base, "--session", path.join(home, `bad-${Math.random().toString(16).slice(2)}`), "--output-schema", schema], home);
      assert.equal(run.status, 2, `${schema}: ${run.stderr}`);
      const lines = parseLines(run.stdout);
      assert.equal(lines.length, 1, "a single structured error envelope is printed");
      const result = lines[0] as Record<string, unknown>;
      assert.equal(result.type, "result");
      assert.equal(result.schemaVersion, 1);
      assert.equal(result.ok, false);
      assert.equal(result.exitCode, 2);
      assert.equal(result.status, "error");
      const error = result.error as { code: string };
      assert.equal(error.code, "output_schema_invalid");
    }
    assert.equal(server.requests, 0, "invalid schema must fail before the model is called");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("cli: --output-last-message atomically replaces the file and write failure exits 6", async () => {
  const server = await modelServer("final answer");
  const home = tempDir();
  const work = tempDir("nexon-exec-work-");
  try {
    writeConfig(home, server.url);
    const target = path.join(home, "last-message.txt");
    fs.writeFileSync(target, "old content", "utf8");
    const run = await runCli(
      [
        "exec", "Reply.", "--workdir", work, "--trust", "--quiet",
        "--session", path.join(home, "last-ok"), "--output-format", "json",
        "--output-last-message", target,
      ],
      home,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readFileSync(target, "utf8"), "final answer");
    const leftovers = fs.readdirSync(home).filter((name) => name.includes(".tmp"));
    assert.deepEqual(leftovers, [], "atomic write leaves no temp files behind");

    const directoryTarget = path.join(home, "a-directory");
    fs.mkdirSync(directoryTarget);
    const failed = await runCli(
      [
        "exec", "Reply.", "--workdir", work, "--trust", "--quiet",
        "--session", path.join(home, "last-fail"), "--output-format", "json",
        "--output-last-message", directoryTarget,
      ],
      home,
    );
    assert.equal(failed.status, 6, failed.stderr);
    const result = parseLines(failed.stdout).at(-1) as Record<string, unknown>;
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 6);
    assert.equal((result.error as { code: string }).code, "output_write_failed");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("cli: run failure and folder refusal use stable exit codes and envelopes", async () => {
  const server = await failingServer();
  const home = tempDir();
  const work = tempDir("nexon-exec-work-");
  try {
    writeConfig(home, server.url);
    const failed = await runCli(
      ["exec", "Reply.", "--workdir", work, "--trust", "--quiet", "--session", path.join(home, "run-fail"), "--output-format", "json"],
      home,
    );
    assert.equal(failed.status, 1, failed.stderr);
    const failedResult = parseLines(failed.stdout).at(-1) as Record<string, unknown>;
    assert.equal(failedResult.ok, false);
    assert.equal(failedResult.status, "error");
    assert.equal(failedResult.exitCode, 1);
    assert.equal((failedResult.error as { code: string }).code, "run_failed");
    assert.match(String(failedResult.output), /model call failed/);

    const untrustedWork = tempDir("nexon-exec-untrusted-");
    try {
      const refused = await runCli(
        ["exec", "Reply.", "--workdir", untrustedWork, "--quiet", "--session", path.join(home, "refused"), "--output-format", "json"],
        home,
      );
      assert.equal(refused.status, 3, refused.stderr);
      const refusedResult = parseLines(refused.stdout).at(-1) as Record<string, unknown>;
      assert.equal(refusedResult.ok, false);
      assert.equal(refusedResult.exitCode, 3);
      assert.equal((refusedResult.error as { code: string }).code, "folder_refused");
    } finally {
      cleanup(untrustedWork);
    }
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("cli: exec without a task returns a structured usage error", async () => {
  const home = tempDir();
  try {
    const run = await runCli(["exec", "--output-format", "json"], home);
    assert.equal(run.status, 2, run.stderr);
    const result = parseLines(run.stdout).at(-1) as Record<string, unknown>;
    assert.equal(result.type, "result");
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 2);
    assert.equal((result.error as { code: string }).code, "usage_error");
  } finally {
    cleanup(home);
  }
});
