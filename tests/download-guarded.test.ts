import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { downloadGuarded } from "../src/tools/fetch.js";

interface Stub {
  origin: string;
  hits: string[];
  close(): Promise<void>;
}

/** A loopback HTTP stub. `downloadGuarded` is https only, so the tests pass `allowHttp` to reach it. */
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

const BYTES = 64 * 1024;

test("download: plain http is refused before any request is made", async () => {
  const server = await stub((_req, res) => res.end("SECRET"));
  try {
    await assert.rejects(downloadGuarded(`${server.origin}/plugin.zip`, { maxBytes: BYTES }), /the address is not https/);
    assert.deepEqual(server.hits, []);
  } finally {
    await server.close();
  }
});

test("download: a file over the guarded transport comes back whole", async () => {
  const body = Buffer.alloc(300_000);
  for (let index = 0; index < body.length; index += 1) body[index] = (index * 7 + 3) & 0xff;
  const server = await stub((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/zip" });
    res.end(body);
  });
  try {
    const bytes = await downloadGuarded(`${server.origin}/plugin.zip`, { maxBytes: BYTES * 8, allowHttp: true, allowPrivate: true });
    assert.deepEqual(bytes, body);
  } finally {
    await server.close();
  }
});

test("download: a file over the byte bound is a failure, never a file in part", async () => {
  const server = await stub((_req, res) => {
    res.writeHead(200);
    res.end(Buffer.alloc(BYTES + 1));
  });
  try {
    await assert.rejects(
      downloadGuarded(`${server.origin}/plugin.zip`, { maxBytes: BYTES, allowHttp: true, allowPrivate: true }),
      /larger than 65536 bytes/,
    );
  } finally {
    await server.close();
  }
});

test("download: a redirect is followed hop by hop, each one classified again", async () => {
  const server = await stub((req, res) => {
    if (req.url === "/0") {
      res.writeHead(302, { Location: `http://${req.headers.host}/1` });
      res.end();
      return;
    }
    if (req.url === "/1") {
      res.writeHead(301, { Location: "/plugin.zip" });
      res.end();
      return;
    }
    res.writeHead(200);
    res.end("PACKAGE");
  });
  try {
    const bytes = await downloadGuarded(`${server.origin}/0`, { maxBytes: BYTES, allowHttp: true, allowPrivate: true });
    assert.equal(bytes.toString(), "PACKAGE");
    assert.deepEqual(server.hits, ["/0", "/1", "/plugin.zip"]);
  } finally {
    await server.close();
  }
});

test("download: a redirect that leads to this machine, the network around it or a metadata service is not followed", async (t) => {
  // The transport dials a local stub under the fake public host name; let the test network guard
  // pass that host through while the redirect targets are still classified by the fetcher itself.
  const previousAllow = process.env.NEXON_TEST_NETWORK_ALLOWLIST;
  process.env.NEXON_TEST_NETWORK_ALLOWLIST = `${previousAllow ? `${previousAllow},` : ""}public.test`;
  t.after(() => {
    if (previousAllow === undefined) delete process.env.NEXON_TEST_NETWORK_ALLOWLIST;
    else process.env.NEXON_TEST_NETWORK_ALLOWLIST = previousAllow;
  });
  const targets = [
    "http://127.0.0.1:9/private",
    "http://10.0.0.1/private",
    "http://192.168.1.10/private",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://100.64.0.1/private",
  ];
  for (const target of targets) {
    const server = await stub((req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { Location: target });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("SECRET BODY");
    });
    try {
      // `public.test` classifies as a public address and the socket is dialled to the stub; the
      // redirect then names an address that is not public.
      await assert.rejects(
        downloadGuarded(`${server.origin.replace("127.0.0.1", "public.test")}/start`, {
          maxBytes: BYTES,
          allowHttp: true,
          resolver: async () => [{ address: "93.184.216.34", family: 4 }],
          connectTo: "127.0.0.1",
          timeoutMs: 2000,
        }),
        (err: unknown) => {
          assert.ok(err instanceof Error, `an Error for ${target}`);
          assert.match(err.message, /not allowed|loopback|private|link-local|metadata|refus/i);
          assert.ok(!err.message.includes("SECRET BODY"));
          return true;
        },
      );
      assert.deepEqual(server.hits, ["/start"], `${target}: the refused hop is never requested`);
    } finally {
      await server.close();
    }
  }
});

test("download: a redirect to a scheme other than https is refused", async () => {
  for (const target of ["ftp://public.test/plugin.zip", "file:///etc/passwd", "gopher://public.test/1"]) {
    const server = await stub((_req, res) => {
      res.writeHead(302, { Location: target });
      res.end();
    });
    try {
      await assert.rejects(
        downloadGuarded(`${server.origin}/start`, { maxBytes: BYTES, allowHttp: true, allowPrivate: true }),
        /an absolute http\(s\) URL|refusing a redirect to a scheme other than https/,
        target,
      );
      assert.deepEqual(server.hits, ["/start"]);
    } finally {
      await server.close();
    }
  }
});

test("download: too many redirects stops before the next request", async () => {
  const server = await stub((req, res) => {
    const step = Number((req.url ?? "/0").slice(1)) || 0;
    res.writeHead(302, { Location: `/${step + 1}` });
    res.end();
  });
  try {
    await assert.rejects(
      downloadGuarded(`${server.origin}/0`, { maxBytes: BYTES, allowHttp: true, allowPrivate: true, timeoutMs: 2000 }),
      /too many redirects \(limit 3\)/,
    );
    assert.deepEqual(server.hits, ["/0", "/1", "/2", "/3"], "the fifth address is never requested");
  } finally {
    await server.close();
  }
});

test("download: a redirect without a Location header, and a failure status, are failures", async () => {
  const server = await stub((req, res) => {
    if (req.url === "/no-location") {
      res.writeHead(302);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("not here");
  });
  try {
    const base = { maxBytes: BYTES, allowHttp: true, allowPrivate: true } as const;
    await assert.rejects(downloadGuarded(`${server.origin}/no-location`, base), /has no Location header/);
    await assert.rejects(downloadGuarded(`${server.origin}/missing.zip`, base), /the request failed with HTTP 404/);
  } finally {
    await server.close();
  }
});

test("download: an address that is not a URL is refused without a request", async () => {
  for (const address of ["", "plugin.zip", "javascript:alert(1)", "not a url"]) {
    await assert.rejects(downloadGuarded(address, { maxBytes: BYTES }), /not an absolute http\(s\) URL/);
  }
});
