import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  RECENT_FILES_MAX,
  SUM_PREFIX,
  compactTranscript,
  insertRestoredMessage,
  isRestoredMessage,
  recentFilesMessage,
  recordRecentFile,
} from "../src/compact.js";
import { Agent, autoCompactThreshold } from "../src/agent.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import type { Provider } from "../src/provider.js";

const sys: ChatMessage = { role: "system", content: "system" };

let callId = 0;

function toolReply(name: string, args: Record<string, unknown>, promptTokens = 10): ModelReply {
  callId += 1;
  return {
    content: "",
    toolCalls: [{ id: `c${callId}`, name, arguments: args }],
    usage: { promptTokens, completionTokens: 5, cachedPromptTokens: 0 },
  };
}

function finalReply(promptTokens = 10, content = "done"): ModelReply {
  return { content, toolCalls: [], usage: { promptTokens, completionTokens: 5, cachedPromptTokens: 0 } };
}

class ScriptedProvider implements Provider {
  calls = 0;
  constructor(private readonly steps: ModelReply[]) {}
  async chat(): Promise<ModelReply> {
    const step = this.steps[this.calls];
    this.calls += 1;
    if (!step) throw new Error("no scripted reply left");
    return step;
  }
}

/** A conversation long enough for compaction to have something to fold. */
function historyItems(count: number): ChatMessage[] {
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < count; i += 1) items.push({ role: i % 2 ? "assistant" : "user", content: `m${i}` });
  return items;
}

const baseCfg = {
  workdir: "/tmp", stallThreshold: 0, stallHardStop: 1, compactionEnabled: true,
  compactionKeepRecent: 4, compactionMaxAttempts: 2, contextWindow: 200_000,
};

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeAgent(opts: {
  steps: ModelReply[];
  home: string;
  workdir: string;
}): { agent: Agent; events: Array<{ kind: string; data: Record<string, unknown> }> } {
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const agent = new Agent({
    sessionDir: path.join(opts.home, "session"),
    provider: new ScriptedProvider(opts.steps),
    home: opts.home,
    configOverride: { ...baseCfg, workdir: opts.workdir },
    onEvent: (kind, data) => events.push({ kind, data: (data ?? {}) as Record<string, unknown> }),
  });
  agent.transcript.replaceAll(historyItems(20));
  return { agent, events };
}

test("recordRecentFile: most recent first, one entry per path, capped at 20", () => {
  let files = recordRecentFile([], "/w/a.txt", 1);
  files = recordRecentFile(files, "/w/b.txt", 2);
  files = recordRecentFile(files, "/w/c.txt", 3);
  assert.deepEqual(files.map((f) => f.path), ["/w/c.txt", "/w/b.txt", "/w/a.txt"]);

  // Re-recording a file moves it to the front without a second entry.
  files = recordRecentFile(files, "/w/a.txt", 4);
  assert.deepEqual(files.map((f) => f.path), ["/w/a.txt", "/w/c.txt", "/w/b.txt"]);
  assert.equal(files.length, 3);
  assert.equal(files[0].at, 4, "the time is the newest touch");

  for (let i = 0; i < 30; i += 1) files = recordRecentFile(files, `/w/f${i}.txt`, i);
  assert.equal(files.length, RECENT_FILES_MAX);
  assert.equal(files[0].path, "/w/f29.txt", "the newest stays first");
});

