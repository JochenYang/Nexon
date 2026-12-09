import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import { maskKey, readSearchEngineKeys } from "../src/providers/store.js";
import { noteQuotaFailure, noteQuotaSuccess, resetQuotaState } from "../src/tools/search/quota.js";
import { noteSearchFailure, noteSearchSuccess } from "../src/tools/search/outcome.js";

/**
 * The three search routes, offline: the status shape, appending and deleting one key, the switch,
 * and the process-only quota field. The actual query route is covered at the tool level; here only
 * its validation is exercised, so no request leaves the machine.
 */

function tmpHome(prefix = "nexon-websearch-api-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("the search status, key append/delete and switch match the page's contract", async () => {
  const home = tmpHome();
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const getStatus = async () => {
    const res = await fetch(`${origin}/api/search-status`, { headers });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${origin}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const del = async (route: string, body: unknown) => {
    const res = await fetch(`${origin}${route}`, { method: "DELETE", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const key = "sk-engine-secret-0123456789abcdef";
  resetQuotaState();
  try {
    const initial = await getStatus();
    assert.equal(initial.status, 200);
    assert.equal(initial.body.enabled, true, "on by default");
    assert.deepEqual(initial.body.endpoint, { url: null, keyConfigured: false, keyMasked: null });
    assert.equal(initial.body.quota, null);
    assert.equal(initial.body.failure, null);
    const engines = initial.body.engines as Array<{ id: string; keys: Array<{ id: string; masked: string }> }>;
    assert.deepEqual(engines.map((engine) => engine.id), ["anysearch", "exa", "parallel"]);
    for (const engine of engines) assert.deepEqual(engine.keys, []);

    const off = await post("/api/settings", { key: "websearch_enabled", value: false });
    assert.equal(off.status, 200);
    assert.equal((await getStatus()).body.enabled, false);
    const wrong = await post("/api/settings", { key: "websearch_enabled", value: "yes" });
    assert.equal(wrong.status, 400);

    const added = await post("/api/search-engine-key", { engine: "anysearch", key });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const addedEngines = added.body.engines as Array<{ id: string; keys: Array<{ id: string; masked: string }> }>;
    const anysearch = addedEngines.find((engine) => engine.id === "anysearch");
    assert.equal(anysearch?.keys.length, 1);
    assert.equal(JSON.stringify(added.body).includes(key), false, "the answer never carries the key");
    assert.ok(anysearch?.keys[0].id);
    assert.ok(anysearch?.keys[0].masked);
    assert.equal(readSearchEngineKeys(home, "anysearch")[0].key, key);

    assert.equal((await post("/api/search-engine-key", { engine: "anysearch", key })).status, 400, "duplicate");
    assert.equal((await post("/api/search-engine-key", { engine: "anysearch", key: "  " })).status, 400, "empty");
    assert.equal((await post("/api/search-engine-key", { engine: "nope", key })).status, 400, "unknown engine");

    const removed = await del("/api/search-engine-key", { engine: "anysearch", keyId: anysearch?.keys[0].id });
    assert.equal(removed.status, 200);
    assert.deepEqual(
      (removed.body.engines as Array<{ id: string; keys: unknown[] }>).find((engine) => engine.id === "anysearch")?.keys,
      [],
    );
    assert.equal((await del("/api/search-engine-key", { engine: "anysearch", keyId: anysearch?.keys[0].id })).status, 404);
    assert.equal((await del("/api/search-engine-key", { engine: "nope", keyId: "x" })).status, 400);
    assert.equal((await del("/api/search-engine-key", { engine: "anysearch" })).status, 400);

    // The page shows a recent record only; an old one would describe a call that is long over.
    const quotaAt = Date.now() - 1_000;
    noteQuotaFailure("exa", quotaAt);
    assert.deepEqual((await getStatus()).body.quota, { engine: "exa", at: quotaAt });
    noteQuotaSuccess("exa");
    assert.equal((await getStatus()).body.quota, null, "a later success clears that engine's record");

    noteSearchFailure("anysearch", "HTTP 500", 5_678);
    assert.deepEqual((await getStatus()).body.failure, { source: "anysearch", reason: "HTTP 500", at: 5_678 });
    noteSearchSuccess();
    assert.equal((await getStatus()).body.failure, null, "a later answer clears the failure");

    assert.equal((await post("/api/search-test", { engine: "nope" })).status, 400);
  } finally {
    resetQuotaState();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the status reports the key the chain would actually send", async () => {
  const home = tmpHome();
  const storedKey = "sk-stored-search-0123456789abcdef";
  const envKey = "sk-env-search-0123456789abcdef";
  const before = { url: process.env.NEXON_SEARCH_URL, key: process.env.NEXON_SEARCH_KEY };
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${url.origin}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const endpointOf = async () => {
    const res = await fetch(`${url.origin}/api/search-status`, { headers });
    return (await res.json() as { endpoint: { keyConfigured: boolean; keyMasked: string | null } }).endpoint;
  };
  try {
    delete process.env.NEXON_SEARCH_URL;
    delete process.env.NEXON_SEARCH_KEY;
    assert.equal((await post("/api/search-key", { key: storedKey })).status, 200);
    const storedStatus = await endpointOf();
    assert.equal(storedStatus.keyConfigured, true);
    assert.equal(storedStatus.keyMasked, maskKey(storedKey));

    // The environment names the endpoint: the stored key belongs to the settings endpoint and is
    // not sent there, so the page must not claim a key is configured.
    process.env.NEXON_SEARCH_URL = "https://env.example/api";
    const envUrlOnly = await endpointOf();
    assert.equal(envUrlOnly.keyConfigured, false);
    assert.equal(envUrlOnly.keyMasked, null);

    // The environment's key is the one that travels, and its mask is what the page sees.
    process.env.NEXON_SEARCH_KEY = envKey;
    const withEnvKey = await endpointOf();
    assert.equal(withEnvKey.keyConfigured, true);
    assert.equal(withEnvKey.keyMasked, maskKey(envKey));
    assert.equal(JSON.stringify(withEnvKey).includes(envKey), false, "the status never carries the key");
  } finally {
    if (before.url === undefined) delete process.env.NEXON_SEARCH_URL; else process.env.NEXON_SEARCH_URL = before.url;
    if (before.key === undefined) delete process.env.NEXON_SEARCH_KEY; else process.env.NEXON_SEARCH_KEY = before.key;
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the search test refuses while the switch is off, and a clean zero is still an answer", async () => {
  const home = tmpHome();
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${url.origin}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    assert.equal((await post("/api/settings", { key: "websearch_enabled", value: false })).status, 200);
    const refused = await post("/api/search-test", {});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.ok, false);
    assert.equal(refused.body.results, 0);
    assert.match(String(refused.body.message), /turned off|extensions/i);
    assert.match(String(refused.body.error), /turned off|extensions/i);

    assert.equal((await post("/api/settings", { key: "websearch_enabled", value: true })).status, 200);
    // One named engine, answered with a known shape and no hits: every source answered, so the
    // search is healthy even though there is nothing to show.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      if (target.startsWith("https://")) {
        return new Response(JSON.stringify({ code: 0, message: "success", data: { results: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    try {
      const clean = await post("/api/search-test", { engine: "anysearch" });
      assert.equal(clean.status, 200);
      assert.equal(clean.body.ok, true, JSON.stringify(clean.body));
      assert.equal(clean.body.results, 0);
      assert.equal(typeof clean.body.message, "string");
      assert.ok(String(clean.body.message).length > 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a search endpoint placeholder in the host is refused, one in the path is not", async () => {
  const home = tmpHome();
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const save = async (value: string) => {
    const res = await fetch(`${url.origin}/api/settings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ key: "search_url", value, confirm: true }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const inHost = await save("https://example.com{query}/api");
    assert.equal(inHost.status, 400);
    assert.match(String(inHost.body.error), /host|placeholder/i);
    assert.equal((await save("https://{query}.example.com/api")).status, 400);

    // The path placeholders are the supported form; only the authority is refused.
    const inPath = await save("https://search.example/api/{query}?limit={limit}");
    assert.equal(inPath.status, 200, JSON.stringify(inPath.body));
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a hand-edited switch value reads as off for the page, the status and the test route alike", async () => {
  const home = tmpHome();
  // The route refuses a value that is not a boolean; a file edited by hand is the way in.
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ websearch_enabled: "false" }));
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const get = async (route: string) => {
    const res = await fetch(`${url.origin}${route}`, { headers });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${url.origin}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    assert.equal((await get("/api/search-status")).body.enabled, false, "the status says off");
    const payload = (await get("/api/settings")).body as { values: Record<string, unknown> };
    assert.equal(payload.values.websearch_enabled, false, "so does the settings payload");
    const refused = await post("/api/search-test", {});
    assert.equal(refused.status, 409, "and no query is sent");
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the status stays readable when the environment carries the key and the store cannot be read", async () => {
  const home = tmpHome();
  // A directory where the credential file belongs: reading it throws.
  fs.mkdirSync(path.join(home, "credentials.json"), { recursive: true });
  const before = { url: process.env.NEXON_SEARCH_URL, key: process.env.NEXON_SEARCH_KEY };
  process.env.NEXON_SEARCH_URL = "https://env.example/api";
  process.env.NEXON_SEARCH_KEY = "sk-env-search-0123456789abcdef";
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  try {
    const res = await fetch(`${url.origin}/api/search-status`, { headers });
    assert.equal(res.status, 200, "the card is usable");
    const body = await res.json() as {
      endpoint: { keyConfigured: boolean; keyMasked: string | null };
      engines: Array<{ id: string; keys: unknown[] }>;
    };
    assert.equal(body.endpoint.keyConfigured, true, "the environment's key is what a search would send");
    assert.equal(body.endpoint.keyMasked, maskKey("sk-env-search-0123456789abcdef"));
    assert.deepEqual(body.engines.map((engine) => engine.keys), [[], [], []]);
  } finally {
    if (before.url === undefined) delete process.env.NEXON_SEARCH_URL; else process.env.NEXON_SEARCH_URL = before.url;
    if (before.key === undefined) delete process.env.NEXON_SEARCH_KEY; else process.env.NEXON_SEARCH_KEY = before.key;
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("saving an endpoint applies the same credential-name rule the tool applies", async () => {
  const home = tmpHome();
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const save = async (value: string) => {
    const res = await fetch(`${url.origin}/api/settings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ key: "search_url", value, confirm: true }),
    });
    return res.status;
  };
  try {
    // What the tool accepts must be savable, and what it refuses must not be.
    assert.equal(await save("https://search.example/api?design=compact"), 200);
    assert.equal(await save("https://search.example/api?format=json"), 200);
    assert.equal(await save("https://search.example/api?x-sig=abc"), 400);
    assert.equal(await save("https://search.example/api?sign=abc"), 400);
    assert.equal(await save("https://search.example/api?api%6Bey=abc"), 400, "the decoded name is judged");
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
