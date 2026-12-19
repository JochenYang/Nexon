import assert from "node:assert/strict";
import { test } from "node:test";

import { assertEndpoint } from "../src/tools/search/endpoint.js";
import { SearchCache } from "../src/tools/search/cache.js";
import { MAX_QUERY_CHARS, parseSearchResults, runWebsearch } from "../src/tools/websearch.js";

interface Seen {
  url: string;
  init: RequestInit | undefined;
}

function jsonFetch(payload: unknown, status = 200): { impl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    seen.push({ url: String(input), init });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { impl: impl as typeof fetch, seen };
}

const ENV = { NEXON_SEARCH_URL: "https://search.example/api", NEXON_SEARCH_KEY: "sk-search-secret-0123456789" };

test("websearch cache hits keep the structured sources of the query they answer", async () => {
  const { impl, seen } = jsonFetch({
    results: [{ title: "TS docs", url: "https://example.com/ts", snippet: "The handbook." }],
  });
  const cache = new SearchCache();
  const first = await runWebsearch({ query: "cache sources" }, { env: ENV, fetchImpl: impl, cache });
  const second = await runWebsearch({ query: "cache sources" }, { env: ENV, fetchImpl: impl, cache });
  assert.equal(first.ok, true, first.text);
  assert.equal(second.ok, true, second.text);
  assert.equal(seen.length, 1, "the second call is answered from the cache");
  assert.deepEqual(second.sources, [{ title: "TS docs", url: "https://example.com/ts" }]);
});

test("with the built-ins off, no endpoint means no request and a hint; an endpoint works without a key", async () => {
  for (const env of [{}, { NEXON_SEARCH_KEY: ENV.NEXON_SEARCH_KEY }]) {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      throw new Error("the network must not be used when there is no source");
    }) as typeof fetch;
    const result = await runWebsearch({ query: "typescript" }, { env, fetchImpl, builtin: false });
    assert.equal(result.ok, false);
    assert.equal(called, 0, "no request is sent");
    assert.match(result.text, /NEXON_SEARCH_(URL|KEY)/);
    assert.match(result.text, /no request/i);
    if (!env.NEXON_SEARCH_URL) assert.match(result.text, /NEXON_SEARCH_URL/);
  }

  // A self-hosted search service often needs no key: the endpoint alone is a usable source.
  const { impl, seen } = jsonFetch({ results: [{ title: "TS", url: "https://example.com/ts", snippet: "s" }] });
  const result = await runWebsearch({ query: "typescript" }, {
    env: { NEXON_SEARCH_URL: ENV.NEXON_SEARCH_URL },
    fetchImpl: impl,
    builtin: false,
  });
  assert.equal(result.ok, true, result.text);
  assert.equal(seen.length, 1);
  assert.equal(new Headers(seen[0].init?.headers).get("authorization"), null, "no key is invented");
});

test("websearch parses the {results:[...]} shape and sends the key as a header", async () => {
  const { impl, seen } = jsonFetch({
    results: [
      { title: "TS docs", url: "https://example.com/ts", snippet: "The handbook." },
      { title: "Release", url: "https://example.com/rel", snippet: "Version notes." },
    ],
  });
  const result = await runWebsearch({ query: "typescript hand book", limit: 2 }, { env: ENV, fetchImpl: impl });
  assert.equal(result.ok, true, result.text);
  assert.equal(result.count, 2);
  assert.deepEqual(result.sources, [
    { title: "TS docs", url: "https://example.com/ts" },
    { title: "Release", url: "https://example.com/rel" },
  ], "the hits travel as structured sources for the turn's source list");
  assert.match(result.text, /TS docs/);
  assert.match(result.text, /https:\/\/example\.com\/ts/);
  assert.match(result.text, /The handbook\. \[source: search result\]/);
  assert.equal(seen.length, 1);
  const url = new URL(seen[0].url);
  assert.equal(url.searchParams.get("q"), "typescript hand book");
  assert.equal(url.searchParams.get("limit"), "2");
  const headers = new Headers(seen[0].init?.headers);
  assert.equal(headers.get("authorization"), `Bearer ${ENV.NEXON_SEARCH_KEY}`);
  assert.equal(headers.get("x-api-key"), null, "the key is not sent a second time");
  assert.equal(headers.get("x-subscription-token"), null, "the key is not sent a third time");
  assert.ok(!seen[0].url.includes(ENV.NEXON_SEARCH_KEY), "the key stays out of the URL");
  assert.equal(seen[0].init?.redirect, "manual");
});