test("recentFilesMessage: reads current content, truncates each file and caps the total", () => {
  const dir = tempDir("nexon-restore-");
  try {
    const big = path.join(dir, "big.txt");
    fs.writeFileSync(big, "x".repeat(30_000), "utf8");
    const small = path.join(dir, "small.txt");
    fs.writeFileSync(small, "small body", "utf8");

    const one = recentFilesMessage([{ path: big, at: 1 }], dir);
    assert.ok(one, "one readable file is restored");
    assert.equal(one!.restored, 1);
    assert.ok(one!.text.includes("[nexon] file: big.txt"), "the file is named");
    assert.ok(one!.text.length < 16_500, "each file is cut to about 16,000 characters");
    assert.ok(one!.text.includes("truncated"), "the cut is stated");

    const many = Array.from({ length: 5 }, (_, i) => {
      const file = path.join(dir, `many${i}.txt`);
      fs.writeFileSync(file, "y".repeat(30_000), "utf8");
      return { path: file, at: i };
    });
    const all = recentFilesMessage(many, dir);
    assert.ok(all);
    assert.equal(all!.restored, 5, "at most five files are restored");
    assert.ok(all!.text.length <= 81_000, `the total stays near 80,000 characters (${all!.text.length})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("recentFilesMessage: a file that is gone or unreadable is skipped", () => {
  const dir = tempDir("nexon-restore-");
  try {
    const kept = path.join(dir, "kept.txt");
    fs.writeFileSync(kept, "still here", "utf8");
    const gone = path.join(dir, "gone.txt");
    const message = recentFilesMessage([{ path: gone, at: 2 }, { path: kept, at: 1 }], dir);
    assert.ok(message, "the readable file is enough");
    assert.equal(message!.restored, 1);
    assert.ok(message!.text.includes("still here"));
    assert.ok(!message!.text.includes("gone.txt"), "the missing path is not named");
    assert.equal(recentFilesMessage([{ path: gone, at: 2 }], dir), null, "nothing readable means no message");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("recentFilesMessage: a file a link now takes outside the folder is not put back", () => {
  const dir = tempDir("nexon-restore-");
  const outside = tempDir("nexon-restore-outside-");
  try {
    const secret = path.join(outside, "config");
    fs.writeFileSync(secret, "outside the folder", "utf8");
    const inside = path.join(dir, "notes.txt");
    fs.writeFileSync(inside, "inside the folder", "utf8");
    // What the model read is replaced by a link to somewhere else before the fold.
    fs.rmSync(inside);
    fs.symlinkSync(secret, inside, "file");

    const message = recentFilesMessage([{ path: inside, at: 1 }], dir);
    assert.equal(message, null, "nothing from outside the working folder is carried into the context");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("recentFilesMessage: a file that holds something shaped like a credential is not put back", () => {
  const dir = tempDir("nexon-restore-");
  try {
    const plain = path.join(dir, "notes.txt");
    fs.writeFileSync(plain, "just notes", "utf8");
    const keyed = path.join(dir, "settings.json");
    // An ordinary name; the content is what a fold must not send to a provider. Synthetic, not a key.
    fs.writeFileSync(keyed, JSON.stringify({ token: "sk-ant-api03-" + "A".repeat(40) }), "utf8");

    const message = recentFilesMessage([{ path: keyed, at: 2 }, { path: plain, at: 1 }], dir);
    assert.ok(message, "the ordinary file is enough");
    assert.equal(message!.restored, 1);
    assert.ok(message!.text.includes("just notes"));
    assert.ok(!message!.text.includes("settings.json"), "the file with a key in it is not named");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("recentFilesMessage: nothing is put back when no room is left", () => {
  const dir = tempDir("nexon-restore-");
  try {
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "x".repeat(5_000), "utf8");
    assert.equal(recentFilesMessage([{ path: file, at: 1 }], dir, 0), null, "no room, no message");
    const small = recentFilesMessage([{ path: file, at: 1 }], dir, 1_000);
    assert.ok(small, "a little room still reads the file");
    assert.ok(small!.text.length < 1_400, `the file is cut to the room (${small!.text.length})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resetTranscript: clearing the conversation forgets recently read files so later folds do not bring them back", async () => {
  const home = tempDir("nexon-reset-recent-home-");
  const workdir = tempDir("nexon-reset-recent-work-");
  try {
    fs.writeFileSync(path.join(workdir, "before-clear.txt"), "secret old project detail\n", "utf8");
    const { agent } = makeAgent({
      home,
      workdir,
      steps: [toolReply("read", { path: "before-clear.txt" }), finalReply(10)],
    });
    await agent.run();
    const before = agent.restoreAfterFold([sys, { role: "user", content: "summary" }]);
    assert.ok(before.items.some(isRestoredMessage), "before clearing, a fold restores the file that was read");
    agent.resetTranscript();
    const after = agent.restoreAfterFold([sys, { role: "user", content: "summary" }]);
    assert.equal(after.restored, 0);
    assert.ok(!after.items.some(isRestoredMessage), "after resetTranscript, old files never re-enter via a fold");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("restoreAfterFold: a copy an earlier fold put back is replaced, not kept beside the new one", () => {
  const home = tempDir("nexon-restore-home-");
  const workdir = tempDir("nexon-restore-work-");
  try {
    const { agent } = makeAgent({ home, workdir, steps: [] });
    const old = { role: "user" as const, content: "[nexon] the current contents of the files this session read or changed most recently, re-read from disk after compacting the conversation. They replace earlier versions, including any the summary above kept.\n\n[nexon] file: a.txt\nold body" };
    assert.equal(isRestoredMessage(old), true);
    assert.equal(isRestoredMessage({ role: "user", content: "an ordinary message" }), false);

    const folded = agent.restoreAfterFold([sys, { role: "user", content: "[nexon] earlier conversation (compacted):\nsummary" }, old, { role: "assistant", content: "tail" }]);
    assert.equal(folded.restored, 0, "nothing was read in this session");
    assert.ok(!folded.items.some(isRestoredMessage), "the stale copy is gone");
    assert.equal(folded.items.length, 3, "the summary and the tail stay");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("restoreAfterFold: the re-read files leave the conversation room under the fold threshold", async () => {
  const home = tempDir("nexon-restore-home-");
  const workdir = tempDir("nexon-restore-work-");
  try {
    fs.writeFileSync(path.join(workdir, "big.txt"), "z".repeat(30_000), "utf8");
    const { agent } = makeAgent({
      home,
      workdir,
      steps: [toolReply("read", { path: "big.txt" }), finalReply(10)],
    });
    await agent.run();
    const threshold = autoCompactThreshold(200_000);
    const cap = Math.floor(threshold * 0.6);

    // A fold that leaves room: what is put back stays inside it, with room for the next reply.
    const roomy: ChatMessage[] = [sys, { role: "user", content: "y".repeat(300_000) }];
    const folded = agent.restoreAfterFold(roomy);
    assert.ok(folded.items.some(isRestoredMessage), "there was room for some of the file");
    const after = Math.round(JSON.stringify(folded.items).length / 4);
    assert.ok(after <= cap, `the conversation stays under the headroom (${after} of ${cap})`);

    // A fold that leaves none: nothing is put back at all.
    const tight: ChatMessage[] = [sys, { role: "user", content: "y".repeat(650_000) }];
    const none = agent.restoreAfterFold(tight);
    assert.equal(none.restored, 0);
    assert.ok(!none.items.some(isRestoredMessage), "no room, nothing re-read");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("restoreAfterFold: without a known window nothing is put back", () => {
  const home = tempDir("nexon-restore-home-");
  const workdir = tempDir("nexon-restore-work-");
  try {
    fs.writeFileSync(path.join(workdir, "big.txt"), "z".repeat(30_000), "utf8");
    const agent = new Agent({
      sessionDir: path.join(home, "session"),
      provider: new ScriptedProvider([]),
      home,
      configOverride: { ...baseCfg, workdir, contextWindow: 0 },
    });
    agent.transcript.replaceAll(historyItems(20));
    const folded = agent.restoreAfterFold([sys, { role: "user", content: "[nexon] earlier conversation (compacted):\nsummary" }]);
    assert.equal(folded.restored, 0, "a fold must make the conversation smaller, never larger");
    assert.ok(!folded.items.some(isRestoredMessage));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("insertRestoredMessage: sits after the summary, before the kept tail, without splitting a tool group", async () => {
  const items: ChatMessage[] = [sys];
  for (let i = 0; i < 10; i += 1) items.push({ role: i % 2 ? "assistant" : "user", content: `m${i}` });
  items.push({
    role: "assistant", content: null,
    tool_calls: [{ id: "tc1", name: "bash", arguments: { command: "echo hi", description: "x" } }],
  });
  items.push({ role: "tool", tool_call_id: "tc1", content: "hi" });
  const folded = await compactTranscript(items, 2);
  assert.ok(folded, "the conversation folded");
  const restored = insertRestoredMessage(folded!.items, "the restored files");
  assert.equal(restored[1], folded!.items[1], "the summary stays first");
  assert.deepEqual(restored[2], { role: "user", content: "the restored files" });
  assert.deepEqual(restored.slice(3), folded!.items.slice(2), "the kept tail keeps its order");
  const call = restored.findIndex((m) => m.role === "assistant" && m.tool_calls?.some((c) => c.id === "tc1"));
  assert.ok(call >= 0, "the tool call is kept");
  assert.equal(restored[call + 1]?.role, "tool", "its result still follows it");
  assert.equal(restored[call + 1]?.tool_call_id, "tc1");
});

test("agent: an automatic fold restores recently read and written files", async () => {
  const home = tempDir("nexon-restore-home-");
  const workdir = tempDir("nexon-restore-work-");
  try {
    fs.writeFileSync(path.join(workdir, "read-me.txt"), "alpha content", "utf8");
    const { agent, events } = makeAgent({
      home,
      workdir,
      steps: [
        toolReply("read", { path: "read-me.txt" }),
        toolReply("write", { path: "written.txt", content: "written body" }),
        finalReply(185_000),
      ],
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    const folded = events.filter((e) => e.kind === "compaction");
    assert.equal(folded.length, 1);
    assert.equal(folded[0].data.restored, 2, "both files were re-read");

    const items = agent.transcript.get();
    assert.ok(String(items[1]?.content ?? "").startsWith(SUM_PREFIX), "the summary is first");
    assert.equal(items[2]?.role, "user", "the restored files are a user message");
    const restored = String(items[2]?.content ?? "");
    assert.ok(restored.includes("alpha content"), "the read file's current content is back");
    assert.ok(restored.includes("written body"), "the written file's current content is back");
    assert.ok(restored.includes("replace"), "the message says it replaces older versions");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("agent: a file that vanished before the fold is skipped, and no message is added for it", async () => {
  const home = tempDir("nexon-restore-home-");
  const workdir = tempDir("nexon-restore-work-");
  try {
    fs.writeFileSync(path.join(workdir, "short-lived.txt"), "here for now", "utf8");
    fs.writeFileSync(path.join(workdir, "kept.txt"), "still here", "utf8");
    const { agent, events } = makeAgent({
      home,
      workdir,
      steps: [
        toolReply("read", { path: "short-lived.txt" }),
        toolReply("read", { path: "kept.txt" }),
        finalReply(185_000),
      ],
    });
    fs.rmSync(path.join(workdir, "short-lived.txt"));
    const result = await agent.run();
    assert.equal(result.status, "done");
    const folded = events.filter((e) => e.kind === "compaction");
    assert.equal(folded.length, 1);
    assert.equal(folded[0].data.restored, 1, "only the file still on disk is restored");
    const restored = String(agent.transcript.get()[2]?.content ?? "");
    assert.ok(restored.includes("still here"));
    assert.ok(!restored.includes("short-lived.txt"), "the missing file is not named");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("agent: a failed file tool is not restored and adds no message", async () => {
  const home = tempDir("nexon-restore-home-");
  const workdir = tempDir("nexon-restore-work-");
  try {
    const { agent, events } = makeAgent({
      home,
      workdir,
      steps: [
        toolReply("read", { path: "missing.txt" }),
        finalReply(185_000),
      ],
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    const folded = events.filter((e) => e.kind === "compaction");
    assert.equal(folded.length, 1);
    assert.equal(folded[0].data.restored, 0, "the failed read was not remembered");
    const items = agent.transcript.get();
    assert.ok(String(items[1]?.content ?? "").startsWith(SUM_PREFIX));
    assert.ok(!items.some((m) => String(m.content ?? "").includes("[nexon] file:")), "no restored-files message");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("agent: a fold with nothing read adds no restored-files message", async () => {
  const home = tempDir("nexon-restore-home-");
  const workdir = tempDir("nexon-restore-work-");
  try {
    const { agent, events } = makeAgent({ home, workdir, steps: [finalReply(185_000)] });
    await agent.run();
    const folded = events.filter((e) => e.kind === "compaction");
    assert.equal(folded.length, 1);
    assert.equal(folded[0].data.restored, 0);
    const items = agent.transcript.get();
    assert.equal(items[1]?.role, "user", "the summary is still first");
    assert.ok(!items.some((m) => String(m.content ?? "").includes("[nexon] file:")), "no restored-files message");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("controller: a manual fold restores the files and reports how many", async () => {
  const home = tempDir("nexon-restore-home-");
  const project = path.join(home, "workspaces", "task");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "note.txt"), "note body", "utf8");
  const provider = new ScriptedProvider([
    toolReply("read", { path: "note.txt" }),
    finalReply(10),
  ]);
  const running = await startServer({
    store: new SessionStore(home), provider, configOverride: { ...baseCfg, workdir: project },
  });
  try {
    const url = new URL(running.url);
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
    const made = await (await fetch(`${url.origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd: project }),
    })).json() as { id: string };
    const controller = running.hub.controller(made.id);
    assert.ok(controller, "the hub opened the session");
    const events: Array<Record<string, unknown>> = [];
    controller.subscribe((event) => events.push(event as Record<string, unknown>));
    controller.agent.transcript.replaceAll(historyItems(20));
    await controller.agent.send("go");

    const before = controller.agent.transcript.get();
    const folded = await controller.compact();
    assert.ok(folded, "the manual fold happened");
    const items = controller.agent.transcript.get();
    assert.ok(String(items[1]?.content ?? "").startsWith(SUM_PREFIX), "the summary is first");
    const restored = String(items[2]?.content ?? "");
    assert.ok(restored.includes("note body"), "the manual fold restored the file");
    assert.deepEqual(items.slice(3), before.slice(before.length - 4), "the kept tail is unchanged and follows the restore");

    const event = events.find((e) => e.type === "compaction");
    assert.ok(event, "the page was told");
    assert.equal(event!.restored, 1, "the event reports the restored count");
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
