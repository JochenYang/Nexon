import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { BRANCH_SUMMARY_FILE, BRANCH_SUMMARY_PREFIX, readBranchSummaryMetadata } from "../src/compact.js";
import { createSideSession, forkSession, verifyForkBoundary } from "../src/fork.js";
import { SessionController } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

function fileMap(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (folder: string, relative: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      const key = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, key);
      else out.set(key, fs.readFileSync(full).toString("base64"));
    }
  };
  walk(dir, "");
  return out;
}

interface Fixture {
  store: SessionStore;
  work: string;
  id: string;
  dir: string;
  transcript: ChatMessage[];
}

function fixture(root: string): Fixture {
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  const dir = store.dir(record.id);
  const transcript: ChatMessage[] = [
    { role: "system", content: "system" },
    { role: "user", content: "first question" },
    { role: "assistant", content: "first answer" },
    { role: "user", content: "second question" },
    { role: "assistant", content: "second answer" },
  ];
  const events = [
    JSON.stringify({ type: "user", text: "first question", at: 1 }),
    JSON.stringify({ type: "assistant", text: "first answer", at: 2 }),
    JSON.stringify({ type: "turn_end", status: "done", at: 3 }),
    JSON.stringify({ type: "user", text: "second question", at: 4 }),
    JSON.stringify({ type: "assistant", text: "second answer", at: 5 }),
    JSON.stringify({ type: "turn_end", status: "done", at: 6 }),
  ];
  fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify(transcript, null, 1) + "\n", "utf8");
  fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), events.join("\n") + "\n", "utf8");
  return { store, work, id: record.id, dir, transcript };
}

test("branch summary: off by default, preserving the exact fork boundary and transcript", () => {
  const root = tmp("nexon-branch-summary-off-");
  try {
    const f = fixture(root);
    const forked = forkSession(f.store, f.id, 2);
    const dir = f.store.dir(forked.id);
    assert.equal(fs.existsSync(path.join(dir, BRANCH_SUMMARY_FILE)), false);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, "transcript.json"), "utf8")) as ChatMessage[],
      f.transcript.slice(0, 3),
    );
    assert.equal(verifyForkBoundary(f.store, forked.id).ok, true);
  } finally {
    cleanup(root);
  }
});

test("branch summary: fork records the summarizer's text, keeps boundary valid and never touches the parent", () => {
  const root = tmp("nexon-branch-summary-fork-");
  try {
    const f = fixture(root);
    const before = fileMap(f.dir);
    let seen: ChatMessage[] = [];
    const forked = forkSession(f.store, f.id, 2, undefined, {
      branchSummary: {
        summarizer: (items) => {
          seen = items;
          return "The left branch answered a second question.";
        },
      },
    });
    const made = f.store.get(forked.id)!;
    assert.equal(made.fork_boundary?.messages, 3, "the inherited boundary still counts only inherited messages");
    assert.equal(verifyForkBoundary(f.store, forked.id).ok, true);
    assert.deepEqual(seen.map((item) => item.role), ["user", "assistant"]);
    assert.ok(seen.some((item) => item.content === "second question"), "the summarizer saw what was left behind");

    const dir = f.store.dir(forked.id);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, "transcript.json"), "utf8")) as ChatMessage[],
      f.transcript.slice(0, 3),
      "the inherited transcript is unchanged; the summary lives in metadata, not the prefix",
    );
    const metadata = readBranchSummaryMetadata(dir);
    assert.ok(metadata);
    assert.equal(metadata!.version, 1);
    assert.equal(metadata!.source, f.id);
    assert.equal(metadata!.reason, "fork");
    assert.equal(metadata!.before_user_message, 2);
    assert.equal(metadata!.summary, "The left branch answered a second question.");
    assert.equal(metadata!.summary_source, "summarizer");
    assert.equal(metadata!.message_count, 2);
    assert.ok(metadata!.tokens > 0);
    const file = JSON.parse(fs.readFileSync(path.join(dir, BRANCH_SUMMARY_FILE), "utf8")) as Record<string, unknown>;
    assert.equal(file.summary, metadata!.summary, "the audit file matches the readable metadata");

    assert.deepEqual([...fileMap(f.dir).entries()].sort(), [...before.entries()].sort(),
      "the parent session's files are byte-identical");
  } finally {
    cleanup(root);
  }
});

