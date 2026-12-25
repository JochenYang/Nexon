import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { foldOldToolResults } from "../src/agent-context-utils.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };
const fake: Provider = { async chat(): Promise<ModelReply> { return { content: "done", toolCalls: [], usage }; } };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface Harness {
  agent: Agent;
  home: string;
  work: string;
  artifacts: string;
  run(name: string, args: Record<string, unknown>): Promise<{ content: unknown }>;
}

function make(): Harness {
  const home = tmp("nexon-readback-home-");
  const work = tmp("nexon-readback-work-");
  fs.writeFileSync(path.join(work, "note.txt"), "workspace note", "utf8");
  const sessionDir = path.join(home, "sess");
  const artifacts = path.join(sessionDir, "artifacts");
  fs.mkdirSync(artifacts, { recursive: true });
  fs.writeFileSync(path.join(artifacts, "art_0123456789abcdef0123.txt"), [
    "SAVED OUTPUT line 1",
    "SAVED OUTPUT line 2",
    "SAVED OUTPUT line 3",
    "SAVED OUTPUT line 4",
  ].join("\n"), "utf8");
  const agent = new Agent({
    sessionDir,
    home,
    provider: fake,
    configOverride: { workdir: work, stallThreshold: 0 },
  });
  agent.setGate(async () => "allow");
  const run = (name: string, args: Record<string, unknown>) =>
    (agent as unknown as {
      executeTool(tc: { id: string; name: string; arguments: Record<string, unknown> }, signal?: AbortSignal): Promise<{ content: unknown }>;
    }).executeTool({ id: `t_${name}_${Math.random().toString(36).slice(2)}`, name, arguments: args });
  return { agent, home, work, artifacts, run };
}

