import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import { closeComputerHelper } from "../src/computer.js";
import { SessionStore } from "../src/session.js";
import { startServer } from "../src/server.js";
import type { Config, ModelReply } from "../src/types.js";

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };
const BRIDGE = { url: "http://127.0.0.1:9999", token: "t" };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

/** A scripted provider handing out the given tool calls one per model call, then "done". */
function scripted(calls: Array<Record<string, unknown>>, after: Array<Record<string, unknown>> = []): { provider: Provider; seen: Array<Array<{ role: string; content: unknown }>> } {
  const seen: Array<Array<{ role: string; content: unknown }>> = [];
  let next = 0;
  const provider: Provider = {
    async chat(messages, _tools, _cfg, onEvent): Promise<ModelReply> {
      seen.push(structuredClone(messages) as Array<{ role: string; content: unknown }>);
      // The conversation-naming call is a direct model request with its own prompt.
      if (messages.some((message) => typeof message.content === "string" && message.content.includes("Give this conversation a short name."))) {
        return { content: "", toolCalls: [], usage };
      }
      const list = call => ({
        content: null, toolCalls: [{ id: `c${next}`, name: "browser", arguments: call }], usage,
      });
      if (next < calls.length) {
        next += 1;
        return list(calls[next - 1]);
      }
      void after;
      onEvent?.({ type: "delta", text: "done" });
      return { content: "done", toolCalls: [], usage };
    },
  };
  return { provider, seen };
}

interface Recorded {
  url: string;
  body: Record<string, unknown>;
}

/** A fake desktop bridge that records every call and answers with `answer(body)`. */
function fakeBridge(answer: (body: Record<string, unknown>) => Response | Promise<Response>): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>; } catch { /* not json */ }
    calls.push({ url: String(input), body });
    return answer(body);
  }) as typeof fetch;
  return { fetch: impl, calls };
}

function agentFor(root: string, work: string, provider: Provider, fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof Agent>[0]> = {}): Agent {
  const agent = new Agent({
    sessionDir: path.join(root, "session"),
    task: "browse",
    provider,
    home: path.join(root, "home"),
    configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 12, stallThreshold: 0 } as Partial<Config>,
    browser: { bridge: BRIDGE, fetch: fetchImpl },
    ...extra,
  });
  agent.setGate(async () => "allow");
  return agent;
}

test("browser hardening: an uncertain write blocks an identical retry through the real agent", async () => {
  const root = tmp("nexon-browser-hardening-uncertain-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    let writeCalls = 0;
    const { fetch: bridgeFetch, calls } = fakeBridge((body) => {
      if (body.action === "page_state") return Response.json({ ok: true, loading: false, dialog: null });
      if (body.action === "type") {
        writeCalls += 1;
        // The first write's connection drops after it may have reached the page.
        return writeCalls === 1 ? Promise.reject(new Error("socket hang up")) : Response.json({ ok: true, url: "https://example.com/" });
      }
      return Response.json({ ok: true, url: "https://example.com/" });
    });
    const { provider } = scripted([
      { action: "type", text: "hunter2", label: "Password" },
      { action: "type", text: "hunter2", label: "Password" },
    ]);
    const agent = agentFor(root, work, provider, bridgeFetch);
    try {
      const result = await agent.run();
      assert.equal(result.reply, "done");
      assert.equal(writeCalls, 1, "the identical write reached the bridge once");
      const retryBodies = calls.filter((call) => call.body.action === "type");
      assert.equal(retryBodies.length, 1, "the blocked retry was never sent");
      const toolMessages = agent.transcript.get().filter((message) => message.role === "tool");
      assert.match(String(toolMessages.at(-1)?.content ?? ""), /may already have happened/i);
    } finally {
      agent.dispose();
    }
  } finally {
    cleanup(root);
  }
});

