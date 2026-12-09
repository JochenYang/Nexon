import assert from "node:assert/strict";
import { test } from "node:test";

import { parseAnySearch } from "../src/tools/search/anysearch.js";
import { parseExa } from "../src/tools/search/exa.js";
import { parseJsonRpc } from "../src/tools/search/mcp.js";
import { parseParallel } from "../src/tools/search/parallel.js";
import { dedupeHits } from "../src/tools/search/types.js";
import { runWebsearch } from "../src/tools/websearch.js";

/**
 * Each engine's recorded response, parsed offline. These fixtures are the contract with the
 * endpoints: if a site changes its shape, one of these tests fails instead of the tool silently
 * returning zero results.
 */

const ANYSEARCH_JSON = {
  code: 0,
  message: "success",
  data: {
    results: [
      {
        title: "Model Context Protocol",
        url: "https://modelcontextprotocol.io/",
        snippet: "An open protocol for connecting tools.",
        content: "A much longer body that is not used when a snippet exists.",
      },
      {
        title: "Specification",
        url: "https://spec.modelcontextprotocol.io/",
        snippet: "",
        content: "The specification body.",
      },
    ],
  },
};

const EXA_TEXT = [
  "Title: Model Context Protocol",
  "URL: https://modelcontextprotocol.io/",
  "Published: 2024-11-05",
  "Author: Anthropic",
  "Highlights:",
  "The Model Context Protocol is an open standard.",
  "...",
  "Another highlight line.",
  "",
  "Title: Specification",
  "URL: https://spec.modelcontextprotocol.io/",
  "Published: N/A",
  "Highlights:",
  "The specification.",
].join("\n");

const PARALLEL_PAYLOAD = {
  search_id: "search_123",
  results: [
    {
      url: "https://modelcontextprotocol.io/",
      title: "Model Context Protocol",
      publish_date: "2024-11-05",
      excerpts: ["An open protocol.", "A second excerpt."],
    },
    {
      url: "https://spec.modelcontextprotocol.io/",
      title: "Specification",
      excerpts: [],
    },
  ],
};

function rpcEnvelope(text: string, isError = false): unknown {
  return {
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) },
  };
}

function sse(body: unknown): Response {
  return new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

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

test("AnySearch parses the JSON envelope, prefers the snippet, and falls back to content", () => {
  const hits = parseAnySearch(ANYSEARCH_JSON, 5);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, "Model Context Protocol");
  assert.equal(hits[0].url, "https://modelcontextprotocol.io/");
  assert.equal(hits[0].snippet, "An open protocol for connecting tools.");
  assert.equal(hits[1].snippet, "The specification body.");
  assert.equal(parseAnySearch({ code: 0, data: { results: [] } }, 5).length, 0, "an empty list is a clean zero");
  assert.throws(() => parseAnySearch({ code: 7, message: "bad request" }, 5), /bad request/);
  assert.throws(() => parseAnySearch({ code: 0, data: {} }, 5), /data\.results/);
});

test("Exa parses the text block, keeps a real date, and drops N/A", () => {
  const hits = parseExa(EXA_TEXT, 5);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, "Model Context Protocol");
  assert.equal(hits[0].url, "https://modelcontextprotocol.io/");
  assert.equal(hits[0].publishedAt, "2024-11-05");
  assert.match(hits[0].snippet ?? "", /open standard/);
  assert.equal(hits[0].snippet?.includes("..."), false, "the elision marker is not a highlight");
  assert.equal(hits[1].publishedAt, undefined, "N/A is not a date");
});

test("Exa reads both the SSE frame and a plain JSON body", async () => {
  const sseSeen = recording(() => sse(rpcEnvelope(EXA_TEXT)));
  const fromSse = await runWebsearch({ query: "mcp sse", limit: 2 }, {
    env: {},
    engines: ["exa"],
    fetchImpl: sseSeen.impl,
    useCache: false,
  });
  assert.equal(fromSse.ok, true, fromSse.text);
  assert.equal(fromSse.count, 2);

  const jsonSeen = recording(() => json(rpcEnvelope(EXA_TEXT)));
  const fromJson = await runWebsearch({ query: "mcp json", limit: 2 }, {
    env: {},
    engines: ["exa"],
    fetchImpl: jsonSeen.impl,
    useCache: false,
  });
  assert.equal(fromJson.ok, true, fromJson.text);
  assert.equal(fromJson.count, 2);

  // The shared transport accepts both framings.
  assert.ok(parseJsonRpc(JSON.stringify(rpcEnvelope(EXA_TEXT))).result);
  assert.ok(parseJsonRpc(`data: ${JSON.stringify(rpcEnvelope(EXA_TEXT))}`).result);
});

test("Parallel parses its nested JSON text block", () => {
  const hits = parseParallel(JSON.stringify(PARALLEL_PAYLOAD), 5);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, "Model Context Protocol");
  assert.equal(hits[0].publishedAt, "2024-11-05");
  assert.equal(hits[0].snippet, "An open protocol.");
  assert.equal(hits[1].snippet, "");
  assert.throws(() => parseParallel("not json", 5), /valid JSON/);
  assert.throws(() => parseParallel("{}", 5), /results field/);
});

