import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chooseEditorLauncher, startServer } from "../src/server.js";
import { saveSettings, loadSettings, SessionStore, quarantineFolder } from "../src/session.js";
import { lookupModel } from "../src/providers/model-catalog.js";
import { saveProvider } from "../src/providers/store.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

/** A provider whose replies are scripted, so the page's whole path runs without a network. */
class Scripted implements Provider {
  calls = 0;
  constructor(private script: Array<(onEvent?: (e: unknown) => void) => ModelReply | Promise<ModelReply>>) {}
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: unknown, onEvent?: (e: unknown) => void): Promise<ModelReply> {
    // Naming and the memory extraction are the controller's own calls, not scripted turns: they
    // must not consume a reply.
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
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

/** A model that thinks at once, then writes its answer slowly: the first word at once, the rest one by one. */
async function thinkThenWrite(thought: string, answer: string, onEvent?: (e: unknown) => void): Promise<ModelReply> {
  for (const [at, piece] of thought.split(" ").entries()) onEvent?.({ type: "reasoning_delta", text: at ? ` ${piece}` : piece });
  for (const [at, piece] of answer.split(" ").entries()) {
    if (at > 0) await new Promise((resolve) => setTimeout(resolve, 200));
    onEvent?.({ type: "delta", text: at ? ` ${piece}` : piece });
  }
  return { content: answer, toolCalls: [], usage };
}

/**
 * Read an event stream until `done` says the one waited for arrived. The wait is bounded: a turn
 * that never ends must fail its test instead of hanging the runner with no CPU.
 */
async function sseUntil(
  url: string,
  token: string,
  done: (ev: Record<string, unknown>) => boolean,
  timeoutMs = 30_000,
) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: Record<string, unknown>[] = [];
  const timer = setTimeout(() => { void reader.cancel().catch(() => undefined); }, timeoutMs);
  let buf = "";
  try {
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
  } finally {
    clearTimeout(timer);
  }
}

