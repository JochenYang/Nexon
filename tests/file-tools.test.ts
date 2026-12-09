import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { Agent, defaultImageInput } from "../src/agent.js";
import { OpenAIChatProvider, type Provider } from "../src/provider.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import { saveProvider } from "../src/providers/store.js";
import { decideBuiltinTool } from "../src/policy.js";
import { runBuiltinTool } from "../src/tools/index.js";
import { runGrep } from "../src/tools/grep.js";
import { READ_TOOL } from "../src/tools/read.js";
import { globMatcher } from "../src/tools/paths.js";
import type { ChatMessage, Config, ContentPart } from "../src/types.js";

function tempDir(prefix = "nexon-files-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function writeFile(workdir: string, relative: string, content: string | Buffer): string {
  const target = path.join(workdir, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

async function call(name: string, args: unknown, workdir: string) {
  return runBuiltinTool(name, args, undefined, { workdir });
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const usage = { promptTokens: 1, completionTokens: 1 };

function baseConfig(workdir: string): Config {
  return {
    model: "test-model",
    apiBase: "https://example.test/v1",
    apiKeyEnv: "NEXON_TEST_FILE_TOOLS_NO_KEY",
    workdir,
    bashTimeoutS: 5,
    toolOutputMaxChars: 1000,
    contextWindow: 0,
    maxTurns: 5,
    maxCostUsd: null,
    stallThreshold: 0,
    stallHardStop: 1,
    stallForceFinal: false,
    stallFinalTimeoutMs: 1000,
    recursionMaxDepth: 0,
    compactionEnabled: false,
    compactionKeepRecent: 2,
    compactionMaxAttempts: 1,
    pricing: { input: 0, output: 0 },
  };
}

function initRepo(dir: string): boolean {
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: dir, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function isRepo(dir: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** The Windows 8.3 name of one entry, or null when the volume does not keep one. */
function shortNameOf(parent: string, name: string): string | null {
  if (process.platform !== "win32") return null;
  try {
    const listing = execFileSync("cmd.exe", ["/d", "/c", "dir", "/x", parent], { encoding: "utf8" });
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`([^\\s]+)\\s+${escaped}\\s*$`, "m").exec(listing);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* read                                                                        */
/* -------------------------------------------------------------------------- */

test("read returns a bounded range, a header with the total, and where to continue", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    const content = Array.from({ length: 2500 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
    writeFile(work, "big.txt", content);

    const first = await call("read", { path: "big.txt" }, work);
    assert.equal(first.ok, true, first.text);
    const rows = first.text.split("\n");
    assert.equal(rows[0], "[read] big.txt (lines 1-1000 of 2500)");
    assert.equal(rows[1], "line 1");
    assert.equal(rows[1000], "line 1000");
    assert.match(first.text, /next_offset 1001, offset_unit "line"/);

    const slice = await call("read", { path: "big.txt", offset: 100, limit: 10 }, work);
    assert.equal(slice.ok, true, slice.text);
    const sliceRows = slice.text.split("\n");
    assert.equal(sliceRows[0], "[read] big.txt (lines 100-109 of 2500)");
    assert.equal(sliceRows[1], "line 100");
    assert.equal(sliceRows[10], "line 109");
    assert.match(slice.text, /next_offset 110, offset_unit "line"/);

    const capped = await call("read", { path: "big.txt", limit: 5000 }, work);
    assert.match(capped.text, /lines 1-2000 of 2500/);
    assert.match(capped.text, /next_offset 2001, offset_unit "line"/);
    // The description tells the model to reuse what it already read instead of re-reading.
    assert.match(String(READ_TOOL.function.description), /do not re-read a file only to confirm/);
  } finally {
    cleanup(root);
  }
});

test("read keeps CRLF bytes and adds no line-number prefixes", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    const content = "alpha\r\nbeta\r\n";
    writeFile(work, "crlf.txt", content);
    const result = await call("read", { path: "crlf.txt" }, work);
    assert.equal(result.ok, true, result.text);
    const body = result.text.slice(result.text.indexOf("\n") + 1);
    assert.equal(body, content);
    assert.ok(body.startsWith("alpha"), "no line-number prefix");

    // Reading the last line of a file that ends in a newline is not a truncation.
    const last = await call("read", { path: "crlf.txt", offset: 2, limit: 1 }, work);
    assert.equal(last.ok, true, last.text);
    assert.ok(!last.text.includes("truncated"), last.text);
    assert.equal(last.text.split("\n")[0], "[read] crlf.txt (lines 2-2 of 2)");

    writeFile(work, "empty.txt", "");
    const empty = await call("read", { path: "empty.txt" }, work);    assert.equal(empty.ok, true, empty.text);
    assert.match(empty.text, /^\[read\] empty\.txt \(0 line\(s\)\)/);
  } finally {
    cleanup(root);
  }
});

test("read truncates by the 100 KB output budget, including a single huge line", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    const many = Array.from({ length: 2000 }, () => "x".repeat(100)).join("\n") + "\n";
    writeFile(work, "wide.txt", many);
    const result = await call("read", { path: "wide.txt" }, work);
    assert.equal(result.ok, true, result.text);
    assert.match(result.text, /next_offset \d+, offset_unit "line"/);
    assert.match(result.text, /same path and this exact offset/);
    const body = result.text.split("\n").slice(1).join("\n");
    assert.ok(Buffer.byteLength(body, "utf8") <= 100 * 1024 + 512, "the body stays near the budget");

    writeFile(work, "long.txt", "y".repeat(150 * 1024));
    const long = await call("read", { path: "long.txt" }, work);
    assert.equal(long.ok, true, long.text);
    assert.match(long.text, /too long to show in one piece/);
    assert.match(long.text, /cut -c/);
    assert.ok(!long.text.includes("next_offset"), long.text);
  } finally {
    cleanup(root);
  }
});

test("read refuses binaries, directories and missing files, and describes an oversized image", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "nul.bin", Buffer.from([0x00, 0x01, 0xff, 0xfe]));
    const nul = await call("read", { path: "nul.bin" }, work);
    assert.equal(nul.ok, false);
    assert.match(nul.text, /binary file \(4 bytes\)/);

    writeFile(work, "bad.bin", Buffer.from([0xff, 0xfe, 0xfd]));
    const bad = await call("read", { path: "bad.bin" }, work);
    assert.equal(bad.ok, false);
    assert.match(bad.text, /binary/);

    const bmp = Buffer.alloc(64);
    bmp[0] = 0x42;
    bmp[1] = 0x4d;
    writeFile(work, "pixel.bmp", bmp);
    const bitmap = await call("read", { path: "pixel.bmp" }, work);
    assert.equal(bitmap.ok, false);
    assert.match(bitmap.text, /binary/);

    const dir = await call("read", { path: "." }, work);
    assert.equal(dir.ok, false);
    assert.match(dir.text, /directory/);

    const missing = await call("read", { path: "nope.txt" }, work);
    assert.equal(missing.ok, false);
    assert.match(missing.text, /no such file/);

    const huge = Buffer.alloc(4 * 1024 * 1024 + 1);
    PNG_1X1.copy(huge, 0);
    writeFile(work, "huge.png", huge);
    const image = await call("read", { path: "huge.png" }, work);
    assert.equal(image.ok, true, image.text);
    assert.equal(image.parts, undefined);
    assert.match(image.text, /over the 4 MB limit/);
  } finally {
    cleanup(root);
  }
});

