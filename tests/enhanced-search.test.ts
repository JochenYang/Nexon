import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import { saveSettings } from "../src/session.js";
import { runFind } from "../src/tools/find.js";
import { runGrep } from "../src/tools/grep.js";
import { runBuiltinTool } from "../src/tools/index.js";
import type { Config, ModelReply } from "../src/types.js";

function tempDir(prefix = "nexon-enhanced-search-"): string {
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

function initRepo(dir: string): boolean {
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: dir, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function withoutOverride<T>(name: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env[name];
  delete process.env[name];
  return run().finally(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

test("native grep produces the same result as the built-in search", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "a.txt", "alpha\nbeta\nthree\nfour\nfive\n");
    writeFile(work, "src/b.ts", "const needle = 1;\nneedle again\n");
    writeFile(work, "many.txt", Array.from({ length: 8 }, (_, index) => `needle ${index}`).join("\n") + "\n");
    await withoutOverride("NEXON_RG_PATH", async () => {
      const cases = [
        { pattern: "beta" },
        { pattern: "BETA", ignoreCase: true },
        { pattern: "three", context: 1 },
        { pattern: "needle", path: "many.txt", limit: 3 },
        { pattern: "needle", glob: "*.ts" },
        { pattern: "needle" },
        { pattern: "a.b", literal: true },
        { pattern: "a\\sb" },
      ];
      for (const args of cases) {
        const builtIn = await runGrep(args, { workdir: work });
        const native = await runGrep(args, { workdir: work, nativeSearch: true });
        assert.deepEqual(native, builtIn, `args ${JSON.stringify(args)}`);
      }
    });
  } finally {
    cleanup(root);
  }
});

test("native grep reports the same skipped files when they are part of the search", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "kept.txt", "needle\n");
    writeFile(work, "bin.dat", Buffer.from("needle\0binary"));
    writeFile(work, "large.txt", "needle\n" + "x".repeat(2 * 1024 * 1024));
    writeFile(work, ".env", "needle=secret\n");
    await withoutOverride("NEXON_RG_PATH", async () => {
      const builtIn = await runGrep({ pattern: "needle" }, { workdir: work });
      const native = await runGrep({ pattern: "needle" }, { workdir: work, nativeSearch: true });
      assert.deepEqual(native, builtIn);
      assert.match(native.text, /skipped 1 credential file\(s\)/);
      assert.match(native.text, /skipped 1 binary file\(s\)/);
      assert.match(native.text, /skipped 1 file\(s\) over 2 MB/);
      assert.ok(!native.text.includes("needle=secret"), native.text);
    });
  } finally {
    cleanup(root);
  }
});

test("native grep follows gitignore, skips guard folders and matches the deadline note", async (t) => {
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
    writeFile(work, ".nexon/hooks.json", "needle hidden\n");
    await withoutOverride("NEXON_RG_PATH", async () => {
      for (const args of [{ pattern: "needle" }, { pattern: "needle", path: ".nexon" }]) {
        const builtIn = await runGrep(args, { workdir: work });
        const native = await runGrep(args, { workdir: work, nativeSearch: true });
        assert.deepEqual(native, builtIn, `args ${JSON.stringify(args)}`);
      }
      assert.ok(!(await runGrep({ pattern: "needle" }, { workdir: work, nativeSearch: true })).text.includes("ignored.txt"));
      const timed = await runGrep({ pattern: "needle" }, { workdir: work, nativeSearch: true, overallTimeoutMs: 0 });
      assert.equal(timed.ok, true, timed.text);
      assert.match(timed.text, /overall limit/i);
    });
  } finally {
    cleanup(root);
  }
});

test("native grep falls back when the engine is missing or cannot express the pattern", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  const previous = process.env.NEXON_RG_PATH;
  try {
    writeFile(work, "a.txt", "lookahead needle\n");
    process.env.NEXON_RG_PATH = path.join(root, "no-such-ripgrep");
    const missing = await runGrep({ pattern: "lookahead needle" }, { workdir: work, nativeSearch: true });
    assert.equal(missing.ok, true, missing.text);
    assert.match(missing.text, /a\.txt:1: lookahead needle/);
    // Restore discovery and use a construct only the built-in JavaScript matcher accepts.
    delete process.env.NEXON_RG_PATH;
    const lookahead = await runGrep({ pattern: "(?<=lookahead )needle" }, { workdir: work, nativeSearch: true });
    assert.equal(lookahead.ok, true, lookahead.text);
    assert.match(lookahead.text, /a\.txt:1: lookahead needle/);
  } finally {
    if (previous === undefined) delete process.env.NEXON_RG_PATH;
    else process.env.NEXON_RG_PATH = previous;
    cleanup(root);
  }
});

