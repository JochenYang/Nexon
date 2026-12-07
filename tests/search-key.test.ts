import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer } from "../src/server.js";
import { SessionStore, loadSettings, saveSettings, settingsPath } from "../src/session.js";
import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config } from "../src/types.js";
import {
  credentialsPath,
  deleteSearchKey,
  describeSearchKey,
  readKey,
  readSearchKey,
  saveProvider,
  setKey,
  setSearchKey,
} from "../src/providers/store.js";
import { runWebsearch, searchConfigured } from "../src/tools/websearch.js";

/**
 * The built-in search tool's endpoint and key can be set from the app: the URL in `settings.json`,
 * the key in the credential store beside the provider keys. Neither the settings nor any answer
 * ever carries the key itself.
 */

function tmpHome(prefix = "nexon-search-key-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const KEY = "sk-search-secret-0123456789abcdef";

test("the search key is stored with the provider keys, and no answer carries it", () => {
  const home = tmpHome();
  try {
    assert.deepEqual(describeSearchKey(home), { configured: false, source: "none", writable: true });
    const described = setSearchKey(home, KEY);
    assert.equal(described.configured, true);
    assert.equal(described.source, "store");
    assert.ok(described.masked && !described.masked.includes(KEY), "the answer masks the key");
    assert.equal(readSearchKey(home), KEY);
    assert.equal(JSON.parse(fs.readFileSync(credentialsPath(home), "utf8"))[":search"].key, KEY);
    assert.equal(fs.existsSync(settingsPath(home)), false, "nothing is written to settings.json");

    // A provider's own key is a different entry, and a provider cannot be named like this one.
    const provider = saveProvider(home, {
      name: "Alpha",
      protocol: "openai-chat",
      apiBase: "https://alpha.example.test/v1",
      models: [{ id: "alpha-model" }],
    });
    setKey(home, provider.id, "sk-provider-0123456789abcdefghij");
    assert.equal(readSearchKey(home), KEY, "a provider key does not replace the search key");
    assert.equal(readKey(home, provider.id), "sk-provider-0123456789abcdefghij");
    assert.equal(readKey(home, ":search"), null, "the search entry is not a provider's key");

    assert.equal(deleteSearchKey(home), true);
    assert.equal(readSearchKey(home), null);
    assert.equal(readKey(home, provider.id), "sk-provider-0123456789abcdefghij", "the provider key is untouched");
    assert.equal(deleteSearchKey(home), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a key that could not be sent in a header is refused before anything is written", () => {
  const home = tmpHome();
  try {
    assert.throws(() => setSearchKey(home, ""), /empty/);
    assert.throws(() => setSearchKey(home, "   "), /empty/);
    assert.throws(() => setSearchKey(home, "abc\ndef"), /control characters/);
    assert.throws(() => setSearchKey(home, "k".repeat(8193)), /at most/);
    assert.equal(readSearchKey(home), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the stored key stands in for the environment variable, which still wins", async () => {
  const envKey = "sk-env-0123456789abcdefghij";
  assert.equal(searchConfigured({}, "https://search.example/api", null), false, "an endpoint alone is not enough");
  assert.equal(searchConfigured({}, "https://search.example/api", KEY), true);
  assert.equal(searchConfigured({ NEXON_SEARCH_KEY: envKey }, null, null), false, "a key alone is not enough");
  // A key belongs to the endpoint it was saved for: the environment's endpoint takes only the
  // environment's key, never one saved in the app for an address of the person's own.
  assert.equal(searchConfigured({ NEXON_SEARCH_URL: "https://env.example/api" }, null, KEY), false);
  assert.equal(
    searchConfigured({ NEXON_SEARCH_URL: "https://env.example/api", NEXON_SEARCH_KEY: envKey }, "https://search.example/api", KEY),
    true,
  );

  const seen: RequestInit[] = [];
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    seen.push(init ?? {});
    return new Response(JSON.stringify({ results: [{ title: "T", url: "https://example.com", snippet: "S" }] }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const stored = await runWebsearch(
    { query: "typescript" },
    { env: {}, settingsUrl: "https://search.example/api", storedKey: KEY, fetchImpl },
  );
  assert.equal(stored.ok, true, stored.text);
  assert.equal(new Headers(seen[0].headers).get("authorization"), `Bearer ${KEY}`);

  await runWebsearch(
    { query: "typescript" },
    { env: { NEXON_SEARCH_KEY: envKey }, settingsUrl: "https://search.example/api", storedKey: KEY, fetchImpl },
  );
  assert.equal(new Headers(seen[1].headers).get("authorization"), `Bearer ${envKey}`, "the environment wins");

  // The environment names an endpoint of its own and has no key: nothing is sent at all, and the
  // key saved for another endpoint stays here.
  const crossed = await runWebsearch(
    { query: "typescript" },
    { env: { NEXON_SEARCH_URL: "https://env.example/api" }, settingsUrl: "https://search.example/api", storedKey: KEY, fetchImpl },
  );
  assert.equal(crossed.ok, false);
  assert.equal(seen.length, 2, "no request went out");
  assert.match(crossed.text, /NEXON_SEARCH_KEY/);
  assert.equal(crossed.text.includes(KEY), false, "the answer never carries the key");
});

test("a session offers websearch once the endpoint and the key are set in the app", async () => {
  const root = tmpHome("nexon-search-agent-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const previous = process.env.NEXON_SEARCH_KEY;
  delete process.env.NEXON_SEARCH_KEY;
  try {
    saveSettings({ search_url: "https://search.example/api" }, root);
    const offered: string[][] = [];
    const provider: Provider = {
      async chat(_messages: ChatMessage[], tools: unknown[], _cfg: Config) {
        offered.push(tools
          .map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
          .filter((name): name is string => typeof name === "string"));
        return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      },
    };
    const session = (name: string) => new Agent({
      sessionDir: path.join(root, name),
      task: "hi",
      home: root,
      provider,
      configOverride: { workdir: work, maxTurns: 2 },
    });
    await session("without").run();
    assert.equal(offered[0].includes("websearch"), false, "an endpoint without a key offers no tool that can only fail");

    setSearchKey(root, KEY);
    await session("with").run();
    assert.equal(offered[1].includes("websearch"), true, "the key saved in the app is enough");
  } finally {
    if (previous === undefined) delete process.env.NEXON_SEARCH_KEY;
    else process.env.NEXON_SEARCH_KEY = previous;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the service sets the endpoint and the key, and refuses an endpoint that is not https", async () => {
  const home = tmpHome();
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${origin}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const empty = await (await fetch(`${origin}/api/search-key`, { headers })).json() as { key: { configured: boolean } };
    assert.equal(empty.key.configured, false);

    for (const bad of ["http://search.example/api", "https://user:pw@search.example/api", "https://search.example/{key}", "not a url", 42]) {
      const refused = await post("/api/settings", { key: "search_url", value: bad });
      assert.equal(refused.status, 400, `${String(bad)} is refused`);
      assert.equal(loadSettings(home).search_url, undefined, "nothing is saved for a refused endpoint");
    }

    const saved = await post("/api/settings", { key: "search_url", value: "https://search.example/api" });
    assert.equal(saved.status, 200);
    assert.equal(loadSettings(home).search_url, "https://search.example/api");

    const keyed = await post("/api/search-key", { key: KEY });
    assert.equal(keyed.status, 200);
    assert.deepEqual(keyed.body.key, { configured: true, source: "store", writable: true, masked: describeSearchKey(home).masked });
    assert.equal(JSON.stringify(keyed.body).includes(KEY), false, "the answer never carries the key");
    assert.equal(readSearchKey(home), KEY);

    const cleared = await post("/api/search-key", { key: null });
    assert.equal(cleared.status, 200);
    assert.equal((cleared.body.key as { configured: boolean }).configured, false);
    assert.equal(readSearchKey(home), null);

    const wrongType = await post("/api/search-key", { key: 42 });
    assert.equal(wrongType.status, 400);
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the endpoint keeps its placeholders, carries no credential, and a new host is confirmed first", async () => {
  const home = tmpHome();
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${origin}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    // A credential in the address would be kept in settings.json, echoed to the page and logged by
    // the endpoint; the service refuses it before anything is written.
    for (const bad of [
      "https://search.example/api?api_key=abc",
      "https://search.example/api?token=abc",
      "https://search.example/api#access_token=abc",
      "https://search.example/api?q=a&signature=abc",
      // The name is judged decoded: an encoded letter is the same parameter.
      "https://search.example/api?api%6Bey=abc",
      "https://search.example/api?%6Bey=abc",
      "https://search.example/api?q=a#%74oken=abc",
      `https://search.example/api?q=${"a".repeat(2100)}`,
    ]) {
      const refused = await post("/api/settings", { key: "search_url", value: bad });
      assert.equal(refused.status, 400, `${bad.slice(0, 48)} is refused`);
      assert.equal(loadSettings(home).search_url, undefined, "nothing is saved for a refused endpoint");
    }

    // The placeholders the tool fills must survive the save and come back to the page unchanged:
    // a normalized URL would percent-encode them and the tool would search for the literal text.
    const templated = "https://search.example/api?q={query}&n={limit}";
    const saved = await post("/api/settings", { key: "search_url", value: templated });
    assert.equal(saved.status, 200);
    assert.equal(loadSettings(home).search_url, templated);
    const echoed = await (await fetch(`${origin}/api/settings`, { headers })).json() as { values: { search_url: string } };
    assert.equal(echoed.values.search_url, templated);

    // A key saved for this host: moving the endpoint to another host is asked about first.
    assert.equal((await post("/api/search-key", { key: KEY })).status, 200);
    const sameHost = await post("/api/settings", { key: "search_url", value: "https://search.example/other" });
    assert.equal(sameHost.status, 200, "the same host needs no confirmation");

    const moved = await post("/api/settings", { key: "search_url", value: "https://other.example/api" });
    assert.equal(moved.status, 409);
    assert.equal(moved.body.code, "search-key-redirect");
    assert.equal(moved.body.host, "other.example");
    assert.equal(loadSettings(home).search_url, "https://search.example/other", "nothing changed");
    assert.equal(JSON.stringify(moved.body).includes(KEY), false, "the refusal never carries the key");

    const confirmed = await post("/api/settings", { key: "search_url", value: "https://other.example/api", confirm: true });
    assert.equal(confirmed.status, 200);
    assert.equal(loadSettings(home).search_url, "https://other.example/api");

    // With no key stored there is nothing that could travel, so a new host is saved at once.
    assert.equal((await post("/api/search-key", { key: null })).status, 200);
    const free = await post("/api/settings", { key: "search_url", value: "https://third.example/api" });
    assert.equal(free.status, 200);
    assert.equal(loadSettings(home).search_url, "https://third.example/api");

    // A value written into settings.json by hand is still shown with a credential-shaped
    // parameter's value hidden: the page must never display one. The fragment is covered too, and
    // so is a name that was percent-encoded on the way in.
    for (const handwritten of [
      "https://search.example/api?api_key=handwritten-secret",
      "https://search.example/api#access_token=handwritten-secret",
      "https://search.example/api?q=a&api%6Bey=handwritten-secret",
      "https://user:handwritten-secret@search.example/api",
    ]) {
      saveSettings({ search_url: handwritten }, home);
      const shown = await (await fetch(`${origin}/api/settings`, { headers })).json() as { values: { search_url: string } };
      assert.equal(shown.values.search_url.includes("handwritten-secret"), false, handwritten);
      assert.match(shown.values.search_url, /\[redacted\]/);
      assert.equal(loadSettings(home).search_url, handwritten, "the file itself is left as the person wrote it");
    }
    // A value of the wrong type is shown as empty rather than taking the settings page down.
    saveSettings({ search_url: 42 as unknown as string }, home);
    const wrongType = await fetch(`${origin}/api/settings`, { headers });
    assert.equal(wrongType.status, 200);
    assert.equal(((await wrongType.json()) as { values: { search_url: string } }).values.search_url, "");
    saveSettings({ search_url: null }, home);
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a key would travel to a new host whatever the old endpoint looks like, and from the environment too", async () => {
  const home = tmpHome();
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${origin}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const saved = process.env.NEXON_SEARCH_URL;
  const keyed = process.env.NEXON_SEARCH_KEY;
  delete process.env.NEXON_SEARCH_URL;
  delete process.env.NEXON_SEARCH_KEY;
  try {
    assert.equal((await post("/api/search-key", { key: KEY })).status, 200);

    // A previous endpoint that cannot be parsed has an unknown origin: asking is the only safe
    // answer, because the key would otherwise go to whatever host is typed next.
    saveSettings({ search_url: "not a url" }, home);
    const unknown = await post("/api/settings", { key: "search_url", value: "https://other.example/api" });
    assert.equal(unknown.status, 409);
    assert.equal(unknown.body.code, "search-key-redirect");
    assert.equal(loadSettings(home).search_url, "not a url", "nothing changed");
    const confirmed = await post("/api/settings", { key: "search_url", value: "https://other.example/api", confirm: true });
    assert.equal(confirmed.status, 200);

    // No key is stored any more; a key in the environment would still travel to the new host.
    assert.equal((await post("/api/search-key", { key: null })).status, 200);
    process.env.NEXON_SEARCH_KEY = "sk-env-0123456789abcdefghij";
    const envKeyed = await post("/api/settings", { key: "search_url", value: "https://third.example/api" });
    assert.equal(envKeyed.status, 409, "the environment's key would be sent there");
    assert.equal(JSON.stringify(envKeyed.body).includes("sk-env"), false);

    // With the environment naming its own endpoint, the settings endpoint is not the one in use:
    // nothing travels, so no question is asked.
    process.env.NEXON_SEARCH_URL = "https://env.example/api";
    const notInUse = await post("/api/settings", { key: "search_url", value: "https://fourth.example/api" });
    assert.equal(notInUse.status, 200);
    delete process.env.NEXON_SEARCH_URL;

    // Clearing the endpoint first does not make the next host any less of a change: the key is
    // still stored, and it would travel to whatever is typed next.
    assert.equal((await post("/api/search-key", { key: KEY })).status, 200);
    assert.equal((await post("/api/settings", { key: "search_url", value: null })).status, 200);
    const afterClear = await post("/api/settings", { key: "search_url", value: "https://fifth.example/api" });
    assert.equal(afterClear.status, 409);
    assert.equal(loadSettings(home).search_url ?? null, null, "nothing changed");
  } finally {
    if (saved === undefined) delete process.env.NEXON_SEARCH_URL; else process.env.NEXON_SEARCH_URL = saved;
    if (keyed === undefined) delete process.env.NEXON_SEARCH_KEY; else process.env.NEXON_SEARCH_KEY = keyed;
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
