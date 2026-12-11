import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController } from "../src/controller.js";
import { SessionStore, settingsPath, trustFolder } from "../src/session.js";
import { startServer } from "../src/server.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

/**
 * The `enabled_skills` write route: what it stores, what it refuses, and that the kernel reads the
 * stored list when it builds a prompt. The skill list route is exercised here too, because the
 * settings page pairs the switch with the tier each skill declares.
 */

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

class QuietProvider implements Provider {
  async chat(_messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    return { content: "ok", toolCalls: [], usage };
  }
}

function tmpHome(prefix = "nexon-enabled-skills-api-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSkill(root: string, name: string, description: string, tier?: string): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const tierLine = tier ? `tier: ${tier}\n` : "";
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n${tierLine}---\nBody.\n`,
    "utf8",
  );
}

function systemPrompt(controller: SessionController): string {
  const first = controller.agent.transcript.get()[0];
  return first?.role === "system" && typeof first.content === "string" ? first.content : "";
}

test("enabled_skills: the route trims, de-duplicates, persists, and the kernel reads it", async () => {
  const home = tmpHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  writeSkill(path.join(home, "skills"), "always-on", "listed by default");
  writeSkill(path.join(home, "skills"), "opt-in", "only when enabled", "default_false");
  const running = await startServer({ store: new SessionStore(home), mcp: false, cwd: work });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (body: unknown) => {
    const res = await fetch(`${url.origin}/api/settings`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const get = async (route: string) => {
    const res = await fetch(`${url.origin}${route}`, { headers });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const saved = await post({ key: "enabled_skills", value: ["  opt-in  ", "opt-in"] });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const values = saved.body.values as Record<string, unknown>;
    assert.deepEqual(values.enabled_skills, ["opt-in"], "trimmed and de-duplicated in the answer");

    const stored = JSON.parse(fs.readFileSync(settingsPath(home), "utf8")) as Record<string, unknown>;
    assert.deepEqual(stored.enabled_skills, ["opt-in"], "the write reached settings.json");

    // The list the page pairs the switch with: each row carries its tier.
    const listed = await get("/api/skills");
    const skills = listed.body.skills as Array<{ name: string; tier: string }>;
    assert.equal(skills.find((skill) => skill.name === "opt-in")?.tier, "default_false");
    assert.equal(skills.find((skill) => skill.name === "always-on")?.tier, "always");

    // The kernel reads the saved list when it builds a prompt, so a session made now shows it.
    const store = new SessionStore(home);
    const record = store.create(work);
    trustFolder(work, home);
    const enabled = new SessionController({ id: record.id, cwd: record.cwd, store, provider: new QuietProvider() });
    try {
      const prompt = systemPrompt(enabled);
      assert.match(prompt, /always-on/);
      assert.match(prompt, /opt-in/, "a default_false skill is listed once the setting enables it");
    } finally {
      enabled.close();
    }

    const cleared = await post({ key: "enabled_skills", value: [] });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.deepEqual((cleared.body.values as Record<string, unknown>).enabled_skills, []);
    assert.deepEqual(
      (JSON.parse(fs.readFileSync(settingsPath(home), "utf8")) as Record<string, unknown>).enabled_skills,
      [],
    );
    assert.deepEqual(
      ((await get("/api/settings")).body.values as Record<string, unknown>).enabled_skills,
      [],
      "the settings payload shows the cleared list",
    );

    const next = store.create(work);
    const disabled = new SessionController({ id: next.id, cwd: next.cwd, store, provider: new QuietProvider() });
    try {
      const prompt = systemPrompt(disabled);
      assert.match(prompt, /always-on/);
      assert.equal(prompt.includes("opt-in"), false, "the kernel reads the cleared list too");
    } finally {
      disabled.close();
    }
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("enabled_skills: a wrong shape, an empty name or an always skill is refused", async () => {
  const home = tmpHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  writeSkill(path.join(home, "skills"), "always-on", "listed by default");
  writeSkill(path.join(home, "skills"), "opt-in", "only when enabled", "default_false");
  const running = await startServer({ store: new SessionStore(home), mcp: false, cwd: work });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (value: unknown) => {
    const res = await fetch(`${url.origin}/api/settings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ key: "enabled_skills", value }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const get = async () => {
    const res = await fetch(`${url.origin}/api/settings`, { headers });
    return await res.json() as Record<string, unknown>;
  };
  try {
    const cases: Array<[unknown, RegExp]> = [
      [null, /array of skill names/i],
      ["opt-in", /array of skill names/i],
      [[42], /must be a string/i],
      [[""], /cannot be empty/i],
      [["   "], /cannot be empty/i],
      [["always-on"], /only default_false skills can be enabled/i],
    ];
    for (const [value, message] of cases) {
      const refused = await post(value);
      assert.equal(refused.status, 400, `${JSON.stringify(value)} must be refused`);
      assert.match(String(refused.body.error), message);
    }
    assert.deepEqual((((await get()).values as Record<string, unknown>).enabled_skills), [], "no write happened");
    if (fs.existsSync(settingsPath(home))) {
      const stored = JSON.parse(fs.readFileSync(settingsPath(home), "utf8")) as Record<string, unknown>;
      assert.equal("enabled_skills" in stored, false, "a refused write stores nothing");
    }
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("enabled_skills: a name that is not installed yet is kept for when it is", async () => {
  const home = tmpHome();
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  const running = await startServer({ store: new SessionStore(home), mcp: false, cwd: work });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (value: unknown) => {
    const res = await fetch(`${url.origin}/api/settings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ key: "enabled_skills", value }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const saved = await post(["not-installed-yet"]);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual((saved.body.values as Record<string, unknown>).enabled_skills, ["not-installed-yet"]);
    assert.deepEqual(
      (JSON.parse(fs.readFileSync(settingsPath(home), "utf8")) as Record<string, unknown>).enabled_skills,
      ["not-installed-yet"],
    );
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