test("server: a message streams text and ends the turn; history survives a reload", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-server-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  const store = new SessionStore(home);
  const provider = new Scripted([(onEvent) => say("Hello from the model", onEvent)]);
  const running = await startServer({ store, provider });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  try {
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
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
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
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
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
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
    // What the call trace shows for each step of the turn: every model call with what it used and
    // how long it took, and each tool call with when it began.
    const calls = again.history.filter((e) => e.type === "model_call");
    assert.equal(calls.length, 2, "one entry per model call");
    assert.equal((calls[0].usage as { promptTokens: number }).promptTokens, 10);
    assert.equal(calls[0].toolCalls, 1, "the first call asked for the command");
    assert.ok(typeof calls[0].durationMs === "number" && calls[0].durationMs >= 0);
    assert.ok(typeof tool.startedAt === "number" && tool.startedAt <= (tool.at as number), "when the tool began is kept");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: opening a folder in the app trusts it, while an isolated folder waits for the person", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-trust-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-isolated-"));
  const store = new SessionStore(home);
  let file = path.join(project, "trusted.txt");
  const write = () => ({
    content: "writing",
    toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 7)}`, name: "bash", arguments: { command: `echo x > "${file}"`, description: "write a file" } }],
    usage,
  });
  const provider = new Scripted([
    write, (onEvent) => say("done", onEvent),
    write, (onEvent) => say("done", onEvent),
    write, (onEvent) => say("done", onEvent),
  ]);
  const running = await startServer({ store, provider });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    // Starting a conversation in a folder is the person choosing it: the folder is trusted at
    // once and the command runs without a further trust call.
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
    await fetch(`${origin}/api/sessions/${made.id}/config`, { method: "POST", headers, body: JSON.stringify({ key: "mode", value: "autonomous" }) });
    const state = await (await fetch(`${origin}/api/sessions/${made.id}`, { headers })).json() as { state: { trusted: boolean } };
    assert.equal(state.state.trusted, true, "a folder opened for a conversation is trusted");
    const first = sseUntil(`${origin}/api/sessions/${made.id}/events`, token, (ev) => ev.type === "idle");
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "write it" }) });
    await first;
    assert.equal(fs.existsSync(file), true, "the opened folder runs the command");

    // A folder isolated after an unattended run stays untrusted until the person answers the
    // dialog: opening it trusts nothing automatically.
    quarantineFolder(isolated, home, "changed during an unattended run");
    file = path.join(isolated, "isolated.txt");
    const other = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: isolated }) })).json() as { id: string };
    await fetch(`${origin}/api/sessions/${other.id}/config`, { method: "POST", headers, body: JSON.stringify({ key: "mode", value: "autonomous" }) });
    const qState = await (await fetch(`${origin}/api/sessions/${other.id}`, { headers })).json() as { state: { trusted: boolean; quarantined: boolean } };
    assert.equal(qState.state.trusted, false, "an isolated folder stays untrusted");
    assert.equal(qState.state.quarantined, true, "and says it was isolated");
    const second = sseUntil(`${origin}/api/sessions/${other.id}/events`, token, (ev) => ev.type === "idle");
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${origin}/api/sessions/${other.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "write it" }) });
    const denied = (await second).find((e) => e.type === "tool_end") as Record<string, unknown>;
    assert.equal(denied.status, "denied");
    assert.match(String(denied.output), /not trusted/);
    assert.equal(fs.existsSync(file), false, "nothing was written");

    await fetch(`${origin}/api/sessions/${other.id}/trust`, { method: "POST", headers, body: "{}" });
    const third = sseUntil(`${origin}/api/sessions/${other.id}/events`, token, (ev) => ev.type === "idle");
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${origin}/api/sessions/${other.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "write it again" }) });
    await third;
    assert.equal(fs.existsSync(file), true, "the trusted folder runs the command");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: a long command streams progress updates only when the setting is on", async () => {
  const command = 'for i in 1 2 3 4 5 6; do echo "line-$i"; sleep 0.3; done';
  for (const enabled of [true, false]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-progress-"));
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
    saveSettings({ progress_updates: enabled }, home);
    const store = new SessionStore(home);
    const provider = new Scripted([
      () => ({ content: "running it", toolCalls: [{ id: "p1", name: "bash", arguments: { command, description: "print slowly" } }], usage }),
      (onEvent) => say("all done", onEvent),
    ]);
    const running = await startServer({ store, provider });
    const url = new URL(running.url);
    const origin = url.origin;
    const token = url.searchParams.get("token")!;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    try {
      const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
      await fetch(`${origin}/api/sessions/${made.id}/trust`, { method: "POST", headers, body: "{}" });
      // A loop with a sleep is not read-only: without a permissive mode the turn would wait for approval.
      await fetch(`${origin}/api/sessions/${made.id}/config`, { method: "POST", headers, body: JSON.stringify({ key: "mode", value: "full" }) });
      const events = sseUntil(`${origin}/api/sessions/${made.id}/events`, token, (ev) => ev.type === "turn_end");
      await new Promise((r) => setTimeout(r, 150));
      await fetch(`${origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "run it" }) });
      const got = await events;
      const end = got.find((e) => e.type === "tool_end") as Record<string, unknown>;
      for (let i = 1; i <= 6; i++) assert.match(String(end.output), new RegExp(`line-${i}`), "the final output is unchanged");
      const deltas = got.filter((e) => e.type === "tool_output").map((e) => String(e.delta ?? ""));
      if (!enabled) {
        assert.equal(deltas.length, 0, "the switch being off emits not one progress event");
      } else {
        assert.ok(deltas.length > 0, `a command that runs for seconds streams (${enabled})`);
        assert.ok(String(end.output).includes(deltas.join("")), "the streamed pieces are the command's own output");
      }
    } finally {
      running.hub.close();
      running.http.close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

test("server: an unreadable mcp.json is reported instead of an empty server list", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mcp-broken-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  fs.writeFileSync(path.join(home, "mcp.json"), "{ not json", "utf8");
  const running = await startServer({ store: new SessionStore(home), provider: new Scripted([]), cwd: project });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${url.origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
    const body = await (await fetch(`${url.origin}/api/sessions/${made.id}/mcp`, { headers })).json() as {
      servers: unknown[]; error?: string;
    };
    assert.equal(body.servers.length, 0);
    assert.match(body.error ?? "", /MCP 配置/, "the reason is carried, not swallowed");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("server: an MCP entry that is disabled is listed with its reason and scope", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mcp-off-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  fs.writeFileSync(path.join(home, "mcp.json"), JSON.stringify({
    mcpServers: { off: { command: process.execPath, args: [], enabled: false } },
  }), "utf8");
  const running = await startServer({ store: new SessionStore(home), provider: new Scripted([]), cwd: project });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${url.origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
    const body = await (await fetch(`${url.origin}/api/sessions/${made.id}/mcp`, { headers })).json() as {
      servers: Array<{ name: string; scope?: string; state: string; blocked?: string; tools: number }>;
      error?: string;
    };
    const row = body.servers.find((server) => server.name === "off");
    assert.ok(row, "a disabled entry is not dropped");
    assert.equal(row.scope, "user");
    assert.equal(row.state, "stopped");
    assert.equal(row.tools, 0);
    assert.match(row.blocked ?? "", /禁用/, "the page can say why it is not running");
    assert.equal(body.error, undefined, "a readable configuration is not an error");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("server: reloading MCP answers with the new list, and 404s for an unknown session", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mcp-reload-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  fs.writeFileSync(path.join(home, "mcp.json"), "{ not json", "utf8");
  const running = await startServer({ store: new SessionStore(home), provider: new Scripted([]), cwd: project });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
    const broken = await (await fetch(`${origin}/api/sessions/${made.id}/mcp`, { headers })).json() as { error?: string };
    assert.ok(broken.error, "the broken file starts out reported");

    // The person fixes the file, then reloads: the same shape a read answers with, no restart.
    fs.writeFileSync(path.join(home, "mcp.json"), JSON.stringify({
      mcpServers: { off: { command: process.execPath, args: [], enabled: false } },
    }), "utf8");
    const reload = await fetch(`${origin}/api/sessions/${made.id}/mcp/reload`, { method: "POST", headers, body: "{}" });
    assert.equal(reload.status, 200);
    const body = await reload.json() as { servers: Array<{ name: string; blocked?: string }>; tools: unknown[]; error?: string };
    assert.equal(body.error, undefined, "the fixed file reads cleanly");
    assert.ok(body.servers.some((server) => server.name === "off"), "the reloaded list is the new one");
    assert.ok(Array.isArray(body.tools));
    const read = await (await fetch(`${origin}/api/sessions/${made.id}/mcp`, { headers })).json() as typeof body;
    assert.deepEqual(read, body, "the reload answers with the same shape a read does");

    const missing = await fetch(`${origin}/api/sessions/no-such-session/mcp/reload`, { method: "POST", headers, body: "{}" });
    assert.equal(missing.status, 404);
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("server: the settings page is told the real config path and the dead keys are gone", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-settings-paths-"));
  const running = await startServer({ store: new SessionStore(home), provider: new Scripted([]), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const settings = await (await fetch(`${url.origin}/api/settings`, { headers })).json() as {
      values: Record<string, unknown>;
      paths: { config: string };
    };
    assert.equal(settings.paths.config, path.join(home, "config.json"), "the kernel's configuration file, not settings.json");
    for (const dead of ["api_base", "api_key_env"]) {
      assert.equal(dead in settings.values, false, `${dead} is not a setting key any more`);
    }
    assert.equal(settings.values.show_thinking, false, "show_thinking is a page setting, off when absent");
    const refused = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "show_thinking", value: "full" }),
    });
    assert.equal(refused.status, 400, "show_thinking accepts only a boolean");
    const accepted = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "show_thinking", value: true }),
    });
    assert.equal(accepted.status, 200, "a boolean is stored");
    assert.equal(((await accepted.json()) as { values: Record<string, unknown> }).values.show_thinking, true);
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("server: what Enter does while a turn runs is steer or queue, and steer when nothing was chosen", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-send-while-running-"));
  const running = await startServer({ store: new SessionStore(home), provider: new Scripted([]), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const before = await (await fetch(`${url.origin}/api/settings`, { headers })).json() as { values: Record<string, unknown> };
    assert.equal(before.values.send_while_running, "steer", "with nothing chosen, Enter steers");

    const refused = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "send_while_running", value: "later" }),
    });
    assert.equal(refused.status, 400, "only the two ways to send are stored");

    const accepted = await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "send_while_running", value: "queue" }),
    });
    assert.equal(accepted.status, 200, "queue is stored");
    const again = await (await fetch(`${url.origin}/api/settings`, { headers })).json() as { values: Record<string, unknown> };
    assert.equal(again.values.send_while_running, "queue", "and it is read back from the saved settings");

    // A value written into the file by hand is read the way the page needs it, not as typed.
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ send_while_running: "later" }), "utf8");
    const handEdited = await (await fetch(`${url.origin}/api/settings`, { headers })).json() as { values: Record<string, unknown> };
    assert.equal(handEdited.values.send_while_running, "steer", "a value that is neither way reads as the default");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("server: choosing model default for new conversations overrides config.json", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-effort-default-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ reasoningEffort: "high" }), "utf8");
  const running = await startServer({ store: new SessionStore(home), provider: new Scripted([]), cwd: project });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const before = await (await fetch(`${url.origin}/api/settings`, { headers })).json() as { values: { reasoning_effort: string } };
    assert.equal(before.values.reasoning_effort, "high", "with no choice saved, the config file's level shows");
    const saved = await (await fetch(`${url.origin}/api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "reasoning_effort", value: null }),
    })).json() as { values: { reasoning_effort: string } };
    assert.equal(saved.values.reasoning_effort, "", "model default is a saved choice, not a deletion");
    assert.equal(loadSettings(home).reasoning_effort, "", "the empty value is what a new conversation reads");

    const made = await (await fetch(`${url.origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
    const state = await (await fetch(`${url.origin}/api/sessions/${made.id}`, { headers })).json() as { state: { reasoning_effort: string } };
    assert.equal(state.state.reasoning_effort, "", "the new conversation does not fall back to config.json's level");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("server: a saved model setting is what a new session uses", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-settings-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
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
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
    const state = await (await fetch(`${origin}/api/sessions/${made.id}`, { headers })).json() as { state: { model: string } };
    assert.equal(state.state.model, "test-model");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: interrupting a turn ends it as interrupted", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-server-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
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
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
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
    assert.match(fresh, /var preset = "warm";/, "the default palette is the original warm one");
    saveSettings({ web_theme: "light", language: "zh-CN", theme_preset: "frost" }, home);
    const saved = await script();
    assert.match(saved, /var theme = "light";/);
    assert.match(saved, /var language = "zh-CN";/);
    assert.match(saved, /var preset = "frost";/);
    assert.match(saved, /document\.documentElement\.dataset\.theme = preset;/, "the palette is set before the first frame");
    assert.match(saved, /document\.documentElement\.lang = language;/, "the page's language is set before its first frame");
    // The appearance page's other choices are validated the same way when the page reads them back.
    saveSettings({
      theme_preset: "moss", message_width: "wide", message_line_height: "relaxed",
      code_font: "jetbrains", code_font_size: "large", terminal_font: "cascadia", reduce_motion: "always", density: "compact",
    }, home);
    const values = running.hub.settings().values as Record<string, unknown>;
    assert.equal(values.theme_preset, "moss");
    assert.equal(values.message_width, "wide");
    assert.equal(values.message_line_height, "relaxed");
    assert.equal(values.code_font, "jetbrains");
    assert.equal(values.code_font_size, "large");
    assert.equal(values.terminal_font, "cascadia");
    assert.equal(values.reduce_motion, "always");
    assert.equal(values.density, "compact");
    saveSettings({ theme_preset: "neon", message_width: "huge", code_font: "comic", terminal_font: "comic", density: "tiny", reduce_motion: "off" }, home);
    const fallback = running.hub.settings().values as Record<string, unknown>;
    assert.equal(fallback.theme_preset, "warm");
    assert.equal(fallback.message_width, "standard");
    assert.equal(fallback.code_font, "system");
    assert.equal(fallback.terminal_font, "jetbrains");
    assert.equal(fallback.reduce_motion, "system");
    assert.equal(fallback.density, "comfortable");
    // Installed families travel as `font:<Family>`; malformed or injected values fall back.
    saveSettings({ code_font: "font:Fira Code", terminal_font: "font:思源黑体" }, home);
    const installed = running.hub.settings().values as Record<string, unknown>;
    assert.equal(installed.code_font, "font:Fira Code");
    assert.equal(installed.terminal_font, "font:思源黑体");
    saveSettings({ code_font: 'font:Arial"; color: red', terminal_font: "font:<script>" }, home);
    const refused = running.hub.settings().values as Record<string, unknown>;
    assert.equal(refused.code_font, "system");
    assert.equal(refused.terminal_font, "jetbrains");
    // The service's port is new at every start, so the page keeps nothing from the last one: this
    // script is what stops the startup screen from showing the system's theme and the browser's
    // language until the settings arrive. Its values are one of three words and one of the page's
    // own languages, or nothing.
    saveSettings({ web_theme: 'light"; alert(1); "', language: 'zh-CN"; alert(2); "', theme_preset: 'frost"; alert(3); "' }, home);
    const smuggled = await script();
    assert.match(smuggled, /var theme = "system";/, "a value that is not one of the three words is not passed on");
    assert.match(smuggled, /var language = "system";/, "a value that is not one of the page's languages is not passed on");
    assert.match(smuggled, /var preset = "warm";/, "a palette outside the built-in list is not passed on");
    assert.doesNotMatch(smuggled, /alert/);
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: what the model thought is streamed as it arrives, and kept whole with the reply for a reload", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-reasoning-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  const provider = new Scripted([(onEvent) => thinkThenWrite("Let me check.", "Here it is for you", onEvent)]);
  const running = await startServer({ store: new SessionStore(home), provider });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${url.origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
    const events = sseUntil(`${url.origin}/api/sessions/${made.id}/events`, url.searchParams.get("token")!, (ev) => ev.type === "turn_end");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await fetch(`${url.origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "hi" }) });
    const got = await events;
    // While the turn runs the thought is streamed in pieces, before the reply.
    const thought = got.filter((ev) => ev.type === "reasoning_delta").map((ev) => String(ev.delta ?? "")).join("");
    assert.equal(thought, "Let me check.");
    assert.ok(got.findIndex((ev) => ev.type === "reasoning_delta") < got.findIndex((ev) => ev.type === "text"), "the thought comes before the reply");

    // A reload shows the thought whole, and the last reply of a turn with it.
    const again = await (await fetch(`${url.origin}/api/sessions/${made.id}`, { headers })).json() as { history: Array<Record<string, unknown>> };
    const kept = again.history.filter((ev) => ev.type === "reasoning" || ev.type === "assistant");
    assert.deepEqual(kept.map((ev) => ev.type), ["reasoning", "assistant"]);
    assert.equal(kept[0].text, "Let me check.");
    assert.equal(kept[1].text, "Here it is for you");
    // How long the thought took is the wait for the reply's first word, not the time the reply
    // then took to arrive: the same number the page showed while the turn ran.
    assert.ok(typeof kept[0].startedAt === "number", "the thought's start is kept");
    const waited = (kept[0].at as number) - (kept[0].startedAt as number);
    const wholeCall = (kept[1].at as number) - (kept[0].startedAt as number);
    assert.ok(wholeCall >= 0.5, `the reply took its time (${wholeCall.toFixed(2)}s)`);
    assert.ok(waited < wholeCall / 2, `the thought is not charged with the reply's time (${waited.toFixed(2)}s of ${wholeCall.toFixed(2)}s)`);
    // The page is told when the wait began, so what it shows while the turn runs counts from there too.
    assert.equal(got.find((ev) => ev.type === "reasoning_delta")?.at, kept[0].startedAt, "the first piece of the thought says when the wait began");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: a key the model repeats in its thought is not kept in the conversation's record", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-thought-key-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  // Shaped like a key, and made up here.
  const key = `sk-${"a1B2c3D4e5".repeat(3)}`;
  const provider = new Scripted([(onEvent) => {
    onEvent?.({ type: "reasoning_delta", text: `The file holds ${key} and nothing else.` });
    return say("Done", onEvent);
  }]);
  const running = await startServer({ store: new SessionStore(home), provider });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${url.origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
    const events = sseUntil(`${url.origin}/api/sessions/${made.id}/events`, url.searchParams.get("token")!, (ev) => ev.type === "turn_end");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await fetch(`${url.origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "hi" }) });
    await events;
    const again = await (await fetch(`${url.origin}/api/sessions/${made.id}`, { headers })).json() as { history: Array<Record<string, unknown>> };
    const thought = again.history.find((ev) => ev.type === "reasoning");
    assert.ok(thought, "the thought is kept for a reload");
    assert.ok(!String(thought.text).includes(key), "the key itself is not written down");
    assert.match(String(thought.text), /\[redacted\]/, "its place is marked");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: the conversations put away are listed for the settings page, and come back or go for good", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-archived-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  const running = await startServer({ store: new SessionStore(home), provider: new Scripted([]) });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const call = async (method: string, target: string, body?: unknown) => {
    const res = await fetch(`${url.origin}${target}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  try {
    const made = await (await fetch(`${url.origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
    const other = await (await fetch(`${url.origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };

    assert.deepEqual((await call("GET", "/api/archived")).body, { sessions: [] }, "nothing is put away yet");
    assert.equal((await call("POST", `/api/sessions/${made.id}/flag`, { name: "archived", on: true })).status, 200);
    const listed = (await call("GET", "/api/archived")).body.sessions as Array<{ id: string; archived: boolean }>;
    assert.deepEqual(listed.map((row) => row.id), [made.id], "only the archived one is listed, and it says so");
    assert.equal(listed[0].archived, true);

    assert.equal((await call("POST", `/api/sessions/${made.id}/flag`, { name: "archived", on: false })).status, 200);
    assert.deepEqual((await call("GET", "/api/archived")).body, { sessions: [] }, "restored: no longer put away");

    await call("POST", `/api/sessions/${other.id}/flag`, { name: "archived", on: true });
    assert.equal((await call("POST", `/api/sessions/${other.id}/delete`, {})).status, 200);
    assert.deepEqual((await call("GET", "/api/archived")).body, { sessions: [] }, "deleted for good");
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("server: a folder without Git reads each turn's changes against its own snapshot", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-changes-home-"));
  // A folder of its own, outside any repository.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-changes-cwd-"));
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
  const writeCall = (file: string, id: string): ModelReply => ({
    content: null,
    toolCalls: [{ id, name: "write", arguments: { path: file, content: "three\n" } }],
    usage,
  });
  const running = await startServer({
    store: new SessionStore(home),
    // Every turn reaches for the folder, which is when a turn takes the checkpoint its changes
    // are read against.
    provider: new Scripted([
      () => writeCall("c.txt", "w1"), (onEvent) => say("done", onEvent),
      () => writeCall("d.txt", "w2"), (onEvent) => say("done", onEvent),
    ]),
  });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${url.origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd }) })).json() as { id: string };
    await fetch(`${url.origin}/api/sessions/${made.id}/trust`, { method: "POST", headers, body: "{}" });
    await fetch(`${url.origin}/api/sessions/${made.id}/config`, {
      method: "POST", headers, body: JSON.stringify({ key: "mode", value: "autonomous" }),
    });
    const events = sseUntil(`${url.origin}/api/sessions/${made.id}/events`, url.searchParams.get("token")!, (ev) => ev.type === "changes");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await fetch(`${url.origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "hi" }) });
    await events;

    // The turn's own snapshot range (before -> after) contains only what the turn wrote, even
    // after files outside the turn are edited.
    const turnChanges = await (await fetch(`${url.origin}/api/sessions/${made.id}/changes`, { headers })).json() as {
      label: string; files: { path: string }[];
    };
    assert.equal(turnChanges.label, "snapshot", "the page is told where the comparison comes from");
    assert.deepEqual(turnChanges.files.map((file) => file.path), ["c.txt"]);

    // Session scope compares the conversation's baseline against the live folder: external edits
    // and new files appear alongside the turn's write, and path boundaries still apply.
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(cwd, "b.txt"), "new\n");
    const changes = await (await fetch(`${url.origin}/api/sessions/${made.id}/changes?scope=session`, { headers })).json() as {
      files: { path: string; added: number; deleted: number }[];
    };
    assert.deepEqual(
      [...changes.files].sort((a, b) => a.path.localeCompare(b.path)),
      [
        { path: "a.txt", added: 1, deleted: 0 },
        { path: "b.txt", added: 1, deleted: 0 },
        { path: "c.txt", added: 1, deleted: 0 },
      ],
    );

    const diff = async (file: string) =>
      ((await (await fetch(`${url.origin}/api/sessions/${made.id}/changes/diff?scope=session&path=${encodeURIComponent(file)}`, { headers })).json()) as { patch: string }).patch;
    assert.match(await diff("a.txt"), /\+two/);
    assert.match(await diff("b.txt"), /\+new/, "a file the snapshot never had still has a diff");
    assert.equal(await diff("../a.txt"), "", "a path that climbs out of the folder reads nothing");
    assert.equal(await diff(path.join(cwd, "a.txt")), "", "nor does an absolute one");

    // The next turn writes one file: its event names the snapshot, and the card holds only that file.
    const next = sseUntil(`${url.origin}/api/sessions/${made.id}/events`, url.searchParams.get("token")!, (ev) => ev.type === "changes");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await fetch(`${url.origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "again" }) });
    const changeEvents = (await next).filter((ev) => ev.type === "changes");
    assert.equal(changeEvents[changeEvents.length - 1]?.label, "snapshot");
    const after = await (await fetch(`${url.origin}/api/sessions/${made.id}/changes`, { headers })).json() as {
      files: { path: string }[];
    };
    assert.deepEqual(after.files.map((file) => file.path), ["d.txt"], "only the second turn's file");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("server: the model catalog route answers known ids with numbers and unknown ids with found: false", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-server-catalog-"));
  // Prime the same cache the route reads, so the route never needs the network.
  const catalog = {
    vendor: { models: { "known-model": { limit: { context: 128_000, output: 4_096 } } } },
  };
  const fetcher = (async () => new Response(JSON.stringify(catalog), { status: 200 })) as typeof fetch;
  await lookupModel(home, "known-model", { fetch: fetcher, now: () => Date.now() });

  const running = await startServer({ store: new SessionStore(home), provider: new Scripted([]) });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  const ask = async (model?: string) => {
    const query = model === undefined ? "" : `?model=${encodeURIComponent(model)}`;
    const res = await fetch(`${url.origin}/api/model-catalog${query}`, { headers });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  try {
    assert.deepEqual(
      await ask("known-model"),
      { status: 200, body: { found: true, contextWindow: 128_000, maxOutput: 4_096 } },
      "a listed id comes back with its numbers",
    );
    assert.deepEqual(
      await ask("not-listed"),
      { status: 200, body: { found: false } },
      "an id the catalog does not have invents nothing",
    );
    assert.deepEqual(
      await ask(),
      { status: 200, body: { found: false } },
      "a request without a model answers found: false",
    );
    const unsigned = await fetch(`${url.origin}/api/model-catalog?model=known-model`);
    assert.equal(unsigned.status, 403, "the route keeps the service's token check");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("server: the provider list carries each model's output limit", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-server-provider-"));
  const store = new SessionStore(home);
  saveProvider(home, {
    name: "Listed",
    protocol: "openai-chat",
    apiBase: "https://listed.example.test/v1",
    models: [{ id: "limited", maxOutput: 2048 }, { id: "plain" }],
  });
  const running = await startServer({ store, provider: new Scripted([]) });
  const url = new URL(running.url);
  try {
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
    const list = await (await fetch(`${url.origin}/api/providers`, { headers })).json() as {
      providers: Array<{ models: Array<Record<string, unknown>> }>;
    };
    assert.equal(list.providers[0]?.models[0]?.maxOutput, 2048, "the page receives the saved limit");
    assert.equal("maxOutput" in (list.providers[0]?.models[1] ?? {}), false, "a model without one does not invent it");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("an editor is started by a program the platform can run: an exe directly, a cmd shim through a shell", () => {
  assert.deepEqual(chooseEditorLauncher(["C:\\tools\\code", "C:\\tools\\code.exe"]),
    { command: "C:\\tools\\code.exe", viaShell: false }, "an exe is started by itself");
  assert.deepEqual(chooseEditorLauncher([" C:\\tools\\code.cmd "]),
    { command: "C:\\tools\\code.cmd", viaShell: true }, "a cmd shim is started by the shell it needs");
  assert.equal(chooseEditorLauncher(["C:\\tools\\code"]), null,
    "the extensionless entry beside it is not runnable on Windows");
  assert.equal(chooseEditorLauncher([]), null);
});

test("a port the app's own requests refuse is never the service's, and a named one is refused rather than changed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-bad-port-"));
  try {
    // 6666 is on the Fetch standard's list: bound to it, the service could not be fetched at all.
    await assert.rejects(
      startServer({ store: new SessionStore(home), mcp: false, port: 6666 }),
      /6666.*refuse/,
      "a caller naming a port the app cannot reach is told so, not given a different one",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("server: /api/state reports project session status and pending_approvals across running, approval, idle, and error", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-state-status-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-state-proj-"));
  const store = new SessionStore(home);
  let releaseRunning!: () => void;
  const runningGate = new Promise<void>((resolve) => { releaseRunning = resolve; });
  const provider = new Scripted([
    async () => {
      await runningGate;
      return {
        content: "",
        toolCalls: [{ id: "w1", name: "write", arguments: { path: path.join(project, "out.txt"), content: "ok" } }],
        usage,
      };
    },
    (onEvent) => say("done", onEvent),
    () => { throw new Error("provider failure"); },
  ]);
  const running = await startServer({ store, provider, mcp: false });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const findRow = async (id: string) => {
    const overview = await (await fetch(`${origin}/api/state`, { headers })).json() as {
      projects: Array<{ sessions: Array<{ id: string; status: string; pending_approvals: number; busy: boolean }> }>;
    };
    return overview.projects.flatMap((p) => p.sessions).find((s) => s.id === id);
  };
  try {
    await fetch(`${origin}/api/projects`, { method: "POST", headers, body: JSON.stringify({ path: project }) });
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: project }) })).json() as { id: string };
    await fetch(`${origin}/api/sessions/${made.id}/trust`, { method: "POST", headers, body: "{}" });

    const initial = await findRow(made.id);
    assert.equal(initial?.status, "idle");
    assert.equal(initial?.pending_approvals, 0);

    const waitingApproval = sseUntil(`${origin}/api/sessions/${made.id}/events`, token, (ev) => ev.type === "approval_request");
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "write file" }) });

    await new Promise((r) => setTimeout(r, 80));
    const whileRunning = await findRow(made.id);
    assert.equal(whileRunning?.status, "running");
    assert.equal(whileRunning?.pending_approvals, 0);

    releaseRunning();
    const approvalEvents = await waitingApproval;
    const req = approvalEvents.find((ev) => ev.type === "approval_request") as { id: string };

    const whileApproval = await findRow(made.id);
    assert.equal(whileApproval?.status, "approval");
    assert.equal(whileApproval?.pending_approvals, 1);

    const finishedTurn = sseUntil(`${origin}/api/sessions/${made.id}/events`, token, (ev) => ev.type === "idle");
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${origin}/api/sessions/${made.id}/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: req.id, allow: true }),
    });
    await finishedTurn;

    const afterDone = await findRow(made.id);
    assert.equal(afterDone?.status, "idle");
    assert.equal(afterDone?.pending_approvals, 0);

    const erroredTurn = sseUntil(`${origin}/api/sessions/${made.id}/events`, token, (ev) => ev.type === "idle");
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "fail now" }) });
    await erroredTurn;

    const afterError = await findRow(made.id);
    assert.equal(afterError?.status, "error");
    assert.equal(afterError?.pending_approvals, 0);
  } finally {
    releaseRunning?.();
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
