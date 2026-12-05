import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startServer } from "../src/server.js";
import { saveSettings, SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/** A provider whose replies are scripted, so the page's whole path runs without a network. */
class Scripted implements Provider {
  calls = 0;
  constructor(private script: Array<(onEvent?: (e: unknown) => void) => ModelReply>) {}
  async chat(_messages: ChatMessage[], _tools: unknown[], _cfg: unknown, onEvent?: (e: unknown) => void): Promise<ModelReply> {
    const step = this.script[Math.min(this.calls, this.script.length - 1)];
    this.calls++;
    return step(onEvent);
  }
}

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };
const say = (text: string, onEvent?: (e: unknown) => void): ModelReply => {
  onEvent?.({ type: "delta", text });
  return { content: text, toolCalls: [], usage };
};

async function sseUntil(url: string, token: string, done: (ev: Record<string, unknown>) => boolean) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: Record<string, unknown>[] = [];
  let buf = "";
  for (;;) {
    const { value, done: ended } = await reader.read();
    if (ended) break;
    buf += decoder.decode(value, { stream: true });
    let at: number;
    while ((at = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, at);
      buf = buf.slice(at + 2);
      const line = block.split("\n").find((l) => l.startsWith("data: "));
      if (!line) continue;
      const ev = JSON.parse(line.slice(6)) as Record<string, unknown>;
      events.push(ev);
      if (done(ev)) {
        await reader.cancel();
        return events;
      }
    }
  }
  return events;
}

