import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { SessionStore } from "../src/session.js";
import type { ModelReply } from "../src/types.js";

/**
 * What a run leaves for whoever asked for it: one fixed report with what it was, what it changed
 * and what it said. The changes are the built-in write/edit calls the agent really ran, so the
 * report does not depend on a journal shape.
 */

function reply(text: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content: text, toolCalls, usage: { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 } };
}

const repoRoot = path.resolve(import.meta.dirname, "..");

function call(id: string, name: string, args: Record<string, unknown>): ModelReply {
  return reply("", [{ id, name, arguments: args }]);
}

/** Answers each call with the next script entry, the last one repeating. */
class ScriptProvider implements Provider {
  calls = 0;
  constructor(private readonly scripts: ModelReply[]) {}
  async chat(): Promise<ModelReply> {
    const next = this.scripts[Math.min(this.calls, this.scripts.length - 1)];
    this.calls += 1;
    return next;
  }
}

interface Fixture {
  dir: string;
  work: string;
  sessionDir: string;
  home: string;
}

function fixture(): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-report-"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  return { dir, work, sessionDir: path.join(dir, "report-session"), home: path.join(dir, "home") };
}

function newAgent(f: Fixture, provider: Provider, extra: Partial<ConstructorParameters<typeof Agent>[0]> = {}): Agent {
  return new Agent({
    sessionDir: f.sessionDir,
    task: "do the thing",
    provider,
    home: f.home,
    configOverride: { workdir: f.work, stallThreshold: 0, model: "report-model" },
    ...extra,
  });
}

