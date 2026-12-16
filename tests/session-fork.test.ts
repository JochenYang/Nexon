import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startServer, type RunningServer } from "../src/server.js";
import { isTrusted, SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

/** A provider with scripted answers; the controller's own naming call consumes none of them. */
class Scripted implements Provider {
  private readonly answers: string[];
  constructor(...answers: string[]) {
    this.answers = answers.length ? answers : ["Done."];
  }
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config, onEvent?: (event: unknown) => void): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    const text = this.answers.shift() ?? "Done.";
    if (onEvent) onEvent({ type: "delta", text });
    return { content: text, toolCalls: [], usage };
  }
}

/** A provider that holds the first turn open until the test lets it go. */
class Gated implements Provider {
  private open!: () => void;
  private readonly gate = new Promise<void>((resolve) => { this.open = resolve; });
  release(): void {
    this.open();
  }
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config, onEvent?: (event: unknown) => void): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    await this.gate;
    if (onEvent) onEvent({ type: "delta", text: "released" });
    return { content: "released", toolCalls: [], usage };
  }
}

interface Harness {
  home: string;
  cwd: string;
  running: RunningServer;
  headers: Record<string, string>;
}

async function open(provider: Provider): Promise<Harness> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-fork-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-fork-project-"));
  const running = await startServer({ store: new SessionStore(home), provider, mcp: false });
  const url = new URL(running.url);
  return {
    home,
    cwd,
    running,
    headers: { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" },
  };
}

