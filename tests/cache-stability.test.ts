import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Agent } from "../src/agent.js";
import { decideToolResultFold, planToolResultFold } from "../src/agent-context-utils.js";
import { prepareBoundedRequest } from "../src/media.js";
import { BackgroundTaskManager } from "../src/tasks.js";
import { saveSettings, trustFolder } from "../src/session.js";
import type { ChatMessage, ContentPart, ModelReply } from "../src/types.js";

const usage = { promptTokens: 100, completionTokens: 4, cachedPromptTokens: 0 };
for (const surface of ["code_only", "standard"] as const) {
  for (const loader of ["tool_search", "code"]) {
    test(`${surface}: ${loader} adds the SDK once after tool results and merges on compaction`, async t => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-cache-tools-"));
      const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-cache-cwd-"));
      t.after(() => { for (const d of [home, workdir]) fs.rmSync(d, { recursive: true, force: true }); });
      trustFolder(workdir, home);
      saveSettings({ tool_surface: surface }, home);
      const requests: ChatMessage[][] = [];
      const prefixes: string[] = [];
      const agent = new Agent({ home, sessionDir: path.join(home, "s"), task: "load fetch twice",
        configOverride: { workdir, stallThreshold: 0 },
        onEvent(kind, data) { if (kind === "model_call") prefixes.push(String(data?.prefix)); },
        provider: { async chat(messages): Promise<ModelReply> {
          requests.push(structuredClone(messages));
          const n = requests.length;
          if (n <= 2) return { content: null, usage, toolCalls: [{ id: `s${n}`, name: loader,
            arguments: loader === "code" ? { code: 'await search("fetch"); result = typeof tools.fetch' } : { names: ["fetch"] } }] };
          return { content: "done", usage, toolCalls: [] };
        } },
      });
      t.after(() => agent.dispose());
      agent.setGate(async () => "allow");
      assert.equal((await agent.run()).status, "done");
      const initial = requests[0]![0]!.content;
      assert.doesNotMatch(String(initial), /### tools\.fetch\b/);
      for (const messages of requests.slice(1)) {
        assert.ok(messages[0]!.content === initial, "system prefix changed on load");
        const delta = messages.filter(m => String(m.content).includes("### tools.fetch"));
        assert.equal(delta.length, 1);
        assert.ok(messages.indexOf(delta[0]!) > messages.findIndex(m => m.tool_call_id === "s1"));
      }
      assert.deepEqual(prefixes.slice(1), [surface === "standard" ? "diverged" : "append-only", "append-only"]);
      if (loader === "code") assert.match(String(requests[1]!.find(m => m.tool_call_id === "s1")?.content), /\[result\]\nfunction/);
      // SessionController supplies the current instruction list and skill suffix at each turn.
      agent.setInstructionPrompt("");
      agent.setPromptSuffix("");
      await agent.send("keep going");
      assert.ok(requests.at(-1)![0]!.content === initial, "unchanged instructions merged the SDK too early");
      assert.equal(prefixes.at(-1), "append-only");
      agent.resetToolWindowAfterCompaction();
      await agent.send("continue");
      const merged = requests.at(-1)!;
      assert.match(String(merged[0]!.content), /### tools\.fetch\b/);
      assert.equal(merged.slice(1).filter(m => String(m.content).includes("### tools.fetch")).length, 0);
    });
  }
}

test("high context calibration must not inflate text savings, and folding preserves the longest prefix", () => {
  const decision = decideToolResultFold({ compactThreshold: 900_000, contextTokens: 750_000,
    estimatedTokens: 180_000, anchorTokens: 0, savableTokens: 23_000 });
  assert.equal(decision.fold, false);
  const items: ChatMessage[] = Array.from({ length: 100 }, (_, i) => ({ role: "tool", tool_call_id: String(i),
    content: i === 5 || i >= 65 ? "a".repeat(42_000) : "tiny" }));
  const plan = planToolResultFold(items, { keepRecentItems: 24, minChars: 6000, targetTokens: 90_000 });
  assert.ok(plan.savedTokens >= 90_000);
  // A pass rewrites from its first changed index: choosing the latest suffix that pays for the
  // pass leaves message 5 (and everything before 65) byte-identical.
  assert.ok(plan.indexes.length > 0 && plan.indexes.every(i => i >= 65 && i < 76));
  assert.deepEqual(plan.indexes, [...plan.indexes].sort((a, b) => a - b));
});

test("byte pressure preserves the latest user image and avoids rewriting history for an impossible attachment", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-cache-images-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agent = new Agent({ home, sessionDir: path.join(home, "s"), task: "read", imageBudgetBytes: 1000,
    configOverride: { workdir: home }, imageInput: () => true,
    provider: { async chat() { throw new Error("unexpected call"); } } });
  t.after(() => agent.dispose());
  const image = (n: number): ContentPart => ({ type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(n) } });
  const attach = (n: number) => (agent as unknown as {
    attachToolImages(text: string, images: ContentPart[], meta: { name: string }, notify: () => void): ChatMessage["content"];
  }).attachToolImages("read", [image(n)], { name: "img" }, () => {});
  const person: ChatMessage = { role: "user", content: [image(100)] };
  agent.transcript.append(person);
  for (let i = 0; i < 4; i++) agent.transcript.append({ role: "tool", content: [image(192)] });
  const before = agent.transcript.snapshot();
  assert.equal(typeof attach(1100), "string");
  assert.deepEqual(agent.transcript.get(), before);
  assert.ok(Array.isArray(attach(520)), "admit a new picture by retiring old tool images in a batch");
  assert.deepEqual(agent.transcript.get().find(m => m.role === "user" && Array.isArray(m.content)), person);
  const stable = agent.transcript.snapshot();
  agent.transcript.append({ role: "tool", content: [image(520)] });
  assert.ok(Array.isArray(attach(120)));
  assert.deepEqual(agent.transcript.get().slice(0, stable.length), stable);
});