test("server: a message streams text and ends the turn; history survives a reload", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-server-"));
  const store = new SessionStore(home);
  const provider = new Scripted([(onEvent) => say("Hello from the model", onEvent)]);
  const running = await startServer({ store, provider });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  try {
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: home }) })).json() as { id: string };
    assert.ok(made.id);

    const events = sseUntil(`${origin}/api/sessions/${made.id}/events`, token, (ev) => ev.type === "idle");
    await new Promise((r) => setTimeout(r, 150));   // let the stream's hello arrive first
    const sent = await (await fetch(`${origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "hi" }) })).json() as { result: string };
    assert.equal(sent.result, "sent");
    const got = await events;

    const types = got.map((e) => e.type);
    assert.ok(types.includes("hello"), "the stream starts with the session's state");
    assert.ok(types.includes("user"), "the message is echoed back");
    assert.ok(types.includes("text"), "the reply streams");
    assert.ok(types.includes("turn_end"), "the turn ends");
    assert.equal(got.find((e) => e.type === "turn_end")?.status, "done");

    const again = await (await fetch(`${origin}/api/sessions/${made.id}`, { headers })).json() as { state: Record<string, unknown>; history: Array<Record<string, unknown>> };
    assert.equal(again.state.busy, false);
    assert.ok(again.history.some((e) => e.type === "assistant" && String(e.text).includes("Hello from the model")),
      "the reply is in the history a reload reads");
    assert.ok(again.history.some((e) => e.type === "user" && e.text === "hi"));
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: a tool call runs bash and its card is in the history", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-server-"));
  const store = new SessionStore(home);
  const provider = new Scripted([
    () => ({ content: "running it", toolCalls: [{ id: "c1", name: "bash", arguments: { command: "echo tool-ran", description: "print a marker" } }], usage }),
    (onEvent) => say("all done", onEvent),
  ]);
  const running = await startServer({ store, provider });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: home }) })).json() as { id: string };
    await fetch(`${origin}/api/sessions/${made.id}/trust`, { method: "POST", headers, body: "{}" });
    const events = sseUntil(`${origin}/api/sessions/${made.id}/events`, token, (ev) => ev.type === "idle");
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "run it" }) });
    const got = await events;
    const types = got.map((e) => e.type);
    assert.ok(types.includes("tool_start"));
    assert.ok(types.includes("tool_end"));
    const end = got.find((e) => e.type === "tool_end") as Record<string, unknown>;
    assert.match(String(end.output), /tool-ran/);
    assert.equal(end.ok, true);

    const again = await (await fetch(`${origin}/api/sessions/${made.id}`, { headers })).json() as { history: Array<Record<string, unknown>> };
    const tool = again.history.find((e) => e.type === "tool") as Record<string, unknown>;
    assert.ok(tool, "a reload shows the command's card");
    assert.match(String(tool.output), /tool-ran/);
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: an untrusted folder runs no command until the person trusts it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-trust-"));
  const store = new SessionStore(home);
  const file = path.join(home, "trusted.txt");
  const write = () => ({
    content: "writing",
    toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 7)}`, name: "bash", arguments: { command: `echo x > "${file}"`, description: "write a file" } }],
    usage,
  });
  const provider = new Scripted([write, (onEvent) => say("done", onEvent), write, (onEvent) => say("done", onEvent)]);
  const running = await startServer({ store, provider });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: home }) })).json() as { id: string };
    await fetch(`${origin}/api/sessions/${made.id}/config`, { method: "POST", headers, body: JSON.stringify({ key: "mode", value: "autonomous" }) });
    const state = await (await fetch(`${origin}/api/sessions/${made.id}`, { headers })).json() as { state: { trusted: boolean } };
    assert.equal(state.state.trusted, false, "a folder nobody trusted starts untrusted");

    const first = sseUntil(`${origin}/api/sessions/${made.id}/events`, token, (ev) => ev.type === "idle");
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "write it" }) });
    const denied = (await first).find((e) => e.type === "tool_end") as Record<string, unknown>;
    assert.equal(denied.status, "denied");
    assert.match(String(denied.output), /not trusted/);
    assert.equal(fs.existsSync(file), false, "nothing was written");

    await fetch(`${origin}/api/sessions/${made.id}/trust`, { method: "POST", headers, body: "{}" });
    const second = sseUntil(`${origin}/api/sessions/${made.id}/events`, token, (ev) => ev.type === "idle");
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "write it again" }) });
    await second;
    assert.equal(fs.existsSync(file), true, "the trusted folder runs the command");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: a saved model setting is what a new session uses", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-settings-"));
  const store = new SessionStore(home);
  const provider = new Scripted([(onEvent) => say("ok", onEvent)]);
  const running = await startServer({ store, provider });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    const saved = await (await fetch(`${origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "model", value: "test-model" }),
    })).json() as { values: { model: string } };
    assert.equal(saved.values.model, "test-model");
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: home }) })).json() as { id: string };
    const state = await (await fetch(`${origin}/api/sessions/${made.id}`, { headers })).json() as { state: { model: string } };
    assert.equal(state.state.model, "test-model");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: interrupting a turn ends it as interrupted", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-server-"));
  const store = new SessionStore(home);
  let release: (() => void) | null = null;
  const provider: Provider = {
    async chat(_m: ChatMessage[], _t: unknown[], _c: unknown, _e?: (e: unknown) => void, opts?: { signal?: AbortSignal }) {
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return { content: "never", toolCalls: [], usage };
    },
  };
  const running = await startServer({ store, provider });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: home }) })).json() as { id: string };
    const events = sseUntil(`${origin}/api/sessions/${made.id}/events`, token, (ev) => ev.type === "turn_end");
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "wait" }) });
    await new Promise((r) => setTimeout(r, 100));
    await fetch(`${origin}/api/sessions/${made.id}/interrupt`, { method: "POST", headers, body: "{}" });
    const got = await events;
    const end = got.find((e) => e.type === "turn_end") as Record<string, unknown>;
    assert.equal(end.status, "interrupted");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: the boot script names the saved theme and language and nothing else a settings file could hold", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-theme-"));
  const store = new SessionStore(home);
  const running = await startServer({ store, provider: new Scripted([]) });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  const script = async () => (await fetch(`${url.origin}/api/boot.js`, { headers })).text();
  try {
    const fresh = await script();
    assert.match(fresh, /var theme = "system";/, "no saved theme follows the system");
    assert.match(fresh, /var language = "system";/, "no saved language follows the browser");
    saveSettings({ web_theme: "light", language: "zh-CN" }, home);
    const saved = await script();
    assert.match(saved, /var theme = "light";/);
    assert.match(saved, /var language = "zh-CN";/);
    assert.match(saved, /document\.documentElement\.lang = language;/, "the page's language is set before its first frame");
    // The service's port is new at every start, so the page keeps nothing from the last one: this
    // script is what stops the startup screen from showing the system's theme and the browser's
    // language until the settings arrive. Its values are one of three words and one of the page's
    // own languages, or nothing.
    saveSettings({ web_theme: 'light"; alert(1); "', language: 'zh-CN"; alert(2); "' }, home);
    const smuggled = await script();
    assert.match(smuggled, /var theme = "system";/, "a value that is not one of the three words is not passed on");
    assert.match(smuggled, /var language = "system";/, "a value that is not one of the page's languages is not passed on");
    assert.doesNotMatch(smuggled, /alert/);
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: in a folder without Git, a conversation's changes are read against its first snapshot", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-changes-home-"));
  // A folder of its own, outside any repository.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-changes-cwd-"));
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
  const running = await startServer({ store: new SessionStore(home), provider: new Scripted([(onEvent) => say("done", onEvent)]) });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${url.origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd }) })).json() as { id: string };
    const events = sseUntil(`${url.origin}/api/sessions/${made.id}/events`, url.searchParams.get("token")!, (ev) => ev.type === "turn_end");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await fetch(`${url.origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "hi" }) });
    await events;

    // What the conversation changed: one file edited, one added.
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(cwd, "b.txt"), "new\n");
    const changes = await (await fetch(`${url.origin}/api/sessions/${made.id}/changes`, { headers })).json() as {
      label: string; files: { path: string; added: number; deleted: number }[];
    };
    assert.equal(changes.label, "snapshot", "the page is told where the comparison comes from");
    assert.deepEqual(
      [...changes.files].sort((a, b) => a.path.localeCompare(b.path)),
      [{ path: "a.txt", added: 1, deleted: 0 }, { path: "b.txt", added: 1, deleted: 0 }],
    );

    const diff = async (file: string) =>
      ((await (await fetch(`${url.origin}/api/sessions/${made.id}/changes/diff?path=${encodeURIComponent(file)}`, { headers })).json()) as { patch: string }).patch;
    assert.match(await diff("a.txt"), /\+two/);
    assert.match(await diff("b.txt"), /\+new/, "a file the snapshot never had still has a diff");
    assert.equal(await diff("../a.txt"), "", "a path that climbs out of the folder reads nothing");
    assert.equal(await diff(path.join(cwd, "a.txt")), "", "nor does an absolute one");

    // The next turn's change event tells the page where the list came from, so it asks this
    // conversation, and not Git, for each file's diff.
    const next = sseUntil(`${url.origin}/api/sessions/${made.id}/events`, url.searchParams.get("token")!, (ev) => ev.type === "changes");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await fetch(`${url.origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "again" }) });
    const changeEvents = (await next).filter((ev) => ev.type === "changes");
    assert.equal(changeEvents[changeEvents.length - 1]?.label, "snapshot");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