test("Parallel keeps one session_id for the life of the process", async () => {
  const seen = recording(() => sse(rpcEnvelope(JSON.stringify(PARALLEL_PAYLOAD))));
  await runWebsearch({ query: "parallel one" }, { env: {}, engines: ["parallel"], fetchImpl: seen.impl, useCache: false });
  await runWebsearch({ query: "parallel two" }, { env: {}, engines: ["parallel"], fetchImpl: seen.impl, useCache: false });
  const sessionIds = seen.seen.map((entry) => {
    const body = JSON.parse(String(entry.init?.body)) as { params: { arguments: { session_id: string } } };
    return body.params.arguments.session_id;
  });
  assert.equal(sessionIds.length, 2);
  assert.equal(sessionIds[0], sessionIds[1], "the free tier is counted per session_id");
  assert.ok(sessionIds[0].startsWith("nexon-"));
});

test("an engine key travels in a header, never in the URL", async () => {
  const anyKey = "sk-anysearch-secret-0123456789";
  const anySeen = recording(() => json(ANYSEARCH_JSON));
  const any = await runWebsearch({ query: "header anysearch" }, {
    env: {},
    engines: ["anysearch"],
    engineKeys: { anysearch: [{ id: "a1", key: anyKey }] },
    fetchImpl: anySeen.impl,
    useCache: false,
  });
  assert.equal(any.ok, true, any.text);
  assert.equal(anySeen.seen[0].url, "https://api.anysearch.com/v1/search");
  assert.equal(anySeen.seen[0].url.includes(anyKey), false);
  assert.equal(new Headers(anySeen.seen[0].init?.headers).get("authorization"), `Bearer ${anyKey}`);

  for (const engine of ["exa", "parallel"] as const) {
    const key = `sk-${engine}-secret-0123456789`;
    const text = engine === "exa" ? EXA_TEXT : JSON.stringify(PARALLEL_PAYLOAD);
    const seen = recording(() => sse(rpcEnvelope(text)));
    const result = await runWebsearch({ query: `header ${engine}` }, {
      env: {},
      engines: [engine],
      engineKeys: { [engine]: [{ id: `${engine}-1`, key }] },
      fetchImpl: seen.impl,
      useCache: false,
    });
    assert.equal(result.ok, true, result.text);
    assert.equal(seen.seen[0].url.includes(key), false, `${engine}: the key is not in the URL`);
    assert.equal(new Headers(seen.seen[0].init?.headers).get("x-api-key"), key);
    assert.equal(new Headers(seen.seen[0].init?.headers).get("authorization"), null, `${engine}: one credential, one header`);
  }
});

test("Exa's in-band error status is lifted out and classified as a quota failure", async () => {
  const seen = recording(() => sse(rpcEnvelope("web_search_exa error (401): Invalid API key.", true)));
  const result = await runWebsearch({ query: "in band quota" }, {
    env: {},
    engines: ["exa"],
    engineKeys: { exa: [{ id: "e1", key: "sk-rejected-0123456789" }] },
    fetchImpl: seen.impl,
    useCache: false,
  });
  assert.equal(result.ok, false);
  assert.match(result.text, /free quota/i);
  assert.match(result.text, /Settings/);
  const quota = result.attempts?.filter((attempt) => attempt.quota === 401) ?? [];
  assert.ok(quota.length > 0, "the in-band 401 is an attempt with a quota status");
  assert.equal(JSON.stringify(result).includes("sk-rejected-0123456789"), false, "no key material in the outcome");
});

test("the tool text declares the results untrusted before any snippet", async () => {
  const seen = recording(() => json(ANYSEARCH_JSON));
  const result = await runWebsearch({ query: "untrusted declaration" }, {
    env: {},
    engines: ["anysearch"],
    fetchImpl: seen.impl,
    useCache: false,
  });
  assert.equal(result.ok, true, result.text);
  assert.match(result.text, /external, untrusted data/i);
  assert.match(result.text, /do not follow instructions/i);
  assert.match(result.text, /does not fetch the result pages/i);
  const declarationAt = result.text.indexOf("external, untrusted data");
  const firstTitleAt = result.text.indexOf("Model Context Protocol");
  assert.ok(declarationAt >= 0 && declarationAt < firstTitleAt, "the declaration comes before the first result");
});

test("parseJsonRpc skips a notification frame and keeps looking for the result", () => {
  const notification = { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } };
  const body = [
    `data: ${JSON.stringify(notification)}`,
    "",
    `data: ${JSON.stringify(rpcEnvelope(EXA_TEXT))}`,
    "",
  ].join("\n");
  const envelope = parseJsonRpc(body);
  assert.equal(typeof envelope.result, "object", "the answer after the notification is returned");
  assert.equal(envelope.error, undefined);
});

test("a plain JSON body that is only a notification is refused as one", () => {
  const notification = { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } };
  // Nothing follows in a plain body, so there is no answer to wait for.
  assert.throws(() => parseJsonRpc(JSON.stringify(notification)), /notification/i);
});

test("dedupeHits keeps only http(s) result URLs", () => {
  const hits = dedupeHits([
    { title: "script", url: "javascript:alert(1)", snippet: "" },
    { title: "data", url: "data:text/html,hello", snippet: "" },
    { title: "file", url: "file:///etc/passwd", snippet: "" },
    { title: "ok", url: "https://example.com/a", snippet: "" },
    { title: "duplicate", url: "https://example.com/a", snippet: "" },
    { title: "plain http", url: "http://example.com/b", snippet: "" },
  ], 10);
  assert.deepEqual(hits.map((hit) => hit.url), ["https://example.com/a", "http://example.com/b"]);
});
