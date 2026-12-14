import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";

/** The rules route round-trips one validated list and refuses a list it cannot read. */
test("permission rules: saved, read back, and a malformed list refused with its reason", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-rules-"));
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const call = async (method: string, body?: unknown) => {
    const res = await fetch(`${url.origin}/api/permission-rules`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const empty = await call("GET");
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.rules, []);

    const rules = [
      { tool: "bash", match: "git status", decision: "allow" },
      { tool: "bash", match: "rm -rf", decision: "deny" },
      { tool: "*", match: "deploy", decision: "deny" },
    ];
    const saved = await call("PUT", { rules });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.rules, rules, "the answer is the list the service stored");
    assert.deepEqual((await call("GET")).body.rules, rules, "and it survives the next read");

    const bad = await call("PUT", { rules: [{ tool: "bash", decision: "maybe" }] });
    assert.equal(bad.status, 400);
    assert.match(String(bad.body.error), /allow or deny/);
    assert.deepEqual((await call("GET")).body.rules, rules, "a refused save changes nothing");

    // A file that cannot be read at all is reported, not shown as an empty list: the gate refuses
    // on it, and a page that says "no rules" would hide a refusal the person did not ask for.
    fs.writeFileSync(path.join(home, "settings.json"), "{ not json", "utf8");
    const broken = await call("GET");
    assert.equal(broken.status, 200);
    assert.match(String(broken.body.error), /not valid JSON/);
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