test("a finished run lists the built-in write/edit it did, newest first and once each", async () => {
  const f = fixture();
  try {
    const provider = new ScriptProvider([
      call("c1", "write", { path: "c.txt", content: "c" }),
      call("c2", "write", { path: "a.txt", content: "a" }),
      call("c3", "write", { path: "b.txt", content: "b1" }),
      call("c4", "edit", { path: "b.txt", edits: [{ oldText: "b1", newText: "b2" }] }),
      call("c5", "write", { path: "a.txt", content: "a2" }),
      // A refused write changed nothing, and a path outside the folder is refused.
      call("c6", "write", { path: "../escape.txt", content: "no" }),
      call("c7", "read", { path: "d.txt" }),
      // An MCP tool called `write` is not the built-in one the harness tracks.
      call("c8", "mcp__srv__write", { path: "e.txt", content: "mcp" }),
      reply("all done"),
    ]);
    const agent = newAgent(f, provider, {
      extraTools: [{
        type: "function",
        function: { name: "mcp__srv__write", description: "test", parameters: { type: "object", properties: {} } },
      }],
      callTool: async () => ({ ok: true, text: "mcp wrote" }),
    });
    const result = await agent.run();
    assert.equal(result.status, "done");

    const report = fs.readFileSync(path.join(f.sessionDir, "log", "result.md"), "utf8");
    assert.ok(report.startsWith("# Sub-agent report"), "the report has its fixed heading");
    assert.match(report, /^- session: report-session$/m);
    assert.match(report, /^- status: done$/m);
    assert.match(report, /^- started: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/m, "the report says when the run began");
    assert.match(report, /^- model: report-model$/m);
    assert.match(report, new RegExp(`^- workdir: ${f.work.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));

    const changed = report.slice(report.indexOf("## Changed files"), report.indexOf("## Final reply"));
    assert.match(changed, /`a\.txt`/);
    assert.match(changed, /`b\.txt`/);
    assert.match(changed, /`c\.txt`/);
    assert.ok(changed.indexOf("a.txt") < changed.indexOf("b.txt"), "the newest change comes first");
    assert.ok(changed.indexOf("b.txt") < changed.indexOf("c.txt"), "then the one before it");
    assert.equal(changed.split("`a.txt`").length - 1, 1, "a path written twice is listed once");
    assert.ok(!changed.includes("escape.txt"), "a refused write is not a change");
    assert.ok(!changed.includes("d.txt"), "a read changed nothing");
    assert.ok(!changed.includes("e.txt"), "an MCP tool named write is not tracked");
    assert.doesNotMatch(changed, /none recorded/);

    assert.ok(report.endsWith("## Final reply\nall done\n"), "the final reply is carried whole");
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("the running report replaces a stale result.md, and the final report replaces that", async () => {
  const f = fixture();
  try {
    const snapshots: string[] = [];
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        snapshots.push(fs.readFileSync(path.join(f.sessionDir, "log", "result.md"), "utf8"));
        return reply("finished");
      },
    };
    const agent = newAgent(f, provider);
    fs.writeFileSync(path.join(f.sessionDir, "log", "result.md"), "STALE REPOSITORY FILE\n", "utf8");
    const result = await agent.run();
    assert.equal(result.status, "done");

    assert.equal(snapshots.length, 1);
    assert.doesNotMatch(snapshots[0], /STALE REPOSITORY FILE/, "an earlier result is not read as this run's");
    assert.match(snapshots[0], /^- status: running$/m);

    const report = fs.readFileSync(path.join(f.sessionDir, "log", "result.md"), "utf8");
    assert.match(report, /^- status: done$/m);
    assert.ok(report.endsWith("## Final reply\nfinished\n"));
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("an error exit and an interrupted exit each leave a report of their own", async () => {
  for (const kind of ["error", "interrupted"] as const) {
    const f = fixture();
    try {
      let agent: Agent;
      const provider: Provider = {
        async chat(): Promise<ModelReply> {
          if (kind === "error") throw new Error("boom");
          agent.interrupt();
          return reply("half an answer");
        },
      };
      agent = newAgent(f, provider);
      const result = await agent.run();
      assert.equal(result.status, kind === "error" ? "error" : "interrupted");

      const report = fs.readFileSync(path.join(f.sessionDir, "log", "result.md"), "utf8");
      assert.match(report, new RegExp(`^- status: ${kind === "error" ? "failed" : "interrupted"}$`, "m"));
      assert.match(report, /none recorded \(only built-in write\/edit are tracked; what bash changed is not\)/,
        "a run that changed nothing says so, and says what is outside the list");
      if (kind === "error") assert.match(report, /model call failed: boom/);
      // A stop is reported even when the model's answer had not been taken into the transcript.
      else assert.match(report, /## Final reply\n\(none\)\n$/);
    } finally {
      fs.rmSync(f.dir, { recursive: true, force: true });
    }
  }
});

test("a cut final reply points at log/outputs/final-reply.txt, which holds the whole reply", async () => {
  const f = fixture();
  try {
    const whole = `HEAD-MARK ${"x".repeat(20_000)} TAIL-MARK`;
    const agent = newAgent(f, new ScriptProvider([reply(whole)]));
    const result = await agent.run();
    assert.equal(result.status, "done");

    const report = fs.readFileSync(path.join(f.sessionDir, "log", "result.md"), "utf8");
    assert.match(report, /HEAD-MARK/, "the start of the reply is kept");
    assert.match(report, /TAIL-MARK/, "so is its end");
    assert.match(report, /tokens omitted; the whole reply is in log\/outputs\/final-reply\.txt/);
    assert.doesNotMatch(report, /journal\.jsonl/, "the pointer is not the journal");
    assert.ok(report.length < whole.length, "the report is smaller than the reply it describes");

    const full = fs.readFileSync(path.join(f.sessionDir, "log", "outputs", "final-reply.txt"), "utf8");
    assert.equal(full, whole, "the file holds the whole reply");
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a run whose first report cannot be written fails without ending the process", async () => {
  const f = fixture();
  const previousCode = process.exitCode;
  const errors: string[] = [];
  const original = console.error;
  try {
    // A directory at the report path makes the write fail the same way on every platform.
    fs.mkdirSync(path.join(f.sessionDir, "log", "result.md"), { recursive: true });
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    let calls = 0;
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        calls += 1;
        return reply("the model should not have been called");
      },
    };
    const agent = newAgent(f, provider);
    const result = await agent.run();

    assert.notEqual(result.status, "done", "a run that cannot state itself is not a done run");
    assert.equal(result.status, "error");
    assert.match(result.reply, /result\.md/, "the error names the report path");
    assert.match(result.reply, /could not be written/, "and says what went wrong");
    assert.equal(calls, 0, "the model was not asked to work");
    assert.equal(process.exitCode, previousCode, "the library leaves the process's exit status to its caller");
    assert.ok(agent.reportFailure, "the caller can read why the report failed");
    assert.match(agent.reportFailure!, /result\.md/, "the reason names the report");
    assert.equal(errors.length, 0, "the library does not write the process's stderr");
  } finally {
    console.error = original;
    process.exitCode = previousCode;
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a terminal report that cannot be written is reported to the caller, not the process", async () => {
  const f = fixture();
  const previousCode = process.exitCode;
  const errors: string[] = [];
  const original = console.error;
  try {
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        // The running report was written; make the terminal one unwritable. A command line cannot
        // be made to fail only on the terminal report, so this path stays an in-process assertion.
        const file = path.join(f.sessionDir, "log", "result.md");
        fs.rmSync(file, { force: true });
        fs.mkdirSync(file, { recursive: true });
        return reply("finished");
      },
    };
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    const agent = newAgent(f, provider);
    const result = await agent.run();

    assert.equal(result.status, "done", "the run itself finished");
    assert.equal(process.exitCode, previousCode, "a missing report does not end an embedded process");
    assert.ok(agent.reportFailure, "the caller can read why the report failed");
    assert.match(agent.reportFailure!, /result\.md/, "the reason names the report");
    assert.equal(errors.length, 0, "the library does not write the process's stderr");
  } finally {
    console.error = original;
    process.exitCode = previousCode;
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("the command line exits non-zero and names a report it could not write", async () => {
  const f = fixture();
  try {
    fs.mkdirSync(f.home, { recursive: true });
    fs.mkdirSync(path.join(f.sessionDir, "log", "result.md"), { recursive: true });
    const task = path.join(f.dir, "TASK.md");
    fs.writeFileSync(task, "do the thing\n", "utf8");
    const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const proc = spawn(process.execPath, [
        "--import", "tsx", "src/cli.ts", "--task-file", task, "--workdir", f.work,
        "--trust", "--quiet", "--session", f.sessionDir,
      ], {
        cwd: repoRoot,
        env: { ...process.env, NEXON_HOME: f.home, NEXON_WORKER_MODEL: "", NEXON_WORKER_PROVIDER: "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      proc.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      proc.on("close", (status) => resolve({ status, stdout, stderr }));
    });

    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /result\.md/, "stderr names the report");
    assert.match(run.stderr, /could not be written/, "and the reason");
    assert.match(run.stdout, /could not be written/, "the run's own answer says the report failed");
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a cut final reply points at final-reply.txt only when that file was really written", async () => {
  const f = fixture();
  try {
    // A directory at the file's path makes the write fail the same way on every platform.
    fs.mkdirSync(path.join(f.sessionDir, "log", "outputs", "final-reply.txt"), { recursive: true });
    const whole = `HEAD ${"x".repeat(20_000)} TAIL`;
    const result = await newAgent(f, new ScriptProvider([reply(whole)])).run();
    assert.equal(result.status, "done");

    const report = fs.readFileSync(path.join(f.sessionDir, "log", "result.md"), "utf8");
    assert.match(report, /not saved \(the folder could not take it\)/);
    assert.doesNotMatch(report, /log\/outputs\/final-reply\.txt/, "a file that was not written is not named");
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("the report header stays one line even when a field carries a break", async () => {
  const f = fixture();
  try {
    const agent = new Agent({
      sessionDir: f.sessionDir,
      task: "do the thing",
      provider: new ScriptProvider([reply("ok")]),
      home: f.home,
      configOverride: { workdir: f.work, stallThreshold: 0, model: "line1\nline2\u0007" },
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    const report = fs.readFileSync(path.join(f.sessionDir, "log", "result.md"), "utf8");
    assert.match(report, /^- model: line1 line2$/m);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("the service leaves one stderr line when a session's report cannot be written", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-controller-report-"));
  const store = new SessionStore(path.join(dir, "home"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const errors: string[] = [];
  const original = console.error;
  let controller: SessionController | null = null;
  try {
    const record = store.create(work);
    fs.mkdirSync(path.join(store.dir(record.id), "log", "result.md"), { recursive: true });
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    controller = new SessionController({
      id: record.id, cwd: record.cwd, store, provider: new ScriptProvider([reply("done")]),
    });
    const idle = new Promise<void>((resolve) => {
      const off = controller!.subscribe((ev) => { if (ev.type === "idle") { off(); resolve(); } });
    });
    assert.equal(controller.send("say done").result, "sent");
    await idle;

    assert.ok(errors.some((line) => /result\.md/.test(line) && /could not be written/.test(line)),
      "the service can tell that the session's record is missing");
    assert.ok(errors.every((line) => !line.includes("\n")), "one line, not a stack or multi-line reason");
  } finally {
    console.error = original;
    controller?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