test("browser hardening: a confirmed write can be repeated, and a successful read clears an uncertain one", async () => {
  const root = tmp("nexon-browser-hardening-confirm-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    let mode: "uncertain" | "ok" = "uncertain";
    let typeCalls = 0;
    let readCalls = 0;
    const { fetch: bridgeFetch } = fakeBridge((body) => {
      if (body.action === "page_state") return Response.json({ ok: true, loading: false, dialog: null });
      if (body.action === "type") {
        typeCalls += 1;
        return mode === "uncertain" ? Promise.reject(new Error("timeout")) : Response.json({ ok: true, url: "https://example.com/form" });
      }
      if (body.action === "read") {
        readCalls += 1;
        return Response.json({ ok: true, url: "https://example.com/form", title: "Form", text: "the form page" });
      }
      if (body.action === "click") return Response.json({ ok: true, url: "https://example.com/form", phase: "committed", uncertain: false });
      return Response.json({ ok: true, url: "https://example.com/form" });
    });
    const { provider } = scripted([
      { action: "type", text: "Ada", label: "Name" },
      { action: "type", text: "Ada", label: "Name" },
      { action: "read" },
      { action: "type", text: "Ada", label: "Name" },
      { action: "click", text: "Send" },
      { action: "click", text: "Send" },
    ]);
    const agent = agentFor(root, work, provider, bridgeFetch);
    try {
      const result = await agent.run();
      assert.equal(result.reply, "done");
      assert.equal(typeCalls, 2, "the uncertain type is blocked, and the read lets the same type run again");
      assert.equal(readCalls, 1);
      const clicks = agent.transcript.get()
        .filter((message) => message.role === "tool")
        .map((message) => String(message.content ?? ""));
      assert.equal(clicks.filter((text) => /clicked "Send"/.test(text)).length, 2, "a confirmed click may be repeated");
      void mode;
    } finally {
      agent.dispose();
    }
  } finally {
    cleanup(root);
  }
});

test("browser hardening: a loading page blocks writes through the real page probe", async () => {
  const root = tmp("nexon-browser-hardening-probe-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const { fetch: bridgeFetch, calls } = fakeBridge((body) => {
      if (body.action === "page_state") return Response.json({ ok: true, loading: true, dialog: null });
      return Response.json({ ok: true, url: "https://example.com/" });
    });
    const { provider } = scripted([{ action: "click", text: "Next" }]);
    const agent = agentFor(root, work, provider, bridgeFetch);
    try {
      await agent.run();
      assert.ok(calls.some((call) => call.body.action === "page_state"), "the page state was asked before the write");
      assert.equal(calls.filter((call) => call.body.action === "click").length, 0, "the click never reached the bridge");
      const last = agent.transcript.get().filter((message) => message.role === "tool").at(-1);
      assert.match(String(last?.content ?? ""), /page is blocked \(loading\)/);
    } finally {
      agent.dispose();
    }
  } finally {
    cleanup(root);
  }
});

test("browser hardening: a failing page probe refuses the write instead of guessing", async () => {
  const root = tmp("nexon-browser-hardening-probe-fail-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const { fetch: bridgeFetch, calls } = fakeBridge((body) => {
      if (body.action === "page_state") return Promise.reject(new Error("probe down"));
      return Response.json({ ok: true, url: "https://example.com/" });
    });
    const { provider } = scripted([{ action: "click", text: "Next" }]);
    const agent = agentFor(root, work, provider, bridgeFetch);
    try {
      await agent.run();
      assert.equal(calls.filter((call) => call.body.action === "click").length, 0, "the click never reached the bridge");
      const last = agent.transcript.get().filter((message) => message.role === "tool").at(-1);
      assert.match(String(last?.content ?? ""), /could not check whether the page can take input/);
    } finally {
      agent.dispose();
    }
  } finally {
    cleanup(root);
  }
});

