import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 } };
}
class ScriptProvider implements Provider {
  i = 0;
  constructor(private scripts: ModelReply[]) {}
  async chat(): Promise<ModelReply> { return this.scripts[Math.min(this.i++, this.scripts.length - 1)]; }
}
function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-empty-")); }

test("empty reply: a single empty no-tool reply is retried, not treated as task completion", async () => {
  const dir = tmp();
  const provider = new ScriptProvider([reply(null), reply("All done.")]);
  const agent = new Agent({ sessionDir: path.join(dir, "s"), task: "t", provider,
    configOverride: { workdir: dir, stallThreshold: 0 } });
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.reply, "All done.");
  assert.equal(result.meta.modelCalls, 2, "the empty reply was retried, not accepted as completion");
  assert.equal(result.meta.emptyReplies, 0, "consecutive counter resets after a real reply");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("empty reply: 3 consecutive empty replies stop with status=empty_replies", async () => {
  const dir = tmp();
  const provider = new ScriptProvider([reply(""), reply(null), reply(null)]);
  const agent = new Agent({ sessionDir: path.join(dir, "s"), task: "t", provider,
    configOverride: { workdir: dir, stallThreshold: 0 } });
  const result = await agent.run();
  assert.equal(result.status, "empty_replies");
  assert.equal(result.meta.emptyReplies, 3);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("empty reply: a reply that only ran a server-side search is NOT an empty reply", async () => {
  const dir = tmp();
  // The provider searched on its own side and wrote nothing: the round is real work, and it has to
  // reach the transcript. Retrying it would run the same search again and drop what it found.
  const native = [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "nexon" } }];
  const provider = new ScriptProvider([
    { content: null, toolCalls: [], native, usage: { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 } },
  ]);
  const agent = new Agent({ sessionDir: path.join(dir, "s"), task: "t", provider,
    configOverride: { workdir: dir, stallThreshold: 0 } });
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.emptyReplies, 0);
  assert.equal(result.meta.modelCalls, 1, "the turn ended on that reply instead of asking again");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("empty reply: an empty reply accompanied by a tool call is NOT an empty reply", async () => {
  const dir = tmp();
  const tc = { id: "c1", name: "bash", arguments: { command: "echo hi > f.txt", description: "Write a file" } };
  const provider = new ScriptProvider([reply(null, [tc]), reply("done")]);
  const agent = new Agent({ sessionDir: path.join(dir, "s"), task: "t", provider,
    configOverride: { workdir: dir, stallThreshold: 0 } });
  const result = await agent.run();
  assert.equal(result.status, "done");
  assert.equal(result.meta.emptyReplies, 0);
  assert.ok(fs.existsSync(path.join(dir, "f.txt")));
  fs.rmSync(dir, { recursive: true, force: true });
});