function close(h: Harness): void {
  h.running.hub.close();
  h.running.http.close();
  fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  fs.rmSync(h.cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}

async function call(h: Harness, method: string, route: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${new URL(h.running.url).origin}${route}`, {
    method,
    headers: h.headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = await res.json() as Record<string, unknown>;
  } catch {
    // The route always answers JSON; a failure here is reported by the assertions below.
  }
  return { status: res.status, body: parsed };
}

async function createSession(h: Harness): Promise<string> {
  const answer = await call(h, "POST", "/api/sessions", { cwd: h.cwd });
  assert.equal(answer.status, 200);
  return String(answer.body.id);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 800; attempt++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function readSession(h: Harness, id: string): Promise<{ state: { busy: boolean }; history: Array<Record<string, unknown>> }> {
  const answer = await call(h, "GET", `/api/sessions/${id}`);
  assert.equal(answer.status, 200);
  return answer.body as unknown as { state: { busy: boolean }; history: Array<Record<string, unknown>> };
}

async function send(h: Harness, id: string, text: string, answer: string): Promise<void> {
  const sent = await call(h, "POST", `/api/sessions/${id}/message`, { text });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.result, "sent");
  await until(async () => {
    const read = await readSession(h, id);
    return read.state.busy === false
      && read.history.some((event) => event.type === "assistant" && String(event.text ?? "").includes(answer));
  }, `the answer for "${text}"`);
}

function sourceDir(h: Harness, id: string): string {
  return h.running.hub.store.dir(id);
}

function fileSnapshot(dir: string): Map<string, string> {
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

function assertSameFiles(before: Map<string, string>, after: Map<string, string>, label: string): void {
  assert.deepEqual([...after.entries()].sort(), [...before.entries()].sort(), label);
}

function contentText(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    const part = message.content.find((row) => row && row.type === "text");
    return part && part.type === "text" ? part.text : "";
  }
  return "";
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function journalLines(dir: string): string[] {
  return fs.readFileSync(path.join(dir, "log", "journal.jsonl"), "utf8").split("\n");
}

function journalCutBefore(dir: string, text: string): { matched: boolean; raw: string } {
  const raw = fs.readFileSync(path.join(dir, "log", "journal.jsonl"), "utf8");
  const lines = raw.split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event && typeof event === "object" && !Array.isArray(event)
      && (event as { type?: unknown }).type === "user"
      && (event as { text?: unknown }).text === text) {
      return { matched: true, raw: lines.slice(0, index).join("\n") + (index > 0 ? "\n" : "") };
    }
  }
  return { matched: false, raw };
}

test("fork: the whole conversation is copied and the source is untouched", async () => {
  const h = await open(new Scripted("answer one", "answer two"));
  try {
    const id = await createSession(h);
    const mode = await call(h, "POST", `/api/sessions/${id}/config`, { key: "mode", value: "autonomous" });
    assert.equal(mode.status, 200);
    const model = await call(h, "POST", `/api/sessions/${id}/config`, { key: "model", value: "test-model" });
    assert.equal(model.status, 200);
    const effort = await call(h, "POST", `/api/sessions/${id}/config`, { key: "reasoning_effort", value: "low" });
    assert.equal(effort.status, 200);
    await send(h, id, "first message", "answer one");
    await send(h, id, "second message", "answer two");

    const dir = sourceDir(h, id);
    const before = fileSnapshot(dir);
    const source = h.running.hub.store.get(id)!;

    const forked = await call(h, "POST", `/api/sessions/${id}/fork`, {});
    assert.equal(forked.status, 200);
    const newId = String(forked.body.id);
    assert.ok(newId && newId !== id);

    const made = h.running.hub.store.get(newId)!;
    assert.equal(made.cwd, source.cwd);
    assert.equal(made.project, source.project);
    assert.equal(made.title, source.title);
    assert.equal(made.model, "test-model");
    assert.equal(made.mode, "autonomous");
    assert.equal(made.reasoning_effort, "low");
    assert.equal(made.turns, 2);
    assert.equal(made.asked, 0);
    assert.equal(made.pinned, false);
    assert.equal(made.archived, false);
    assert.equal(made.trusted, isTrusted(h.cwd, h.home));

    const opened = await call(h, "GET", `/api/sessions/${newId}`);
    assert.equal(opened.status, 200);
    assert.equal((opened.body.state as { reasoning_effort: string }).reasoning_effort, "low");

    const forkDir = sourceDir(h, newId);
    assert.deepEqual(readJson(path.join(forkDir, "transcript.json")), readJson(path.join(dir, "transcript.json")));
    assert.equal(fs.readFileSync(path.join(forkDir, "log", "journal.jsonl"), "utf8"),
      fs.readFileSync(path.join(dir, "log", "journal.jsonl"), "utf8"));
    assert.ok(fs.existsSync(path.join(forkDir, "log", "outputs")));
    assert.equal(fs.readdirSync(path.join(forkDir, "log", "outputs")).length, 0);
    assert.equal(fs.existsSync(path.join(forkDir, "snapshots.git")), false, "no source snapshots are copied");

    assertSameFiles(before, fileSnapshot(dir), "the source files are byte-identical after forking");
    assert.deepEqual(h.running.hub.store.get(id), source, "the source record is unchanged");
  } finally {
    close(h);
  }
});

test("fork: before the second message keeps the transcript and journal up to that point", async () => {
  const h = await open(new Scripted("answer one", "answer two"));
  try {
    const id = await createSession(h);
    await send(h, id, "first message", "answer one");
    await send(h, id, "second message", "answer two");

    const dir = sourceDir(h, id);
    const before = fileSnapshot(dir);
    const transcript = readJson(path.join(dir, "transcript.json")) as ChatMessage[];
    const cut = transcript.findIndex((message) => message.role === "user" && contentText(message) === "second message");
    assert.ok(cut > 0);

    const forked = await call(h, "POST", `/api/sessions/${id}/fork`, { beforeUserMessage: 2 });
    assert.equal(forked.status, 200);
    const newId = String(forked.body.id);
    const forkDir = sourceDir(h, newId);

    const kept = readJson(path.join(forkDir, "transcript.json")) as ChatMessage[];
    assert.deepEqual(kept, transcript.slice(0, cut));
    const keptText = JSON.stringify(kept);
    assert.ok(keptText.includes("first message"));
    assert.equal(keptText.includes("second message"), false, "the dropped message is absent");
    assert.equal(keptText.includes("answer two"), false, "the dropped message's answer is absent");

    const expectedJournal = journalCutBefore(dir, "second message");
    assert.equal(expectedJournal.matched, true);
    assert.equal(fs.readFileSync(path.join(forkDir, "log", "journal.jsonl"), "utf8"), expectedJournal.raw);
    assert.equal(fs.readFileSync(path.join(forkDir, "log", "journal.jsonl"), "utf8").includes("second message"), false);

    const made = h.running.hub.store.get(newId)!;
    assert.equal(made.turns, 1);
    assert.equal(made.asked, 0);
    assertSameFiles(before, fileSnapshot(dir), "the source files are byte-identical after a partial fork");
  } finally {
    close(h);
  }
});

test("fork: a running turn is refused", async () => {
  const provider = new Gated();
  const h = await open(provider);
  try {
    const id = await createSession(h);
    const sent = await call(h, "POST", `/api/sessions/${id}/message`, { text: "wait for me" });
    assert.equal(sent.body.result, "sent");
    await until(() => h.running.hub.isBusy(id), "the turn to start");

    const before = h.running.hub.store.list().length;
    const refused = await call(h, "POST", `/api/sessions/${id}/fork`, {});
    assert.equal(refused.status, 400);
    assert.equal(typeof refused.body.error, "string");
    assert.equal(h.running.hub.store.list().length, before, "a refused fork creates no session");

    provider.release();
    await until(async () => !(await readSession(h, id)).state.busy, "the turn to end");
  } finally {
    close(h);
  }
});

test("fork: a known session is forked and an unknown one answers 404", async () => {
  const h = await open(new Scripted());
  try {
    const id = await createSession(h);
    const known = await call(h, "POST", `/api/sessions/${id}/fork`, {});
    assert.equal(known.status, 200);
    assert.ok(known.body.id);

    const missing = await call(h, "POST", "/api/sessions/no-such-session/fork", {});
    assert.equal(missing.status, 404);
    assert.match(String(missing.body.error), /No such session/, "the fork route answers for the missing session");
  } finally {
    close(h);
  }
});

test("fork: a non-positive, non-integer or too-large ordinal is refused", async () => {
  const h = await open(new Scripted("answer one", "answer two"));
  try {
    const id = await createSession(h);
    await send(h, id, "first message", "answer one");
    await send(h, id, "second message", "answer two");
    const before = h.running.hub.store.list().length;
    for (const value of [0, -1, 1.5, "2", 3, null, true]) {
      const refused = await call(h, "POST", `/api/sessions/${id}/fork`, { beforeUserMessage: value });
      assert.equal(refused.status, 400, `${String(value)} is refused`);
      assert.equal(typeof refused.body.error, "string");
    }
    assert.equal(h.running.hub.store.list().length, before, "no refused request leaves a session behind");
  } finally {
    close(h);
  }
});

test("fork: attachments are copied and listed in the new session", async () => {
  const h = await open(new Scripted("got the file"));
  try {
    const id = await createSession(h);
    const bytes = Buffer.from("attachment body", "utf8");
    const added = await call(h, "POST", `/api/sessions/${id}/attachments`, {
      name: "note.txt", mime: "text/plain", data: bytes.toString("base64"),
    });
    assert.equal(added.status, 200);
    await send(h, id, "with file", "got the file");

    const forked = await call(h, "POST", `/api/sessions/${id}/fork`, {});
    assert.equal(forked.status, 200);
    const newId = String(forked.body.id);
    const forkDir = sourceDir(h, newId);

    const copied = path.join(forkDir, "attachments", "note.txt");
    assert.ok(fs.existsSync(copied), "the attachment file is in the fork");
    assert.deepEqual(fs.readFileSync(copied), bytes);
    const index = readJson(path.join(forkDir, "attachments", ".index.json")) as Array<{ path: string }>;
    assert.equal(index.length, 1);
    assert.equal(path.dirname(path.resolve(index[0].path)), path.resolve(path.dirname(copied)));

    const listed = await call(h, "GET", `/api/sessions/${newId}/attachments`);
    assert.equal(listed.status, 200);
    const items = listed.body.items as Array<{ name: string }>;
    assert.equal(items.length, 1);
    assert.equal(items[0].name, "note.txt");
  } finally {
    close(h);
  }
});

test("fork: an assistant tool call without a result is repaired in the kept transcript", async () => {
  const h = await open(new Scripted());
  try {
    const id = h.running.hub.store.create(h.cwd).id;
    const dir = sourceDir(h, id);
    const transcript: ChatMessage[] = [
      { role: "system", content: "runtime prompt" },
      { role: "user", content: "run it" },
      {
        role: "assistant", content: null,
        tool_calls: [{ id: "call-1", name: "bash", arguments: { command: "echo hi" } }],
      },
    ];
    fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify(transcript, null, 1) + "\n", "utf8");

    const forked = await call(h, "POST", `/api/sessions/${id}/fork`, {});
    assert.equal(forked.status, 200);
    const kept = readJson(path.join(sourceDir(h, String(forked.body.id)), "transcript.json")) as ChatMessage[];
    assert.deepEqual(kept.slice(0, transcript.length), transcript, "the kept messages are unchanged");
    const repaired = kept.at(-1)!;
    assert.equal(repaired.role, "tool");
    assert.equal(repaired.tool_call_id, "call-1");
    assert.match(String(repaired.content), /no result/);
  } finally {
    close(h);
  }
});

test("fork: a folder that overlaps NEXON_HOME is refused", async () => {
  const h = await open(new Scripted());
  try {
    const record = h.running.hub.store.create(h.home, h.home);
    const before = h.running.hub.store.list().length;
    const refused = await call(h, "POST", `/api/sessions/${record.id}/fork`, {});
    assert.equal(refused.status, 400);
    assert.match(String(refused.body.error), /NEXON_HOME/);
    assert.equal(h.running.hub.store.list().length, before);
  } finally {
    close(h);
  }
});
