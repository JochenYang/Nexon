import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { saveProvider, setKey } from "../src/providers/store.ts";
import { resolveProvider } from "../src/providers/resolve.ts";
import { providerForResolved } from "../src/providers/factory.ts";
import { resolveSessionAffinityHeaders } from "../src/providers/session-affinity.ts";
import type { Config } from "../src/types.ts";
import { Agent } from "../src/agent.ts";
import { OpenAIResponsesProvider } from "../src/providers/responses.ts";
import { OpenAIJsonProvider } from "../src/provider.ts";

const cfg: Config = { model: "m", apiBase: "", apiKeyEnv: "NEXON_TEST_NO_KEY", contextWindow: 100_000 } as Config;

test("session affinity headers follow auto / on / off and OpenCode target rules", () => {
  const id = "abc123session";
  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "https://api.openai.com/v1", mode: "auto", sessionId: id }), {});
  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "https://opencode.ai/zen/go/v1", mode: "auto", sessionId: id }), { "x-opencode-session": id });
  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "https://opencode.ai/inference/go/v1", mode: "auto", sessionId: id }), { "x-opencode-session": id });
  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "https://opencode.ai/v1", mode: "auto", sessionId: id }), {}, "other opencode.ai paths are not OpenCode Go");
  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "https://evilopencode.ai/zen/go/v1", mode: "auto", sessionId: id }), {}, "lookalike domain never gets x-opencode-session");
  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "http://opencode.ai/zen/go/v1", mode: "auto", sessionId: id }), {}, "plain HTTP target never gets the dedicated header");
  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "https://sub.opencode.ai/zen/go/v1", mode: "auto", sessionId: id }), {}, "a subdomain is not the opencode.ai Go target");
  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "https://relay.example.com/v1", providerId: "opencode-go-local", mode: "auto", sessionId: id }), {}, "providerId alone never sends the dedicated header to a third party");

  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "https://relay.example.com/v1", mode: "on", sessionId: id }), { "x-session-id": id });
  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "https://relay.example.com/v1", mode: "off", sessionId: id }), {});
  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "https://opencode.ai/zen/go/v1", mode: "off", sessionId: id }), {});
  assert.deepEqual(resolveSessionAffinityHeaders({ apiBase: "https://relay.example.com/v1", mode: "on" }), {}, "no session id means no header");
});

test("providerForResolved sends session affinity headers on Chat, JSON fallback and Responses", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    seen.push({ url: String(input), headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {})) });
    if (String(input).endsWith("/responses")) {
      return new Response("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 10, output_tokens: 2 } } }) + "\n\n", { status: 200 });
    }
    return new Response("data: " + JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } }) + "\n\ndata: [DONE]\n\n", { status: 200 });
  }) as typeof fetch;

  for (const protocol of ["openai-chat", "openai-responses"] as const) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-aff-store-"));
    try {
      const p = saveProvider(home, { name: "Relay", protocol, apiBase: "https://relay.example.test/v1", defaultModel: "m", sessionAffinity: "on" });
      setKey(home, p.id, "test-key-123456");
      const resolved = resolveProvider({ home, providerId: p.id, model: "m" });
      assert.equal(resolved.sessionAffinity, "on");
      const provider = providerForResolved(resolved);
      await provider.chat([{ role: "user", content: "hi" }], [], { ...cfg, apiBase: resolved.apiBase }, () => {}, { cacheKey: "my-session-key-1" });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
  assert.equal(seen.length, 2);
  assert.equal(seen[0].headers["x-session-id"], "my-session-key-1");
  assert.equal(seen[1].headers["x-session-id"], "my-session-key-1");

  // Default auto does not send x-session-id to a plain relay
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-aff-auto-"));
  try {
    const p = saveProvider(home2, { name: "Plain", protocol: "openai-chat", apiBase: "https://plain.example.test/v1", defaultModel: "m" });
    setKey(home2, p.id, "test-key-123456");
    const provider = providerForResolved(resolveProvider({ home: home2, providerId: p.id, model: "m" }));
    await provider.chat([{ role: "user", content: "hi" }], [], { ...cfg, apiBase: "https://plain.example.test/v1" }, () => {}, { cacheKey: "key-2" });
    assert.equal(seen.at(-1)?.headers["x-session-id"], undefined);
  } finally {
    fs.rmSync(home2, { recursive: true, force: true });
  }
});