test("read returns an image part for a png", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "pixel.png", PNG_1X1);
    const result = await call("read", { path: "pixel.png" }, work);
    assert.equal(result.ok, true, result.text);
    assert.match(result.text, /^\[read\] pixel\.png \(image, image\/png, \d+ bytes\)$/);
    assert.ok(result.parts);
    assert.equal(result.parts!.length, 2);
    assert.equal(result.parts![0].type, "text");
    assert.equal(result.parts![1].type, "image_url");
    const image = result.parts![1] as Extract<ContentPart, { type: "image_url" }>;
    assert.ok(image.image_url.url.startsWith("data:image/png;base64,"));
  } finally {
    cleanup(root);
  }
});

/* -------------------------------------------------------------------------- */
/* write and edit                                                              */
/* -------------------------------------------------------------------------- */

test("write creates parent directories and refuses an oversized payload", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    const result = await call("write", { path: "a/b/note.txt", content: "hello" }, work);
    assert.equal(result.ok, true, result.text);
    assert.equal(fs.readFileSync(path.join(work, "a/b/note.txt"), "utf8"), "hello");
    assert.match(result.text, /wrote 5 bytes/);

    const huge = "x".repeat(5 * 1024 * 1024 + 1);
    const refused = await call("write", { path: "huge.txt", content: huge }, work);
    assert.equal(refused.ok, false);
    assert.match(refused.text, /over the 5242880-byte limit/);
    assert.equal(fs.existsSync(path.join(work, "huge.txt")), false);
  } finally {
    cleanup(root);
  }
});

test("edit replaces exactly, rejects zero and several matches, and never leaks text", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "one.txt", "alpha beta gamma\n");
    const one = await call("edit", { path: "one.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, work);
    assert.equal(one.ok, true, one.text);
    assert.equal(fs.readFileSync(path.join(work, "one.txt"), "utf8"), "alpha BETA gamma\n");
    assert.match(one.text, /1 replacement\(s\)/);

    const many = await call("edit", {
      path: "one.txt",
      edits: [{ oldText: "alpha", newText: "ALPHA" }, { oldText: "gamma", newText: "GAMMA" }],
    }, work);
    assert.equal(many.ok, true, many.text);
    assert.equal(fs.readFileSync(path.join(work, "one.txt"), "utf8"), "ALPHA BETA GAMMA\n");

    writeFile(work, "dup.txt", "foo\nbar\nfoo\n");
    const zero = await call("edit", { path: "dup.txt", edits: [{ oldText: "missing", newText: "x" }] }, work);
    assert.equal(zero.ok, false);
    assert.match(zero.text, /oldText was not found/);
    assert.ok(!zero.text.includes("missing"));

    const several = await call("edit", { path: "dup.txt", edits: [{ oldText: "foo", newText: "x" }] }, work);
    assert.equal(several.ok, false);
    assert.match(several.text, /occurs 2 times \(lines 1, 3\)/);
    assert.equal(fs.readFileSync(path.join(work, "dup.txt"), "utf8"), "foo\nbar\nfoo\n");

    const empty = await call("edit", { path: "dup.txt", edits: [{ oldText: "", newText: "x" }] }, work);
    assert.equal(empty.ok, false);
    assert.match(empty.text, /oldText must not be empty/);

    const same = await call("edit", { path: "dup.txt", edits: [{ oldText: "foo", newText: "foo" }] }, work);
    assert.equal(same.ok, false);
    assert.match(same.text, /identical/);

    writeFile(work, "mixed.txt", "one\r\ntwo\nthree");
    const mixed = await call("edit", {
      path: "mixed.txt",
      edits: [{ oldText: "two\nthree", newText: "TWO" }],
    }, work);
    assert.equal(mixed.ok, false, mixed.text);
    assert.match(mixed.text, /mixed line endings/);
    assert.match(mixed.text, /CRLF/);
  } finally {
    cleanup(root);
  }
});

test("edit matches LF old text in a CRLF file and writes CRLF back", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "crlf.txt", "one\r\ntwo\r\n");
    const result = await call("edit", {
      path: "crlf.txt",
      edits: [{ oldText: "one\ntwo", newText: "three\nfour" }],
    }, work);
    assert.equal(result.ok, true, result.text);
    assert.equal(fs.readFileSync(path.join(work, "crlf.txt"), "utf8"), "three\r\nfour\r\n");
  } finally {
    cleanup(root);
  }
});

