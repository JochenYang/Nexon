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
import { SearchCache } from "../src/tools/search/cache.js";
import { runWebsearch, searchEndpointOf, searchKeyOf } from "../src/tools/websearch.js";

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

  const seen: RequestInit[] = [];
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    seen.push(init ?? {});
    return new Response(JSON.stringify({ results: [{ title: "T", url: "https://example.com", snippet: "S" }] }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  // One query for every call: the cache is off here, so the calls differ only in the key source.
  const stored = await runWebsearch(
    { query: "typescript" },
    { env: {}, settingsUrl: "https://search.example/api", storedKey: KEY, fetchImpl, useCache: false },
  );
  assert.equal(stored.ok, true, stored.text);
  assert.equal(new Headers(seen[0].headers).get("authorization"), `Bearer ${KEY}`);

  await runWebsearch(
    { query: "typescript" },
    { env: { NEXON_SEARCH_KEY: envKey }, settingsUrl: "https://search.example/api", storedKey: KEY, fetchImpl, useCache: false },
  );
  assert.equal(new Headers(seen[1].headers).get("authorization"), `Bearer ${envKey}`, "the environment wins");

  // The environment names an endpoint of its own and has no key: the saved key stays here and is
  // never sent to the environment's host. The endpoint itself is still used, without a key.
  const crossed = await runWebsearch(
    { query: "typescript" },
    { env: { NEXON_SEARCH_URL: "https://env.example/api" }, settingsUrl: "https://search.example/api", storedKey: KEY, fetchImpl, useCache: false },
  );
  assert.equal(crossed.ok, true, crossed.text);
  assert.equal(seen.length, 3, "the environment's endpoint is used");
  assert.equal(new Headers(seen[2].headers).get("authorization"), null, "the saved key does not travel to another host");
  assert.equal(crossed.text.includes(KEY), false, "the answer never carries the key");
});

test("two endpoints do not share a cached answer for the same query", async () => {
  const cache = new SearchCache();
  const seen: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL): Promise<Response> => {
    const host = new URL(String(input)).host;
    seen.push(host);
    return new Response(JSON.stringify({ results: [{ title: host, url: `https://${host}/hit`, snippet: "S" }] }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const call = (endpoint: string) => runWebsearch({ query: "shared query" }, {
    env: { NEXON_SEARCH_URL: endpoint },
    fetchImpl,
    cache,
    useCache: true,
    builtin: false,
  });

  const first = await call("https://a.example/api");
  const second = await call("https://b.example/api");
  assert.equal(first.ok, true, first.text);
  assert.equal(second.ok, true, second.text);
  assert.equal(seen.length, 2, "the second endpoint is asked, not answered from the first one's cache");
  assert.match(second.text, /b\.example/);
  assert.ok(!second.text.includes("a.example"), "the first endpoint's results are not reused");

  // The same endpoint does share the cache: the identity, not the query alone, is the key.
  const again = await call("https://b.example/api");
  assert.equal(again.ok, true, again.text);
  assert.equal(seen.length, 2, "the same endpoint is answered from memory");
  assert.match(again.text, /cached/i);
});

test("a non-string endpoint or key value is treated as absent instead of throwing", () => {
  const number = 42 as unknown as string;
  assert.equal(searchEndpointOf({}, number), "", "a settings value of the wrong type means no endpoint");
  assert.equal(searchEndpointOf({ NEXON_SEARCH_URL: number }, null), "", "so does an environment value");
  assert.equal(searchKeyOf({}, number), "", "a stored key of the wrong type means no key");
  assert.equal(searchKeyOf({ NEXON_SEARCH_KEY: number }, null), "");
  assert.equal(searchEndpointOf({}, "https://search.example/api"), "https://search.example/api");
});

test("a session can load websearch by default, and the switch refuses it", async () => {
  const root = tmpHome("nexon-search-agent-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const previous = process.env.NEXON_SEARCH_KEY;
  delete process.env.NEXON_SEARCH_KEY;
  try {
    saveSettings({ search_url: "https://search.example/api" }, root);
    const names = (tools: unknown[]): string[] => tools
      .map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
      .filter((name): name is string => typeof name === "string");
    const run = async (name: string, expectRefusal = false): Promise<string[][]> => {
      const offered: string[][] = [];
      let calls = 0;
      const provider: Provider = {
        async chat(messages: ChatMessage[], tools: unknown[], _cfg: Config) {
          offered.push(names(tools));
          calls += 1;
          if (calls === 1) {
            return {
              content: null,
              toolCalls: [{ id: "load", name: "tool_search", arguments: { names: ["websearch"] } }],
              usage: { promptTokens: 1, completionTokens: 1 },
            };
          }
          if (expectRefusal) {
            const result = messages.find((message) => message.role === "tool" && message.tool_call_id === "load");
            assert.match(String(result?.content), /not available in this session: websearch/);
          }
          return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
        },
      };
      await new Agent({
        sessionDir: path.join(root, name),
        task: "hi",
        home: root,
        provider,
        configOverride: { workdir: work, maxTurns: 3 },
      }).run();
      return offered;
    };

    const without = await run("without");
    assert.equal(without[0].includes("websearch"), false, "the built-in sources need no key, but wait for the loader");
    assert.equal(without[1].includes("websearch"), true, "the built-in sources need no key, once loaded");

    setSearchKey(root, KEY);
    const withKey = await run("with");
    assert.equal(withKey[0].includes("websearch"), false, "not in the first request");
    assert.equal(withKey[1].includes("websearch"), true, "a key of the person's own does not remove it either");

    saveSettings({ websearch_enabled: false }, root);
    const off = await run("off", true);
    assert.equal(off[0].includes("websearch"), false, "the switch removes it from the first request");
    assert.equal(off[1].includes("websearch"), false, "the switch also refuses it to the loader");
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
