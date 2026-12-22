import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController } from "../src/controller.js";
import { runBuiltinTool } from "../src/tools/index.js";
import { SessionStore, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";
import { collectTurnSources, sourceDomain, sourcesOf } from "../desktop/renderer/src/lib/turn-sources.js";

const IdleProvider: Provider = {
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    if (isControllerCall(messages)) {
      return { content: "", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
    }
    return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
  },
};

test("controller: tool_end sources are sanitized, kept on the event and in the journal", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-turn-sources-"));
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  try {
    const store = new SessionStore(home);
    const rec = store.create(cwd);
    const controller = new SessionController({ id: rec.id, cwd: rec.cwd, store, provider: IdleProvider });
    const emitted: Array<Record<string, unknown>> = [];
    const off = controller.subscribe((ev) => emitted.push(ev));
    try {
      (controller as unknown as { onAgentEvent: (kind: string, data: unknown) => void }).onAgentEvent("tool_end", {
        name: "websearch",
        args: { command: "websearch {\"query\":\"q\"}" },
        output: "ok",
        ok: true,
        callId: "call-src-1",
        sources: [
          { title: "Example guide", url: "https://docs.example.test/guide?token=secret123" },
          { title: "Scripted", url: "javascript:alert(1)" },
          { title: 42, url: "https://bad.example.test" },
          { title: "Duplicate", url: "https://docs.example.test/guide?token=secret123" },
          { title: "notes.md", path: "src/notes.md" },
          { title: "notes again", path: "src/notes.md" },
        ],
      });
    } finally {
      off();
    }
    const end = emitted.find((ev) => ev.type === "tool_end") as { sources?: Array<{ title: string; url: string }> } | undefined;
    assert.ok(end, "tool_end was emitted");
    assert.deepEqual(end.sources, [
      { title: "Example guide", url: "https://docs.example.test/guide" },
    ], "only plain http(s) links survive, de-duplicated, with credential params stripped; local paths are not sources");

    const history = controller.history().find((ev) => ev.type === "tool") as { sources?: Array<{ title: string; url: string }> } | undefined;
    assert.deepEqual(history?.sources, end.sources, "a reloaded conversation keeps the sources");

    const journal = fs.readFileSync(path.join(store.dir(rec.id), "log", "journal.jsonl"), "utf8");
    assert.ok(journal.includes("https://docs.example.test/guide"), "the journal carries the source");
    assert.ok(!journal.includes("secret123"), "no credential-shaped query value reaches the journal");
    assert.ok(!journal.includes("notes.md"), "a local path is not written into source entries");
    controller.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("renderer sources: invalid entries are dropped, local paths are filtered, duplicates collapse, and a turn list is bounded", () => {
  assert.equal(sourcesOf(undefined), undefined);
  assert.equal(sourcesOf({ not: "array" }), undefined);
  assert.deepEqual(sourcesOf([
    { title: "A", url: "https://a.example/one" },
    { title: "A again", url: "https://a.example/one" },
    { title: "Bad scheme", url: "file:///etc/passwd" },
    { title: "No title", url: "https://b.example/two" },
    { title: 7, url: "https://c.example/three" },
    { title: "Creds", url: "https://alice:pw@d.example/path?token=SECRET&q=kept" },
    { title: "guide.md", path: "docs/guide.md" },
    { title: "guide again", path: "docs/guide.md" },
    { title: "empty", path: "   " },
    { title: "ctl\u0007path", path: "a\u0000b/c.txt" },
    { title: "shot.png", path: ".work/shot.png" },
    null,
  ]), [
    { title: "A", url: "https://a.example/one" },
    { title: "No title", url: "https://b.example/two" },
    { title: "Creds", url: "https://d.example/path?q=kept" },
  ], "old local-path entries are tolerated and filtered out of the source list");
  assert.equal(sourcesOf([{ title: "only a file", path: ".work/shot.png" }]), undefined, "a file-only list is no source list");

  const rows = [
    { kind: "tool", sources: [{ title: "First", url: "https://one.example/a" }, { title: "Shared", url: "https://shared.example/x" }] },
    { kind: "tool" },
    { kind: "assistant", sources: [{ title: "Not a tool", url: "https://ignored.example/" }] },
    { kind: "tool", sources: [{ title: "Shared again", url: "https://shared.example/x" }, { title: "Second", url: "https://two.example/b" }] },
    { kind: "tool", sources: [{ title: "read me", path: "README.md" }, { title: "read me again", path: "README.md" }] },
    { kind: "tool", sources: [{ title: "shot", path: ".work/shot.png" }, { title: "Third", url: "https://three.example/c" }] },
  ];
  assert.deepEqual(collectTurnSources(rows), [
    { title: "First", url: "https://one.example/a" },
    { title: "Shared", url: "https://shared.example/x" },
    { title: "Second", url: "https://two.example/b" },
    { title: "Third", url: "https://three.example/c" },
  ]);
  assert.deepEqual(collectTurnSources([{ kind: "assistant" }, { kind: "tool" }]), []);
  assert.equal(sourceDomain("https://www.example.com/path"), "example.com");
  assert.equal(sourceDomain("not a url"), "");

  const many = Array.from({ length: 30 }, (_, index) => ({
    kind: "tool",
    sources: [{ title: `S${index}`, url: `https://many.example/${index}` }],
  }));
  assert.equal(collectTurnSources(many).length, 12, "one turn shows at most twelve sources");
});

test("a successful read produces no source; a failed read produces none either", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-read-source-"));
  try {
    fs.writeFileSync(path.join(dir, "notes.md"), "hello\n");
    fs.writeFileSync(path.join(dir, "shot.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    const ok = await runBuiltinTool("read", { path: "notes.md" }, undefined, { workdir: dir });
    assert.equal(ok.ok, true, ok.text);
    assert.equal(ok.sources, undefined, "a text file the model read is not a source");
    const image = await runBuiltinTool("read", { path: "shot.png" }, undefined, { workdir: dir });
    assert.equal(image.ok, true, image.text);
    assert.equal(image.sources, undefined, "an image the model read is not a source either");
    const missing = await runBuiltinTool("read", { path: "missing.md" }, undefined, { workdir: dir });
    assert.equal(missing.ok, false);
    assert.equal(missing.sources, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