test("websearch accepts items, webPages.value and organic_results variants", () => {
  const items = parseSearchResults({ items: [{ name: "A", url: "https://a.test", snippet: "a" }] });
  assert.equal(items?.[0].title, "A");
  const pages = parseSearchResults({ webPages: { value: [{ title: "B", link: "https://b.test", snippet: "b" }] } });
  assert.equal(pages?.[0].url, "https://b.test");
  const organic = parseSearchResults({ organic_results: [{ title: "C", link: "https://c.test", snippet: "c" }] });
  assert.equal(organic?.[0].title, "C");
  assert.equal(parseSearchResults({ nope: true }), null);
});

test("websearch caps limit at 10 and slices the results", async () => {
  const results = Array.from({ length: 15 }, (_, index) => ({
    title: `R${index}`, url: `https://example.com/${index}`, snippet: "s",
  }));
  const { impl, seen } = jsonFetch({ results });
  const result = await runWebsearch({ query: "many", limit: 50 }, { env: ENV, fetchImpl: impl });
  assert.equal(result.ok, true, result.text);
  assert.equal(result.count, 10);
  assert.equal(new URL(seen[0].url).searchParams.get("limit"), "10");
});

test("websearch truncates a long snippet and marks the source", async () => {
  const long = "s".repeat(900);
  const { impl } = jsonFetch({ results: [{ title: "Long", url: "https://example.com/long", snippet: long }] });
  const result = await runWebsearch({ query: "long" }, { env: ENV, fetchImpl: impl });
  assert.equal(result.ok, true, result.text);
  assert.match(result.text, /… \[source: search result\]/);
  assert.ok(!result.text.includes(long), "the full snippet is not echoed");
});

test("websearch reports an unknown response shape and non-JSON readably", async () => {
  const unknown = jsonFetch({ unexpected: [] });
  const first = await runWebsearch({ query: "x" }, { env: ENV, fetchImpl: unknown.impl });
  assert.equal(first.ok, false);
  assert.match(first.text, /unknown shape/i);

  const plain = (async () => new Response("<html>not json</html>", { status: 200 })) as typeof fetch;
  const second = await runWebsearch({ query: "x" }, { env: ENV, fetchImpl: plain });
  assert.equal(second.ok, false);
  assert.match(second.text, /did not return JSON/i);
});

test("websearch reports HTTP failures and redirects without following them", async () => {
  const forbidden = jsonFetch({ error: "no" }, 403);
  const first = await runWebsearch({ query: "x" }, { env: ENV, fetchImpl: forbidden.impl });
  assert.equal(first.ok, false);
  assert.match(first.text, /HTTP 403/);

  const redirect = (async () => new Response("", { status: 302, headers: { location: "https://elsewhere.test" } })) as typeof fetch;
  const second = await runWebsearch({ query: "x" }, { env: ENV, fetchImpl: redirect });
  assert.equal(second.ok, false);
  assert.match(second.text, /redirect/i);
});

test("websearch requires a query and never puts the key into an error", async () => {
  const { impl } = jsonFetch({ results: [] });
  const empty = await runWebsearch({ query: "   " }, { env: ENV, fetchImpl: impl });
  assert.equal(empty.ok, false);
  assert.match(empty.text, /non-empty "query"/i);

  const exploding = (async () => {
    throw new Error(`upstream said ${ENV.NEXON_SEARCH_KEY}`);
  }) as typeof fetch;
  const failed = await runWebsearch({ query: "x" }, { env: ENV, fetchImpl: exploding });
  assert.equal(failed.ok, false);
  assert.ok(!failed.text.includes(ENV.NEXON_SEARCH_KEY), failed.text);
});

test("websearch bounds a hanging request with the timeout", async () => {
  const hanging = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("the request was aborted")), { once: true });
  })) as typeof fetch;
  const result = await runWebsearch({ query: "x" }, { env: ENV, fetchImpl: hanging, timeoutMs: 50 });
  assert.equal(result.ok, false);
  assert.match(result.text, /aborted|timed? ?out/i, result.text);
});

