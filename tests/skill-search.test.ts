import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { searchSkills, type Skill } from "../src/skills.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function skill(name: string, description: string, body: string, extra: Partial<Skill> = {}): Skill {
  return {
    name,
    description,
    path: `/skills/${name}/SKILL.md`,
    body,
    tier: "always",
    ...extra,
  };
}

function writeSkill(root: string, name: string, description: string, body: string, frontmatter = ""): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n${frontmatter}---\n${body}\n`,
    "utf8",
  );
}

class ScriptProvider implements Provider {
  i = 0;
  toolsSeen: unknown[] = [];
  scripts: ModelReply[];
  constructor(scripts: ModelReply[]) {
    this.scripts = scripts;
  }
  async chat(_messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
    this.toolsSeen.push(tools);
    return this.scripts[Math.min(this.i++, this.scripts.length - 1)];
  }
}

const usage = { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 };

test("searchSkills: exact name loads a skill, queries rank name over description over body", () => {
  const skills = [
    skill("deploy-app", "Ship the web app", "run the deploy script"),
    skill("pdf-tools", "Extract text from PDF", "deploy notes are unrelated"),
    skill("secret", "hidden one", "only when enabled", { tier: "default_false" }),
  ];
  const byName = searchSkills(skills, { name: "secret" });
  assert.deepEqual(byName.map((row) => row.name), ["secret"], "a named default_false skill loads directly");
  const ranked = searchSkills(skills, { query: "deploy" });
  assert.deepEqual(ranked.map((row) => row.name), ["deploy-app", "pdf-tools"]);
  assert.deepEqual(searchSkills(skills, { query: "hidden" }).map((row) => row.name), [], "default_false stays hidden from queries");
  assert.deepEqual(searchSkills(skills, { query: "hidden", enabled: ["secret"] }).map((row) => row.name), ["secret"]);
  assert.equal(searchSkills(skills, {}).length, 2, "no query lists visible skills");
  assert.deepEqual(searchSkills(skills, { name: "not-a-skill" }), [], "an unknown exact name matches nothing instead of every skill");
  assert.deepEqual(searchSkills(skills, { name: "not-a-skill", query: "deploy" }).map((row) => row.name), ["deploy-app", "pdf-tools"], "a query still ranks when the name is unknown");
});

test("searchSkills: a Chinese query equal to a skill name returns only that skill", () => {
  const skills = [
    skill("我的评审", "评审改动", "检查边界"),
    skill("评审助手", "配合我的评审", "我的评审 辅助"),
  ];
  assert.deepEqual(searchSkills(skills, { query: "我的评审" }).map((row) => row.name), ["我的评审"]);
});

test("skill_search tool is offered only when the session has a search callback and returns its text", async () => {
  const home = tmp("nexon-skill-search-home-");
  const cwd = tmp("nexon-skill-search-cwd-");
  try {
    trustFolder(cwd, home);
    const without = new Agent({
      sessionDir: path.join(cwd, "s0"),
      task: "no search",
      provider: new ScriptProvider([{ content: "ok", toolCalls: [], usage }]),
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    await without.run();
    const none = (without as unknown as { tools: () => Array<{ function?: { name?: string } }> }).tools();
    assert.ok(!none.some((tool) => tool.function?.name === "skill_search"));

    const queries: Array<{ query?: string; name?: string }> = [];
    const provider = new ScriptProvider([
      { content: null, toolCalls: [{ id: "call_1", name: "skill_search", arguments: { name: "demo" } }], usage },
      { content: "done", toolCalls: [], usage },
    ]);
    const outputs: string[] = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s1"),
      task: "search skills",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "skill_search") {
          outputs.push(String((data as { output?: unknown }).output ?? ""));
        }
      },
      skillSearch: (query) => {
        queries.push(query);
        return { ok: true, text: "[skill] demo\nBody of demo." };
      },
    });
    await agent.run();
    const offered = provider.toolsSeen[0] as Array<{ function?: { name?: string } }>;
    assert.ok(offered.some((tool) => tool.function?.name === "skill_search"));
    assert.deepEqual(queries, [{ name: "demo" }]);
    assert.match(outputs[0] ?? "", /Body of demo/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("skill_search goes through the gate and is offered only when the session has a usable skill", async () => {
  const home = tmp("nexon-skill-offer-home-");
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: new ScriptProvider([{ content: "ok", toolCalls: [], usage }]),
  });
  const toolNames = (): string[] => ((controller.agent as unknown as { tools: () => Array<{ function?: { name?: string } }> }).tools())
    .map((tool) => tool.function?.name ?? "");
  try {
    assert.equal(toolNames().includes("skill_search"), true, "built-in skills make skill_search offered from the start");
    writeSkill(path.join(home, "skills"), "later", "added later", "Body.");
    controller.refreshExtensions();
    assert.equal(toolNames().includes("skill_search"), true, "a skill appearing later keeps the tool offered");
    assert.equal(controller.skillList().some((skill) => skill.name === "later"), true, "the new skill joins the session");
    const first = controller.agent.transcript.get()[0];
    assert.match(
      typeof first?.content === "string" ? first.content : "",
      /later/,
      "the new skill is appended to the system prompt through the pending-block path",
    );
  } finally {
    controller.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    fs.rmSync(home, { recursive: true, force: true });
  }

  // A session gate can refuse the tool like any other read.
  const gateHome = tmp("nexon-skill-gate-home-");
  const gateCwd = tmp("nexon-skill-gate-cwd-");
  try {
    trustFolder(gateCwd, gateHome);
    const outputs: string[] = [];
    const provider = new ScriptProvider([
      { content: null, toolCalls: [{ id: "s1", name: "skill_search", arguments: { name: "demo" } }], usage },
      { content: "done", toolCalls: [], usage },
    ]);
    const agent = new Agent({
      sessionDir: path.join(gateCwd, "s"),
      task: "search under a denied gate",
      provider,
      home: gateHome,
      configOverride: { workdir: gateCwd, stallThreshold: 0 },
      skillSearch: () => ({ ok: true, text: "should not be reached" }),
      onEvent: (kind, data) => {
        if (kind === "tool_end" && (data as { name?: string }).name === "skill_search") {
          outputs.push(String((data as { output?: unknown }).output ?? ""));
        }
      },
    });
    agent.setGate(async (_command, tool) => (tool?.name === "skill_search" ? { deny: "blocked by policy" } : "allow"));
    await agent.run();
    assert.match(outputs[0] ?? "", /not run: blocked by policy/);
  } finally {
    fs.rmSync(gateHome, { recursive: true, force: true });
    fs.rmSync(gateCwd, { recursive: true, force: true });
  }
});

test("controller: a project skill never switches on user MCP servers by itself", async () => {
  const home = tmp("nexon-skill-project-home-");
  const work = tmp("nexon-skill-project-work-");
  writeSkill(path.join(work, ".nexon", "skills"), "project-needs", "project skill with MCP needs", "Do it.", "requires_mcp: docs\n");
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  const calls: string[][] = [];
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: new ScriptProvider([{ content: "ok", toolCalls: [], usage }]),
    enableMcpServers: (names) => {
      calls.push(names);
      return { enabled: names, missing: [] };
    },
  });
  try {
    const inner = controller as unknown as { searchSkills: (input: { name?: string }) => Promise<{ ok: boolean; text: string }>; expand: (text: string) => string };
    const found = await inner.searchSkills({ name: "project-needs" });
    assert.match(found.text, /Settings > MCP/);
    assert.deepEqual(calls, [], "project content cannot enable user-level MCP servers");
    const expanded = inner.expand("$project-needs");
    assert.match(expanded, /needs MCP servers that are not enabled: docs/);
    assert.deepEqual(calls, [], "expanding a project skill does not enable servers either");
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("W16: skill_search names the loaded skill's file path because catalogue lines no longer carry it", async () => {
  const home = tmp("nexon-skill-path-home-");
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  writeSkill(path.join(home, "skills"), "path-check", "description", "Body.");
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: new ScriptProvider([{ content: "ok", toolCalls: [], usage }]),
  });
  try {
    const inner = controller as unknown as { searchSkills: (input: { name?: string }) => Promise<{ ok: boolean; text: string }> };
    const found = await inner.searchSkills({ name: "path-check" });
    assert.ok(found.text.includes(`Path: ${path.join(home, "skills", "path-check", "SKILL.md")}`),
      "the loaded skill names its file so auxiliary files stay reachable");
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("controller: skill_search returns body, enables configured-but-off MCP servers, and reports missing ones", async () => {
  const home = tmp("nexon-skill-mcp-home-");
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  writeSkill(path.join(home, "skills"), "needs-mcp", "uses an MCP server", "Follow these steps.", "requires_mcp: docs\n");
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  const enabledCalls: string[][] = [];
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: new ScriptProvider([{ content: "ok", toolCalls: [], usage }]),
    enableMcpServers: (names) => {
      enabledCalls.push(names);
      return { enabled: ["docs"], missing: [] };
    },
  });
  try {
    const inner = controller as unknown as { searchSkills: (input: { query?: string; name?: string }) => Promise<{ ok: boolean; text: string }> };
    const found = await inner.searchSkills({ name: "needs-mcp" });
    assert.equal(found.ok, true);
    assert.match(found.text, /Follow these steps\./);
    assert.match(found.text, /Enabled the MCP servers this skill needs: docs/);
    assert.deepEqual(enabledCalls, [["docs"]]);

    const missing = await inner.searchSkills({ query: "does-not-exist" });
    assert.match(missing.text, /no skill matches/);
    assert.match(missing.text, /needs-mcp/);

    const expanded = (controller as unknown as { expand: (text: string) => string }).expand("$needs-mcp do it");
    assert.match(expanded, /needs-mcp/);
    assert.match(expanded, /needs MCP servers that are not enabled: docs/);
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("controller: a skill whose MCP dependency is not configured names it in the search answer", async () => {
  const home = tmp("nexon-skill-mcp2-home-");
  const work = path.join(home, "work");
  fs.mkdirSync(work, { recursive: true });
  writeSkill(path.join(home, "skills"), "wants-gone", "needs an unconfigured server", "Do the thing.", "mcp: ghost\n");
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: new ScriptProvider([{ content: "ok", toolCalls: [], usage }]),
    enableMcpServers: (names) => ({ enabled: [], missing: names }),
  });
  try {
    const inner = controller as unknown as { searchSkills: (input: { query?: string; name?: string }) => Promise<{ ok: boolean; text: string }> };
    const found = await inner.searchSkills({ name: "wants-gone" });
    assert.match(found.text, /Needs MCP servers that are not configured or could not be enabled: ghost/);
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