test("edit is all-or-nothing and rejects overlapping edits", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "atomic.txt", "one\ntwo\n");
    const mixed = await call("edit", {
      path: "atomic.txt",
      edits: [{ oldText: "one", newText: "ONE" }, { oldText: "missing", newText: "x" }],
    }, work);
    assert.equal(mixed.ok, false);
    assert.equal(fs.readFileSync(path.join(work, "atomic.txt"), "utf8"), "one\ntwo\n");

    writeFile(work, "overlap.txt", "abcdef");
    const overlap = await call("edit", {
      path: "overlap.txt",
      edits: [{ oldText: "abcd", newText: "x" }, { oldText: "cdef", newText: "y" }],
    }, work);
    assert.equal(overlap.ok, false);
    assert.match(overlap.text, /overlaps/);
    assert.equal(fs.readFileSync(path.join(work, "overlap.txt"), "utf8"), "abcdef");
  } finally {
    cleanup(root);
  }
});

test("two concurrent edits to one file are serialized, not lost", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "queue.txt", "a\nb\n");
    const [first, second] = await Promise.all([
      call("edit", { path: "queue.txt", edits: [{ oldText: "a", newText: "A" }] }, work),
      call("edit", { path: "queue.txt", edits: [{ oldText: "b", newText: "B" }] }, work),
    ]);
    assert.equal(first.ok, true, first.text);
    assert.equal(second.ok, true, second.text);
    assert.equal(fs.readFileSync(path.join(work, "queue.txt"), "utf8"), "A\nB\n");
  } finally {
    cleanup(root);
  }
});

/* -------------------------------------------------------------------------- */
/* grep and find                                                               */
/* -------------------------------------------------------------------------- */

test("the write lock uses the canonical path across a symlink", async (t) => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "real.txt", "a\nb\n");
    try {
      fs.symlinkSync(path.join(work, "real.txt"), path.join(work, "alias.txt"), "file");
    } catch {
      t.skip("this platform or account cannot create a file symlink");
      return;
    }
    const [first, second] = await Promise.all([
      call("edit", { path: "alias.txt", edits: [{ oldText: "a", newText: "A" }] }, work),
      call("edit", { path: "real.txt", edits: [{ oldText: "b", newText: "B" }] }, work),
    ]);
    assert.equal(first.ok, true, first.text);
    assert.equal(second.ok, true, second.text);
    assert.equal(fs.readFileSync(path.join(work, "real.txt"), "utf8"), "A\nB\n");
  } finally {
    cleanup(root);
  }
});

test("grep returns path:line, supports literal, case and context", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "a.txt", "alpha\nbeta\nthree\nfour\nfive\n");
    const basic = await call("grep", { pattern: "beta" }, work);
    assert.equal(basic.ok, true, basic.text);
    assert.match(basic.text, /a\.txt:2: beta/);

    writeFile(work, "literal.txt", "a.b\naxb\n");
    const literal = await call("grep", { pattern: "a.b", literal: true }, work);
    assert.match(literal.text, /literal\.txt:1: a\.b/);
    assert.ok(!literal.text.includes("literal.txt:2:"), literal.text);

    const insensitive = await call("grep", { pattern: "BETA", ignoreCase: true }, work);
    assert.match(insensitive.text, /a\.txt:2: beta/);

    const context = await call("grep", { pattern: "three", context: 1 }, work);
    assert.match(context.text, /a\.txt-2- beta/);
    assert.match(context.text, /a\.txt:3: three/);
    assert.match(context.text, /a\.txt-4- four/);

    const invalid = await call("grep", { pattern: "[" }, work);
    assert.equal(invalid.ok, false);
    assert.match(invalid.text, /invalid regular expression/);

    writeFile(work, "ansi.txt", "\x1b[31mneedle\x1b[0m\n");
    const ansi = await call("grep", { pattern: "needle", path: "ansi.txt" }, work);
    assert.match(ansi.text, /needle/);
    assert.ok(!ansi.text.includes("\x1b"), ansi.text);
  } finally {
    cleanup(root);
  }
});

test("grep applies glob, limit and the output cap", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "a.ts", "needle\n");
    writeFile(work, "b.js", "needle\n");
    const glob = await call("grep", { pattern: "needle", glob: "*.ts" }, work);
    assert.match(glob.text, /a\.ts:1: needle/);
    assert.ok(!glob.text.includes("b.js"), glob.text);

    writeFile(work, "many.txt", Array.from({ length: 10 }, (_, index) => `needle ${index}`).join("\n") + "\n");
    const limited = await call("grep", { pattern: "needle", path: "many.txt", limit: 3 }, work);
    assert.equal((limited.text.match(/many\.txt:\d+:/g) ?? []).length, 3);
    assert.match(limited.text, /3-match limit/);
    assert.match(limited.text, /no offset to resume matches/);
    assert.match(limited.text, /raise limit/);
    assert.ok(!limited.text.includes("next_offset"), "grep has no offset parameter, so none is invented");

    writeFile(work, "wide.txt", Array.from({ length: 1000 }, () => `needle ${"x".repeat(100)}`).join("\n") + "\n");
    const capped = await call("grep", { pattern: "needle", path: "wide.txt", limit: 1000 }, work);
    assert.match(capped.text, /60 KB limit/);
    assert.match(capped.text, /no offset to resume matches/);
    assert.match(capped.text, /narrow the pattern or path/);
  } finally {
    cleanup(root);
  }
});

test("grep skips binary, large and credential files and says so", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "bin.dat", Buffer.from("needle\0binary"));
    writeFile(work, "large.txt", "needle\n" + "x".repeat(2 * 1024 * 1024));
    writeFile(work, ".env", "needle=secret\n");
    const result = await call("grep", { pattern: "needle" }, work);
    assert.equal(result.ok, true, result.text);
    assert.match(result.text, /skipped 1 credential file\(s\)/);
    assert.match(result.text, /skipped 1 binary file\(s\)/);
    assert.match(result.text, /skipped 1 file\(s\) over 2 MB/);
    assert.ok(!result.text.includes("needle=secret"), result.text);
  } finally {
    cleanup(root);
  }
});

