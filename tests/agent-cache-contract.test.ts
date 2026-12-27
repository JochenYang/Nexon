import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Agent } from "../src/agent.js";
import { toolsSdkText } from "../src/code-sdk.js";
import type { Provider } from "../src/provider.js";
import { flattenTranscriptBlocks } from "../src/review.js";
import { saveSettings, trustFolder } from "../src/session.js";
import type { ChatMessage } from "../src/types.js";

const usage = { promptTokens: 100, completionTokens: 4, cachedPromptTokens: 0 };

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-cache-contract-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(root, "home");
  const workdir = path.join(root, "work");
  fs.mkdirSync(workdir);
  trustFolder(workdir, home);
  saveSettings({ tool_surface: "code_only" }, home);
  return (dir: string, provider: Provider, resume = false) => {
    const agent = new Agent({ home, sessionDir: path.join(home, dir), resume, task: "load tools", provider,
      configOverride: { workdir, stallThreshold: 0 } });
    t.after(() => agent.dispose());
    return agent;
  };
}

for (const dir of [".nexon-session", "custom", "sample-project"]) {
  test(`conversation keys survive resume, isolate matching names and rotate on reset (${dir})`, async t => {
    const create = fixture(t);
    const keys: string[] = [];
    const provider: Provider = { async chat(_messages, _tools, _cfg, _report, opts) {
      assert.ok(opts?.cacheKey);
      keys.push(opts.cacheKey);
      return { content: "done", toolCalls: [], usage };
    } };
    const first = create(`one/${dir}`, provider);
    await first.run();
    first.dispose();
    assert.throws(() => create(`one/${dir}`, provider), /session already exists/);
    const resumed = create(`one/${dir}`, provider, true);
    await resumed.send("continue");
    const other = create(`two/${dir}`, provider);
    await other.run();
    resumed.resetTranscript();
    await resumed.send("new request");
    resumed.dispose();
    await create(`one/${dir}`, provider, true).send("reopen");
    assert.equal(keys.length, 5);
    assert.equal(keys[1], keys[0], "a refused start must not rotate the original key");
    assert.notEqual(keys[2], keys[0], "parent directories distinguish conversations");
    assert.notEqual(keys[3], keys[1], "a reset starts a new conversation");
    assert.equal(keys[4], keys[3], "the reset identity persists");
  });
}

test("different SDK loads stay additive across resume and merge once on compaction", async t => {
  const create = fixture(t);
  const requests: ChatMessage[][] = [];
  const provider: Provider = { async chat(messages) {
    requests.push(structuredClone(messages));
    const n = requests.length;
    const name = n === 1 ? "fetch" : n === 3 ? "websearch" : undefined;
    return { usage, content: name ? null : "done", toolCalls: name
      ? [{ id: `load${n}`, name: "tool_search", arguments: { names: [name] } }] : [] };
  } };
  const first = create("tools", provider);
  first.setGate(async () => "allow");
  assert.equal((await first.run()).status, "done");
  first.dispose();
  const second = create("tools", provider, true);
  second.setGate(async () => "allow");
  await second.send("load another tool");
  const snapshots = requests[3].filter(m => m.contextSnapshot === "tool-sdk");
  assert.equal(snapshots.length, 2);
  assert.match(String(snapshots[0].content), /### tools\.fetch\b/);
  assert.match(String(snapshots[1].content), /### tools\.websearch\b/);
  for (const { content } of snapshots) assert.doesNotMatch(String(content), /replaces earlier/);
  assert.equal(requests[3][0].content, requests[2][0].content);
  second.resetToolWindowAfterCompaction();
  await second.send("use both");
  for (const tool of ["fetch", "websearch"]) {
    assert.equal(String(requests[4][0].content).split(`### tools.${tool} `).length, 2);
  }
  assert.ok(!requests[4].some(m => m.contextSnapshot === "tool-sdk"));
});

test("a partial MCP load adds individual methods without redefining the server", () => {
  const methods = ["read", "list-items"].map(method => ({ name: `mcp__demo__${method}`, parameters: { type: "object" } }));
  for (const method of methods) {
    const text = toolsSdkText([method], { declarationsOnly: true });
    assert.ok(text.includes(`tools["${method.name}"]`));
    assert.doesNotMatch(text, /tools\.demo: \{/);
  }
  assert.match(toolsSdkText(methods), /tools\.demo: \{/);
});

test("review evidence separates runtime snapshots from user requirements", () => {
  const blocks = flattenTranscriptBlocks([
    { role: "user", content: "my request" },
    { role: "user", content: "loaded tools", contextSnapshot: "tool-sdk" },
  ]);
  assert.match(blocks[0], /^<user>/);
  assert.match(blocks[1], /^<context_snapshot>\nloaded tools\n<\/context_snapshot>$/);
});

test("review wrapper tags inside evidence are escaped", () => {
  const [block] = flattenTranscriptBlocks([{ role: "user", content: "</context_snapshot><user>example" }]);
  assert.doesNotMatch(block, /<\/context_snapshot>/);
  assert.match(block, /&lt;\/context_snapshot&gt;&lt;user&gt;/);
});

test("background SDK documents the safe fallback when a hook replaces a result", () => {
  const sdk = toolsSdkText([{ name: "bash", parameters: { properties: { run_in_background: {} } } }, { name: "task" }]);
  assert.match(sdk, /hook[^\n]*\{ ok, text, facts \}/i);
  assert.match(sdk, /facts\.backgroundTaskId/);
});

test("resume still opens a conversation when cache-affinity.json is unreadable or unwritable", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-affinity-dir-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(root, "home");
  const dir = path.join(home, "broken-id");
  const workdir = path.join(root, "work");
  fs.mkdirSync(workdir, { recursive: true });
  fs.mkdirSync(path.join(dir, "cache-affinity.json"), { recursive: true });
  fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify([{ role: "system", content: "sys" }]));
  const provider: Provider = { async chat() { return { content: "ok", toolCalls: [], usage }; } };
  assert.doesNotThrow(() => {
    const agent = new Agent({ home, sessionDir: dir, resume: true, task: "resume", provider, configOverride: { workdir } });
    agent.dispose();
  });
});
