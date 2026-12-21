import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { saveProvider } from "../src/providers/store.js";
import { saveSettings } from "../src/session.js";

/**
 * A task run started with `--subagent NAME` takes that sub-agent's provider, model, effort,
 * instructions and tool list; an unnamed run keeps the worker defaults and every tool. An
 * unknown name is a usage error before anything starts.
 */

const repoRoot = path.resolve(import.meta.dirname, "..");

function tempDir(prefix = "nexon-subagent-cli-"): string {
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

interface Body {
  model?: string;
  messages?: Array<{ role?: string; content?: unknown }>;
  tools?: Array<{ function?: { name?: string; description?: string } }>;
  reasoning_effort?: string;
}

interface ModelServer {
  url: string;
  bodies: Body[];
  close: () => Promise<void>;
}

/** A model endpoint that records every request body and answers with one final text reply. */
async function modelServer(): Promise<ModelServer> {
  const bodies: Body[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      let parsed: Body = {};
      try { parsed = JSON.parse(body) as Body; } catch { /* answered below */ }
      bodies.push(parsed);
      if ((parsed as { stream?: boolean }).stream === true) {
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
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeConfig(home: string, url: string, model: string): string {
  const file = path.join(home, "config.json");
  fs.writeFileSync(file, JSON.stringify({ apiBase: `${url}/v1`, apiKeyEnv: "NEXON_TEST_KEY", model }), "utf8");
  return file;
}

function writeTask(home: string): string {
  const file = path.join(home, "SUBTASK.md");
  fs.writeFileSync(file, "Reply with done.", "utf8");
  return file;
}

/** What the agent tool says about the sub-agents this run may name. */
function agentDescription(body: Body): string {
  const agent = (body.tools ?? []).find((tool) => tool.function?.name === "agent");
  return agent?.function?.description ?? "";
}

function systemText(body: Body): string {
  const first = body.messages?.[0];
  return first?.role === "system" ? String(first.content ?? "") : "";
}

function toolNames(body: Body): string[] {
  return (body.tools ?? []).map((tool) => tool.function?.name ?? "").filter(Boolean);
}

test("a named sub-agent runs on its own provider, model, effort and instructions", async () => {
  const base = await modelServer();
  const worker = await modelServer();
  const home = tempDir();
  const work = tempDir("nexon-subagent-work-");
  try {
    const task = writeTask(home);
    const config = writeConfig(home, base.url, "base-model");
    saveProvider(home, {
      id: "p-default", name: "Default", protocol: "openai-chat",
      apiBase: `${base.url}/v1`, models: [{ id: "base-model" }],
    });
    const workerProfile = saveProvider(home, {
      id: "p-worker", name: "Worker", protocol: "openai-chat",
      apiBase: `${worker.url}/v1`, keyRef: "env:NEXON_TEST_KEY", confirmKeyRedirect: true,
      models: [{ id: "profile-model" }, { id: "override-model" }],
    });
    saveSettings({
      worker_model: "worker-model",
      subagents: [{
        name: "cheap-search",
        description: "Cheap read-only search",
        model: "profile-model",
        provider: workerProfile.id,
        effort: "high",
        instructions: "PROFILE-INSTRUCTIONS-VERBATIM",
      }],
    }, home);

    const baseArgs = ["--task-file", task, "--workdir", work, "--config", config, "--trust", "--quiet"];
    const named = await runCli([...baseArgs, "--session", path.join(home, "s1"), "--subagent", "cheap-search"], home);
    assert.equal(named.status, 0, named.stderr);
    assert.equal(base.bodies.length, 0, "the sub-agent's provider is the one reached, not the default");
    assert.equal(worker.bodies.length, 1);
    const body = worker.bodies[0];
    assert.equal(body.model, "profile-model", "the profile's model wins over worker_model");
    assert.equal(body.reasoning_effort, "high", "the profile's effort reaches the request");
    assert.match(systemText(body), /PROFILE-INSTRUCTIONS-VERBATIM/, "the profile's instructions reach the system prompt");
    assert.match(systemText(body), /sub-agent working on a delegated task/, "the generic sub-agent identity reaches the prompt too");
    assert.ok(!toolNames(body).includes("agent"), "an execution sub-agent drops delegation");
    assert.ok(toolNames(body).includes("bash"), "and keeps the shell");

    // An explicit --model still wins over the profile.
    const explicit = await runCli(
      [...baseArgs, "--session", path.join(home, "s2"), "--subagent", "cheap-search", "--model", "cli-model"],
      home,
    );
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(worker.bodies.at(-1)?.model, "cli-model");

    // An override moves a built-in without changing its description or tools.
    saveSettings({ subagent_overrides: { explore: { model: "override-model", effort: "low" } } }, home);
    const override = await runCli([...baseArgs, "--session", path.join(home, "s3"), "--subagent", "explore"], home);
    assert.equal(override.status, 0, override.stderr);
    const overrideBody = base.bodies.at(-1);
    assert.equal(overrideBody?.model, "override-model");
    assert.equal(overrideBody?.reasoning_effort, "low");
    const exploreTools = toolNames(overrideBody as Body);
    assert.ok(exploreTools.includes("bash"), "exploration still holds the command line");
    assert.ok(!exploreTools.includes("write") && !exploreTools.includes("edit"), "but no write or edit tools");

    // A profile that names no model inherits worker_model.
    saveSettings({ subagents: [{ name: "plain-agent", description: "No model of its own" }] }, home);
    const plain = await runCli([...baseArgs, "--session", path.join(home, "s4"), "--subagent", "plain-agent"], home);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(base.bodies.at(-1)?.model, "worker-model");
  } finally {
    cleanup(home);
    cleanup(work);
    await base.close();
    await worker.close();
  }
});

test("a sub-agent inherits the project's instruction files unless the profile turns it off", async () => {
  const server = await modelServer();
  const home = tempDir();
  const work = tempDir("nexon-subagent-inherit-");
  try {
    fs.writeFileSync(path.join(work, "AGENTS.md"), "# project rules\n", "utf8");
    const task = writeTask(home);
    const config = writeConfig(home, server.url, "base-model");
    saveProvider(home, {
      id: "p-default", name: "Default", protocol: "openai-chat",
      apiBase: `${server.url}/v1`, models: [{ id: "base-model" }],
    });
    saveSettings({
      subagents: [
        { name: "inherits", description: "Inherits project instructions" },
        { name: "opts-out", description: "Does not inherit", inherit_instructions: false },
      ],
    }, home);

    const baseArgs = ["--task-file", task, "--workdir", work, "--config", config, "--trust", "--quiet"];
    const inherits = await runCli([...baseArgs, "--session", path.join(home, "s1"), "--subagent", "inherits"], home);
    assert.equal(inherits.status, 0, inherits.stderr);
    assert.match(systemText(server.bodies.at(-1) as Body), /AGENTS\.md/, "the instruction file is listed in the child's system prompt");

    const optsOut = await runCli([...baseArgs, "--session", path.join(home, "s2"), "--subagent", "opts-out"], home);
    assert.equal(optsOut.status, 0, optsOut.stderr);
    assert.doesNotMatch(systemText(server.bodies.at(-1) as Body), /AGENTS\.md/, "the opt-out keeps the list out");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("an unknown --subagent is a one-line usage error with exit 2", async () => {
  const home = tempDir();
  try {
    const run = await runCli(["--task", "do it", "--quiet", "--subagent", "no-such-agent"], home);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /Unknown sub-agent: no-such-agent/);
    assert.ok(!run.stderr.includes("    at "), `a stack trace was printed: ${run.stderr}`);
    assert.equal(run.stdout, "", "nothing ran");
  } finally {
    cleanup(home);
  }
});

test("an unnamed run keeps every tool and lists only the two built-ins when none are installed", async () => {
  const server = await modelServer();
  const home = tempDir();
  const work = tempDir("nexon-subagent-work-");
  try {
    const task = writeTask(home);
    const config = writeConfig(home, server.url, "base-model");
    saveProvider(home, {
      id: "p-default", name: "Default", protocol: "openai-chat",
      apiBase: `${server.url}/v1`, models: [{ id: "base-model" }],
    });

    const run = await runCli(
      ["--task-file", task, "--workdir", work, "--config", config, "--trust", "--quiet", "--session", path.join(home, "s1")],
      home,
    );
    assert.equal(run.status, 0, run.stderr);
    const body = server.bodies[0];
    assert.equal(body.model, "base-model");
    const offered = toolNames(body);
    for (const name of ["bash", "read", "write", "edit", "grep", "find"]) {
      assert.ok(offered.includes(name), `${name} is offered to an unnamed run`);
    }
    const description = agentDescription(body);
    assert.equal((description.match(/(?:general-purpose|explore) — /g) ?? []).length, 2, "only the two built-ins are listed");
    assert.match(description, /general-purpose — /);
    assert.match(description, /explore — /);
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("worker_effort is the fallback for an unnamed run and a named sub-agent with no effort of its own", async () => {
  const server = await modelServer();
  const home = tempDir();
  const work = tempDir("nexon-subagent-work-");
  try {
    const task = writeTask(home);
    const config = writeConfig(home, server.url, "base-model");
    saveSettings({
      worker_effort: "low",
      subagents: [
        { name: "plain-agent", description: "No effort of its own" },
        { name: "own-effort", description: "Names its own effort", effort: "high" },
      ],
    }, home);
    const base = ["--task-file", task, "--workdir", work, "--config", config, "--trust", "--quiet"];

    const unnamed = await runCli([...base, "--session", path.join(home, "s1")], home);
    assert.equal(unnamed.status, 0, unnamed.stderr);
    assert.equal(server.bodies.at(-1)?.reasoning_effort, "low", "an unnamed run uses worker_effort");

    const plain = await runCli([...base, "--session", path.join(home, "s2"), "--subagent", "plain-agent"], home);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(server.bodies.at(-1)?.reasoning_effort, "low", "an installed sub-agent falls back to worker_effort");

    const own = await runCli([...base, "--session", path.join(home, "s3"), "--subagent", "own-effort"], home);
    assert.equal(own.status, 0, own.stderr);
    assert.equal(server.bodies.at(-1)?.reasoning_effort, "high", "a sub-agent's own effort wins over worker_effort");

    const general = await runCli([...base, "--session", path.join(home, "s4"), "--subagent", "general-purpose"], home);
    assert.equal(general.status, 0, general.stderr);
    assert.equal(server.bodies.at(-1)?.reasoning_effort, "low", "the built-in general sub-agent takes worker_effort");
  } finally {
    cleanup(home);
    cleanup(work);
    await server.close();
  }
});

test("--subagent and --json-provider together are a usage error before anything starts", async () => {
  const home = tempDir();
  try {
    const run = await runCli(["--task", "do it", "--quiet", "--subagent", "explore", "--json-provider"], home);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /--subagent and --json-provider cannot be used together/);
    assert.equal(run.stdout, "", "nothing ran");
    assert.ok(!fs.existsSync(path.join(home, ".nexon-session")), "no session folder was made");
  } finally {
    cleanup(home);
  }
});

interface AuthRequest {
  body: Body;
  authorization: string | undefined;
}

/**
 * A model endpoint that requires an Authorization header (401 without one) and answers from a
 * script. The script can ask for one bash call, which is how the parent starts a child process.
 */
async function authModelServer(steps: Array<"done" | { bash: string }>): Promise<{
  url: string;
  requests: AuthRequest[];
  close: () => Promise<void>;
}> {
  const requests: AuthRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      let parsed: Body = {};
      try { parsed = JSON.parse(raw) as Body; } catch { /* answered below */ }
      const authorization = req.headers.authorization;
      requests.push({ body: parsed, authorization });
      if (!authorization) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "missing key" } }));
        return;
      }
      const step = steps[Math.min(requests.length - 1, steps.length - 1)] ?? "done";
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (step === "done") {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "done" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0, id: "c1", type: "function",
                function: { name: "bash", arguments: JSON.stringify({ command: step.bash, description: "probe" }) },
              }],
            },
          }],
        })}\n\n`);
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
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A path as a single quoted bash word: a generated command must survive spaces and backslashes. */
function shWord(value: string): string {
  return `"${value.replace(/\\/g, "/").replace(/(["$`\\])/g, "\\$1")}"`;
}

