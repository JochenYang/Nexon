import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { loadConfig } from "../src/config.js";
import { startServer } from "../src/server.js";
import { SessionStore, saveSettings } from "../src/session.js";
import { FallbackProvider } from "../src/provider.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ContentPart, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function tmpHome(prefix = "nexon-wiring-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/** A provider whose replies are scripted, so the whole path runs without a network. */
class Scripted implements Provider {
  calls = 0;
  seen: ChatMessage[][] = [];
  constructor(private script: Array<(onEvent?: (e: unknown) => void) => ModelReply>) {}
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: unknown, onEvent?: (e: unknown) => void): Promise<ModelReply> {
    // Naming and memory extraction are the controller's own calls, not scripted turns: they must
    // not consume a reply or stand in for the turn's messages.
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(structuredClone(messages));
    const step = this.script[Math.min(this.calls, this.script.length - 1)];
    this.calls++;
    return step(onEvent);
  }
}

const say = (text: string) => (onEvent?: (e: unknown) => void): ModelReply => {
  onEvent?.({ type: "delta", text });
  return { content: text, toolCalls: [], usage };
};

interface Harness {
  home: string;
  /** A folder of its own for the session: the service refuses a working directory that overlaps its home. */
  project: string;
  origin: string;
  token: string;
  headers: { Authorization: string; "Content-Type": string };
  close: () => void;
}

async function openServer(provider: Provider, configOverride?: Partial<Config>): Promise<Harness> {
  const home = tmpHome();
  const project = tmpHome("nexon-wiring-project-");
  const store = new SessionStore(home);
  const running = await startServer({ store, provider, configOverride });
  const url = new URL(running.url);
  return {
    home,
    project,
    origin: url.origin,
    token: url.searchParams.get("token")!,
    headers: { Authorization: `Bearer ${url.searchParams.get("token")!}`, "Content-Type": "application/json" },
    close: () => {
      running.hub.close();
      running.http.close();
      running.http.closeAllConnections?.();
      cleanup(home);
      cleanup(project);
    },
  };
}

async function createSession(s: Harness): Promise<string> {
  const made = await (await fetch(`${s.origin}/api/sessions`, {
    method: "POST", headers: s.headers, body: JSON.stringify({ cwd: s.project }),
  })).json() as { id: string };
  assert.ok(made.id);
  return made.id;
}