test("grep stops a catastrophic regex in a worker and the process stays responsive", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "evil.txt", "a".repeat(30) + "!\n");
    writeFile(work, "ok.txt", "needle\n");
    const started = Date.now();
    const timedOut = await runGrep(
      { pattern: "^(a+)+$" },
      { workdir: work, regexTimeoutMs: 200 },
    );
    assert.equal(timedOut.ok, false);
    assert.match(timedOut.text, /搜索超时|timed out/);
    assert.match(timedOut.text, /literal: true/);
    assert.ok(Date.now() - started < 5000, "the timeout fired instead of blocking the main thread");

    // The same process must still answer a normal search after the worker was terminated.
    const normal = await runGrep({ pattern: "needle" }, { workdir: work });
    assert.equal(normal.ok, true, normal.text);
    assert.match(normal.text, /ok\.txt:1: needle/);
  } finally {
    cleanup(root);
  }
});

test("grep stops at the overall deadline and returns partial results", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "kept.txt", "needle\n");
    const result = await runGrep({ pattern: "needle" }, { workdir: work, overallTimeoutMs: 0 });
    assert.equal(result.ok, true, result.text);
    assert.match(result.text, /overall limit/i);
  } finally {
    cleanup(root);
  }
});

test("file tools stop when the turn is aborted", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "kept.txt", "needle\n");
    const controller = new AbortController();
    controller.abort();

    const read = await runBuiltinTool("read", { path: "kept.txt" }, controller.signal, { workdir: work });
    assert.equal(read.ok, false);
    assert.match(read.text, /interrupted/);

    const grep = await runBuiltinTool("grep", { pattern: "needle" }, controller.signal, { workdir: work });
    assert.equal(grep.ok, false);
    assert.match(grep.text, /interrupted/);

    const write = await runBuiltinTool(
      "write",
      { path: "new.txt", content: "written" },
      controller.signal,
      { workdir: work },
    );
    assert.equal(write.ok, false);
    assert.equal(fs.existsSync(path.join(work, "new.txt")), false);
  } finally {
    cleanup(root);
  }
});

test("grep and find respect .gitignore in a real repository", async (t) => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    if (!initRepo(work)) {
      t.skip("git is unavailable");
      return;
    }
    writeFile(work, ".gitignore", "ignored.txt\n");
    writeFile(work, "kept.txt", "needle\n");
    writeFile(work, "ignored.txt", "needle\n");

    const grep = await call("grep", { pattern: "needle" }, work);
    assert.match(grep.text, /kept\.txt:1: needle/);
    assert.ok(!grep.text.includes("ignored.txt"), grep.text);
    assert.ok(!grep.text.includes("未按 .gitignore 过滤"), grep.text);

    const find = await call("find", { pattern: "*.txt" }, work);
    assert.match(find.text, /kept\.txt/);
    assert.ok(!find.text.includes("ignored.txt"), find.text);
  } finally {
    cleanup(root);
  }
});

test("grep and find skip .nexon and .nexon-session unless the root is inside them", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, ".nexon/hooks.json", "needle in hooks\n");
    writeFile(work, ".nexon-session/state.json", "needle in session\n");
    writeFile(work, "kept.txt", "needle\n");

    const grep = await call("grep", { pattern: "needle" }, work);
    assert.equal(grep.ok, true, grep.text);
    assert.match(grep.text, /kept\.txt:1: needle/);
    assert.ok(!grep.text.includes("hooks.json"), grep.text);
    assert.ok(!grep.text.includes("state.json"), grep.text);

    const find = await call("find", { pattern: "**/*" }, work);
    assert.equal(find.ok, true, find.text);
    assert.match(find.text, /kept\.txt/);
    assert.ok(!find.text.includes(".nexon"), find.text);

    // An explicit root inside the guard folder is still readable interactively.
    const inside = await call("grep", { pattern: "needle", path: ".nexon" }, work);
    assert.equal(inside.ok, true, inside.text);
    assert.match(inside.text, /hooks\.json:1: needle in hooks/);
  } finally {
    cleanup(root);
  }
});

test("grep and find say when .gitignore could not be applied", async (t) => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    if (isRepo(work)) {
      t.skip("the temporary directory is inside a git repository");
      return;
    }
    writeFile(work, "note.txt", "needle\n");
    const grep = await call("grep", { pattern: "needle" }, work);
    assert.match(grep.text, /note\.txt:1: needle/);
    assert.match(grep.text, /未按 \.gitignore 过滤/);
    const find = await call("find", { pattern: "*.txt" }, work);
    assert.match(find.text, /note\.txt/);
    assert.match(find.text, /未按 \.gitignore 过滤/);
  } finally {
    cleanup(root);
  }
});

test("find matches nested globs, reports the total and truncates by limit", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "a.ts", "a");
    writeFile(work, "src/b.ts", "b");
    writeFile(work, "src/deep/c.ts", "c");
    writeFile(work, "src/d.js", "d");

    const all = await call("find", { pattern: "**/*.ts" }, work);
    assert.equal(all.ok, true, all.text);
    for (const expected of ["a.ts", "src/b.ts", "src/deep/c.ts"]) {
      assert.match(all.text, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.ok(!all.text.includes("src/d.js"), all.text);
    assert.match(all.text, /3 file\(s\) matched; showing 3/);

    const limited = await call("find", { pattern: "**/*.ts", limit: 2 }, work);
    assert.match(limited.text, /3 file\(s\) matched; showing 2; next_offset 2, offset_unit "file"/);

    const offset = await call("find", { pattern: "**/*.ts", limit: 1, offset: 1 }, work);
    assert.match(offset.text, /src\/b\.ts/);
    assert.match(offset.text, /3 file\(s\) matched; showing 1; next_offset 2, offset_unit "file"/);

    writeFile(work, ".env", "secret");
    const credentials = await call("find", { pattern: "**/*" }, work);
    assert.match(credentials.text, /skipped 1 credential file\(s\)/);
    assert.ok(!credentials.text.includes(".env"), credentials.text);
  } finally {
    cleanup(root);
  }
});