test("branch summary: a failing summarizer falls back to the mechanical summary without blocking the fork", () => {
  const root = tmp("nexon-branch-summary-fail-");
  try {
    const f = fixture(root);
    const forked = forkSession(f.store, f.id, 2, undefined, {
      branchSummary: {
        summarizer: () => {
          throw new Error("summarizer unavailable");
        },
      },
    });
    assert.equal(verifyForkBoundary(f.store, forked.id).ok, true);
    const metadata = readBranchSummaryMetadata(f.store.dir(forked.id));
    assert.ok(metadata);
    assert.equal(metadata!.summary_source, "mechanical");
    assert.ok(metadata!.summary.includes("second question"));
    assert.ok(metadata!.summary.includes("second answer"));
  } finally {
    cleanup(root);
  }
});

test("branch summary: side branch records its own metadata and stays isolated from the parent", () => {
  const root = tmp("nexon-branch-summary-side-");
  try {
    const f = fixture(root);
    const before = fileMap(f.dir);
    const side = createSideSession(f.store, f.id, 2, { branchSummary: { summarizer: () => "side branch context" } });
    const record = f.store.get(side.id)!;
    assert.equal(record.kind, "side");
    assert.equal(verifyForkBoundary(f.store, side.id).ok, true);
    const metadata = readBranchSummaryMetadata(f.store.dir(side.id));
    assert.ok(metadata);
    assert.equal(metadata!.reason, "side");
    assert.equal(metadata!.source, f.id);
    assert.equal(metadata!.summary, "side branch context");
    assert.deepEqual([...fileMap(f.dir).entries()].sort(), [...before.entries()].sort(),
      "opening the side branch writes nothing into the parent");

    // Discarding the branch leaves the parent and its files untouched.
    fs.rmSync(f.store.dir(side.id), { recursive: true, force: true });
    assert.deepEqual([...fileMap(f.dir).entries()].sort(), [...before.entries()].sort(),
      "discarding a branch has no side effect on the parent");
    assert.ok(f.store.get(f.id));
  } finally {
    cleanup(root);
  }
});

class CaptureProvider implements Provider {
  readonly calls: Array<{ messages: ChatMessage[]; opts?: { cacheTail?: number } }> = [];
  async chat(
    messages: ChatMessage[],
    _tools: unknown[],
    _cfg: Config,
    _onEvent?: (event: unknown) => void,
    opts?: { cacheTail?: number },
  ): Promise<ModelReply> {
    this.calls.push({ messages: structuredClone(messages), ...(opts ? { opts: structuredClone(opts) } : {}) });
    return { content: "continued", toolCalls: [], usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 } };
  }
}

test("branch summary: the new branch carries the summary in its trailing context, not in the cached prefix", async () => {
  const root = tmp("nexon-branch-summary-context-");
  try {
    const f = fixture(root);
    const forked = forkSession(f.store, f.id, 2, undefined, {
      branchSummary: { summarizer: () => "Left branch summary marker." },
    });
    const dir = f.store.dir(forked.id);
    const provider = new CaptureProvider();
    const controller = new SessionController({
      id: forked.id,
      cwd: f.work,
      store: f.store,
      provider,
      configOverride: {
        workdir: f.work, apiBase: "http://127.0.0.1:1/v1", contextWindow: 200_000,
        stallThreshold: 0, compactionKeepRecent: 4,
      } as Partial<Config>,
    });
    try {
      await controller.agent.send("continue the work");
    } finally {
      controller.close();
    }
    const call = provider.calls.find((entry) =>
      entry.messages.some((message) => message.role === "assistant" && message.content === "first answer"));
    assert.ok(call, "a request carried the inherited conversation");
    const tail = call!.opts?.cacheTail ?? 0;
    assert.ok(tail >= 1, "the branch summary rides a cache tail message");
    const tailStart = call!.messages.length - tail;
    const tailText = call!.messages.slice(tailStart).map((message) => String(message.content ?? "")).join("\n");
    assert.ok(tailText.includes(BRANCH_SUMMARY_PREFIX), "the summary is marked as branch context");
    assert.ok(tailText.includes("Left branch summary marker."), "the summary reaches the new branch's model");
    const prefixContains = call!.messages.slice(0, tailStart).some((message) =>
      String(message.content ?? "").includes("Left branch summary marker."));
    assert.equal(prefixContains, false, "the summary is not inserted into the cached prefix");
    const prefixStart = call!.messages.slice(0, 3);
    assert.deepEqual(prefixStart.slice(1), f.transcript.slice(1, 3),
      "the inherited prefix messages keep their exact order and content");

    const stored = JSON.parse(fs.readFileSync(path.join(dir, "transcript.json"), "utf8")) as ChatMessage[];
    assert.equal(stored.some((message) =>
      String(message.content ?? "").includes("Left branch summary marker.")), false,
      "the summary never rewrites the persisted inherited prefix");
  } finally {
    cleanup(root);
  }
});
