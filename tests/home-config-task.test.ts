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
 * The one-off task path follows the person's own `<home>/config.json` for the settings a run is
 * made of: the turn cap, the recursion depth, the command timeout and the model. An explicit
 * `--config` replaces that file, and a model chosen by `--model`, `worker_model` or a named
 * sub-agent still wins over the model it names.
 */

const repoRoot = path.resolve(import.meta.dirname, "..");

function tempDir(prefix = "nexon-home-config-"): string {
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

type Step = "done" | "read" | { bash: string };

interface Body {
  model?: string;
  messages?: Array<{ role?: string; content?: unknown }>;
  stream?: boolean;
}

interface ModelServer {
  url: string;
  bodies: Body[];
  /** The Authorization header of every request, in order. */
  auths: Array<string | undefined>;
  close: () => Promise<void>;
}

function toolCall(name: string, args: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }],
  })}\n\n`;
}

/** A model endpoint that answers from a script, recording every request body and its credential. */
async function scriptedServer(steps: Step[]): Promise<ModelServer> {
  const bodies: Body[] = [];
  const auths: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      let parsed: Body = {};
      try { parsed = JSON.parse(raw) as Body; } catch { /* answered below */ }
      const step = steps[Math.min(bodies.length, steps.length - 1)] ?? "done";
      bodies.push(parsed);
      auths.push(req.headers.authorization);
      // `--json-provider` asks for one non-streaming body (it carries no `stream` field); answer it
      // in the JSON shape it parses.
      if (parsed.stream !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (step === "done") {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "done" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      } else {
        res.write(step === "read"
          ? toolCall("read", { path: "missing.txt" })
          : toolCall("bash", { command: step.bash, description: "probe" }));
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    bodies,
    auths,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function homeConfig(home: string, url: string, values: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(home, "config.json"),
    JSON.stringify({ apiBase: `${url}/v1`, apiKeyEnv: "NEXON_TEST_KEY", ...values }),
    "utf8",
  );
}

function writeTask(home: string): string {
  const file = path.join(home, "SUBTASK.md");
  fs.writeFileSync(file, "Reply with done.", "utf8");
  return file;
}

function toolResults(body: Body | undefined): string {
  return (body?.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => String(message.content ?? ""))
    .join("\n");
}

test("a task run follows the home config's turn cap and command timeout", async () => {
  const server = await scriptedServer([{ bash: "sleep 8" }, "read", "read"]);
  const home = tempDir();
  const work = tempDir();
  try {
    const task = writeTask(home);
    homeConfig(home, server.url, { maxTurns: 3, bashTimeoutS: 7 });

    const run = await runCli(
      ["--task-file", task, "--workdir", work, "--trust", "--quiet", "--session", path.join(home, "s1")],
      home,
    );
    assert.equal(run.status, 1, "a run stopped by the turn cap does not report success");
    assert.equal(server.bodies.length, 3, "the home config's maxTurns=3 is what stopped it");
    assert.match(toolResults(server.bodies[1]), /command timed out after 7s/, "the home config's bashTimeoutS=7 applies");
    const report = fs.readFileSync(path.join(home, "s1", "log", "result.md"), "utf8");
    assert.match(report, /^- status: failed$/m);
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("the home config's recursion depth refuses a delegated sub-agent", async () => {
  const server = await scriptedServer([{ bash: "echo should-not-run" }, "done"]);
  const home = tempDir();
  const work = tempDir();
  try {
    const task = writeTask(home);
    homeConfig(home, server.url, { model: "home-model", recursionMaxDepth: 0 });

    const run = await runCli(
      ["--task-file", task, "--workdir", work, "--trust", "--quiet", "--session", path.join(home, "s1")],
      home,
    );
    assert.equal(run.status, 0, run.stderr);
    const results = toolResults(server.bodies[1]);
    assert.match(results, /recursionMaxDepth=0/, "depth 0 refuses the spawn");
    assert.doesNotMatch(results, /should-not-run/, "the command did not run");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("an explicit --config replaces the home config instead of layering on it", async () => {
  const server = await scriptedServer(["read"]);
  const home = tempDir();
  const work = tempDir();
  try {
    const task = writeTask(home);
    homeConfig(home, server.url, { model: "home-model", maxTurns: 3, bashTimeoutS: 7, recursionMaxDepth: 0 });
    const file = path.join(home, "chosen-config.json");
    fs.writeFileSync(file, JSON.stringify({
      apiBase: `${server.url}/v1`, apiKeyEnv: "NEXON_TEST_KEY", model: "file-model", maxTurns: 5,
    }), "utf8");

    const run = await runCli(
      ["--task-file", task, "--workdir", work, "--config", file, "--trust", "--quiet", "--session", path.join(home, "s1")],
      home,
    );
    assert.equal(run.status, 1, "the chosen file's maxTurns=5 stops it, not the home config's 3");
    assert.equal(server.bodies.length, 5);
    assert.equal(server.bodies[0]?.model, "file-model", "the home config's model is not applied");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("--model, worker_model and a named sub-agent's model still beat the home config's model", async () => {
  const server = await scriptedServer(["done"]);
  const home = tempDir();
  const work = tempDir();
  try {
    const task = writeTask(home);
    homeConfig(home, server.url, { model: "home-model", maxTurns: 3 });
    saveSettings({ worker_model: "worker-model" }, home);
    const base = ["--task-file", task, "--workdir", work, "--trust", "--quiet"];

    const worker = await runCli([...base, "--session", path.join(home, "s1")], home);
    assert.equal(worker.status, 0, worker.stderr);
    assert.equal(server.bodies.at(-1)?.model, "worker-model");

    const explicit = await runCli([...base, "--session", path.join(home, "s2"), "--model", "cli-model"], home);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(server.bodies.at(-1)?.model, "cli-model");

    saveSettings({ subagents: [{ name: "named-agent", description: "Own model", model: "profile-model" }] }, home);
    const named = await runCli([...base, "--session", path.join(home, "s3"), "--subagent", "named-agent"], home);
    assert.equal(named.status, 0, named.stderr);
    assert.equal(server.bodies.at(-1)?.model, "profile-model");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("the home config's model is not an explicit request, so a profile's default model wins", async () => {
  const server = await scriptedServer(["done"]);
  const home = tempDir();
  const work = tempDir();
  try {
    const task = writeTask(home);
    homeConfig(home, server.url, { model: "floor/model" });
    saveProvider(home, {
      id: "profile-one", name: "Profile One", protocol: "openai-chat",
      apiBase: `${server.url}/v1`, keyRef: "env:NEXON_TEST_KEY", confirmKeyRedirect: true,
      defaultModel: "profile/default", models: [{ id: "profile/default" }],
    });
    const base = ["--task-file", task, "--workdir", work, "--trust", "--quiet"];

    const inherited = await runCli([...base, "--session", path.join(home, "s1")], home);
    assert.equal(inherited.status, 0, inherited.stderr);
    assert.equal(server.bodies.at(-1)?.model, "profile/default", "the profile's own default is what a new session starts with");

    const explicit = await runCli([...base, "--session", path.join(home, "s2"), "--model", "cli/model"], home);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(server.bodies.at(-1)?.model, "cli/model", "an explicit --model still wins");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("a provider profile's endpoint and env key win over the home config's", async () => {
  const profile = await scriptedServer(["done"]);
  const homeServer = await scriptedServer(["done"]);
  const home = tempDir();
  const work = tempDir();
  try {
    const task = writeTask(home);
    // The home config names another endpoint and another env variable; neither may receive this run.
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
      apiBase: `${homeServer.url}/v1`, apiKeyEnv: "HOME_KEY", model: "home/model",
    }), "utf8");
    saveProvider(home, {
      id: "profile-endpoint", name: "Profile Endpoint", protocol: "openai-chat",
      apiBase: `${profile.url}/v1`, keyRef: "env:PROFILE_KEY", confirmKeyRedirect: true,
      defaultModel: "profile/default", models: [{ id: "profile/default" }],
    });

    const run = await runCli(
      ["--task-file", task, "--workdir", work, "--trust", "--quiet", "--session", path.join(home, "s1")],
      home,
      { PROFILE_KEY: "profile-secret", HOME_KEY: "home-secret" },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(homeServer.bodies.length, 0, "the home config's endpoint is not reached");
    assert.equal(profile.bodies.length, 1, "the profile's endpoint is the one reached");
    assert.equal(profile.bodies[0]?.model, "profile/default");
    assert.equal(profile.auths[0], "Bearer profile-secret", "the profile's own key travels, not the home variable");
  } finally {
    cleanup(home);
    cleanup(work);
    await profile.close();
    await homeServer.close();
  }
});

test("with no profile, the home model travels with the home endpoint and key", async () => {
  const server = await scriptedServer(["done"]);
  const home = tempDir();
  const work = tempDir();
  try {
    const task = writeTask(home);
    homeConfig(home, server.url, { model: "home/model" });
    const base = ["--task-file", task, "--workdir", work, "--trust", "--quiet"];

    const run = await runCli([...base, "--session", path.join(home, "s1")], home);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(server.bodies.length, 1, "the home endpoint is the one reached");
    assert.equal(server.bodies[0]?.model, "home/model", "the model beside the endpoint and key is used");
    assert.equal(server.auths[0], "Bearer test-key", "the home key variable is the one read");

    const explicit = await runCli([...base, "--session", path.join(home, "s2"), "--model", "cli/model"], home);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(server.bodies.at(-1)?.model, "cli/model", "--model still wins over the home fallback");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("--json-provider also sends the home model to the home endpoint", async () => {
  const server = await scriptedServer(["done"]);
  const home = tempDir();
  const work = tempDir();
  try {
    const task = writeTask(home);
    homeConfig(home, server.url, { model: "home/model" });
    const run = await runCli(
      ["--task-file", task, "--workdir", work, "--trust", "--quiet", "--json-provider", "--session", path.join(home, "s1")],
      home,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(server.bodies[0]?.model, "home/model");
    assert.equal(server.bodies[0]?.stream, undefined, "the non-streaming transport was used");
    assert.equal(server.auths[0], "Bearer test-key");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("a profile with no usable model falls back to the home model", async () => {
  const server = await scriptedServer(["done"]);
  const home = tempDir();
  const work = tempDir();
  try {
    const task = writeTask(home);
    homeConfig(home, server.url, { model: "home/model" });
    saveProvider(home, {
      id: "no-model-profile", name: "No Model", protocol: "openai-chat",
      apiBase: `${server.url}/v1`, keyRef: "env:NEXON_TEST_KEY", confirmKeyRedirect: true,
      models: [],
    });

    const run = await runCli(
      ["--task-file", task, "--workdir", work, "--trust", "--quiet", "--session", path.join(home, "s1")],
      home,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(server.bodies.length, 1, "the profile's endpoint is reached");
    assert.equal(server.bodies[0]?.model, "home/model", "a profile with nothing to send uses the home fallback");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});
