import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { writeGoal, type Goal } from "../src/goal.js";
import { SessionStore } from "../src/session.js";
import { startServer } from "../src/server.js";

/** The goal bar's route: pause and resume a session's goal, with the state of the session reduced to it. */
test("the goal route pauses, resumes and clears the goal of one session", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-goal-api-"));
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (suffix: string, body: unknown = {}) => {
    const res = await fetch(`${url.origin}/api/sessions/${suffix}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const created = await post("", { no_project: true });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = String(created.body.id);
    const goal: Goal = {
      objective: "from the bar", status: "active", limits: {},
      usage: { seconds: 0, tokens: 0, requests: 0 }, createdAt: Date.now(), updatedAt: Date.now(),
    };
    // The session's own folder: sessions live under <home>/sessions/<id>.
    const sessionDir = path.join(home, "sessions", id);
    writeGoal(sessionDir, goal);

    const paused = await post(`${id}/goal/pause`);
    assert.equal(paused.status, 200, JSON.stringify(paused.body));
    assert.equal(((paused.body.state as { goal?: { status?: string } }).goal)?.status, "paused");

    const pausedAgain = await post(`${id}/goal/pause`);
    assert.equal(pausedAgain.status, 409);
    assert.equal(pausedAgain.body.code, "not-active");

    const resumed = await post(`${id}/goal/resume`);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(((resumed.body.state as { goal?: { status?: string } }).goal)?.status, "active");

    const cleared = await post(`${id}/goal/clear`);
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal((cleared.body.state as { goal?: unknown }).goal, null);

    const gone = await post(`${id}/goal/resume`);
    assert.equal(gone.status, 409);
    assert.equal(gone.body.code, "no-goal");

    const controller = running.hub.controller(id);
    assert.ok(controller);
    const seen: unknown[] = [];
    const off = controller.subscribe((ev) => {
      if (ev.type === "goal") seen.push(ev.goal);
    });
    writeGoal(sessionDir, goal);
    controller.agent.observeGoal({ objective: goal.objective, status: "active", limits: {} });
    off();
    assert.equal(seen.length, 1, "controller emitted live goal update event");
    assert.equal((seen[0] as { objective?: string }).objective, "from the bar");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