/* -------------------------------------------------------------------------- */
/* path containment                                                            */
/* -------------------------------------------------------------------------- */

test("glob matching is linear and supports negation and braces", () => {
  const pathological = "**a".repeat(6) + "*";
  const matcher = globMatcher(pathological);
  const started = Date.now();
  const result = matcher("a".repeat(400) + "!");
  assert.equal(typeof result, "boolean");
  assert.ok(Date.now() - started < 1000, "the pathological glob returned in under a second");

  assert.equal(globMatcher("[!abc]")("d"), true);
  assert.equal(globMatcher("[!abc]")("a"), false);
  assert.equal(globMatcher("a[!bc]d")("axd"), true);
  assert.equal(globMatcher("a[!bc]d")("abd"), false);
  assert.equal(globMatcher("{a,b}/*.ts")("b/x.ts"), true);
  assert.equal(globMatcher("{a,b}/*.ts")("c/x.ts"), false);
  assert.equal(globMatcher("*.ts")("src/a.ts"), true);
  assert.equal(globMatcher("src/*")("src/a.ts"), true);
  assert.equal(globMatcher("src/*")("src/deep/a.ts"), false, "a * stays in one segment");
  assert.equal(globMatcher("**/*.ts")("a.ts"), true, "**/ matches no directory");
  assert.equal(globMatcher("**/*.ts")("src/deep/a.ts"), true);
});

test("paths outside the workdir are refused: .., absolute and another drive", async (t) => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(root, "outside.txt", "outside");
    const parent = await call("read", { path: "../outside.txt" }, work);
    assert.equal(parent.ok, false);
    assert.match(parent.text, /\.\./);

    const absolute = await call("read", { path: path.join(root, "outside.txt") }, work);
    assert.equal(absolute.ok, false);
    assert.match(absolute.text, /absolute paths are not allowed/);

    if (process.platform !== "win32") {
      t.skip("a second drive letter only exists on Windows");
      return;
    }
    const otherDrive = path.parse(work).root.toLowerCase().startsWith("c:") ? "Z:\\" : "C:\\";
    const other = await call("write", { path: `${otherDrive}nexon-outside.txt`, content: "x" }, work);
    assert.equal(other.ok, false);
    assert.match(other.text, /absolute paths are not allowed/);
  } finally {
    cleanup(root);
  }
});

test("a junction or symlink inside the workdir cannot reach outside", async (t) => {
  const root = tempDir();
  const work = path.join(root, "work");
  const outside = path.join(root, "outside");
  fs.mkdirSync(work);
  fs.mkdirSync(outside);
  try {
    writeFile(outside, "secret.txt", "outside");
    try {
      fs.symlinkSync(outside, path.join(work, "link"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      t.skip("this platform or account cannot create a link");
      return;
    }
    const read = await call("read", { path: "link/secret.txt" }, work);
    assert.equal(read.ok, false);
    assert.match(read.text, /outside/);

    const write = await call("write", { path: "link/new.txt", content: "x" }, work);
    assert.equal(write.ok, false);
    assert.match(write.text, /outside/);
    assert.equal(fs.existsSync(path.join(outside, "new.txt")), false);
  } finally {
    cleanup(root);
  }
});

test("a symlink to a credential file is refused by read and skipped by grep/find", async (t) => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, ".env", "SECRET=needle\n");
    writeFile(work, "kept.txt", "needle\n");
    try {
      fs.symlinkSync(path.join(work, ".env"), path.join(work, "notes.txt"), "file");
    } catch {
      t.skip("this platform or account cannot create a file symlink");
      return;
    }

    const read = await call("read", { path: "notes.txt" }, work);
    assert.equal(read.ok, false);
    assert.match(read.text, /credential/);
    assert.ok(!read.text.includes("SECRET=needle"), read.text);

    const grep = await call("grep", { pattern: "needle" }, work);
    assert.equal(grep.ok, true, grep.text);
    assert.match(grep.text, /kept\.txt:1: needle/);
    assert.ok(!grep.text.includes("SECRET=needle"), grep.text);
    assert.match(grep.text, /skipped [12] credential file\(s\)/);

    const find = await call("find", { pattern: "**/*" }, work);
    assert.equal(find.ok, true, find.text);
    assert.match(find.text, /kept\.txt/);
    assert.ok(!find.text.includes("notes.txt"), find.text);
    assert.ok(!find.text.includes(".env"), find.text);
    assert.match(find.text, /skipped [12] credential file\(s\)/);
  } finally {
    cleanup(root);
  }
});

test("credential files cannot be reached through ADS, an 8.3 alias or a directory junction", async (t) => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, ".aws/credentials", "aws-secret\n");
    writeFile(work, "credentials.json", "root-secret\n");
    writeFile(work, "kept.txt", "needle\n");

    if (process.platform === "win32") {
      const ads = await call("read", { path: ".aws/credentials::$DATA" }, work);
      assert.equal(ads.ok, false);
      assert.ok(!ads.text.includes("aws-secret"), ads.text);

      const alias = shortNameOf(work, "credentials.json");
      if (alias && alias.toLowerCase() !== "credentials.json") {
        const short = await call("read", { path: alias }, work);
        assert.equal(short.ok, false, short.text);
        assert.match(short.text, /credential/);
        assert.ok(!short.text.includes("root-secret"), short.text);
      }
    }

    try {
      fs.symlinkSync(
        path.join(work, ".aws"),
        path.join(work, "guard-link"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      t.skip("this platform or account cannot create a directory link");
      return;
    }

    const read = await call("read", { path: "guard-link/credentials" }, work);
    assert.equal(read.ok, false, read.text);
    assert.match(read.text, /credential/);
    assert.ok(!read.text.includes("aws-secret"), read.text);

    const grep = await call("grep", { pattern: "aws", path: "guard-link" }, work);
    assert.equal(grep.ok, true, grep.text);
    assert.ok(!grep.text.includes("aws-secret"), grep.text);
    assert.match(grep.text, /skipped 1 credential file\(s\)/);

    const find = await call("find", { pattern: "**/*", path: "guard-link" }, work);
    assert.equal(find.ok, true, find.text);
    assert.ok(!find.text.includes("credentials"), find.text);
    assert.match(find.text, /skipped 1 credential file\(s\)/);
  } finally {
    cleanup(root);
  }
});