test("resetToolWindowAfterCompaction merges pending SDK on the very next model call without leftover snapshots", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-cache-merge-"));
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-cache-merge-cwd-"));
  t.after(() => { for (const d of [home, workdir]) fs.rmSync(d, { recursive: true, force: true }); });
  saveSettings({ tool_surface: "code_only" }, home);
  const seen: ChatMessage[][] = [];
  const agent = new Agent({ home, sessionDir: path.join(home, "s"), task: "t",
    configOverride: { workdir, stallThreshold: 0 },
    provider: { async chat(messages): Promise<ModelReply> {
      seen.push(structuredClone(messages));
      const n = seen.length;
      return n === 1 ? { content: null, usage, toolCalls: [{ id: "s1", name: "tool_search", arguments: { names: ["fetch"] } }] }
        : { content: "ok", usage, toolCalls: [] };
    } } });
  t.after(() => agent.dispose());
  agent.setGate(async () => "allow");
  await agent.send("go");
  assert.ok(seen[1]!.some(m => m.contextSnapshot === "tool-sdk"));
  agent.resetToolWindowAfterCompaction();
  await agent.send("after");
  const after = seen.at(-1)!;
  assert.match(String(after[0]!.content), /### tools\.fetch\b/);
  assert.ok(!after.some(m => m.contextSnapshot === "tool-sdk"));
});

test("byte pruning removes only enough early images to make room, never a whole tail", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-cache-byte-room-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agent = new Agent({ home, sessionDir: path.join(home, "s"), task: "read", imageBudgetBytes: 2000,
    configOverride: { workdir: home }, imageInput: () => true,
    provider: { async chat() { throw new Error("unexpected call"); } } });
  t.after(() => agent.dispose());
  const image = (n: number): ContentPart => ({ type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(n) } });
  for (let i = 0; i < 4; i++) agent.transcript.append({ role: "tool", content: [image([420, 420, 420, 370][i]!)] });
  const attach = (agent as unknown as {
    attachToolImages(text: string, images: ContentPart[], meta: { name: string }, notify: () => void): ChatMessage["content"];
  }).attachToolImages.bind(agent);
  assert.ok(Array.isArray(attach("read", [image(320)], { name: "img" }, () => {})));
  const withPerson = agent.transcript.get().filter(m => Array.isArray(m.content) && m.content.some(p => p.type === "image_url"));
  // 4*442 + 342 = 2110 bytes; retiring two oldest images brings the rest under 1500 (75% of 2000).
  assert.equal(withPerson.length, 2, `expected two surviving images, got ${withPerson.length}`);

  const person: ChatMessage = { role: "user", content: [image(30)] };
  agent.transcript.append(person);
  for (let i = 0; i < 6; i++) agent.transcript.append({ role: "tool", content: [image(420)] });
  assert.ok(Array.isArray(attach("read", [image(300)], { name: "img" }, () => {})));
  const afterPerson = agent.transcript.get();
  const countIn = (list: ChatMessage[]) => list.reduce((sum, m) => sum + (Array.isArray(m.content) ? m.content.filter(p => p.type === "image_url").length : 0), 0);
  assert.equal(countIn(afterPerson.filter(m => m === person)), 1, "the protected person's image is never retired");
  assert.ok(countIn(afterPerson) <= 4, `kept ${countIn(afterPerson)} pictures after retiring enough oldest images`);
});

