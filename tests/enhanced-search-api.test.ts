import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore, settingsPath } from "../src/session.js";

test("the enhanced search setting defaults on, saves through the API and refuses other types", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-enhanced-search-api-"));
  const running: RunningServer = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  const call = async (method: string, target: string, body?: unknown) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${url.origin}${target}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    const first = await call("GET", "/api/settings");
    assert.equal(first.status, 200);
    assert.equal(first.body.values.native_search, true);

    const off = await call("POST", "/api/settings", { key: "native_search", value: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.values.native_search, false);
    assert.equal(JSON.parse(fs.readFileSync(settingsPath(home), "utf8")).native_search, false);

    const bad = await call("POST", "/api/settings", { key: "native_search", value: "no" });
    assert.equal(bad.status, 400);

    const reset = await call("POST", "/api/settings", { key: "native_search", value: null });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.values.native_search, true);
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
