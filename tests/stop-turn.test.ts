import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { OpenAIChatProvider } from "../src/provider.js";
import { Agent } from "../src/agent.js";
import type { Config } from "../src/types.js";

const baseCfg: Config = {
  model: "m", apiBase: "http://127.0.0.1:1/v1", apiKeyEnv: "", workdir: "/tmp",
  bashTimeoutS: 5, toolOutputMaxChars: 1000, contextWindow: 0, maxTurns: 10,
  maxCostUsd: null, stallThreshold: 0, stallHardStop: 1, stallForceFinal: false,
  stallFinalTimeoutMs: 1000, recursionMaxDepth: 0, pricing: { input: 0, output: 0 },
};

/**
 * A model that keeps writing until the caller goes away, and says how many times it was asked.
 * `silent` holds the first answer back, the way a gateway that buffers a thought does.
 */
function slowModel(opts: { silent?: boolean } = {}) {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url ?? "");
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      let closed = false;
      const timer = setInterval(() => {
        if (closed || opts.silent) return;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "还在写，" } }] })}\n\n`);
      }, 20);
      req.on("close", () => { closed = true; clearInterval(timer); });
    });
  });
  return new Promise<{ url: string; asked: string[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        asked,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test("stopping a turn ends the model call at once: no reconnect, no backoff", async () => {
  const model = await slowModel();
  try {
    const provider = new OpenAIChatProvider();
    const controller = new AbortController();
    const started = Date.now();
    const call = provider.chat([{ role: "user", content: "hi" }], [], { ...baseCfg, apiBase: model.url }, undefined, {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 200);
    await assert.rejects(call);
    const took = Date.now() - started;
    assert.ok(took < 1000, `the call ended in ${took}ms, without waiting out a retry backoff`);
    assert.equal(model.asked.length, 1, "the model was asked once, not again after the stop");
  } finally {
    await model.close();
  }
});

test("stopping a turn while the model is still silent ends the call at once too", async () => {
  const model = await slowModel({ silent: true });
  try {
    const provider = new OpenAIChatProvider();
    const controller = new AbortController();
    const started = Date.now();
    const call = provider.chat([{ role: "user", content: "hi" }], [], { ...baseCfg, apiBase: model.url }, undefined, {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 200);
    await assert.rejects(call);
    assert.ok(Date.now() - started < 1000, "a silent model is not waited on after the stop");
    assert.equal(model.asked.length, 1);
  } finally {
    await model.close();
  }
});

test("a turn that is stopped while the model writes reports itself stopped, and quickly", async () => {
  const model = await slowModel();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-stop-"));
  try {
    const agent = new Agent({
      sessionDir: path.join(dir, "s"),
      task: "t",
      provider: new OpenAIChatProvider(),
      configOverride: { ...baseCfg, apiBase: model.url, workdir: dir },
    });
    const started = Date.now();
    const turn = agent.send("写点什么");
    setTimeout(() => agent.interrupt(), 250);
    const result = await turn;
    const took = Date.now() - started;
    assert.equal(result.status, "interrupted");
    assert.ok(took < 1500, `the turn ended in ${took}ms`);
    assert.equal(model.asked.length, 1, "no second request after the stop");
  } finally {
    await model.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
