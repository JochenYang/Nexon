import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { AnthropicProvider } from "../src/providers/anthropic.js";
import type { ChatMessage, Config } from "../src/types.js";

const baseCfg: Config = {
  model: "m",
  apiBase: "http://127.0.0.1:1/v1",
  apiKeyEnv: "NEXON_TEST_ENDPOINTS_NO_KEY",
  workdir: "/tmp",
  bashTimeoutS: 5,
  toolOutputMaxChars: 1000,
  contextWindow: 0,
  maxTurns: 5,
  maxCostUsd: null,
  stallThreshold: 0,
  stallHardStop: 1,
  stallForceFinal: false,
  stallFinalTimeoutMs: 1000,
  recursionMaxDepth: 0,
  pricing: { input: 0, output: 0 },
};

const messages: ChatMessage[] = [{ role: "user", content: "hi" }];

interface Recorded {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface Stub {
  url: string;
  requests: Recorded[];
  close(): Promise<void>;
}

async function stub(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<Stub> {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      requests.push({
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

test("Anthropic Messages: a base without /v1 gets /v1, a base with /v1 is unchanged", async () => {
  const server = await stub((_req, res) => {
    sendJson(res, 200, { type: "message", content: [{ type: "text", text: "ok" }], usage: {} });
  });
  try {
    const withoutVersion = new AnthropicProvider({ apiKeyEnv: "", baseUrl: server.url });
    await withoutVersion.chat(messages, [], baseCfg);

    const withVersion = new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1` });
    await withVersion.chat(messages, [], baseCfg);

    const withTrailingSlash = new AnthropicProvider({ apiKeyEnv: "", baseUrl: `${server.url}/v1/` });
    await withTrailingSlash.chat(messages, [], baseCfg);

    assert.deepEqual(
      server.requests.map((request) => request.url),
      ["/v1/messages", "/v1/messages", "/v1/messages"],
      "the version segment is inserted once and never duplicated",
    );
  } finally {
    await server.close();
  }
});

test("Anthropic Messages: a 200 without content[] reports the gateway reason and never the key", async () => {
  const secret = "sk-test-anthropic-secret-abcdef";
  let mode = "error";
  const server = await stub((req, res) => {
    const sent = String(req.headers["x-api-key"] ?? "");
    if (mode === "error") {
      sendJson(res, 200, {
        error: { message: `invalid model: glm-5.3 (key ${sent})`, code: "1211" },
      });
      return;
    }
    if (mode === "msg") {
      sendJson(res, 200, { msg: "quota exhausted", code: 1301 });
      return;
    }
    sendJson(res, 200, { error: `bad request (key ${sent})` });
  });
  try {
    const provider = new AnthropicProvider({ apiKey: secret, baseUrl: server.url });

    mode = "error";
    const nested = await provider.chat(messages, [], baseCfg).then(
      () => "",
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    assert.match(nested, /missing content\[\]/);
    assert.match(nested, /invalid model: glm-5\.3/, "the gateway's reason is reported");
    assert.ok(!nested.includes(secret), "the key must not appear in the error");

    mode = "msg";
    const msg = await provider.chat(messages, [], baseCfg).then(
      () => "",
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    assert.match(msg, /quota exhausted/);
    assert.ok(!msg.includes(secret));

    mode = "string";
    const plain = await provider.chat(messages, [], baseCfg).then(
      () => "",
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    assert.match(plain, /bad request/);
    assert.ok(!plain.includes(secret));
  } finally {
    await server.close();
  }
});