/** Send one message and read the event stream until the turn ends. */
async function sendAndWait(s: Harness, id: string, text: string): Promise<Record<string, unknown>[]> {
  const response = await fetch(`${s.origin}/api/sessions/${id}/events`, {
    headers: { Authorization: `Bearer ${s.token}` },
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const posted = await fetch(`${s.origin}/api/sessions/${id}/message`, {
    method: "POST", headers: s.headers, body: JSON.stringify({ text }),
  });
  assert.equal(posted.status, 200);
  const events: Record<string, unknown>[] = [];
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let at: number;
    while ((at = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      const line = block.split("\n").find((row) => row.startsWith("data: "));
      if (!line) continue;
      const event = JSON.parse(line.slice(6)) as Record<string, unknown>;
      events.push(event);
      if (event.type === "turn_end") {
        await reader.cancel();
        return events;
      }
    }
  }
  return events;
}

// ---------------------------------------------------------------------------
// attachments
// ---------------------------------------------------------------------------

test("wiring: an uploaded attachment travels with the message and can be removed", async () => {
  const provider = new Scripted([say("read it")]);
  const s = await openServer(provider);
  try {
    const id = await createSession(s);

    const upload = await fetch(`${s.origin}/api/sessions/${id}/attachments`, {
      method: "POST",
      headers: s.headers,
      body: JSON.stringify({ name: "note.txt", data: Buffer.from("hello attachment").toString("base64") }),
    });
    assert.equal(upload.status, 200);
    const { item } = await upload.json() as { item: { id: string; name: string; kind: string } };
    assert.equal(item.name, "note.txt");
    assert.equal(item.kind, "text");

    const listed = await (await fetch(`${s.origin}/api/sessions/${id}/attachments`, { headers: s.headers })).json() as {
      items: Array<{ id: string }>; pending: string[];
    };
    assert.equal(listed.items.length, 1);
    assert.deepEqual(listed.pending, [item.id]);

    const events = await sendAndWait(s, id, "read this file");
    const echoed = events.find((event) => event.type === "user") as { attachments?: string[] };
    assert.deepEqual(echoed.attachments, ["note.txt"]);

    // The provider sees the attachment as a content part beside the message text. (The memory
    // context block, when the folder has memory, is a later plain user message.)
    const lastCall = provider.seen.at(-1)!;
    const attached = [...lastCall].reverse().find((message) => message.role === "user" && Array.isArray(message.content));
    assert.ok(attached, "a message with an attachment is a parts array");
    const parts = attached.content as ContentPart[];
    assert.ok(parts.some((part) => part.type === "text" && part.text.startsWith("File note.txt:")));
    assert.ok(parts.some((part) => part.type === "text" && part.text.includes("hello attachment")));

    // The upload stays in the history but is no longer pending.
    const sent = await (await fetch(`${s.origin}/api/sessions/${id}/attachments`, { headers: s.headers })).json() as {
      items: Array<{ id: string; path: string }>; pending: string[];
    };
    assert.equal(sent.items.length, 1);
    assert.deepEqual(sent.pending, []);
    assert.equal(fs.existsSync(sent.items[0].path), true, "the disk file is kept for the history");

    const removed = await (await fetch(`${s.origin}/api/sessions/${id}/attachments`, {
      method: "DELETE", headers: s.headers, body: JSON.stringify({ id: item.id }),
    })).json() as { ok: boolean };
    assert.equal(removed.ok, true);

    const after = await (await fetch(`${s.origin}/api/sessions/${id}/attachments`, { headers: s.headers })).json() as {
      items: unknown[]; pending: string[];
    };
    assert.deepEqual(after.items, []);
    assert.deepEqual(after.pending, []);
  } finally {
    s.close();
  }
});

test("wiring: an attachment upload over the 32 MB envelope gets a readable error", async () => {
  const provider = new Scripted([say("unused")]);
  const s = await openServer(provider);
  try {
    const id = await createSession(s);
    const response = await fetch(`${s.origin}/api/sessions/${id}/attachments`, {
      method: "POST",
      headers: s.headers,
      body: "A".repeat(33 * 1024 * 1024),
    });
    assert.equal(response.status, 413);
    const body = await response.json() as { error: string };
    assert.match(body.error, /too large/i);
  } finally {
    s.close();
  }
});

// ---------------------------------------------------------------------------
// suggestions
// ---------------------------------------------------------------------------

test("wiring: suggestions follow next_question and degrade to an empty list", async () => {
  const provider = new Scripted([
    () => ({ content: '["first question","second question","third question","fourth question"]', toolCalls: [], usage }),
  ]);
  const s = await openServer(provider);
  try {
    const id = await createSession(s);

    const off = await (await fetch(`${s.origin}/api/sessions/${id}/suggestions`, { headers: s.headers })).json() as { suggestions: unknown[] };
    assert.deepEqual(off.suggestions, []);
    assert.equal(provider.calls, 0, "the model is not asked when the setting is off");

    saveSettings({ next_question: true }, s.home);
    const on = await (await fetch(`${s.origin}/api/sessions/${id}/suggestions`, { headers: s.headers })).json() as {
      suggestions: Array<{ text: string }>;
    };
    assert.ok(on.suggestions.length <= 3);
    assert.equal(on.suggestions.length, 3);
    for (const row of on.suggestions) assert.equal(typeof row.text, "string");
  } finally {
    s.close();
  }

  const failing: Provider = { async chat() { throw new Error("provider down"); } };
  const broken = await openServer(failing);
  try {
    const id = await createSession(broken);
    saveSettings({ next_question: true }, broken.home);
    const reply = await (await fetch(`${broken.origin}/api/sessions/${id}/suggestions`, { headers: broken.headers })).json() as { suggestions: unknown[] };
    assert.deepEqual(reply.suggestions, []);
  } finally {
    broken.close();
  }
});

test("wiring: prompt prediction follows prompt_prediction, needs history and degrades silently", async () => {
  const provider = new Scripted([
    say("The tests are written."),
    () => ({ content: "Run the test suite now", toolCalls: [], usage }),
  ]);
  const s = await openServer(provider);
  try {
    const id = await createSession(s);
    saveSettings({ prompt_prediction: true }, s.home);
    // A conversation with no assistant reply yet has nothing to predict from.
    const empty = await (await fetch(`${s.origin}/api/sessions/${id}/prediction`, { headers: s.headers })).json() as { prediction: string };
    assert.equal(empty.prediction, "");
    assert.equal(provider.calls, 0, "the model is not asked without history");

    await sendAndWait(s, id, "Write the tests");
    const callsBefore = provider.calls;
    const on = await (await fetch(`${s.origin}/api/sessions/${id}/prediction`, { headers: s.headers })).json() as { prediction: string };
    assert.equal(on.prediction, "Run the test suite now");
    assert.equal(provider.calls, callsBefore + 1);

    saveSettings({ prompt_prediction: false }, s.home);
    const off = await (await fetch(`${s.origin}/api/sessions/${id}/prediction`, { headers: s.headers })).json() as { prediction: string };
    assert.equal(off.prediction, "");
    assert.equal(provider.calls, callsBefore + 1, "the model is not asked when the setting is off");
  } finally {
    s.close();
  }

  const failing: Provider = { async chat() { throw new Error("provider down"); } };
  const broken = await openServer(failing);
  try {
    const id = await createSession(broken);
    saveSettings({ prompt_prediction: true }, broken.home);
    const res = await fetch(`${broken.origin}/api/sessions/${id}/prediction`, { headers: broken.headers });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { prediction: "" });
  } finally {
    broken.close();
  }
});

// ---------------------------------------------------------------------------
// trace
// ---------------------------------------------------------------------------

test("wiring: trace records sanitized provider calls", async () => {
  const provider = new Scripted([
    () => {
      const err = new Error("HTTP 500: Bearer sk-secret-abcdef123456 rejected");
      (err as { status?: number }).status = 500;
      throw err;
    },
    say("recovered"),
  ]);
  const s = await openServer(provider, { apiBase: "https://gw.example/v1?token=sk-url-secret", apiKeyEnv: "" });
  try {
    const id = await createSession(s);
    const first = await sendAndWait(s, id, "fail once");
    assert.equal((first.find((event) => event.type === "turn_end") as { status?: string }).status, "error");
    const second = await sendAndWait(s, id, "try again");
    assert.equal((second.find((event) => event.type === "turn_end") as { status?: string }).status, "done");

    const trace = await (await fetch(`${s.origin}/api/sessions/${id}/trace`, { headers: s.headers })).json() as {
      entries: Array<{ url: string; error?: string }>;
    };
    assert.ok(trace.entries.length >= 2);
    assert.ok(trace.entries.some((entry) => typeof entry.error === "string"), "the failed call is recorded");
    for (const entry of trace.entries) {
      assert.ok(!entry.url.includes("sk-url-secret"), "the query token is stripped");
      assert.ok(!String(entry.error ?? "").includes("sk-secret-abcdef"), "the bearer token is redacted");
    }

    const state = await (await fetch(`${s.origin}/api/sessions/${id}`, { headers: s.headers })).json() as {
      state: { trace: number };
    };
    assert.equal(state.state.trace, trace.entries.length);
  } finally {
    s.close();
  }
});

// ---------------------------------------------------------------------------
// model discovery
// ---------------------------------------------------------------------------

test("wiring: model discovery falls back to the configured model without throwing", async () => {
  const provider = new Scripted([say("unused")]);
  const s = await openServer(provider, { apiBase: "http://127.0.0.1:1/v1", apiKeyEnv: "" });
  try {
    const global = await (await fetch(`${s.origin}/api/models`, { headers: s.headers })).json() as {
      models: string[]; current: string; models_scope: string;
    };
    assert.equal(global.models_scope, "config");
    assert.deepEqual(global.models, [global.current]);

    const id = await createSession(s);
    const session = await (await fetch(`${s.origin}/api/sessions/${id}/models`, { headers: s.headers })).json() as {
      models: string[]; current: string; models_scope: string;
    };
    assert.equal(session.models_scope, "config");
    assert.deepEqual(session.models, [session.current]);
  } finally {
    s.close();
  }
});

// ---------------------------------------------------------------------------
// reasoning effort
// ---------------------------------------------------------------------------

test("wiring: reasoning effort is a session setting and invalid values are ignored", async () => {
  const provider = new Scripted([say("unused")]);
  const s = await openServer(provider);
  try {
    const id = await createSession(s);
    const set = await (await fetch(`${s.origin}/api/sessions/${id}/config`, {
      method: "POST", headers: s.headers, body: JSON.stringify({ key: "reasoning_effort", value: "high" }),
    })).json() as { state: { reasoning_effort: string } };
    assert.equal(set.state.reasoning_effort, "high");

    const bogus = await (await fetch(`${s.origin}/api/sessions/${id}/config`, {
      method: "POST", headers: s.headers, body: JSON.stringify({ key: "reasoning_effort", value: "extreme" }),
    })).json() as { state: { reasoning_effort: string } };
    assert.equal(bogus.state.reasoning_effort, "high", "an unknown value changes nothing");

    const state = await (await fetch(`${s.origin}/api/sessions/${id}`, { headers: s.headers })).json() as {
      state: { reasoning_effort: string };
    };
    assert.equal(state.state.reasoning_effort, "high");
  } finally {
    s.close();
  }

  const configDir = tmpHome("nexon-wiring-config-");
  try {
    const valid = path.join(configDir, "valid.json");
    fs.writeFileSync(valid, JSON.stringify({ reasoningEffort: "medium" }), "utf8");
    assert.equal(loadConfig(valid).reasoningEffort, "medium");

    const invalid = path.join(configDir, "invalid.json");
    fs.writeFileSync(invalid, JSON.stringify({ reasoningEffort: "turbo" }), "utf8");
    assert.equal(loadConfig(invalid).reasoningEffort, undefined);
  } finally {
    cleanup(configDir);
  }
});

test("wiring: the two levels above high are settings like the others, on every path that reads them", async () => {
  for (const level of ["xhigh", "max"]) {
    const provider = new Scripted([say("unused")]);
    const s = await openServer(provider);
    try {
      const id = await createSession(s);
      const set = await (await fetch(`${s.origin}/api/sessions/${id}/config`, {
        method: "POST", headers: s.headers, body: JSON.stringify({ key: "reasoning_effort", value: level }),
      })).json() as { state: { reasoning_effort: string } };
      assert.equal(set.state.reasoning_effort, level);
    } finally {
      s.close();
    }
    const file = path.join(tmpHome("nexon-wiring-effort-"), "config.json");
    fs.writeFileSync(file, JSON.stringify({ reasoningEffort: level }), "utf8");
    assert.equal(loadConfig(file).reasoningEffort, level);
  }
});

// ---------------------------------------------------------------------------
// transport fallback
// ---------------------------------------------------------------------------

test("wiring: the default provider is the stream-then-JSON fallback", async () => {
  const dir = tmpHome("nexon-wiring-provider-");
  try {
    const agent = new Agent({ sessionDir: path.join(dir, "chat"), task: "hello" });
    const internal = (agent as unknown as { provider: { constructor: { name: string } } }).provider;
    assert.equal(internal.constructor.name, "FallbackProvider");

    const jsonAgent = new Agent({ sessionDir: path.join(dir, "json"), task: "hello", useJsonProvider: true });
    const jsonInternal = (jsonAgent as unknown as { provider: { constructor: { name: string } } }).provider;
    assert.equal(jsonInternal.constructor.name, "OpenAIJsonProvider");

    // A 5xx from the streaming transport still yields the JSON transport's reply.
    const primary: Provider = {
      async chat() {
        const err = new Error("HTTP 500: upstream down");
        (err as { status?: number }).status = 500;
        throw err;
      },
    };
    const secondary: Provider = { async chat() { return { content: "fallback answer", toolCalls: [], usage }; } };
    const reply = await new FallbackProvider(primary, secondary).chat([], [], loadConfig());
    assert.equal(reply.content, "fallback answer");
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function runCli(args: string[], home: string) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, NEXON_HOME: home },
  });
}