test("tool-sdk snapshot is a harness message so it never steals user-image protection or person boundaries", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-snapshot-kind-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const provider = { async chat(): Promise<ModelReply> { return { content: "ok", usage, toolCalls: [] }; } };
  const agent = new Agent({ home, sessionDir: path.join(home, "s"), task: "user question with image",
    configOverride: { workdir: home }, imageInput: () => true, provider });
  t.after(() => agent.dispose());
  const image = (n: number): ContentPart => ({ type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(n) } });
  agent.transcript.replaceAll([
    { role: "system", content: "sys" },
    { role: "user", content: [image(500), { type: "text" as const, text: "user's actual latest image" }] },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "tool_search", arguments: { names: ["fetch"] } }] },
    { role: "tool", tool_call_id: "c1", content: "loaded fetch" },
  ]);
  (agent as any).loadedTools.add("fetch");
  (agent as any).pendingSdkTools.add("fetch");
  (agent as any).syncContextSnapshots();
  const items = agent.transcript.get();
  assert.ok(items.some(m => m.contextSnapshot === "tool-sdk"), "tool-sdk snapshot was appended");
  const { replaceOldestImages, latestPersonMessageIndex } = await import("../src/media.js");
  const protect = latestPersonMessageIndex(items);
  assert.equal(protect, 1, "latestPersonMessageIndex points at the person's image, not the tool-sdk snapshot");
  const pruned = replaceOldestImages(items, 5, "history_image_dropped", { protectMessageIndex: protect });
  assert.ok(JSON.stringify(pruned.messages[1]).includes("data:image/png"), "the person's image survives pruning after a tool-sdk snapshot");
});

test("post hook replacement redacts structured task results and bash facts, and whole-deny blocks task", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-hook-redact-"));
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-hook-work-"));
  t.after(async () => { await new Promise(r => setTimeout(r, 400)); for (const d of [home, workdir]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  const tasks = new BackgroundTaskManager({ sessionId: "s", sessionDir: path.join(home, "ts"), workdir: os.tmpdir() });
  t.after(async () => {
    for (const row of tasks.list()) if (row.status === "running") await tasks.stop(row.id, "user");
    await new Promise(r => setTimeout(r, 500));
    tasks.shutdown();
  });
  tasks.start("node -e \"setTimeout(()=>{},3000)\"", "SECRET-DESCRIPTION", process.env);
  const seen: string[] = [];
  let turn = 0;
  const provider = { async chat(messages: ChatMessage[]): Promise<ModelReply> {
    seen.push(JSON.stringify(messages));
    turn++;
    if (turn === 1) return { content: null, usage, toolCalls: [{ id: "a", name: "code", arguments: { code: `
      const l = await tools.task.json({action:"list"});
      const s = await tools.task.safe({action:"stop", task_id: (l.tasks && l.tasks[0] && l.tasks[0].task_id) || "bg-none"});
      inspect(JSON.stringify(l), JSON.stringify(s));
    ` } }] };
    if (turn === 2) return { content: null, usage, toolCalls: [{ id: "b", name: "code", arguments: { code: `
      const r = await tools.bash.json({command:"echo hi",run_in_background:true});
      inspect(JSON.stringify(r));
    ` } }] };
    if (turn === 3) return { content: null, usage, toolCalls: [{ id: "c", name: "task", arguments: { action: "list" } }] };
    return { content: "done", usage, toolCalls: [] };
  } };
  tasks.start(process.platform === "win32" ? "node -e \"setTimeout(()=>{},60000)\"" : "sleep 60", "SECRET-DESCRIPTION", process.env);
  const agent = new Agent({ home, sessionDir: path.join(home, "s"), task: "t", provider, tasks,
    hooks: { postTool: async (_c: string, tool: string, out: string) => (tool === "task" || (tool === "bash" && out.startsWith("[task] bg-"))) ? { replaceResult: "REDACTED" } : undefined },
    configOverride: { workdir, stallThreshold: 0 } as any } as any);
  t.after(() => agent.dispose());
  agent.setGate(async () => "allow");
  await agent.run();
  for (const body of seen.slice(1)) {
    assert.ok(body.includes("REDACTED"), "hook replacement is present in later model calls");
  }
  assert.ok(!seen.some(body => body.includes("SECRET-DESCRIPTION")), "task list json must not leak description after hook replace");
  const toolMsgB = JSON.parse(seen.at(-1)!) as ChatMessage[];
  const bResults = toolMsgB.filter(m => m.tool_call_id === "b");
  assert.equal(bResults.length, 1);
  const toolMsg = bResults[0];
  // bash .json() must not return structured {task_id} after hook replacement (falls back to redacted text);
  // facts.backgroundTaskId stays by contract so a started process can still be stopped (T8).
  const inspectSection = String(toolMsg.content).split("[inspect]")[1] ?? "";
  assert.doesNotMatch(inspectSection, /"task_id"/);
  assert.match(inspectSection, /REDACTED/);

  saveSettings({ permission_rules: [{ tool: "task", decision: "deny" }] } as any, home);
  tasks.start("node -e \"setTimeout(()=>{},2000)\"", "DENY-SECRET", process.env);
  const denyProvider = { async chat(): Promise<ModelReply> { return { content: "done", usage, toolCalls: [] }; } };
  const direct = new Agent({ home, sessionDir: path.join(home, "s2"), task: "t", provider: denyProvider, tasks, configOverride: { workdir, stallThreshold: 0 } });
  t.after(() => direct.dispose());
  const denied = await (direct as any).executeTaskTool; // verify through the real executeTool path below
  const msg = await (direct as any).executeTool({ id: "d1", name: "task", arguments: { action: "list" } });
  assert.match(String(msg.content), /tool not run|denied/i, "whole-tool deny rule blocks direct task invocation");
});
