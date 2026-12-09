import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { saveProvider } from "../src/providers/store.js";
import { saveSettings } from "../src/session.js";

/**
 * A delegated task run may be pointed at a cheaper worker model and another provider profile
 * through the saved settings, with the environment winning over the file. The main session and
 * the model a person picks themselves (`--model`) are unaffected.
 */

const repoRoot = path.resolve(import.meta.dirname, "..");

function tempDir(prefix = "nexon-worker-"): string {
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
  /** The `model` field of every Chat Completions request, in order. */
  models: string[];
  close: () => Promise<void>;
}

/** A model endpoint that records the requested model and answers with one final text reply. */
async function modelServer(): Promise<ModelServer> {
  const models: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { /* answered below */ }
      if (typeof parsed.model === "string") models.push(parsed.model);
      if (parsed.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "done" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    models,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A model endpoint that refuses every request, so a task run ends in failure without waiting. */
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

function writeConfig(home: string, values: Record<string, unknown>): string {
  const file = path.join(home, "config.json");
  fs.writeFileSync(file, JSON.stringify(values), "utf8");
  return file;
}

function writeTask(home: string): string {
  const file = path.join(home, "SUBTASK.md");
  fs.writeFileSync(file, "Reply with done.", "utf8");
  return file;
}

test("a --task-file run uses worker_model from settings, and inherits the model without it", async () => {
  const server = await modelServer();
  const home = tempDir();
  const work = tempDir("nexon-worker-work-");
  try {
    const task = writeTask(home);
    const config = writeConfig(home, { apiBase: `${server.url}/v1`, apiKeyEnv: "NEXON_TEST_KEY", model: "base-model" });
    const base = ["--task-file", task, "--workdir", work, "--config", config, "--trust", "--quiet"];

    const inherited = await runCli([...base, "--session", path.join(home, "session-inherit")], home);
    assert.equal(inherited.status, 0, inherited.stderr);
    assert.equal(server.models.at(-1), "base-model");

    saveSettings({ worker_model: "worker-model" }, home);
    const delegated = await runCli([...base, "--session", path.join(home, "session-worker")], home);
    assert.equal(delegated.status, 0, delegated.stderr);
    assert.equal(server.models.at(-1), "worker-model");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("the environment overrides the saved worker model, and an explicit --model wins over both", async () => {
  const server = await modelServer();
  const home = tempDir();
  const work = tempDir("nexon-worker-work-");
  try {
    const task = writeTask(home);
    const config = writeConfig(home, { apiBase: `${server.url}/v1`, apiKeyEnv: "NEXON_TEST_KEY", model: "base-model" });
    saveSettings({ worker_model: "settings-model" }, home);
    const base = ["--task-file", task, "--workdir", work, "--config", config, "--trust", "--quiet"];

    const fromEnv = await runCli(
      [...base, "--session", path.join(home, "session-env")],
      home,
      { NEXON_WORKER_MODEL: "env-model" },
    );
    assert.equal(fromEnv.status, 0, fromEnv.stderr);
    assert.equal(server.models.at(-1), "env-model");

    const explicit = await runCli(
      [...base, "--session", path.join(home, "session-cli"), "--model", "cli-model"],
      home,
      { NEXON_WORKER_MODEL: "env-model" },
    );
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(server.models.at(-1), "cli-model");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("an unknown worker provider is a usage error, not a stack trace", async () => {
  const home = tempDir();
  const work = tempDir("nexon-worker-work-");
  try {
    const task = writeTask(home);
    saveSettings({ worker_provider: "no-such-profile" }, home);
    const run = await runCli(
      ["--task-file", task, "--workdir", work, "--trust", "--quiet", "--session", path.join(home, "session-unknown")],
      home,
    );
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /Unknown provider: no-such-profile/);
    assert.ok(!run.stderr.includes("    at "), `a stack trace was printed: ${run.stderr}`);
  } finally {
    cleanup(home);
    cleanup(work);
  }
});

test("a one-off task run that did not finish exits non-zero and says so in its report", async () => {
  const server = await failingServer();
  const home = tempDir();
  const work = tempDir("nexon-worker-work-");
  try {
    const task = writeTask(home);
    const config = writeConfig(home, { apiBase: `${server.url}/v1`, apiKeyEnv: "NEXON_TEST_KEY", model: "base-model" });
    const run = await runCli(
      ["--task-file", task, "--workdir", work, "--config", config, "--trust", "--quiet", "--session", path.join(home, "session-fail")],
      home,
    );
    assert.equal(run.status, 1, `a failed run must not exit 0\n${run.stderr}`);
    assert.match(run.stdout, /model call failed/);
    const report = fs.readFileSync(path.join(home, "session-fail", "log", "result.md"), "utf8");
    assert.match(report, /^- status: failed$/m);
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("worker_provider selects the saved provider profile for a task run", async () => {
  const server = await modelServer();
  const home = tempDir();
  const work = tempDir("nexon-worker-work-");
  try {
    // A second profile is the default one; the worker profile must be the one selected.
    saveProvider(home, {
      id: "default-profile",
      name: "Default",
      protocol: "openai-chat",
      apiBase: `${server.url}/v1`,
      models: [{ id: "default-model" }],
    });
    const profile = saveProvider(home, {
      id: "worker-profile",
      name: "Worker",
      protocol: "openai-chat",
      apiBase: `${server.url}/v1`,
      keyRef: "env:NEXON_TEST_KEY",
      confirmKeyRedirect: true,
      models: [{ id: "profile-model" }],
    });
    saveSettings({ worker_provider: profile.id }, home);
    const task = writeTask(home);
    // No config model: the profile's own model is what the request must carry.
    const config = writeConfig(home, { apiBase: `${server.url}/v1`, apiKeyEnv: "NEXON_TEST_KEY" });

    const run = await runCli(
      ["--task-file", task, "--workdir", work, "--config", config, "--trust", "--quiet", "--session", path.join(home, "session-provider")],
      home,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(server.models.at(-1), "profile-model");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});
