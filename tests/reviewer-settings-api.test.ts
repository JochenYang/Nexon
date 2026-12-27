import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore, settingsPath } from "../src/session.js";

interface Answer {
  status: number;
  text: string;
  body: any;
}

interface Harness {
  home: string;
  call(method: string, target: string, body?: unknown): Promise<Answer>;
  close(): Promise<void>;
}

async function openHarness(): Promise<Harness> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-reviewer-settings-"));
  const running: RunningServer = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  return {
    home,
    async call(method, target, body) {
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(`${url.origin}${target}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, text, body: text ? JSON.parse(text) : null };
    },
    async close() {
      running.hub.close();
      running.http.closeAllConnections?.();
      await new Promise<void>((resolve) => running.http.close(() => resolve()));
    },
  };
}

/** What `settings.json` holds, as the reviewer's own path reads it. */
function onDisk(home: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(settingsPath(home), "utf8")) as Record<string, unknown>;
}

test("the reviewer's reasoning, screenshots and wait limit are its own: read with defaults, saved, bounded, cleared", async () => {
  const h = await openHarness();
  try {
    const first = await h.call("GET", "/api/settings");
    assert.equal(first.status, 200);
    assert.equal(first.body.values.review_effort, "low", "unset, the reviewer thinks at a low level");
    assert.equal(first.body.values.review_images, false, "unset, a check reads the text only");
    assert.equal(first.body.values.review_timeout_s, 120);
    assert.equal(first.body.values.review_final_wait_s, 120);
    assert.equal((await h.call("POST", "/api/settings", { key: "review_final_wait_s", value: 15 })).status, 200);
    assert.equal((await h.call("GET", "/api/settings")).body.values.review_final_wait_s, 15);
    assert.equal((await h.call("POST", "/api/settings", { key: "review_final_wait_s", value: -1 })).status, 400);

    // The reasoning level is the reviewer's and only the reviewer's.
    assert.equal((await h.call("POST", "/api/settings", { key: "review_effort", value: "medium" })).status, 200);
    assert.equal((await h.call("GET", "/api/settings")).body.values.review_effort, "medium");
    // An empty value is a choice of its own, the model's default, and is not read as "unset".
    assert.equal((await h.call("POST", "/api/settings", { key: "review_effort", value: "" })).status, 200);
    assert.equal((await h.call("GET", "/api/settings")).body.values.review_effort, "");
    assert.equal(onDisk(h.home).review_effort, "");
    // Clearing it restores the default level.
    assert.equal((await h.call("POST", "/api/settings", { key: "review_effort", value: null })).status, 200);
    assert.equal((await h.call("GET", "/api/settings")).body.values.review_effort, "low");
    // A level the reviewer's ladder does not have is refused, the working model's `minimal` included.
    for (const bad of ["ultra", "minimal", "HIGH", 3, true]) {
      const refused = await h.call("POST", "/api/settings", { key: "review_effort", value: bad });
      assert.equal(refused.status, 400, `${String(bad)} is not a level the reviewer can be given`);
    }
    assert.equal((await h.call("GET", "/api/settings")).body.values.review_effort, "low", "a refused value changes nothing");
    // None of it touches the working model's own effort.
    const after = await h.call("GET", "/api/settings");
    assert.equal(after.body.values.reasoning_effort, first.body.values.reasoning_effort, "the working model's effort is not the reviewer's");
    assert.equal(onDisk(h.home).reasoning_effort, undefined);

    // Screenshots are a switch: off unless the person turns them on.
    assert.equal((await h.call("POST", "/api/settings", { key: "review_images", value: true })).status, 200);
    assert.equal((await h.call("GET", "/api/settings")).body.values.review_images, true);
    assert.equal((await h.call("POST", "/api/settings", { key: "review_images", value: "yes" })).status, 400);
    assert.equal((await h.call("GET", "/api/settings")).body.values.review_images, true);
    assert.equal((await h.call("POST", "/api/settings", { key: "review_images", value: false })).status, 200);
    assert.equal((await h.call("GET", "/api/settings")).body.values.review_images, false);

    // The wait limit is a whole number of seconds from 10 to 300.
    assert.equal((await h.call("POST", "/api/settings", { key: "review_timeout_s", value: 120 })).status, 200);
    assert.equal((await h.call("GET", "/api/settings")).body.values.review_timeout_s, 120);
    for (const bad of [5, 301, 45.5, "60", true]) {
      const refused = await h.call("POST", "/api/settings", { key: "review_timeout_s", value: bad });
      assert.equal(refused.status, 400, `${String(bad)} is not a number of seconds a check may take`);
    }
    assert.equal((await h.call("GET", "/api/settings")).body.values.review_timeout_s, 120);
    assert.equal((await h.call("POST", "/api/settings", { key: "review_timeout_s", value: null })).status, 200);
    assert.equal((await h.call("GET", "/api/settings")).body.values.review_timeout_s, 120);
  } finally {
    await h.close();
  }
});
