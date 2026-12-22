import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { saveProvider, setKey } from "../src/providers/store.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("opening a conversation reads its stored credential without a shell permission check", async () => {
  const home = tempDir("nexon-session-open-home-");
  const work = tempDir("nexon-session-open-work-");
  const saved = saveProvider(home, {
    name: "Direct Open",
    protocol: "openai-chat",
    apiBase: "https://direct-open.example.test/v1",
    defaultModel: "direct-open-model",
  });
  setKey(home, saved.id, "sk-direct-open-123456789");

  const store = new SessionStore(home);
  const record = store.create(work);
  const running = await startServer({ store, mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  try {
    const started = Date.now();
    const reply = await fetch(`${url.origin}/api/sessions/${record.id}`, { headers });
    assert.equal(reply.status, 200, "the conversation opens with its stored provider");
    assert.ok(Date.now() - started < 1500, "opening a conversation does not wait for a shell ACL check");
    const data = await reply.json() as { state: { id: string; model: string } };
    assert.equal(data.state.id, record.id);
    assert.equal(data.state.model, "direct-open-model");
  } finally {
    running.hub.close();
    running.http.close();
  }
});
