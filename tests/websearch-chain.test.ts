import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SearchCache } from "../src/tools/search/cache.js";
import { KEY_COOLDOWN_MS, resetKeyrings } from "../src/tools/search/keyring.js";
import { lastSearchFailure, noteSearchSuccess } from "../src/tools/search/outcome.js";
import {
  QUOTA_TTL_MS,
  lastQuotaFailure,
  noteQuotaFailure,
  resetQuotaState,
} from "../src/tools/search/quota.js";
import { runWebsearch } from "../src/tools/websearch.js";
import { saveSettings } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

/** Offline chain tests: every request goes to a fake fetch, and no engine is contacted. */

const ANYSEARCH_JSON = {
  code: 0,
  message: "success",
  data: { results: [{ title: "Model Context Protocol", url: "https://modelcontextprotocol.io/", snippet: "Open protocol." }] },
};

const EXA_TEXT = [
  "Title: Model Context Protocol",
  "URL: https://modelcontextprotocol.io/",
  "Published: 2024-11-05",
  "Highlights:",
  "An open protocol.",
].join("\n");

interface Seen {
  url: string;
  init: RequestInit | undefined;
}

function recording(respond: (seen: Seen) => Response): { impl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const entry = { url: String(input), init };
    seen.push(entry);
    return respond(entry);
  }) as typeof fetch;
  return { impl, seen };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sse(body: unknown): Response {
  return new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function rpcText(text: string): Response {
  return sse({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
}

function tmpHome(prefix = "nexon-websearch-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

const KEY_ONE = "sk-key-one-0123456789abcdef";
const KEY_TWO = "sk-key-two-0123456789abcdef";
const KEY_THREE = "sk-key-three-0123456789abcdef";

test("the person's own endpoint is first, and the built-in engines are not called when it answers", async () => {
  resetKeyrings();
  const seen = recording(() => json({
    results: [{ title: "Own result", url: "https://own.example/1", snippet: "s" }],
  }));
  const result = await runWebsearch({ query: "source order" }, {
    env: { NEXON_SEARCH_URL: "https://own.example/api", NEXON_SEARCH_KEY: "sk-own-0123456789" },
    engineKeys: { anysearch: [{ id: "a1", key: "sk-any-0123456789" }] },
    fetchImpl: seen.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.equal(result.ok, true, result.text);
  assert.equal(result.engine, "endpoint");
  assert.equal(seen.seen.length, 1, "the first source answered; the rest were not contacted");
  assert.equal(new URL(seen.seen[0].url).origin, "https://own.example");
  assert.equal(result.text.includes("sk-own-0123456789"), false);
});

test("a failing first source falls through, and attempts name both sources", async () => {
  resetKeyrings();
  const seen = recording((entry) => {
    if (entry.url.includes("anysearch")) return json({ error: "broken" }, 500);
    return rpcText(EXA_TEXT);
  });
  const result = await runWebsearch({ query: "fallback" }, {
    env: {},
    engines: ["anysearch", "exa"],
    fetchImpl: seen.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.equal(result.ok, true, result.text);
  assert.equal(result.engine, "exa");
  assert.deepEqual(result.attempts?.map((attempt) => attempt.id), ["anysearch", "exa"]);
  assert.equal(result.attempts?.[0].ok, false);
  assert.match(result.attempts?.[0].error ?? "", /HTTP 500/);
});

test("a hanging first source ends at the budget, and the rest are recorded as skipped", async () => {
  resetKeyrings();
  const hanging = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  })) as typeof fetch;
  const started = Date.now();
  const result = await runWebsearch({ query: "budget" }, {
    env: {},
    engines: ["anysearch", "exa", "parallel"],
    fetchImpl: hanging,
    budgetMs: 60,
    useCache: false,
    cache: new SearchCache(),
  });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.ok(elapsed < 2_000, `the budget ended the call (${elapsed} ms)`);
  const skipped = (result.attempts ?? []).filter((attempt) => /skipped/i.test(attempt.error ?? ""));
  assert.equal(skipped.length, 2, "the two sources after the hanging one are skipped");
  assert.match(result.text, /budget ran out/i);
});

test("a 402 from every source is a quota outcome with a sentence to repeat, not an exception", async () => {
  resetKeyrings();
  resetQuotaState();
  const seen = recording(() => json({ error: "quota" }, 402));
  const result = await runWebsearch({ query: "quota all" }, {
    env: {},
    engines: ["anysearch", "exa", "parallel"],
    fetchImpl: seen.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.equal(result.ok, false);
  assert.match(result.text, /free quota/i);
  assert.match(result.text, /Settings/);
  assert.equal(result.attempts?.filter((attempt) => attempt.quota === 402).length, 3);
  assert.equal(JSON.stringify(result).includes("Bearer"), false);
});

test("keys rotate round-robin, a rejected key cools for five minutes, and each is tried once", async () => {
  resetKeyrings();
  resetQuotaState();
  const authSeen: string[] = [];
  const seen = recording((entry) => {
    const auth = new Headers(entry.init?.headers).get("authorization");
    authSeen.push(auth ?? "anonymous");
    // The first key is spent; every other key answers.
    if (auth === `Bearer ${KEY_ONE}`) return json({ error: "quota" }, 402);
    return json(ANYSEARCH_JSON);
  });
  const keys = [
    { id: "k1", key: KEY_ONE },
    { id: "k2", key: KEY_TWO },
    { id: "k3", key: KEY_THREE },
  ];
  const call = (query: string) => runWebsearch({ query }, {
    env: {},
    engines: ["anysearch"],
    engineKeys: { anysearch: keys },
    fetchImpl: seen.impl,
    useCache: false,
    cache: new SearchCache(),
  });

  const first = await call("rotation one");
  assert.equal(first.ok, true, first.text);
  assert.deepEqual(authSeen, [`Bearer ${KEY_ONE}`, `Bearer ${KEY_TWO}`]);
  assert.deepEqual(first.attempts?.map((attempt) => attempt.key), ["stored#1", "stored#2"]);
  assert.equal(first.attempts?.[0].quota, 402);

  // The next call starts after the key that answered (k2), so k3 is first.
  const second = await call("rotation two");
  assert.equal(second.ok, true, second.text);
  assert.equal(authSeen[2], `Bearer ${KEY_THREE}`);

  // The call after that would start at k1, but k1 is cooling: k2 answers instead.
  const third = await call("rotation three");
  assert.equal(third.ok, true, third.text);
  assert.equal(authSeen[3], `Bearer ${KEY_TWO}`, "the cooling key is skipped");
  assert.equal(authSeen.includes(`Bearer ${KEY_ONE}`), true, "only the first call used it");
  assert.equal(authSeen.filter((value) => value === `Bearer ${KEY_ONE}`).length, 1);
  assert.equal(JSON.stringify(first).includes(KEY_ONE), false, "attempts never carry a key");
});

test("when every key is rejected, one anonymous call is still made", async () => {
  resetKeyrings();
  resetQuotaState();
  const authSeen: string[] = [];
  const seen = recording((entry) => {
    const auth = new Headers(entry.init?.headers).get("authorization");
    authSeen.push(auth ?? "anonymous");
    if (auth !== null) return json({ error: "quota" }, 402);
    return json(ANYSEARCH_JSON);
  });
  const result = await runWebsearch({ query: "all rejected" }, {
    env: {},
    engines: ["anysearch"],
    engineKeys: { anysearch: [{ id: "k1", key: KEY_ONE }, { id: "k2", key: KEY_TWO }] },
    fetchImpl: seen.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.equal(result.ok, true, result.text);
  assert.deepEqual(authSeen, [`Bearer ${KEY_ONE}`, `Bearer ${KEY_TWO}`, "anonymous"]);
  assert.deepEqual(result.attempts?.map((attempt) => attempt.key), ["stored#1", "stored#2", "anonymous"]);
});

test("when every key and the anonymous call are rejected, the text says the quota is used up", async () => {
  resetKeyrings();
  resetQuotaState();
  const seen = recording(() => json({ error: "quota" }, 402));
  const result = await runWebsearch({ query: "all rejected twice" }, {
    env: {},
    engines: ["anysearch"],
    engineKeys: { anysearch: [{ id: "k1", key: KEY_ONE }, { id: "k2", key: KEY_TWO }] },
    fetchImpl: seen.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.equal(result.ok, false);
  assert.equal(seen.seen.length, 3, "two keys and one anonymous call");
  assert.match(result.text, /free quota/i);
  assert.match(result.text, /anonymous/);
});

test("a cached query sends no second request", async () => {
  resetKeyrings();
  const cache = new SearchCache();
  const seen = recording(() => json(ANYSEARCH_JSON));
  const options = {
    env: {},
    engines: ["anysearch"] as const,
    fetchImpl: seen.impl,
    cache,
    useCache: true,
  };
  const first = await runWebsearch({ query: "cache me" }, options);
  const second = await runWebsearch({ query: "cache me" }, options);
  assert.equal(first.ok, true, first.text);
  assert.equal(second.ok, true, second.text);
  assert.equal(seen.seen.length, 1, "the second call was answered from memory");
  assert.match(second.text, /cached/i);
});

test("the cache is an LRU with a hard cap and a five-minute clock", () => {
  let now = 0;
  const cache = new SearchCache(1_000, 2, () => now);
  const hit = [{ title: "T", url: "https://example.com", snippet: "s" }];
  cache.set("a|5", hit, "anysearch");
  cache.set("b|5", hit, "anysearch");
  assert.equal(cache.get("a|5")?.sourceId, "anysearch", "a hit refreshes the LRU order");
  cache.set("c|5", hit, "anysearch");
  assert.equal(cache.get("b|5"), undefined, "the least recently used entry was evicted");
  assert.equal(cache.size, 2);
  now = 1_001;
  assert.equal(cache.get("a|5"), undefined, "the entry expired");
});

test("the switch and the model's own search keep websearch out of the first request and the loader", async () => {
  const previousUrl = process.env.NEXON_SEARCH_URL;
  const previousKey = process.env.NEXON_SEARCH_KEY;
  delete process.env.NEXON_SEARCH_URL;
  delete process.env.NEXON_SEARCH_KEY;
  const root = tmpHome("nexon-websearch-tools-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });

  class CaptureProvider implements Provider {
    every: string[][] = [];
    searchesItself = false;
    private calls = 0;
    async chat(_messages: ChatMessage[], offered: unknown[]): Promise<ModelReply> {
      this.every.push(offered
        .map((tool) => (tool as { function?: { name?: unknown } }).function?.name)
        .filter((name): name is string => typeof name === "string"));
      this.calls += 1;
      if (this.calls === 1) {
        return {
          content: null,
          toolCalls: [{ id: "load", name: "tool_search", arguments: { names: ["websearch"] } }],
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      }
      return { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
    }
  }

  let sessionCount = 0;
  const run = async (provider: CaptureProvider, home: string) => {
    sessionCount += 1;
    const agent = new Agent({
      sessionDir: path.join(home, `session-${sessionCount}`),
      task: "hi",
      home,
      provider,
      configOverride: { workdir: work, maxTurns: 3 } as Partial<Config>,
    });
    await agent.run();
    return { every: provider.every, agent };
  };

  try {
    const plain = await run(new CaptureProvider(), root);
    assert.equal(plain.every[0].includes("websearch"), false, "on by default: not in the first request");
    assert.ok(plain.every[0].includes("tool_search"));
    assert.equal(plain.every[1].includes("websearch"), true, "on by default: loaded for the next request");

    const offHome = tmpHome("nexon-websearch-off-");
    saveSettings({ websearch_enabled: false }, offHome);
    try {
      const off = await run(new CaptureProvider(), offHome);
      assert.equal(off.every[0].includes("websearch"), false, "switched off: not in the first request");
      const results = off.agent.transcript.get()
        .filter((message) => message.role === "tool").map((message) => String(message.content));
      assert.match(results[0], /not available in this session: websearch/, "the loader refuses it");
      assert.equal(off.every[1].includes("websearch"), false, "switched off: still absent");
    } finally {
      cleanup(offHome);
    }

    const nativeProvider = new CaptureProvider();
    nativeProvider.searchesItself = true;
    const native = await run(nativeProvider, root);
    assert.equal(native.every[0].includes("websearch"), false, "the model searches on its own: not in the first request");
    assert.equal(native.every[1].includes("websearch"), false, "the model searches on its own: the loader refuses it");
  } finally {
    cleanup(root);
    if (previousUrl === undefined) delete process.env.NEXON_SEARCH_URL;
    else process.env.NEXON_SEARCH_URL = previousUrl;
    if (previousKey === undefined) delete process.env.NEXON_SEARCH_KEY;
    else process.env.NEXON_SEARCH_KEY = previousKey;
  }
});

test("one hanging source gets its own cap, so the next source still answers within the budget", async () => {
  resetKeyrings();
  const seen: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    seen.push(url);
    if (url.includes("anysearch")) {
      // Never answers on its own; only the per-source abort ends it.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    return rpcText(EXA_TEXT);
  }) as typeof fetch;

  const started = Date.now();
  const result = await runWebsearch({ query: "per source timeout" }, {
    env: {},
    engines: ["anysearch", "exa"],
    fetchImpl,
    budgetMs: 12_000,
    useCache: false,
    cache: new SearchCache(),
  });
  const elapsed = Date.now() - started;

  assert.equal(result.ok, true, result.text);
  assert.equal(result.engine, "exa", "the source after the hanging one is used");
  assert.ok(elapsed < 12_000, `the call ended before the total budget (${elapsed} ms)`);
  assert.equal(
    (result.attempts ?? []).some((attempt) => /skipped/i.test(attempt.error ?? "")),
    false,
    "no source was skipped: the hanging one did not consume the whole budget",
  );
});

test("an unreadable saved key sends nothing to the endpoint and falls back to the built-in engines", async () => {
  resetKeyrings();
  const home = tmpHome("nexon-websearch-key-unreadable-");
  // A directory where the credential file belongs: reading it throws.
  fs.mkdirSync(path.join(home, "credentials.json"), { recursive: true });
  saveSettings({ search_url: "https://own.example/api" }, home);
  const seen = recording(() => json(ANYSEARCH_JSON));
  try {
    const result = await runWebsearch({ query: "unreadable key" }, {
      home,
      env: {},
      fetchImpl: seen.impl,
      useCache: false,
      cache: new SearchCache(),
    });
    assert.equal(result.ok, true, result.text);
    assert.equal(result.engine, "anysearch", "the built-in engine answered");
    assert.equal(
      seen.seen.some((entry) => new URL(entry.url).host === "own.example"),
      false,
      "nothing was sent to the person's endpoint",
    );
    const endpointAttempt = result.attempts?.find((attempt) => attempt.id === "endpoint");
    assert.match(endpointAttempt?.error ?? "", /could not be read/i);
    const engineAttempt = result.attempts?.find((attempt) => attempt.id === "anysearch");
    assert.equal(engineAttempt?.key, "anonymous", "an unreadable engine key store still searches anonymously");
  } finally {
    cleanup(home);
  }
});

test("a key cools for five minutes, and a fake clock past the cooldown brings it back", async () => {
  resetKeyrings();
  resetQuotaState();
  let now = 1_000_000;
  const authSeen: string[] = [];
  let rejectKeyOne = true;
  const seen = recording((entry) => {
    const auth = new Headers(entry.init?.headers).get("authorization");
    authSeen.push(auth ?? "anonymous");
    if (auth === `Bearer ${KEY_ONE}` && rejectKeyOne) {
      rejectKeyOne = false;
      return json({ error: "quota" }, 402);
    }
    return json(ANYSEARCH_JSON);
  });
  const keys = [
    { id: "k1", key: KEY_ONE },
    { id: "k2", key: KEY_TWO },
  ];
  const call = () => runWebsearch({ query: "cooldown clock" }, {
    env: {},
    engines: ["anysearch"],
    engineKeys: { anysearch: keys },
    fetchImpl: seen.impl,
    useCache: false,
    cache: new SearchCache(),
    now: () => now,
  });

  const first = await call();
  assert.equal(first.ok, true, first.text);
  assert.deepEqual(authSeen, [`Bearer ${KEY_ONE}`, `Bearer ${KEY_TWO}`], "the rejected key is skipped");

  now += KEY_COOLDOWN_MS + 1;
  const second = await call();
  assert.equal(second.ok, true, second.text);
  assert.equal(authSeen[2], `Bearer ${KEY_ONE}`, "the key is back after its cooldown expired");
});

test("the last all-sources failure is remembered, and a success or a clean zero clears it", async () => {
  resetKeyrings();
  resetQuotaState();
  noteSearchSuccess();

  const failing = recording(() => json({ error: "broken" }, 500));
  const failed = await runWebsearch({ query: "remember failure" }, {
    env: {},
    engines: ["anysearch"],
    fetchImpl: failing.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.equal(failed.ok, false);
  const last = lastSearchFailure();
  assert.equal(last?.source, "anysearch");
  assert.match(last?.reason ?? "", /HTTP 500/);
  assert.ok((last?.reason.length ?? 0) <= 200, "the reason is capped");

  const succeeding = recording(() => json(ANYSEARCH_JSON));
  const ok = await runWebsearch({ query: "remember success" }, {
    env: {},
    engines: ["anysearch"],
    fetchImpl: succeeding.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.equal(ok.ok, true, ok.text);
  assert.equal(lastSearchFailure(), null, "a hit clears the record");

  // A clean zero is a success too, not a failure.
  const failingAgain = recording(() => json({ error: "broken" }, 500));
  await runWebsearch({ query: "remember failure again" }, {
    env: {},
    engines: ["anysearch"],
    fetchImpl: failingAgain.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.ok(lastSearchFailure() !== null);
  const empty = recording(() => json({ code: 0, message: "success", data: { results: [] } }));
  const clean = await runWebsearch({ query: "remember clean zero" }, {
    env: {},
    engines: ["anysearch"],
    fetchImpl: empty.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.equal(clean.ok, true, clean.text);
  assert.equal(lastSearchFailure(), null, "a clean zero clears the record");
});

test("a quota record older than thirty minutes is no longer reported", () => {
  resetQuotaState();
  noteQuotaFailure("exa", 1_000);
  assert.deepEqual(lastQuotaFailure(() => 1_000 + QUOTA_TTL_MS), { engine: "exa", at: 1_000 });
  assert.equal(lastQuotaFailure(() => 1_000 + QUOTA_TTL_MS + 1), null, "the record expired");
  resetQuotaState();
});

test("a source that answered with nothing is not remembered as the failed one", async () => {
  resetKeyrings();
  resetQuotaState();
  noteSearchSuccess();
  const seen = recording((entry) => {
    if (entry.url.includes("own.example")) return json({ error: "broken" }, 500);
    // The built-in engines answer, with no matches.
    if (entry.url.includes("anysearch")) return json({ code: 0, message: "success", data: { results: [] } });
    return rpcText(JSON.stringify({ results: [] }));
  });
  const result = await runWebsearch({ query: "mixed call" }, {
    env: { NEXON_SEARCH_URL: "https://own.example/api", NEXON_SEARCH_KEY: "sk-own-0123456789" },
    fetchImpl: seen.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.equal(result.ok, false, result.text);
  assert.equal(
    result.attempts?.some((attempt) => attempt.ok),
    true,
    "at least one source answered",
  );
  assert.equal(lastSearchFailure(), null, "the page is not told a working source broke");
});

test("an endpoint that is not https refuses the search even when the key store cannot be read", async () => {
  resetKeyrings();
  const home = tmpHome("nexon-websearch-bad-endpoint-");
  fs.mkdirSync(path.join(home, "credentials.json"), { recursive: true });
  saveSettings({ search_url: "http://bad.example/api" }, home);
  const seen = recording(() => json(ANYSEARCH_JSON));
  try {
    const result = await runWebsearch({ query: "bad endpoint" }, {
      home,
      env: {},
      fetchImpl: seen.impl,
      useCache: false,
      cache: new SearchCache(),
    });
    assert.equal(result.ok, false, result.text);
    assert.match(result.text, /https/i);
    assert.equal(seen.seen.length, 0, "a broken endpoint is refused before anything is sent");
  } finally {
    cleanup(home);
  }
});

test("a key the provider echoes in the anonymous attempt's error is removed", async () => {
  resetKeyrings();
  resetQuotaState();
  noteSearchSuccess();
  // A shape no general rule recognises: only removing the exact keys this ring holds hides it.
  const opaque = "Zx9-Opaque-Key-4242";
  const seen = recording((entry) => {
    const auth = new Headers(entry.init?.headers).get("authorization");
    if (auth !== null) return json({ error: "quota" }, 402);
    // A business error inside a 200: its message is what reaches the attempt's reason.
    return json({ code: 1, message: `rejected ${opaque}` });
  });
  const result = await runWebsearch({ query: "anonymous echo" }, {
    env: {},
    engines: ["anysearch"],
    engineKeys: { anysearch: [{ id: "k1", key: opaque }] },
    fetchImpl: seen.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.equal(result.ok, false, result.text);
  assert.equal(result.text.includes(opaque), false, "the tool text never carries a key this ring holds");
  const anonymous = result.attempts?.find((attempt) => attempt.key === "anonymous");
  assert.equal(anonymous?.error?.includes(opaque), false, "the attempt's reason does not carry it either");
  assert.equal(lastSearchFailure()?.reason.includes(opaque), false, "nor does the reason the page shows");
});

test("every key this call holds is removed from a keyed attempt's error, and a prefix key leaves no suffix", async () => {
  resetKeyrings();
  resetQuotaState();
  noteSearchSuccess();
  const short = "Zx9-Key-4242";
  const long = `${short}-and-more`;
  const other = "Zx9-Other-7777";
  // Each attempt is answered with an error that echoes a key this call holds: the one sent on the
  // first attempt is the prefix of another, and the later ones echo keys that were not sent.
  const seen = recording((entry) => {
    const auth = new Headers(entry.init?.headers).get("authorization");
    if (auth === `Bearer ${short}`) return json({ code: 1, message: `rejected ${long}` });
    if (auth === `Bearer ${long}`) return json({ code: 1, message: `rejected ${other}` });
    if (auth === `Bearer ${other}`) return json({ code: 1, message: `rejected ${short}` });
    return json({ code: 1, message: `rejected ${long}` });
  });
  const result = await runWebsearch({ query: "keyed echo" }, {
    env: {},
    engines: ["anysearch"],
    engineKeys: { anysearch: [{ id: "k1", key: short }, { id: "k2", key: long }, { id: "k3", key: other }] },
    fetchImpl: seen.impl,
    useCache: false,
    cache: new SearchCache(),
  });
  assert.equal(result.ok, false, result.text);
  const reason = lastSearchFailure()?.reason ?? "";
  for (const secret of [short, long, other]) {
    assert.equal(result.text.includes(secret), false, `the tool text carries ${secret.length} chars of a key`);
    assert.equal(reason.includes(secret), false, "nor does the reason the page shows");
  }
  assert.equal(result.text.includes("-and-more"), false, "cutting a prefix key leaves no suffix of the longer one");
  assert.equal(reason.includes("-and-more"), false);
});