test("websearch refuses a {key} placeholder and a clear-text endpoint, and sanitizes result URLs", async () => {
  let called = 0;
  const refusing = (async () => {
    called += 1;
    throw new Error("a refused configuration must not reach the network");
  }) as typeof fetch;

  const placeholder = await runWebsearch({ query: "x" }, {
    env: { NEXON_SEARCH_URL: "https://search.example/api?key={key}&q={query}", NEXON_SEARCH_KEY: "k-self" },
    fetchImpl: refusing,
  });
  assert.equal(placeholder.ok, false);
  assert.match(placeholder.text, /\{key\}/);
  assert.match(placeholder.text, /Authorization/i);

  const clearText = await runWebsearch({ query: "x" }, {
    env: { NEXON_SEARCH_URL: "http://search.example/api", NEXON_SEARCH_KEY: "k-self" },
    fetchImpl: refusing,
  });
  assert.equal(clearText.ok, false);
  assert.match(clearText.text, /https/);

  const embedded = await runWebsearch({ query: "x" }, {
    env: { NEXON_SEARCH_URL: "https://admin:s3cret-pass@search.example/api", NEXON_SEARCH_KEY: "k-self" },
    fetchImpl: refusing,
  });
  assert.equal(embedded.ok, false);
  assert.match(embedded.text, /must not embed credentials/i);
  assert.ok(!embedded.text.includes("s3cret-pass"), embedded.text);
  assert.equal(called, 0, "a refused configuration sends nothing");

  const { impl, seen } = jsonFetch({
    results: [{ title: "T", url: "https://user:pass@example.com/page?token=abc&q=1", snippet: "s" }],
  });
  const result = await runWebsearch({ query: "hello world", limit: 3 }, { env: ENV, fetchImpl: impl });
  assert.equal(result.ok, true, result.text);
  assert.equal(new URL(seen[0].url).searchParams.get("q"), "hello world");
  assert.equal(new URL(seen[0].url).searchParams.get("limit"), "3");
  assert.ok(!result.text.includes("user:pass@"), result.text);
  assert.ok(!result.text.includes("token=abc"), result.text);
});

test("a placeholder in the host part is refused before anything is sent", async () => {
  assert.throws(() => assertEndpoint("https://{query}/search"), /host/i);

  let called = 0;
  const refusing = (async () => {
    called += 1;
    throw new Error("a refused configuration must not reach the network");
  }) as typeof fetch;
  const result = await runWebsearch({ query: "the query must not choose the host" }, {
    env: { NEXON_SEARCH_URL: "https://{query}/search", NEXON_SEARCH_KEY: "sk-self-0123456789" },
    fetchImpl: refusing,
  });
  assert.equal(result.ok, false);
  assert.equal(called, 0, "the model-controlled query never becomes a host");
  assert.match(result.text, /host/i);
  assert.match(result.text, /nothing was searched/i);
  assert.ok(!result.text.includes("sk-self-0123456789"), result.text);
});

test("a query over the limit is refused before any source is tried", async () => {
  let called = 0;
  const refusing = (async () => {
    called += 1;
    throw new Error("an over-long query must not reach the network");
  }) as typeof fetch;
  const result = await runWebsearch({ query: "q".repeat(MAX_QUERY_CHARS + 1) }, { env: ENV, fetchImpl: refusing });
  assert.equal(result.ok, false);
  assert.equal(called, 0, "nothing was sent");
  assert.match(result.text, new RegExp(String(MAX_QUERY_CHARS)));
  assert.match(result.text, /shorten/i);
  assert.match(result.text, /nothing was searched/i);
});

test("a rejected own endpoint is worded as the endpoint's problem, not the free quota", async () => {
  const { impl } = jsonFetch({ error: "no" }, 401);
  const result = await runWebsearch({ query: "own endpoint rejected" }, { env: ENV, fetchImpl: impl, builtin: false });
  assert.equal(result.ok, false);
  assert.match(result.text, /your own search endpoint/i);
  assert.ok(!/free quota/i.test(result.text), "the built-in free quota is not blamed");
  assert.match(result.text, /external, untrusted/i, "failure details are declared untrusted");
});

test("a parameter whose name merely contains sig is not mistaken for a credential", () => {
  assert.doesNotThrow(() => assertEndpoint("https://search.example/api?design=compact"));
  assert.doesNotThrow(() => assertEndpoint("https://search.example/api?format=json"));
  assert.doesNotThrow(() => assertEndpoint("https://search.example/api?signal=1"));
  assert.doesNotThrow(() => assertEndpoint("https://search.example/api?assign=me"));
  // A real signature name is still refused, as a whole word of the name: a separator or a
  // camel-case step is a boundary.
  assert.throws(() => assertEndpoint("https://search.example/api?api_sig=abc"), /credential/i);
  assert.throws(() => assertEndpoint("https://search.example/api?signature=abc"), /credential/i);
  assert.throws(() => assertEndpoint("https://search.example/api?sig=abc"), /credential/i);
  assert.throws(() => assertEndpoint("https://search.example/api?x-sig=abc"), /credential/i);
  assert.throws(() => assertEndpoint("https://search.example/api?api-sig=abc"), /credential/i);
  assert.throws(() => assertEndpoint("https://search.example/api?sign=abc"), /credential/i);
  assert.throws(() => assertEndpoint("https://search.example/api?apiSig=abc"), /credential/i);
  assert.throws(() => assertEndpoint("https://search.example/api?apiSign=abc"), /credential/i);
  // The fragment is part of the address the person typed: the route that saves an endpoint looks
  // there too, so the tool refuses what saving refuses.
  assert.throws(() => assertEndpoint("https://search.example/api#api_key=abc"), /credential/i);
});
