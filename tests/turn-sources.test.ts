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
      { title: "notes.md", path: "src/notes.md" },
    ], "only plain http(s) links and local file paths survive, de-duplicated, with credential params stripped");

    const history = controller.history().find((ev) => ev.type === "tool") as { sources?: Array<{ title: string; url: string }> } | undefined;
    assert.deepEqual(history?.sources, end.sources, "a reloaded conversation keeps the sources");

    const journal = fs.readFileSync(path.join(store.dir(rec.id), "log", "journal.jsonl"), "utf8");
    assert.ok(journal.includes("https://docs.example.test/guide"), "the journal carries the source");
    assert.ok(!journal.includes("secret123"), "no credential-shaped query value reaches the journal");
    controller.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("renderer sources: invalid entries are dropped, duplicates collapse, and a turn list is bounded", () => {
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
    null,
  ]), [
    { title: "A", url: "https://a.example/one" },
    { title: "No title", url: "https://b.example/two" },
    { title: "Creds", url: "https://d.example/path?q=kept" },
    { title: "guide.md", path: "docs/guide.md" },
    { title: "ctl\u0007path", path: "ab/c.txt" },
  ]);

  const rows = [
    { kind: "tool", sources: [{ title: "First", url: "https://one.example/a" }, { title: "Shared", url: "https://shared.example/x" }] },
    { kind: "tool" },
    { kind: "assistant", sources: [{ title: "Not a tool", url: "https://ignored.example/" }] },
    { kind: "tool", sources: [{ title: "Shared again", url: "https://shared.example/x" }, { title: "Second", url: "https://two.example/b" }] },
    { kind: "tool", sources: [{ title: "read me", path: "README.md" }, { title: "read me again", path: "README.md" }] },
  ];
  assert.deepEqual(collectTurnSources(rows), [
    { title: "First", url: "https://one.example/a" },
    { title: "Shared", url: "https://shared.example/x" },
    { title: "Second", url: "https://two.example/b" },
    { title: "read me", path: "README.md" },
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

test("a successful read lists the local file as a source; a failed read lists nothing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-read-source-"));
  try {
    fs.writeFileSync(path.join(dir, "notes.md"), "hello\n");
    const ok = await runBuiltinTool("read", { path: "notes.md" }, undefined, { workdir: dir });
    assert.equal(ok.ok, true, ok.text);
    assert.deepEqual(ok.sources, [{ title: "notes.md", path: "notes.md" }]);
    const missing = await runBuiltinTool("read", { path: "missing.md" }, undefined, { workdir: dir });
    assert.equal(missing.ok, false);
    assert.equal(missing.sources, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