test("a sub-agent started from bash gets its provider's env key, while an unrelated secret stays filtered", async () => {
  const home = tempDir();
  const work = tempDir("nexon-subagent-work-");
  const child = await authModelServer(["done"]);
  let scripted: Awaited<ReturnType<typeof authModelServer>> | null = null;
  try {
    saveProvider(home, {
      id: "child-profile", name: "Child", protocol: "openai-chat",
      apiBase: `${child.url}/v1`, keyRef: "env:CHILD_KEY", confirmKeyRedirect: true,
      defaultModel: "child-model", models: [{ id: "child-model" }],
    });
    saveSettings({
      // The parent's only tool call starts a child process; the unattended gate must allow it.
      scheduled_mode: "full",
      subagents: [{ name: "child-agent", description: "Runs on the child provider", provider: "child-profile" }],
    }, home);

    const task = writeTask(home);
    // The child's own files live inside the parent's folder, as the prompt tells the model to do
    // (`--task-file SUBTASK.md --session SUBDIR`): a write outside the folder is refused now.
    const childTask = path.join(work, "CHILD.md");
    fs.writeFileSync(childTask, "Reply with done.", "utf8");
    const childSession = path.join(work, "child-session");

    // The harness sets NEXON_SELF to its own entry in the bash environment; the model is told to
    // start a sub-agent with it, and that is the only spelling the sandbox trusts. A launcher
    // imports the real entry, so the CLI process's `argv[1]` is the launcher.
    const launcher = path.join(home, "nexon-cli.mjs");
    fs.writeFileSync(
      launcher,
      `#!/usr/bin/env node\nawait import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "src", "cli.ts")).href)});\n`,
      "utf8",
    );
    fs.chmodSync(launcher, 0o755);
    const command = [
      '"$NEXON_SELF"', "--task-file", shWord(childTask), "--session", shWord(childSession),
      "--workdir", '"$PWD"', "--subagent", "child-agent", "--trust", "--quiet",
    ].join(" ") + `; printf 'OTHER=%s' "\${MY_OTHER_TOKEN-unset}"`;
    scripted = await authModelServer([{ bash: command }, "done"]);
    saveProvider(home, {
      id: "parent-profile", name: "Parent", protocol: "openai-chat",
      apiBase: `${scripted.url}/v1`, keyRef: "env:PARENT_KEY", confirmKeyRedirect: true,
      pinned: true, defaultModel: "parent-model", models: [{ id: "parent-model" }],
    });

    const tsxLoader = pathToFileURL(path.join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs")).href;
    const run = await new Promise<CliResult>((resolve) => {
      const proc = spawn("bash", ["-c", 'exec "$0" "$@"', launcher,
        "--task-file", task, "--workdir", work, "--trust", "--quiet", "--session", path.join(home, "parent-session"),
      ], {
        cwd: repoRoot,
        env: {
          ...process.env,
          NEXON_HOME: home,
          NODE_OPTIONS: `--import ${tsxLoader}`,
          PARENT_KEY: "parent-secret",
          CHILD_KEY: "child-secret",
          MY_OTHER_TOKEN: "other-secret",
          NEXON_WORKER_MODEL: "",
          NEXON_WORKER_PROVIDER: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      proc.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      proc.on("close", (status) => resolve({ status, stdout, stderr }));
    });

    assert.equal(run.status, 0, run.stderr);
    const toolText = (scripted.requests[1]?.body.messages ?? [])
      .filter((message) => message.role === "tool")
      .map((message) => String(message.content ?? ""))
      .join("\n");
    assert.equal(child.requests.length, 1, `the child reached its provider once\n${toolText}`);
    assert.equal(child.requests[0].authorization, "Bearer child-secret", "the child's env key survived the bash filter");
    assert.equal(child.requests[0].body.model, "child-model", "the named sub-agent's provider and model are the ones used");
    assert.equal(scripted.requests[0]?.authorization, "Bearer parent-secret", "the parent used its own profile key");

    assert.match(toolText, /OTHER=unset/, "an unrelated token-shaped variable is still filtered out");
    assert.match(toolText, /exit code: 0/, "the child run finished");

    const report = fs.readFileSync(path.join(childSession, "log", "result.md"), "utf8");
    assert.match(report, /^- status: done$/m, "the child wrote its own report");
  } finally {
    cleanup(home);
    cleanup(work);
    await scripted?.close();
    await child.close();
  }
});