test("saveProvider persists and validates sessionAffinity, and API row roundtrips", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-aff-validate-"));
  try {
    const p = saveProvider(home, { name: "A", protocol: "openai-chat", apiBase: "https://a.test/v1", sessionAffinity: "on" });
    assert.equal(p.sessionAffinity, "on");
    const updated = saveProvider(home, { id: p.id, name: "A", protocol: "openai-chat", apiBase: "https://a.test/v1", sessionAffinity: "off" });
    assert.equal(updated.sessionAffinity, "off");
    assert.throws(() => saveProvider(home, { name: "B", protocol: "openai-chat", apiBase: "https://b.test/v1", sessionAffinity: "bad" as never }), /sessionAffinity/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("CLI fixed session directories get distinct persisted affinity keys while subagents share the root key", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-affinity-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const fixed = path.join(root, ".nexon-session");
  const home = path.join(root, "home");
  const mk = (dir: string, resume = false) => new Agent({
    sessionDir: dir, home, task: "hi", resume, configOverride: { workdir: root } as Partial<Config>,
    provider: { async chat() { return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } }; } },
  });
  const a1 = mk(fixed);
  t.after(() => a1.dispose());
  const key1 = (a1 as any).promptCacheKey();
  assert.match(key1, /^nexon-[a-f0-9]{24}$/);
  const resumed = mk(fixed, true);
  t.after(() => resumed.dispose());
  assert.equal((resumed as any).promptCacheKey(), key1, "resuming a CLI conversation keeps its affinity key");
  a1.resetTranscript();
  const key2 = (a1 as any).promptCacheKey();
  assert.notEqual(key1, key2, "starting a fresh conversation in the same CLI directory gets a new affinity key");
  const child = new Agent({
    sessionDir: path.join(fixed, "subagents", "c1"), home, task: "sub", sessionAffinityId: (a1 as any).sessionAffinityId,
    configOverride: { workdir: root } as Partial<Config>,
    provider: { async chat() { return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } }; } },
  });
  t.after(() => child.dispose());
  assert.equal((child as any).promptCacheKey(), (a1 as any).promptCacheKey(), "subagents share the root conversation's affinity key");
});

test("Responses sends prompt_cache_key by default, supports on/off, and drops it when a relay refuses it", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const bodies: Array<Record<string, unknown>> = [];
  let rejectPromptKey = true;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body));
    bodies.push(b);
    if ("prompt_cache_key" in b && rejectPromptKey) {
      return new Response(JSON.stringify({ error: { message: "Unrecognized request argument supplied: prompt_cache_key" } }), { status: 400 });
    }
    if (String(input).endsWith("/responses")) {
      return new Response("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 10, output_tokens: 2 } } }) + "\n\n", { status: 200 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } }), { status: 200 });
  }) as typeof fetch;

  const p = new OpenAIResponsesProvider({ baseUrl: "https://relay.example.test/v1", apiKey: "k", model: "m" });
  const r1 = await p.chat([{ role: "user", content: "hi" }], [], cfg, () => {}, { cacheKey: "nexon-key-1" });
  assert.equal(r1.content, "ok");
  assert.equal(bodies[0].prompt_cache_key, "nexon-key-1", "Responses auto sends prompt_cache_key on third-party relays");
  assert.equal("prompt_cache_key" in bodies[1], false, "relay refused prompt_cache_key, retried without it");
  await p.chat([{ role: "user", content: "hi again" }], [], cfg, () => {}, { cacheKey: "nexon-key-1" });
  assert.equal("prompt_cache_key" in bodies[2], false, "subsequent calls remember refusal and omit it");

  const pOff = new OpenAIResponsesProvider({ baseUrl: "https://relay2.example.test/v1", apiKey: "k", model: "m", promptCacheKey: "off" });
  await pOff.chat([{ role: "user", content: "hi" }], [], cfg, () => {}, { cacheKey: "nexon-key-2" });
  assert.equal("prompt_cache_key" in bodies.at(-1)!, false);

  rejectPromptKey = false;
  const pOnChat = new OpenAIJsonProvider({ baseUrl: "https://relay3.example.test/v1", apiKey: "test-api-key-long", model: "m", promptCacheKey: "on" });
  await pOnChat.chat([{ role: "user", content: "hi" }], [], cfg, undefined, { cacheKey: "nexon-key-3" });
  assert.equal(bodies.at(-1)!.prompt_cache_key, "nexon-key-3", "Chat with promptCacheKey=on sends it explicitly");
});