test("a Windows 8.3 short name cannot bypass the path check", async (t) => {
  if (process.platform !== "win32") {
    t.skip("8.3 short names are a Windows feature");
    return;
  }
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    const longDir = path.join(work, "LongDirectoryName");
    fs.mkdirSync(longDir);
    writeFile(longDir, "file.txt", "inside");
    let short = "";
    try {
      // `dir /x` prints the short name next to the long one; the `for %I` form
      // is mangled by cmd's own quoting on this host.
      const listing = execFileSync(
        "cmd.exe",
        ["/d", "/c", "dir", "/x", path.dirname(longDir)],
        { encoding: "utf8" },
      );
      const name = path.basename(longDir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = new RegExp(`([^\\s]+)\\s+${name}\\s*$`, "m").exec(listing);
      short = match?.[1] ?? "";
    } catch {
      short = "";
    }
    if (!short || !/[~]/.test(short)) {
      t.skip("8.3 short names are unavailable on this volume");
      return;
    }

    const relative = short;
    const inside = await call("read", { path: `${relative}/file.txt` }, work);
    assert.equal(inside.ok, true, inside.text);

    const absolute = await call(
      "read",
      { path: path.join(path.dirname(longDir), short, "file.txt") },
      work,
    );
    assert.equal(absolute.ok, false);
    assert.match(absolute.text, /absolute paths are not allowed/);
  } finally {
    cleanup(root);
  }
});

test("a sibling directory that differs only in case is not treated as inside", async (t) => {
  if (process.platform === "win32") {
    t.skip("Windows is case-insensitive: a sibling differing only in case is the same directory");
    return;
  }
  const root = tempDir();
  const work = path.join(root, "work");
  const sibling = path.join(root, "Work");
  fs.mkdirSync(work);
  fs.mkdirSync(sibling);
  try {
    writeFile(sibling, "secret.txt", "outside");
    // Neither the relative nor the absolute spelling is accepted: the relative
    // one walks out through .., the absolute one is refused by shape. A
    // case-folded prefix check would have wrongly accepted the sibling.
    const relative = await call("read", { path: "../Work/secret.txt" }, work);
    assert.equal(relative.ok, false);
    assert.match(relative.text, /\.\./);
    const absolute = await call("read", { path: path.join(sibling, "secret.txt") }, work);
    assert.equal(absolute.ok, false);
    assert.match(absolute.text, /absolute paths are not allowed/);
  } finally {
    cleanup(root);
  }
});

/* -------------------------------------------------------------------------- */
/* policy                                                                      */
/* -------------------------------------------------------------------------- */

test("decideBuiltinTool: read-only tools run everywhere, write/edit follow the mode, credentials are denied", () => {
  for (const mode of ["plan", "confirm", "autonomous", "full"] as const) {
    for (const name of ["read", "grep", "find"]) {
      assert.equal(decideBuiltinTool(name, { path: "a.txt" }, mode).action, "allow", `${name} in ${mode}`);
    }
  }
  for (const name of ["read", "grep", "find"]) {
    assert.deepEqual(decideBuiltinTool(name, { path: ".env" }, "full"), { action: "deny", reason: "credential" });
    assert.equal(decideBuiltinTool(name, { path: ".env.example" }, "full").action, "allow");
  }

  assert.deepEqual(decideBuiltinTool("write", { path: "a.txt" }, "plan"), { action: "deny", reason: "plan" });
  assert.deepEqual(decideBuiltinTool("write", { path: "a.txt" }, "confirm"), { action: "ask", reason: "confirm" });
  assert.equal(decideBuiltinTool("write", { path: "a.txt" }, "autonomous").action, "allow");
  assert.equal(decideBuiltinTool("write", { path: "a.txt" }, "full").action, "allow");
  assert.deepEqual(decideBuiltinTool("edit", { path: "a.txt" }, "confirm"), { action: "ask", reason: "confirm" });
  assert.equal(decideBuiltinTool("edit", { path: "a.txt" }, "autonomous").action, "allow");

  assert.equal(decideBuiltinTool("unknown", {}, "full").action, "deny");
});

/* -------------------------------------------------------------------------- */
/* agent wiring and transports                                                 */
/* -------------------------------------------------------------------------- */

test("the agent derives image support from the chosen model profile", () => {
  const home = tempDir();
  try {
    const textOnly = saveProvider(home, {
      name: "Text",
      protocol: "openai-chat",
      apiBase: "https://example.test/v1",
      models: [{ id: "text-only", inputs: ["text"] }],
      defaultModel: "text-only",
    }).id;
    assert.equal(defaultImageInput(home, textOnly, "text-only"), false);
    assert.equal(defaultImageInput(home, textOnly, "not-declared"), true);

    const both = saveProvider(home, {
      name: "Both",
      protocol: "openai-chat",
      apiBase: "https://example.test/v1",
      models: [{ id: "both", inputs: ["text", "image"] }],
      defaultModel: "both",
    }).id;
    assert.equal(defaultImageInput(home, both, "both"), true);
    assert.equal(defaultImageInput(home, null, "text-only"), true);
  } finally {
    cleanup(home);
  }
});

