import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { clearFaviconCache, faviconCandidates, fetchFavicon } from "../src/providers/favicon.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
  "base64",
);

function serve(handler: http.RequestListener): Promise<{ base: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test("favicon candidates use the base origin and strip an api/www prefix", () => {
  const api = faviconCandidates("https://api.example.com/v1").map((url) => url.toString());
  assert.deepEqual(api, [
    "https://api.example.com/favicon.ico",
    "https://api.example.com/favicon.png",
    "https://example.com/favicon.ico",
    "https://example.com/favicon.png",
  ]);
  const local = faviconCandidates("http://127.0.0.1:11434/v1").map((url) => url.toString());
  assert.deepEqual(local, [
    "http://127.0.0.1:11434/favicon.ico",
    "http://127.0.0.1:11434/favicon.png",
  ]);
  assert.deepEqual(faviconCandidates("file:///etc/passwd"), []);
  assert.deepEqual(faviconCandidates("https://user:pass@example.com/v1"), []);
});

test("favicon lookup returns an image and rejects HTML or redirects", async () => {
  clearFaviconCache();
  const server = await serve((req, res) => {
    if (req.url === "/favicon.ico") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(PNG);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const found = await fetchFavicon(`${server.base}/v1`);
    assert.ok(found);
    assert.equal(found.contentType, "image/png");
    assert.deepEqual(found.bytes, PNG);
  } finally {
    await server.close();
  }

  clearFaviconCache();
  const html = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html>not an icon</html>");
  });
  try {
    assert.equal(await fetchFavicon(`${html.base}/v1`), null);
  } finally {
    await html.close();
  }

  clearFaviconCache();
  const redirect = await serve((_req, res) => {
    res.writeHead(302, { location: "/favicon.ico" });
    res.end();
  });
  try {
    assert.equal(await fetchFavicon(`${redirect.base}/v1`), null);
  } finally {
    await redirect.close();
  }
});

test("favicon lookup refuses oversized bodies and link-local metadata targets", async () => {
  clearFaviconCache();
  const big = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(Buffer.alloc(300 * 1024, 1));
  });
  try {
    assert.equal(await fetchFavicon(`${big.base}/v1`), null);
  } finally {
    await big.close();
  }

  clearFaviconCache();
  assert.equal(await fetchFavicon("http://169.254.169.254/latest/meta-data"), null);
});