test("profile promptCacheKey option flows from store through resolve and factory to Responses", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const bodies: any[] = [];
  globalThis.fetch = (async (_i: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1 } } }) + "\n\n", { status: 200 });
  }) as typeof fetch;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-pck-"));
  try {
    const sp = saveProvider(home, { name: "R", protocol: "openai-responses", apiBase: "https://r.test/v1", defaultModel: "m", promptCacheKey: "off" });
    setKey(home, sp.id, "test-key-123456");
    const provider = providerForResolved(resolveProvider({ home, providerId: sp.id, model: "m" }));
    await provider.chat([{ role: "user", content: "hi" }], [], { ...cfg, apiBase: "https://r.test/v1" }, () => {}, { cacheKey: "nexon-key" });
    assert.equal("prompt_cache_key" in bodies[0], false, "profile promptCacheKey=off disables it via factory");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Anthropic session affinity follows OpenCode Go target and generic on/off without letting callers override auth headers", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const seen: Array<{ headers: Record<string, string> }> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    seen.push({ headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {})) });
    return new Response(JSON.stringify({
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const run = async (apiBase: string, sessionAffinity?: "auto" | "on" | "off", opts?: { headers?: Record<string, string> }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-aff-anthropic-"));
    try {
      const p = saveProvider(home, { name: "A", protocol: "anthropic", apiBase, defaultModel: "m", ...(sessionAffinity ? { sessionAffinity } : {}) });
      setKey(home, p.id, "test-key-123456");
      const provider = providerForResolved(resolveProvider({ home, providerId: p.id, model: "m" }));
      await provider.chat([{ role: "user", content: "hi" }], [], { ...cfg, apiBase }, undefined, { cacheKey: "my-session-key-1", ...opts });
      return seen.at(-1)!.headers;
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  };

  const goAuto = await run("https://opencode.ai/zen/go/v1");
  assert.equal(goAuto["x-opencode-session"], "my-session-key-1");
  assert.equal(goAuto["x-session-id"], undefined);
  const goOn = await run("https://opencode.ai/zen/go/v1", "on");
  assert.equal(goOn["x-opencode-session"], "my-session-key-1");
  const goOff = await run("https://opencode.ai/zen/go/v1", "off");
  assert.equal(goOff["x-opencode-session"], undefined);

  const plainAuto = await run("https://relay.example.test/v1");
  assert.equal(plainAuto["x-session-id"], undefined);
  assert.equal(plainAuto["x-opencode-session"], undefined);
  const plainOn = await run("https://relay.example.test/v1", "on");
  assert.equal(plainOn["x-session-id"], "my-session-key-1");
  const plainOff = await run("https://relay.example.test/v1", "off");
  assert.equal(plainOff["x-session-id"], undefined);

  const overridden = await run("https://relay.example.test/v1", "on", {
    headers: { Authorization: "Bearer evil", "x-api-key": "evil", "anthropic-version": "1999-01-01" },
  });
  assert.equal(overridden.Authorization, undefined);
  assert.equal(overridden["x-api-key"], "test-key-123456");
  assert.equal(overridden["anthropic-version"], "2023-06-01");
  assert.equal(overridden["x-session-id"], "my-session-key-1");
});
