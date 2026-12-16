import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { lineDiff } from "../src/diff.js";
import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { runBuiltinTool } from "../src/tools/index.js";

function hunksText(diff: ReturnType<typeof lineDiff>): string[] {
  return (diff?.hunks ?? []).flatMap((hunk) => hunk.lines);
}

test("lineDiff: a small edit yields one hunk with context and exact line numbers", () => {
  const before = ["one", "two", "three", "four", "five", "six", "seven"].join("\n");
  const after = ["one", "two", "THREE", "four", "five", "six", "seven"].join("\n");
  const diff = lineDiff("a.txt", before, after);
  assert.ok(diff);
  assert.equal(diff.path, "a.txt");
  assert.equal(diff.additions, 1);
  assert.equal(diff.deletions, 1);
  assert.equal(diff.truncated, false);
  assert.equal(diff.hunks.length, 1);
  const hunk = diff.hunks[0]!;
  assert.equal(hunk.oldStart, 1);
  assert.equal(hunk.newStart, 1);
  assert.deepEqual(hunksText(diff), [
    " one", " two", "-three", "+THREE", " four", " five", " six",
  ]);
  assert.equal(diff.hunks[0]!.oldLines, 6);
  assert.equal(diff.hunks[0]!.newLines, 6);
});

test("lineDiff: an unchanged file has no diff; a new file is all additions; a pure deletion is all removals", () => {
  assert.equal(lineDiff("a.txt", "same\n", "same\n"), null);
  const created = lineDiff("new.txt", "", "alpha\nbeta\n");
  assert.ok(created);
  assert.equal(created.additions, 2);
  assert.equal(created.deletions, 0);
  assert.deepEqual(hunksText(created), ["+alpha", "+beta"]);
  const emptied = lineDiff("old.txt", "alpha\nbeta\n", "");
  assert.ok(emptied);
  assert.equal(emptied.additions, 0);
  assert.equal(emptied.deletions, 2);
  assert.deepEqual(hunksText(emptied), ["-alpha", "-beta"]);
});

test("lineDiff: distant changes become separate hunks and one-line changes stay one hunk", () => {
  const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
  const changed = before.split("\n");
  changed[1] = "CHANGED 2";
  changed[28] = "CHANGED 29";
  const diff = lineDiff("a.txt", before, changed.join("\n"));
  assert.ok(diff);
  assert.equal(diff.hunks.length, 2, "a far-apart change opens a second hunk");
  assert.deepEqual(hunksText(diff).filter((line) => line.startsWith("+")), ["+CHANGED 2", "+CHANGED 29"]);
  // The first hunk keeps three context lines around line 2.
  assert.equal(diff.hunks[0]!.lines[0], " line 1");
  assert.equal(diff.hunks[0]!.lines.at(-1), " line 5");
});

test("lineDiff: large files are bounded to a coarse replacement and the counts still describe the change", () => {
  const before = Array.from({ length: 6_000 }, (_, i) => `old ${i}`).join("\n");
  const after = Array.from({ length: 6_000 }, (_, i) => `new ${i}`).join("\n");
  const diff = lineDiff("big.txt", before, after);
  assert.ok(diff);
  assert.equal(diff.additions, 6_000);
  assert.equal(diff.deletions, 6_000);
  assert.equal(diff.truncated, true, "the displayed lines are cut to the bound");
  const shown = hunksText(diff);
  assert.ok(shown.length <= 160, `at most 160 lines are carried, got ${shown.length}`);
  assert.equal(diff.hunks.length, 1);
});

test("lineDiff: the shown lines are capped even for many small hunks", () => {
  const before = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
  const after = before.split("\n").map((line, i) => (i % 4 === 0 ? `${line} changed` : line)).join("\n");
  const diff = lineDiff("many.txt", before, after);
  assert.ok(diff);
  assert.ok(diff.hunks.length <= 8, `at most 8 hunks, got ${diff.hunks.length}`);
  assert.ok(hunksText(diff).length <= 160);
  assert.equal(diff.truncated, true);
  assert.ok(diff.additions > 0 && diff.deletions > 0);
});

test("write and edit results carry a bounded diff, and a credential file carries none", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-tool-diff-"));
  try {
    const created = await runBuiltinTool("write", { path: "notes/diff-test.txt", content: "one\ntwo\n" }, undefined, { workdir: dir });
    assert.equal(created.ok, true);
    assert.equal(created.diff?.additions, 2);
    assert.equal(created.diff?.deletions, 0);
    assert.equal(created.diff?.path, "notes/diff-test.txt");

    const edited = await runBuiltinTool("edit", {
      path: "notes/diff-test.txt",
      edits: [{ oldText: "two", newText: "TWO" }],
    }, undefined, { workdir: dir });
    assert.equal(edited.ok, true);
    assert.equal(edited.diff?.additions, 1);
    assert.equal(edited.diff?.deletions, 1);
    assert.deepEqual(hunksText(edited.diff), [" one", "-two", "+TWO"]);

    const secret = await runBuiltinTool("write", { path: ".env", content: "TOKEN=abc\n" }, undefined, { workdir: dir });
    assert.equal(secret.ok, true);
    assert.equal(secret.diff, undefined, "a credential file's content is not shown in a diff");

    // An unchanged write returns no diff at all.
    const same = await runBuiltinTool("write", { path: "notes/diff-test.txt", content: "one\nTWO\n" }, undefined, { workdir: dir });
    assert.equal(same.ok, true);
    assert.equal(same.diff, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a write tool's diff travels on tool_end and stays out of the model's tool result", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-agent-diff-"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    let call = 0;
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        call += 1;
        if (call === 1) {
          return {
            content: null,
            toolCalls: [{ id: "c1", name: "write", arguments: { path: "a.txt", content: "hello\nworld\n" } }],
            usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 },
          };
        }
        return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 } };
      },
    };
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const agent = new Agent({
      sessionDir: path.join(dir, "session"),
      task: "write a file",
      provider,
      configOverride: { workdir: work, stallThreshold: 0 },
      onEvent: (kind, data) => events.push({ kind, data: data as Record<string, unknown> }),
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    const end = events.find((event) => event.kind === "tool_end" && event.data.name === "write")?.data;
    assert.ok(end);
    const diff = end.diff as { additions: number; deletions: number; hunks: Array<{ lines: string[] }> };
    assert.equal(diff.additions, 2);
    assert.deepEqual(diff.hunks[0]?.lines, ["+hello", "+world"]);
    // The model's own result stays the short text line it always was: the diff is display only.
    const toolMessage = agent.transcript.get().find((message: ChatMessage) => message.role === "tool");
    assert.equal(String(toolMessage?.content), "[write] a.txt: wrote 12 bytes.");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