test("native grep leaves regex syntax with different JS and Rust meaning to the built-in matcher", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "p.txt", "x:y\n123\nBETA\nfoo\n");
    await withoutOverride("NEXON_RG_PATH", async () => {
      const cases = [
        { pattern: "[[:digit:]]" },
        { pattern: "\\d+" },
        { pattern: "\\bBETA\\b" },
        { pattern: "(?<=x:)y" },
        { pattern: "(?:x|foo)y?" },
        { pattern: "[a-z]+" },
        { pattern: "^[A-Z]+$" },
      ];
      for (const args of cases) {
        const builtIn = await runGrep(args, { workdir: work });
        const native = await runGrep(args, { workdir: work, nativeSearch: true });
        assert.deepEqual(native, builtIn, `args ${JSON.stringify(args)}`);
      }
    });
  } finally {
    cleanup(root);
  }
});

test("native grep falls back when a matched file is not UTF-8 and may have used the match limit", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "a.dat", Buffer.concat([
      Buffer.from("needle\nneedle\nneedle\nneedle\nneedle\n"),
      Buffer.from([0xff]),
    ]));
    writeFile(work, "z.txt", "needle in utf8\n");
    await withoutOverride("NEXON_RG_PATH", async () => {
      const args = { pattern: "needle", limit: 2 };
      const builtIn = await runGrep(args, { workdir: work });
      const native = await runGrep(args, { workdir: work, nativeSearch: true });
      assert.match(builtIn.text, /z\.txt:1: needle in utf8/);
      assert.deepEqual(native, builtIn);
    });
  } finally {
    cleanup(root);
  }
});

test("native grep rechecks a matched file before reading and rendering it", async (t) => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "safe.txt", "needle in the safe file\n");
    writeFile(work, ".env", "SECRET_TOKEN=needle\n");
    await withoutOverride("NEXON_RG_PATH", async () => {
      const swapped = await runGrep({ pattern: "needle" }, {
        workdir: work,
        nativeSearch: true,
        nativeAfterScan: () => {
          // After the engine scanned the regular file and before the render reads it, the path
          // becomes a link to a credential file. Reading through it would echo the secret.
          fs.rmSync(path.join(work, "safe.txt"));
          try {
            fs.symlinkSync(path.join(work, ".env"), path.join(work, "safe.txt"), "file");
          } catch {
            t.skip("this platform or account cannot create a file symlink");
          }
        },
      });
      assert.equal(swapped.ok, true, swapped.text);
      assert.equal(swapped.text.includes("SECRET_TOKEN"), false, swapped.text);
      assert.equal(swapped.text.includes("safe.txt"), false, swapped.text);
      assert.match(swapped.text, /skipped [12] credential file\(s\)/);
    });
  } finally {
    cleanup(root);
  }
});

test("native grep honours an aborted turn and the runBuiltinTool option", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "kept.txt", "needle\n");
    const controller = new AbortController();
    controller.abort();
    const grep = await runBuiltinTool("grep", { pattern: "needle" }, controller.signal, { workdir: work, nativeSearch: true });
    assert.equal(grep.ok, false);
    assert.match(grep.text, /interrupted/);
    const result = await runBuiltinTool("grep", { pattern: "needle" }, undefined, { workdir: work, nativeSearch: true });
    assert.equal(result.ok, true, result.text);
    assert.match(result.text, /kept\.txt:1: needle/);
  } finally {
    cleanup(root);
  }
});

test("the enhanced search setting is frozen per session", async () => {
  const root = tempDir();
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      return { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
    },
  };
  const make = (name: string): Agent => new Agent({
    sessionDir: path.join(root, name),
    task: "x",
    provider,
    home,
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 1, stallThreshold: 0 } as Partial<Config>,
  });
  try {
    const first = make("first");
    assert.equal((first as unknown as { nativeSearchEnabled: boolean }).nativeSearchEnabled, true, "on unless turned off");
    saveSettings({ native_search: false }, home);
    assert.equal((first as unknown as { nativeSearchEnabled: boolean }).nativeSearchEnabled, true, "the open session keeps its value");
    const second = make("second");
    assert.equal((second as unknown as { nativeSearchEnabled: boolean }).nativeSearchEnabled, false, "a new session takes the saved value");
    saveSettings({ native_search: true }, home);
    const third = make("third");
    assert.equal((third as unknown as { nativeSearchEnabled: boolean }).nativeSearchEnabled, true);
  } finally {
    cleanup(root);
  }
});

test("native find keeps its output when the setting is on", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  try {
    writeFile(work, "a.ts", "a");
    writeFile(work, "src/b.ts", "b");
    await withoutOverride("NEXON_BFS_PATH", async () => {
      const builtIn = await runFind({ pattern: "**/*.ts" }, { workdir: work });
      const native = await runFind({ pattern: "**/*.ts" }, { workdir: work, nativeSearch: true });
      assert.deepEqual(native, builtIn);
    });
  } finally {
    cleanup(root);
  }
});