test("wiring: the cli subcommands print their report and exit with the right code", () => {
  const home = tmpHome("nexon-wiring-cli-");
  try {
    const stats = runCli(["stats"], home);
    assert.equal(stats.status, 0, stats.stderr);
    assert.match(stats.stdout, /Nexon session stats/);
    assert.match(stats.stdout, /Sessions\s+0/);

    const statsJson = runCli(["stats", "--json"], home);
    assert.equal(statsJson.status, 0, statsJson.stderr);
    assert.equal((JSON.parse(statsJson.stdout) as { sessions: number }).sessions, 0);

    // An empty home has no settings file, so the config check fails and the code is 1.
    const doctor = runCli(["doctor"], home);
    assert.equal(doctor.status, 1, doctor.stderr);
    assert.match(doctor.stdout, /Nexon doctor/);

    const doctorJson = runCli(["doctor", "--json"], home);
    assert.equal(doctorJson.status, 1, doctorJson.stderr);
    assert.ok(Array.isArray(JSON.parse(doctorJson.stdout)));

    const update = runCli(["update", "--offline"], home);
    assert.equal(update.status, 0, update.stderr);
    assert.match(update.stdout, /current:/);
    assert.match(update.stdout, /offline mode/);

    const gc = runCli(["gc"], home);
    assert.equal(gc.status, 0, gc.stderr);
    assert.match(gc.stdout, /Nexon gc/);
    assert.match(gc.stdout, /dry run/);

    const unknown = runCli(["bogus"], home);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown command/);
  } finally {
    cleanup(home);
  }
});
