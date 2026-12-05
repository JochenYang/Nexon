import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { htmlToText, MAX_RESPONSE_BYTES, runFetch } from "../src/tools/fetch.js";
import { isBlockedAddress } from "../src/providers/probe.js";

interface Stub {
  origin: string;
  hits: string[];
  close(): Promise<void>;
}

/** A loopback HTTP stub; the fetch tool reaches it with `allowPrivate`. */
async function stub(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<Stub> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

test("fetch refuses loopback, private, link-local, CGNAT, mapped IPv6 and metadata names", async () => {
  const cases = [
    "http://127.0.0.1/",
    "http://10.1.2.3/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1/",
    "http://100.100.100.200/",
    "http://[::ffff:169.254.169.254]/",
    "http://metadata.google.internal/",
    "http://metadata.azure.com/",
    "http://instance-data.ec2.internal/",
  ];
  for (const url of cases) {
    const result = await runFetch({ url }, { timeoutMs: 500 });
    assert.equal(result.ok, false, url);
    assert.match(result.text, /not allowed|refus|blocked|loopback|private|link-local|metadata/i, `${url}: ${result.text}`);
  }
});

test("public addresses classify as allowed (the check that lets a public URL through)", () => {
  assert.equal(isBlockedAddress("93.184.216.34"), false);
  assert.equal(isBlockedAddress("1.1.1.1"), false);
  assert.equal(isBlockedAddress("2606:4700:4700::1111"), false);
});

test("fetch reads a local stub and converts HTML to text", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      "<html><head><style>.x{color:red}</style><script>alert('bad')</script></head>"
      + "<body><!-- hidden --><h1>Release notes</h1><ul><li>One</li><li>Two</li></ul></body></html>",
    );
  });
  try {
    const result = await runFetch({ url: server.origin, maxChars: 4000 }, { allowPrivate: true });
    assert.equal(result.ok, true, result.text);
    assert.match(result.text, /Release notes/);
    assert.match(result.text, /- One/);
    assert.match(result.text, /- Two/);
    assert.ok(!result.text.includes("alert('bad')"), "script body is dropped");
    assert.ok(!result.text.includes("color:red"), "style body is dropped");
    assert.ok(!result.text.includes("hidden"), "comments are dropped");
  } finally {
    await server.close();
  }
});

test("htmlToText keeps structure and decodes entities", () => {
  const text = htmlToText(
    "<div>A &amp; B</div><p>line&nbsp;one</p><!-- note --><ol><li>first</li><li>second</li></ol>"
    + "<script>steal()</script><style>.s{}</style>",
  );
  assert.match(text, /A & B/);
  assert.match(text, /line one/);
  assert.match(text, /- first/);
  assert.match(text, /- second/);
  assert.ok(!text.includes("note"));
  assert.ok(!text.includes("steal"));
  assert.ok(!text.includes(".s{}"));
});

test("a redirect from a public hop to a private address is refused on the second hop", async () => {
  const server = await stub((req, res) => {
    if (req.url === "/start") {
      const hostPort = (req.headers.host ?? "").split(":").pop() ?? "";
      res.writeHead(302, { Location: `http://127.0.0.1:${hostPort}/private` });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("SECRET BODY");
  });
  try {
    const result = await runFetch(
      { url: `${server.origin.replace("127.0.0.1", "public.test")}/start` },
      {
        // `public.test` classifies as an allowed public address; the socket is
        // dialled to the local stub. The redirect then targets a private literal.
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        connectTo: "127.0.0.1",
        timeoutMs: 2000,
      },
    );
    assert.equal(result.ok, false, result.text);
    assert.match(result.text, /loopback|private|not allowed|blocked/i, result.text);
    assert.ok(!result.text.includes("SECRET BODY"));
    assert.deepEqual(server.hits.filter((path) => path === "/private"), [], "the private hop is never requested");
  } finally {
    await server.close();
  }
});

test("more than three redirects is refused and the fourth target is not requested", async () => {
  const server = await stub((req, res) => {
    const step = Number((req.url ?? "/0").slice(1)) || 0;
    res.writeHead(302, { Location: `/${step + 1}` });
    res.end();
  });
  try {
    const result = await runFetch({ url: `${server.origin}/0` }, { allowPrivate: true, timeoutMs: 2000 });
    assert.equal(result.ok, false, result.text);
    assert.match(result.text, /too many redirects/i, result.text);
    assert.ok(server.hits.includes("/3"), "three redirects are followed");
    assert.ok(!server.hits.includes("/4"), "the fourth redirect is not followed");
  } finally {
    await server.close();
  }
});

test("a 30x without a Location header is reported, not followed", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(302);
    res.end();
  });
  try {
    const result = await runFetch({ url: server.origin }, { allowPrivate: true, timeoutMs: 2000 });
    assert.equal(result.ok, false, result.text);
    assert.match(result.text, /no Location header/i, result.text);
  } finally {
    await server.close();
  }
});