test("the agent attaches image parts only when the model accepts images", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "pixel.png", PNG_1X1);

    const runWith = async (imageInput: boolean) => {
      let calls = 0;
      let content: ChatMessage["content"] | undefined;
      let resultChars: number | undefined;
      const provider: Provider = {
        async chat(messages: ChatMessage[]) {
          calls += 1;
          if (calls === 1) {
            return {
              content: null,
              toolCalls: [{ id: "i1", name: "read", arguments: { path: "pixel.png" } }],
              usage,
            };
          }
          const message = messages.find((row) => row.role === "tool" && row.tool_call_id === "i1");
          content = message?.content;
          return { content: "done", toolCalls: [], usage };
        },
      };
      const agent = new Agent({
        sessionDir: path.join(root, `session-${imageInput}`),
        task: "read the image",
        provider,
        configOverride: { workdir: work, apiBase: "http://x/v1", maxTurns: 5 },
        imageInput: () => imageInput,
        onEvent: (kind, data) => {
          if (kind === "tool_result") resultChars = (data as { chars?: number }).chars;
        },
      });
      agent.setGate(async () => "allow");
      const result = await agent.run();
      assert.equal(result.reply, "done");
      return { content, resultChars };
    };

    const textOnly = await runWith(false);
    assert.equal(typeof textOnly.content, "string");
    assert.match(String(textOnly.content), /does not accept image input/);
    assert.equal(textOnly.resultChars, String(textOnly.content).length);

    const withImage = await runWith(true);
    assert.ok(Array.isArray(withImage.content));
    const parts = withImage.content as ContentPart[];
    assert.equal(parts[0].type, "text");
    assert.equal(parts[1].type, "image_url");
    const header = (parts[0] as Extract<ContentPart, { type: "text" }>).text;
    assert.equal(withImage.resultChars, header.length, "chars counts text, not String(array)");
  } finally {
    cleanup(root);
  }
});

test("the agent withholds an image when the transcript is over the image budget", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  const session = path.join(root, "session");
  fs.mkdirSync(work);
  fs.mkdirSync(session);
  try {
    writeFile(work, "pixel.png", PNG_1X1);
    const existingImage = "data:image/png;base64," + "A".repeat(200);
    fs.writeFileSync(path.join(session, "transcript.json"), JSON.stringify([
      { role: "system", content: "sys" },
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: existingImage } },
        ],
      },
    ]), "utf8");

    let calls = 0;
    let content: ChatMessage["content"] | undefined;
    const provider: Provider = {
      async chat(messages: ChatMessage[]) {
        calls += 1;
        if (calls === 1) {
          return {
            content: null,
            toolCalls: [{ id: "i2", name: "read", arguments: { path: "pixel.png" } }],
            usage,
          };
        }
        const message = messages.find((row) => row.role === "tool" && row.tool_call_id === "i2");
        content = message?.content;
        return { content: "done", toolCalls: [], usage };
      },
    };
    const agent = new Agent({
      sessionDir: session,
      resume: true,
      provider,
      configOverride: { workdir: work, apiBase: "http://x/v1", maxTurns: 5 },
      imageInput: () => true,
      imageBudgetBytes: 100,
    });
    agent.setGate(async () => "allow");
    const result = await agent.run();
    assert.equal(result.reply, "done");
    assert.equal(typeof content, "string");
    assert.ok(!Array.isArray(content));
    assert.match(String(content), /not attached/);
    assert.match(String(content), /image data/);
    assert.match(String(content), /transcript/);
    assert.ok(!String(content).includes("text description"), content);
  } finally {
    cleanup(root);
  }
});

test("the Responses transport sends an image tool result as input items and text as a string", async () => {  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "tool", tool_call_id: "c1", content: [
      { type: "text", text: "[read] x.png" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "auto" } },
    ] },
    { role: "tool", tool_call_id: "c2", content: "plain text" },
  ];
  let captured: Record<string, unknown> | null = null;
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const provider = new OpenAIResponsesProvider({
      apiKey: null,
      baseUrl: "https://example.test/v1",
      model: "test-model",
    });
    await provider.chat(messages, [], baseConfig(process.cwd()));
  } finally {
    globalThis.fetch = original;
  }
  assert.ok(captured, "the request body was captured");
  const input = (captured as unknown as { input: Array<Record<string, unknown>> }).input;
  const image = input.find((item) => item.call_id === "c1");
  assert.deepEqual(image?.output, [
    { type: "input_text", text: "[read] x.png" },
    { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "auto" },
  ]);
  const text = input.find((item) => item.call_id === "c2");
  assert.equal(text?.output, "plain text");
});