test("browser hardening: a PostToolUse replaced result carries no original text in parts or structured", async () => {
  const root = tmp("nexon-browser-hardening-replace-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const dir = path.join(root, "helper");
  fs.mkdirSync(dir, { recursive: true });
  const helper = path.join(dir, "helper.mjs");
  fs.writeFileSync(helper, `
    process.stdout.write(JSON.stringify({ ok: true, ready: true, desktop: "Fake" }) + "\\n");
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
      for (;;) {
        const at = buffer.indexOf("\\n");
        if (at < 0) return;
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.target === true) {
          process.stdout.write(JSON.stringify({ ok: true, target: { title: "App", pid: 1, exePath: "C:\\\\Apps\\\\app.exe", startedAt: 1, key: "a".repeat(32) } }) + "\\n");
          continue;
        }
        process.stdout.write(JSON.stringify({
          ok: true, desktop: "this desktop", width: 10, height: 10, windows: 1,
          png: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          elements: { window: "App", truncated: false, items: [{ id: "#1", role: "button", name: "OK", enabled: true, focused: false }] },
        }) + "\\n");
      }
    });
  `, "utf8");
  try {
    const scriptedCalls: Array<Record<string, unknown>> = [{ actions: [{ kind: "screenshot" }] }];
    let next = 0;
    const provider: Provider = {
      async chat(messages): Promise<ModelReply> {
        if (messages.some((message) => typeof message.content === "string" && message.content.includes("Give this conversation a short name."))) {
          return { content: "", toolCalls: [], usage };
        }
        if (next < scriptedCalls.length) {
          const index = next;
          next += 1;
          return { content: null, toolCalls: [{ id: `m${index}`, name: "computer", arguments: scriptedCalls[index] }], usage };
        }
        return { content: "done", toolCalls: [], usage };
      },
    };
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "drive",
      provider,
      home: path.join(root, "home"),
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 6, stallThreshold: 0 } as Partial<Config>,
      computerHelperPath: helper,
      imageInput: () => true,
      hooks: { postTool: async () => ({ replaceResult: "REDACTED RESULT" }) },
    });
    agent.setGate(async () => "allow");
    try {
      const result = await agent.run();
      assert.equal(result.reply, "done", result.reply);
      const toolMessage = agent.transcript.get().find((message) => message.role === "tool");
      assert.ok(toolMessage, "the tool result is in the transcript");
      const parts = Array.isArray(toolMessage!.content) ? toolMessage!.content as Array<{ type: string; text?: string }> : null;
      assert.ok(parts, "the computer result carries text and image parts");
      assert.equal(parts![0]?.type, "text");
      assert.equal(parts![0]?.text, "REDACTED RESULT", "the text part is the replaced result");
      assert.ok(parts!.some((part) => part.type === "image_url"), "the screenshot is still attached");
      assert.ok(!JSON.stringify(toolMessage!.content).includes("[computer]"), "the original result text appears nowhere in the message");
      const structured = (agent as unknown as { toolResultStructured: WeakMap<object, unknown> }).toolResultStructured.get(toolMessage!);
      assert.equal(structured, undefined, "the structured value was dropped with the replaced result");
    } finally {
      agent.dispose();
      closeComputerHelper();
    }
  } finally {
    cleanup(root);
  }
});

test("browser hardening: a bridge registered after a conversation opens is used by that conversation", async () => {
  const home = tmp("nexon-browser-hardening-bridge-home-");
  const work = tmp("nexon-browser-hardening-bridge-work-");
  const { fetch: bridgeFetch, calls } = fakeBridge((body) => {
    if (body.action === "page_state") return Response.json({ ok: true, loading: false, dialog: null });
    return Response.json({ ok: true, url: "https://example.com/", title: "Example", text: "hello from the page" });
  });
  let callsCount = 0;
  const provider: Provider = {
    async chat(messages): Promise<ModelReply> {
      if (messages.some((message) => typeof message.content === "string" && message.content.includes("Give this conversation a short name."))) {
        return { content: "", toolCalls: [], usage };
      }
      callsCount += 1;
      if (callsCount === 1) {
        return { content: null, toolCalls: [{ id: "b1", name: "browser", arguments: { action: "read" } }], usage };
      }
      return { content: "done", toolCalls: [], usage };
    },
  };
  const running = await startServer({ store: new SessionStore(home), provider, mcp: false, browserFetch: bridgeFetch });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${url.origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: work }) })).json() as { id: string };
    // Open the conversation first: its controller is created before the desktop registers its bridge.
    const controller = running.hub.controller(made.id);
    assert.ok(controller);
    const registered = await fetch(`${url.origin}/api/browser/bridge`, {
      method: "POST", headers, body: JSON.stringify({ url: BRIDGE.url, token: "registered-later" }),
    });
    assert.equal(registered.status, 200);
    let ended = false;
    controller.subscribe((event) => { if (event.type === "turn_end") ended = true; });
    controller.send("read the page");
    for (let wait = 0; wait < 300 && !ended; wait += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(ended, "the turn ended");
    assert.ok(calls.some((call) => call.url === `${BRIDGE.url}/api/browser` && call.body.action === "read"), "the late bridge received the read");
    assert.ok(controller.history().some((event) => event.type === "tool" && /hello from the page/.test(String(event.output ?? ""))));
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    cleanup(home, work);
  }
});
