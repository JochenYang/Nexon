import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { MAX_ARTIFACT_BYTES, writeArtifactFromFile } from "../src/artifacts.js";
import { filterEnv, runBash } from "../src/bash.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
}

function env(): Record<string, string> {
  return filterEnv(process.env, { inherit: "core" });
}

/** A command that prints a large, deterministic, generated payload. */
function bigCommand(head: string, count: number, tail: string): string {
  return `printf '${head}'; printf '%${count}s' | tr ' ' q; printf '${tail}'`;
}

test("runBash spills output over the threshold, keeping a bounded head/tail preview and the complete file", async () => {
  const dir = tmp("bash-spill");
  try {
    const file = path.join(dir, "log", "outputs", "call.txt");
    const limit = 1_000;
    const whole = `HEAD-${"x".repeat(5_000)}-TAIL`;
    const command = `printf 'HEAD-'; printf '%5000s' | tr ' ' x; printf -- '-TAIL'`;
    const res = await runBash(command, dir, 15, env(), undefined, undefined, {
      spill: { maxOutputChars: limit, file },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.spilled, true);
    assert.equal(res.truncated, true);
    assert.equal(res.totalChars, whole.length);
    assert.ok(res.output.length <= limit, `preview ${res.output.length} should be <= ${limit}`);
    assert.ok(res.output.startsWith("HEAD-"), "the head is kept");
    assert.ok(res.output.endsWith("-TAIL"), "the tail is kept");
    assert.equal(res.fullPath, file);
    assert.equal(res.spillError, undefined);
    assert.equal(res.exceededArtifactLimit, undefined);
    assert.equal(fs.readFileSync(file, "utf8"), whole, "the spill file holds the complete output");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runBash leaves a small output inline and creates no spill file", async () => {
  const dir = tmp("bash-spill-small");
  try {
    const file = path.join(dir, "log", "outputs", "small.txt");
    const res = await runBash("printf 'small output'", dir, 15, env(), undefined, undefined, {
      spill: { maxOutputChars: 1_000, file },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.output, "small output");
    assert.equal(res.truncated, false);
    assert.equal(res.spilled, undefined);
    assert.equal(res.totalChars, undefined);
    assert.equal(res.fullPath, undefined);
    assert.equal(fs.existsSync(file), false, "no spill file for a small output");
    assert.equal(fs.existsSync(path.dirname(file)), false, "the output folder is not created either");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runBash degrades safely when the spill folder cannot be created", async () => {
  const dir = tmp("bash-spill-fail-dir");
  try {
    const blocker = path.join(dir, "blocked");
    fs.writeFileSync(blocker, "not a directory", "utf8");
    const file = path.join(blocker, "out.txt");
    const whole = `A${"b".repeat(4_000)}Z`;
    const res = await runBash(bigCommand("A", 4_000, "Z"), dir, 15, env(), undefined, undefined, {
      spill: { maxOutputChars: 500, file },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.spilled, true);
    assert.equal(res.truncated, true);
    assert.equal(res.totalChars, whole.length);
    assert.ok(res.output.length <= 500);
    assert.ok(res.output.startsWith("A"));
    assert.ok(res.output.endsWith("Z"));
    assert.ok(res.spillError && res.spillError.length > 0, "the write failure is recorded");
    assert.equal(res.fullPath, undefined, "no file path is advertised when nothing was written");
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runBash degrades safely when the spill stream itself fails", async () => {
  const dir = tmp("bash-spill-fail-stream");
  try {
    const target = path.join(dir, "outputs-dir");
    fs.mkdirSync(target, { recursive: true });
    const res = await runBash(bigCommand("A", 4_000, "Z"), dir, 15, env(), undefined, undefined, {
      spill: { maxOutputChars: 500, file: target },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.spilled, true);
    assert.equal(res.totalChars, 4_002);
    assert.ok(res.output.length <= 500);
    assert.ok(res.spillError && res.spillError.length > 0, "the stream error is recorded");
    assert.equal(res.fullPath, undefined);
    assert.ok(fs.statSync(target).isDirectory(), "a directory target is left alone");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runBash stops spilling over the artifact byte limit and reports it", async () => {
  const dir = tmp("bash-spill-limit");
  try {
    const file = path.join(dir, "log", "outputs", "huge.txt");
    const count = MAX_ARTIFACT_BYTES + 1_000;
    const res = await runBash(`node -e "process.stdout.write('x'.repeat(${count}))"`, dir, 30, env(), undefined, undefined, {
      spill: { maxOutputChars: 1_000, file },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.spilled, true);
    assert.equal(res.truncated, true);
    assert.equal(res.exceededArtifactLimit, true);
    assert.equal(res.totalChars, count);
    assert.ok(res.output.length <= 1_000);
    assert.equal(res.fullPath, undefined);
    assert.equal(fs.existsSync(file), false, "an over-limit spill is not left behind as a partial legacy file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeArtifactFromFile copies in chunks, hashes the bytes and enforces the limit", () => {
  const dir = tmp("artifact-from-file");
  try {
    const source = path.join(dir, "source.txt");
    const content = `alpha\n${"y".repeat(3_000)}`;
    fs.writeFileSync(source, content, "utf8");
    const receipt = writeArtifactFromFile(path.join(dir, "session"), source);
    assert.match(receipt.id, /^art_[a-f0-9]{16,64}$/);
    assert.equal(receipt.bytes, Buffer.byteLength(content, "utf8"));
    assert.equal(fs.readFileSync(receipt.path, "utf8"), content);
    assert.equal(receipt.digest, crypto.createHash("sha256").update(content).digest("hex"));

    const huge = path.join(dir, "huge.txt");
    fs.writeFileSync(huge, "", "utf8");
    fs.truncateSync(huge, MAX_ARTIFACT_BYTES + 1);
    assert.throws(() => writeArtifactFromFile(path.join(dir, "session"), huge), /artifact limit/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

class ScriptedProvider implements Provider {
  calls = 0;
  readonly seen: ChatMessage[][] = [];
  constructor(private readonly scripts: ModelReply[]) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.seen.push(structuredClone(messages));
    return this.scripts[Math.min(this.calls++, this.scripts.length - 1)];
  }
}

const usage = { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 };

function bashCall(command: string, id: string): ModelReply {
  return {
    content: "",
    toolCalls: [{ id, name: "bash", arguments: { command } }],
    usage,
  };
}

test("agent: a large bash output becomes an artifact receipt, keeps the legacy file and reports the artifact", async () => {
  const dir = tmp("bash-spill-agent");
  try {
    const sessionDir = path.join(dir, "s");
    const whole = `START-${"q".repeat(6_000)}-END`;
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const provider = new ScriptedProvider([
      bashCall(`printf 'START-'; printf '%6000s' | tr ' ' q; printf -- '-END'`, "call_spill_1"),
      { content: "done", toolCalls: [], usage },
    ]);
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider,
      home: path.join(dir, "home"),
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 0, toolOutputMaxChars: 1_000 },
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    const result = await agent.run();
    assert.equal(result.status, "done");

    const outputsDir = path.join(sessionDir, "log", "outputs");
    const outputs = fs.readdirSync(outputsDir).filter((name) => name.endsWith(".txt") && name !== "final-reply.txt");
    assert.equal(outputs.length, 1, `one legacy output file (${outputs.join(", ")})`);
    const legacyPath = path.join(outputsDir, outputs[0]);
    assert.equal(fs.readFileSync(legacyPath, "utf8"), whole, "the legacy file holds the complete output");

    const toolEnd = events.find((event) => event.kind === "tool_end" && event.data.name === "bash");
    assert.ok(toolEnd, "bash emitted tool_end");
    assert.equal(toolEnd.data.ok, true);
    assert.equal(toolEnd.data.status, "exit 0");
    const artifact = toolEnd.data.artifact as { id: string; bytes: number; digest: string; path: string } | undefined;
    assert.ok(artifact && artifact.id.startsWith("art_"), "tool_end carries the artifact receipt");
    assert.equal(artifact.bytes, Buffer.byteLength(whole, "utf8"));
    assert.equal(artifact.digest, crypto.createHash("sha256").update(whole).digest("hex"));
    assert.equal(fs.readFileSync(artifact.path, "utf8"), whole, "the artifact holds the complete output");

    const toolMessage = provider.seen[1].find((message) => message.role === "tool");
    const content = String(toolMessage?.content ?? "");
    assert.match(content, /tool result too large; stored as artifact/);
    assert.ok(content.includes(legacyPath), "the receipt names the legacy file");
    assert.match(content, /\[nexon\] bounded preview:/);
    assert.match(content, /\[nexon\] exit code: 0/);
    assert.ok(content.length < 2_000, `the model result is bounded (${content.length})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent: a failed spill degrades to a bounded failure preview without losing the exit code", async () => {
  const dir = tmp("bash-spill-agent-fail");
  try {
    const sessionDir = path.join(dir, "s");
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const provider = new ScriptedProvider([
      bashCall(`printf 'A'; printf '%4000s' | tr ' ' b; printf 'Z'`, "call_spill_fail"),
      { content: "done", toolCalls: [], usage },
    ]);
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider,
      home: path.join(dir, "home"),
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 0, toolOutputMaxChars: 1_000 },
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    });
    // Make the legacy output folder unwritable before the bash call runs.
    const outputsDir = path.join(sessionDir, "log", "outputs");
    fs.rmSync(outputsDir, { recursive: true, force: true });
    fs.writeFileSync(outputsDir, "blocked", "utf8");

    const result = await agent.run();
    assert.equal(result.status, "done");

    const toolEnd = events.find((event) => event.kind === "tool_end" && event.data.name === "bash");
    assert.ok(toolEnd, "bash emitted tool_end");
    assert.equal(toolEnd.data.ok, true);
    assert.equal(toolEnd.data.status, "exit 0", "the exit code is preserved");
    assert.equal(toolEnd.data.artifact, undefined, "no artifact is claimed when the spill failed");

    const toolMessage = provider.seen[1].find((message) => message.role === "tool");
    const content = String(toolMessage?.content ?? "");
    assert.match(content, /artifact write failed:/);
    assert.match(content, /Showing a bounded head\/tail preview/);
    assert.match(content, /\[nexon\] exit code: 0/);
    assert.ok(content.length < 3_000, `the failure preview is bounded (${content.length})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runBash spills when the UTF-8 byte threshold is crossed even below the character threshold", async () => {
  const dir = tmp("bash-spill-bytes");
  try {
    const file = path.join(dir, "log", "outputs", "utf8.txt");
    const chars = 100;
    const whole = "中".repeat(chars);
    const res = await runBash(`node -e "process.stdout.write('中'.repeat(${chars}))"`, dir, 15, env(), undefined, undefined, {
      spill: { maxOutputChars: 10_000, maxOutputBytes: 80, file },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.spilled, true);
    assert.equal(res.totalChars, chars);
    assert.ok(res.output.length <= 10_000);
    assert.equal(fs.readFileSync(file, "utf8"), whole);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runBash resumes output after a blocked spill stream fails instead of timing out", async (t) => {
  const dir = tmp("bash-spill-error-resume");
  const original = fs.createWriteStream;
  let created = 0;
  (fs as unknown as { createWriteStream: typeof fs.createWriteStream }).createWriteStream = (() => {
    created += 1;
    const stream = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        // Never calls back promptly: the stream stays full until it is destroyed.
        setTimeout(callback, 500);
      },
    });
    setTimeout(() => stream.destroy(new Error("simulated disk failure after backpressure")), 60);
    return stream;
  }) as unknown as typeof fs.createWriteStream;
  t.after(() => {
    (fs as unknown as { createWriteStream: typeof fs.createWriteStream }).createWriteStream = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "log", "outputs", "paused.txt");
  const command = `node -e "process.stdout.write('A'.repeat(50000)); setTimeout(() => process.stdout.write('B'.repeat(100000)), 400);"`;
  const started = Date.now();
  const res = await runBash(command, dir, 4, env(), undefined, undefined, {
    spill: { maxOutputChars: 1_000, file },
  });
  assert.equal(created, 1, "the spill stream was created");
  assert.equal(res.timedOut, false, "the child was not left blocked on a paused pipe");
  assert.equal(res.exitCode, 0, "the command finished normally after the spill error");
  assert.ok(Date.now() - started < 3_500, "the run did not wait for the timeout");
  assert.match(res.spillError ?? "", /simulated disk failure/);
  assert.equal(res.spilled, true);
  assert.equal(res.totalChars, 150_000, "output after the spill failure was still counted");
  assert.equal(res.fullPath, undefined);
});

test("agent: a code-mode wideLimit keeps a spilled result inline when it fits in bytes", async () => {
  const dir = tmp("bash-spill-wide");
  try {
    const agent = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "t",
      provider: new ScriptedProvider([{ content: "done", toolCalls: [], usage }]),
      home: path.join(dir, "home"),
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 0, toolOutputMaxChars: 1_000 },
    });
    const whole = "z".repeat(10_000);
    const scope = { facts: { truncated: false }, wideLimit: 50_000 };
    const message = await (agent as unknown as {
      subcallScope: { run: (store: unknown, fn: () => Promise<unknown>) => Promise<{ content: unknown }> };
    }).subcallScope.run(scope, () =>
      (agent as unknown as {
        executeTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<{ content: unknown }>;
      }).executeTool({
        id: "call_wide_1",
        name: "bash",
        arguments: { command: `node -e "process.stdout.write('z'.repeat(${whole.length}))"` },
      }),
    );
    assert.equal(String(message.content).includes(whole), true, "within wideLimit the program gets the full inline text");
    assert.doesNotMatch(String(message.content), /tool result too large/, "no artifact receipt replaces a wideLimit inline result");
    assert.equal(scope.facts.truncated, false, "wide inline output is not marked truncated for the program");

    const overScope = { facts: { truncated: false }, wideLimit: 2_000 };
    const over = await (agent as unknown as {
      subcallScope: { run: (store: unknown, fn: () => Promise<unknown>) => Promise<{ content: unknown }> };
    }).subcallScope.run(overScope, () =>
      (agent as unknown as {
        executeTool: (tc: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<{ content: unknown }>;
      }).executeTool({
        id: "call_wide_2",
        name: "bash",
        arguments: { command: `node -e "process.stdout.write('z'.repeat(${whole.length}))"` },
      }),
    );
    assert.match(String(over.content), /tool result too large/, "above wideLimit still goes through the artifact path");
    assert.equal(overScope.facts.truncated, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runBash does not add a 1.5s wait to spilled commands that leave background pipe holders", async () => {
  const dir = tmp("bash-spill-bg-holder");
  try {
    // Keep the background process's stdout redirected so it only inherits an inner subshell pipe.
    const command = `node -e "process.stdout.write('x'.repeat(50000))"; (node -e "setTimeout(()=>{}, 3000)" &) ; exit 0`;
    const started = Date.now();
    const res = await runBash(command, dir, 15, env(), undefined, undefined, {
      spill: { maxOutputChars: 1_000, file: path.join(dir, "log", "outputs", "bg.txt") },
    });
    const elapsed = Date.now() - started;
    assert.equal(res.spilled, true);
    assert.ok(elapsed < 1_300, `unpaused spill returns on the 150ms drain, not 1.5s (${elapsed}ms)`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("agent: progress buffer fills in the first second still flushes after the delay (B4)", async () => {
  const dir = tmp("bash-spill-b4");
  try {
    const sessionDir = path.join(dir, "s");
    const limit = 2_000;
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const provider = new ScriptedProvider([
      bashCall(`node -e "process.stdout.write('A'.repeat(5000)); setTimeout(() => process.stdout.write('B'.repeat(5000)), 1300);"`, "call_b4"),
      { content: "done", toolCalls: [], usage },
    ]);
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider,
      home: path.join(dir, "home"),
      progressUpdates: true,
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 0, toolOutputMaxChars: limit },
      onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
    } as never);
    const result = await agent.run();
    assert.equal(result.status, "done");
    const progressDeltas = events
      .filter((event) => event.kind === "tool_output")
      .map((event) => String(event.data.delta ?? ""));
    assert.ok(progressDeltas.length >= 1, "at least one tool_output delta reached the page after the 1s delay");
    const combined = progressDeltas.join("");
    assert.ok(combined.startsWith("AAA"), "the emitted progress is a prefix of the command output");
    assert.ok(combined.length <= limit, `total progress chars ${combined.length} <= budget ${limit}`);
    const toolMessage = provider.seen[1].find((message) => message.role === "tool");
    assert.match(String(toolMessage?.content ?? ""), /tool result too large/, "full output still went to an artifact");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent: progressUpdates enabled bounds the first-second pending buffer before append", async () => {
  const dir = tmp("bash-spill-progress");
  try {
    const sessionDir = path.join(dir, "s");
    const limit = 2_000;
    const provider = new ScriptedProvider([
      bashCall(`node -e "setTimeout(() => process.stdout.write('x'.repeat(5*1024*1024)), 50)"`, "call_progress_1"),
      { content: "done", toolCalls: [], usage },
    ]);
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider,
      home: path.join(dir, "home"),
      progressUpdates: true,
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 0, toolOutputMaxChars: limit },
    } as never);
    // Force GC between run and nothing? Measure via process.memoryUsage without GC flags:
    // instead spy on slice calls on large deltas? String.prototype.slice is shared; spy counts slice
    // calls whose argument is <= limit while input string is huge (only pending slicing does that
    // before the 1s timer fires, i.e. inside run() while pending is buffered).
    let pendingSlices = 0;
    const origSlice = String.prototype.slice;
    String.prototype.slice = function (this: string, start?: number, end?: number): string {
      // A 64KB+ incoming chunk sliced to <= limit at the start of a burst is the pending budget
      // bound; the old `pending += delta` without bounding never sliced such a large delta.
      if ((start ?? 0) === 0 && this.length >= 60_000 && end === limit) pendingSlices += 1;
      return origSlice.call(this, start, end);
    };
    try {
      const result = await agent.run();
      assert.equal(result.status, "done");
    } finally {
      String.prototype.slice = origSlice;
    }
    assert.ok(pendingSlices >= 1, "at least one pre-1s chunk is sliced to the remaining budget, not appended whole");
    const toolMessage = provider.seen[1].find((message) => message.role === "tool");
    const content = String(toolMessage?.content ?? "");
    assert.match(content, /tool result too large; stored as artifact/);
    assert.ok(content.length < 2_500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent: concurrent bash calls sharing a provider call id write isolated spill files (B2)", async () => {
  const dir = tmp("bash-spill-parallel-id");
  try {
    const sessionDir = path.join(dir, "s");
    const headA = `AAA-${"a".repeat(8_000)}-AAEND`;
    const headB = `BBB-${"b".repeat(9_000)}-BBEND`;
    const provider = new ScriptedProvider([
      {
        content: "",
        toolCalls: [
          { id: "dup_id", name: "bash", arguments: { command: `printf 'AAA-'; printf '%8000s' | tr ' ' a; printf -- '-AAEND'` } },
          { id: "dup_id", name: "bash", arguments: { command: `printf 'BBB-'; printf '%9000s' | tr ' ' b; printf -- '-BBEND'` } },
        ],
        usage,
      },
      { content: "done", toolCalls: [], usage },
    ]);
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider,
      home: path.join(dir, "home"),
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 0, toolOutputMaxChars: 1_000 },
    } as never);
    const result = await agent.run();
    assert.equal(result.status, "done");

    const toolMessages = provider.seen[1].filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 2);
    const contents = toolMessages.map((message) => String(message.content));
    const match0 = contents[0]!.match(/artifact: id=(art_[a-f0-9]+) bytes=(\d+) digest=sha256:([a-f0-9]{64}) path=(\S+)/);
    const match1 = contents[1]!.match(/artifact: id=(art_[a-f0-9]+) bytes=(\d+) digest=sha256:([a-f0-9]{64}) path=(\S+)/);
    assert.ok(match0 && match1, "both outputs produced artifact receipts");
    assert.notEqual(match0![1], match1![1], "two distinct artifacts were produced");
    assert.equal(fs.readFileSync(match0![4], "utf8"), headA, "first call's artifact holds only its own command output");
    assert.equal(fs.readFileSync(match1![4], "utf8"), headB, "second call's artifact holds only its own command output");
    assert.equal(match0![2], String(Buffer.byteLength(headA)));
    assert.equal(match1![2], String(Buffer.byteLength(headB)));
    assert.equal(crypto.createHash("sha256").update(headA).digest("hex"), match0![3]);
    assert.equal(crypto.createHash("sha256").update(headB).digest("hex"), match1![3]);

    // No private .tmp spill files left behind.
    const leftovers = fs.readdirSync(path.join(sessionDir, "log", "outputs")).filter((name) => name.includes(".spill-"));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runBash uses a streaming UTF-8 decoder so split multi-byte characters are not mangled", async () => {
  const dir = tmp("bash-spill-utf8");
  try {
    const file = path.join(dir, "utf8.txt");
    // Write a 3-byte character split across two delayed writes, with enough ASCII around to spill.
    const command = `node -e "const b=Buffer.from('汉'); process.stdout.write(b.subarray(0,1)); setTimeout(()=>process.stdout.write(Buffer.concat([b.subarray(1), Buffer.from('END')])), 50);"`;
    const res = await runBash(command, dir, 15, env(), undefined, undefined, {
      spill: { maxOutputChars: 1, maxOutputBytes: 1, file },
    });
    assert.equal(res.spilled, true);
    const text = fs.readFileSync(file, "utf8");
    assert.ok(text.includes("汉END"), `decoded text preserved multi-byte char: ${JSON.stringify(text.slice(-30))}`);
    assert.ok(!text.includes("�"), "no replacement characters from split UTF-8 chunks");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent: an artifact copy failure still tells the model where the legacy output is", async () => {
  const dir = tmp("bash-spill-artifact-fail");
  try {
    const sessionDir = path.join(dir, "s");
    const whole = `HEAD-${"z".repeat(5_000)}-TAIL`;
    const provider = new ScriptedProvider([
      bashCall(`printf 'HEAD-'; printf '%5000s' | tr ' ' z; printf -- '-TAIL'`, "call_art_fail"),
      { content: "done", toolCalls: [], usage },
    ]);
    const agent = new Agent({
      sessionDir,
      task: "t",
      provider,
      home: path.join(dir, "home"),
      configOverride: { workdir: dir, stallThreshold: 0, contextWindow: 0, toolOutputMaxChars: 1_000 },
    });
    // The legacy output can be written, but the artifact directory cannot be created.
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "artifacts"), "not a directory", "utf8");

    const result = await agent.run();
    assert.equal(result.status, "done");
    const outputsDir = path.join(sessionDir, "log", "outputs");
    const outputs = fs.readdirSync(outputsDir).filter((name) => name.endsWith(".txt"));
    assert.equal(outputs.length, 1);
    const legacyPath = path.join(outputsDir, outputs[0]);
    assert.equal(fs.readFileSync(legacyPath, "utf8"), whole);

    const toolMessage = provider.seen[1].find((message) => message.role === "tool");
    const content = String(toolMessage?.content ?? "");
    assert.match(content, /artifact write failed:/);
    assert.ok(content.includes(`full output: ${legacyPath}`), "the failure text names the legacy full output");
    assert.match(content, /\[nexon\] exit code: 0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