test("the Chat transport sends a tool result's image as a following user message", async () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "tool", tool_call_id: "c1", content: [
      { type: "text", text: "[read] x.png" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "auto" } },
    ] },
    { role: "tool", tool_call_id: "c2", content: "plain text" },
  ];
  let captured: Record<string, unknown> | null = null;
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const stream = `data: ${JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  try {
    const provider = new OpenAIChatProvider({ apiKey: null, baseUrl: "https://example.test/v1", model: "test-model" });
    await provider.chat(messages, [], baseConfig(process.cwd()));
  } finally {
    globalThis.fetch = original;
  }
  assert.ok(captured, "the request body was captured");
  const wire = (captured as unknown as { messages: Array<Record<string, unknown>> }).messages;
  // Chat Completions takes only text in a tool message, so the image rides in one user message
  // after the whole group of tool results; the transcript itself is untouched.
  assert.deepEqual(wire.map((row) => row.role), ["system", "tool", "tool", "user"]);
  assert.equal(wire[1].content, "[read] x.png\n[image]");
  assert.equal(wire[2].content, "plain text");
  assert.deepEqual(wire[3].content, [
    { type: "text", text: "Images returned by the tool call above:" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "auto" } },
  ]);
  // The transcript still has the image where the tool put it.
  assert.ok(Array.isArray(messages[1].content) && messages[1].content.some((part) => part.type === "image_url"));
});

test("a tracked file swapped for a symlink to a credential file is not read by grep", async (t) => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    if (!initRepo(work)) {
      t.skip("git is unavailable");
      return;
    }
    writeFile(work, "safe.txt", "hello\n");
    try {
      execFileSync("git", ["add", "safe.txt"], { cwd: work, stdio: "ignore" });
    } catch {
      t.skip("git could not add the file");
      return;
    }
    // `safe.txt` is in the index as an ordinary file; on disk it is replaced by a link to `.env`.
    writeFile(work, ".env", "SECRET_TOKEN=needle\n");
    fs.rmSync(path.join(work, "safe.txt"));
    try {
      fs.symlinkSync(path.join(work, ".env"), path.join(work, "safe.txt"), "file");
    } catch {
      t.skip("this platform or account cannot create a file symlink");
      return;
    }

    const grep = await call("grep", { pattern: "needle" }, work);
    assert.equal(grep.ok, true, grep.text);
    assert.ok(!grep.text.includes("SECRET_TOKEN"), grep.text);
    assert.ok(!grep.text.includes("safe.txt"), grep.text);
    assert.match(grep.text, /skipped [12] credential file\(s\)/);
  } finally {
    cleanup(root);
  }
});

test("write and edit refuse a link that reaches a credential file, and still allow naming one directly", async (t) => {
  const work = tempDir();
  try {
    writeFile(work, ".env", "TOKEN=one\n");
    try {
      fs.symlinkSync(path.join(work, ".env"), path.join(work, "notes.txt"), "file");
    } catch {
      t.skip("this platform or account cannot create a file symlink");
      return;
    }

    const write = await call("write", { path: "notes.txt", content: "TOKEN=two\n" }, work);
    assert.equal(write.ok, false, write.text);
    assert.match(write.text, /credential/);
    assert.equal(fs.readFileSync(path.join(work, ".env"), "utf8"), "TOKEN=one\n");

    // `edit` reads the file first: through a link onto a credential file it would answer whether a
    // guessed text is there, so it is refused before it reads.
    const edit = await call("edit", { path: "notes.txt", edits: [{ oldText: "TOKEN=one", newText: "TOKEN=two" }] }, work);
    assert.equal(edit.ok, false, edit.text);
    assert.match(edit.text, /credential/);
    assert.equal(fs.readFileSync(path.join(work, ".env"), "utf8"), "TOKEN=one\n");

    // Naming the credential file itself is still the person's own business.
    const direct = await call("write", { path: ".env", content: "TOKEN=two\n" }, work);
    assert.equal(direct.ok, true, direct.text);
    assert.equal(fs.readFileSync(path.join(work, ".env"), "utf8"), "TOKEN=two\n");
  } finally {
    cleanup(work);
  }
});

test("a credential's own name that is a link to another credential is refused too", async (t) => {
  const work = tempDir();
  try {
    writeFile(work, ".aws/credentials", "AWS_SECRET=one\n");
    try {
      fs.symlinkSync(path.join(work, ".aws", "credentials"), path.join(work, ".env"), "file");
    } catch {
      t.skip("this platform or account cannot create a file symlink");
      return;
    }
    // The card would say `.env` while `.aws/credentials` is what is read and written.
    const edit = await call("edit", { path: ".env", edits: [{ oldText: "AWS_SECRET=one", newText: "AWS_SECRET=two" }] }, work);
    assert.equal(edit.ok, false, edit.text);
    assert.match(edit.text, /credential/);
    assert.equal(fs.readFileSync(path.join(work, ".aws", "credentials"), "utf8"), "AWS_SECRET=one\n");

    const write = await call("write", { path: ".env", content: "OVERWRITTEN\n" }, work);
    assert.equal(write.ok, false, write.text);
    assert.equal(fs.readFileSync(path.join(work, ".aws", "credentials"), "utf8"), "AWS_SECRET=one\n");
  } finally {
    cleanup(work);
  }
});

test("a tracked folder swapped for a junction out of the workdir is not read by grep", async (t) => {
  if (process.platform !== "win32") {
    t.skip("a directory junction is a Windows facility");
    return;
  }
  const root = tempDir();
  const work = path.join(root, "work");
  const outside = path.join(root, "outside");
  fs.mkdirSync(work);
  fs.mkdirSync(outside);
  try {
    if (!initRepo(work)) {
      t.skip("git is unavailable");
      return;
    }
    writeFile(work, "sub/notes.txt", "hello\n");
    try {
      execFileSync("git", ["add", "sub/notes.txt"], { cwd: work, stdio: "ignore" });
    } catch {
      t.skip("git could not add the file");
      return;
    }
    writeFile(outside, "notes.txt", "SECRET_TOKEN=needle\n");
    fs.rmSync(path.join(work, "sub"), { recursive: true, force: true });
    try {
      fs.symlinkSync(outside, path.join(work, "sub"), "junction");
    } catch {
      t.skip("this account cannot create a directory junction");
      return;
    }

    const grep = await call("grep", { pattern: "needle" }, work);
    assert.equal(grep.ok, true, grep.text);
    assert.ok(!grep.text.includes("SECRET_TOKEN"), grep.text);
    assert.match(grep.text, /skipped \d+ link\(s\) pointing outside/);
  } finally {
    cleanup(root);
  }
});

test("a glob longer than the limit is refused, and find's output is capped", async () => {
  assert.throws(() => globMatcher("a".repeat(513)), /513 characters/);
  const work = tempDir();
  try {
    const dir = "d".repeat(100);
    for (let index = 0; index < 500; index += 1) {
      writeFile(work, `${dir}/${"f".repeat(40)}${index}.txt`, "x\n");
    }
    const find = await call("find", { pattern: "**/*.txt", limit: 2000 }, work);
    assert.equal(find.ok, true, find.text);
    // 500 paths of about 150 characters are well over 60 KB: the page is cut and says so.
    assert.match(find.text, /500 file\(s\) matched; showing \d+/);
    // The next offset is where the listed lines ended, so nothing shown is skipped by paging on.
    const shown = Number(/showing (\d+)/.exec(find.text)?.[1] ?? "0");
    assert.match(find.text, new RegExp(`next_offset ${shown}, offset_unit "file"`));
    assert.match(find.text, /output stopped at the 60 KB limit/);
    assert.ok(Buffer.byteLength(find.text, "utf8") < 70 * 1024, `output was ${Buffer.byteLength(find.text, "utf8")} bytes`);
  } finally {
    cleanup(work);
  }
});