function text(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

/** Every way the path boundary says no: an absolute path outside all roots, `..`, `~`. */
const refused = /not allowed|only allowed|outside|refused/i;

test("read and grep can open a folded artifact inside the session's artifacts folder", async () => {
  const h = make();
  try {
    const file = path.join(h.artifacts, "art_0123456789abcdef0123.txt");
    const read = await h.run("read", { path: file });
    assert.match(text(read.content), /SAVED OUTPUT line 1/, `read opens the artifact: ${text(read.content)}`);
    // A bounded read continues from the next line, so a large saved output never lands whole.
    const piece = await h.run("read", { path: file, offset: 3, limit: 1 });
    assert.match(text(piece.content), /SAVED OUTPUT line 3/);
    assert.doesNotMatch(text(piece.content), /SAVED OUTPUT line 4/, "the limit is honoured");
    const grep = await h.run("grep", { pattern: "line 2", path: file });
    assert.match(text(grep.content), /line 2/, `grep searches the artifact: ${text(grep.content)}`);
  } finally {
    (h.agent as unknown as { dispose?: () => void }).dispose?.();
    fs.rmSync(h.home, { recursive: true, force: true });
    fs.rmSync(h.work, { recursive: true, force: true });
  }
});

test("the artifacts read root is read-only and cannot be escaped", async () => {
  const h = make();
  const outside = tmp("nexon-readback-outside-");
  const otherSession = tmp("nexon-readback-other-");
  let junction: string | null = null;
  let rootLink: string | null = null;
  try {
    // The content must not contain a word the refusal patterns match, or a leak would read as a refusal.
    fs.writeFileSync(path.join(outside, "secret.txt"), "PLANTED DATA 7f3a", "utf8");
    fs.mkdirSync(path.join(otherSession, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(otherSession, "artifacts", "other.txt"), "OTHER SESSION", "utf8");

    // `..` and `~` are refused before the disk is touched.
    const dotdot = path.join(h.artifacts, "..", "..", "credentials.json");
    assert.match(text((await h.run("read", { path: dotdot })).content), refused);
    assert.match(text((await h.run("read", { path: "~/.nexon/credentials.json" })).content), refused);

    // Another session's artifacts are not this session's.
    const other = path.join(otherSession, "artifacts", "other.txt");
    assert.match(text((await h.run("read", { path: other })).content), refused);

    // A junction planted inside the artifacts folder that leads outside is not followed.
    junction = path.join(h.artifacts, "escape");
    fs.symlinkSync(outside, junction, "junction");
    const viaJunction = text((await h.run("read", { path: path.join(junction, "secret.txt") })).content);
    assert.match(viaJunction, refused);
    assert.doesNotMatch(viaJunction, /PLANTED DATA/, "the planted file's text came back");

    // The root is read-only: write and edit never gain it.
    const target = path.join(h.artifacts, "written.txt");
    assert.match(text((await h.run("write", { path: target, content: "x" })).content), refused);
    assert.equal(fs.existsSync(target), false, "write did not create the file");
    assert.match(text((await h.run("edit", { path: path.join(h.artifacts, "art_0123456789abcdef0123.txt"), oldString: "line 1", newString: "x" })).content), refused);

    // Spelling the folder with another case still resolves to the same place on Windows.
    if (process.platform === "win32") {
      const cased = h.artifacts.replace(/[a-z]/g, (c) => c.toUpperCase());
      assert.match(text((await h.run("read", { path: path.join(cased, "art_0123456789abcdef0123.txt") })).content), /SAVED OUTPUT line 1/);
    }

    // An 8.3 short spelling of the same file resolves back into the root.
    const file = path.join(h.artifacts, "art_0123456789abcdef0123.txt");
    let short = "";
    try {
      short = execFileSync("cmd", ["/c", `for %I in ("${file}") do @echo %~sI`], { encoding: "utf8" }).trim();
    } catch { /* short names are not available here */ }
    if (short && short !== file && fs.existsSync(short)) {
      assert.match(text((await h.run("read", { path: short })).content), /SAVED OUTPUT line 1/, `short spelling ${short}`);
    }

    // The folder itself swapped for a junction to somewhere else is not a root any more.
    fs.rmSync(h.artifacts, { recursive: true, force: true });
    rootLink = h.artifacts;
    fs.symlinkSync(outside, rootLink, "junction");
    const viaRoot = text((await h.run("read", { path: path.join(rootLink, "secret.txt") })).content);
    assert.match(viaRoot, refused);
    assert.doesNotMatch(viaRoot, /PLANTED DATA/, "read followed the folder's link");
    const viaRootGrep = text((await h.run("grep", { pattern: "PLANTED", path: rootLink })).content);
    assert.match(viaRootGrep, refused);
    assert.doesNotMatch(viaRootGrep, /PLANTED DATA/, "grep followed the folder's link");
  } finally {
    if (rootLink) { try { fs.unlinkSync(rootLink); } catch { /* already gone */ } }
    if (junction) { try { fs.unlinkSync(junction); } catch { /* already gone */ } }
    (h.agent as unknown as { dispose?: () => void }).dispose?.();
    fs.rmSync(h.home, { recursive: true, force: true });
    fs.rmSync(h.work, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(otherSession, { recursive: true, force: true });
  }
});

test("a folded receipt tells the model how to read the saved text back with tools it has", () => {
  const dir = tmp("nexon-receipt-");
  try {
    const items: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "bash", arguments: { command: "ls", description: "x" } }] },
      { role: "tool", tool_call_id: "c1", content: "x".repeat(9000) },
      ...Array.from({ length: 30 }, (_, i) => ({ role: "user" as const, content: `m${i}` })),
    ];
    const folded = foldOldToolResults(items, { keepRecentItems: 24, minChars: 6000, sessionDir: dir });
    assert.equal(folded.changed, true);
    const receipt = String(folded.items[2]!.content);
    assert.match(receipt, /read\(path=/, "the receipt names the read tool");
    assert.match(receipt, /offset/, "and how to continue in pieces");
    assert.match(receipt, /grep\(/, "and how to search the saved file");
    assert.doesNotMatch(receipt, /GET /, "no HTTP route the model cannot call");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