test("a redirect to a non-http scheme is refused", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(302, { Location: "file:///etc/passwd" });
    res.end();
  });
  try {
    const result = await runFetch({ url: server.origin }, { allowPrivate: true, timeoutMs: 2000 });
    assert.equal(result.ok, false, result.text);
    assert.match(result.text, /refusing a redirect/i, result.text);
  } finally {
    await server.close();
  }
});

test("a response over 1 MiB is truncated and says so", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(Buffer.alloc(2 * 1024 * 1024, 0x61));
  });
  try {
    const result = await runFetch(
      { url: server.origin, maxChars: MAX_RESPONSE_BYTES * 2 },
      { allowPrivate: true, timeoutMs: 5000 },
    );
    assert.equal(result.ok, true, result.text);
    assert.equal(result.truncated, true);
    assert.match(result.text, /truncated/i);
    assert.match(result.text, /1 MiB|1048576/);
    assert.ok(result.text.length < 1.1 * MAX_RESPONSE_BYTES, `got ${result.text.length} chars`);
  } finally {
    await server.close();
  }
});

test("maxChars truncates the returned text with a note", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("x".repeat(5000));
  });
  try {
    const result = await runFetch({ url: server.origin, maxChars: 120 }, { allowPrivate: true, timeoutMs: 2000 });
    assert.equal(result.ok, true, result.text);
    assert.match(result.text, /output limited to 120 characters/);
  } finally {
    await server.close();
  }
});

test("DNS resolution is bounded by the timeout window", async () => {
  const result = await runFetch(
    { url: "http://slow.example/" },
    { resolver: () => new Promise(() => { /* never answers */ }), timeoutMs: 80 },
  );
  assert.equal(result.ok, false);
  assert.match(result.text, /DNS lookup timed out/i, result.text);
});

test("connect/read hangs are bounded by the same timeout", async () => {
  const server = await stub(() => { /* accept, never answer */ });
  try {
    const result = await runFetch({ url: server.origin }, { allowPrivate: true, timeoutMs: 80 });
    assert.equal(result.ok, false);
    assert.match(result.text, /timed out after \d+ms/i, result.text);
  } finally {
    await server.close();
  }
});

test("credentials in a blocked URL never appear in the error text", async () => {
  const secretUrl = "http://alice:supersecret@127.0.0.1:9/path?token=tok_live_123456&api_key=key_live_abcdef&q=kept";
  const result = await runFetch({ url: secretUrl }, { timeoutMs: 500 });
  assert.equal(result.ok, false, result.text);
  for (const secret of ["alice", "supersecret", "tok_live_123456", "key_live_abcdef"]) {
    assert.ok(!result.text.includes(secret), `leaked ${secret}: ${result.text}`);
  }
});

test("credentials in a timing-out URL never appear in the error text", async () => {
  const server = await stub(() => { /* hang */ });
  try {
    const raw = new URL(server.origin);
    const secretUrl = `${raw.protocol}//alice:supersecret@${raw.host}/?token=tok_live_123456`;
    const result = await runFetch({ url: secretUrl }, { allowPrivate: true, timeoutMs: 80 });
    assert.equal(result.ok, false, result.text);
    for (const secret of ["alice", "supersecret", "tok_live_123456"]) {
      assert.ok(!result.text.includes(secret), `leaked ${secret}: ${result.text}`);
    }
  } finally {
    await server.close();
  }
});

test("a missing or non-http url is rejected readably", async () => {
  for (const args of [{}, { url: "" }, { url: "file:///etc/passwd" }, { url: "not a url" }]) {
    const result = await runFetch(args);
    assert.equal(result.ok, false);
    assert.match(result.text, /valid absolute http\(s\) "url"/i, result.text);
  }
});
