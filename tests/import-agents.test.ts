import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { discoverAgentImports, importAgentItems } from "../src/import-agents.js";
import { listInstructions } from "../src/instructions.js";
import { readUserMcpConfig, updateUserMcpConfig } from "../src/mcp.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function sandbox(): { root: string; home: string; userHome: string; foreign: string } {
  const root = tmp("nexon-import-");
  const home = path.join(root, "nexon-home");
  const userHome = path.join(root, "user-home");
  const foreign = path.join(userHome, ".foreign-agent");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(foreign, { recursive: true });
  return { root, home, userHome, foreign };
}

test("import agents: discovery lists MCP servers, skills and instructions without leaking secret values", () => {
  const { root, home, userHome, foreign } = sandbox();
  try {
    writeFile(path.join(foreign, "mcp.json"), JSON.stringify({
      mcpServers: {
        docs: { command: "node", args: ["server.js", "--token", "sk-arg-secret"], env: { API_KEY: "sk-super-secret" } },
        remote: { url: "https://user:pass@example.test/secret-path-token?api_key=also-secret" },
        broken: { args: ["nope"] },
      },
    }));
    writeFile(path.join(foreign, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Does demo things\n---\nBody.\n");
    writeFile(path.join(foreign, "skills", "demo", "notes.txt"), "extra");
    writeFile(path.join(foreign, "AGENTS.md"), "Always write tests.\n");

    const sources = discoverAgentImports({ userHome });
    const found = sources.find((source) => source.id === ".foreign-agent");
    assert.ok(found, "the foreign folder is listed");
    const ids = found.items.map((item) => item.id);
    assert.ok(ids.includes("mcp:docs"));
    assert.ok(ids.includes("mcp:remote"));
    assert.ok(ids.includes("skill:demo"));
    assert.ok(ids.includes("instructions:AGENTS.md"));
    for (const item of found.items) {
      assert.ok(!item.detail.includes("sk-super-secret"), "env secrets are not shown");
      assert.ok(!item.detail.includes("also-secret"), "URL secrets are not shown");
      assert.ok(!item.detail.includes("pass"), "URL credentials are not shown");
      assert.ok(!item.detail.includes("sk-arg-secret"), "argument values are not shown");
      assert.ok(!item.detail.includes("secret-path-token"), "URL path segments are not shown");
    }
    const remote = found.items.find((item) => item.id === "mcp:remote");
    assert.match(remote?.detail ?? "", /example\.test/);
    const demo = found.items.find((item) => item.id === "skill:demo");
    assert.match(demo?.detail ?? "", /Does demo things/);
    // Nexon's own home is never offered as a foreign source.
    assert.ok(!sources.some((source) => source.id === ".nexon"));
    assert.ok(discoverAgentImports({ userHome: home }).length === 0, "an empty home lists nothing");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("import agents: selected items are validated, written once, and existing data is kept", () => {
  const { root, home, userHome, foreign } = sandbox();
  try {
    writeFile(path.join(foreign, "mcp.json"), JSON.stringify({
      mcpServers: {
        docs: { command: "node", args: ["server.js"], env: { TOKEN: "keep-me" }, enabled: false },
        taken: { command: "other" },
        broken: { args: ["nope"] },
      },
    }));
    writeFile(path.join(foreign, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Does demo things\n---\nBody.\n");
    writeFile(path.join(foreign, "skills", "demo", "lib", "helper.txt"), "helper");
    writeFile(path.join(foreign, "skills", "existing", "SKILL.md"), "---\nname: existing\ndescription: other\n---\nOther.\n");
    writeFile(path.join(foreign, "AGENTS.md"), "Always write tests.\n");
    // Existing Nexon data that must survive.
    updateUserMcpConfig(home, (servers) => { servers.taken = { type: "stdio", command: "mine", enabled: true }; });
    writeFile(path.join(home, "skills", "existing", "SKILL.md"), "---\nname: existing\ndescription: mine\n---\nMine.\n");
    writeFile(path.join(home, "AGENTS.md"), "My own rules.\n");

    const outcome = importAgentItems({
      home,
      userHome,
      selections: [{
        source: ".foreign-agent",
        items: ["mcp:docs", "mcp:taken", "mcp:broken", "skill:demo", "skill:existing", "instructions:AGENTS.md", "mcp:missing"],
      }],
    });
    const imported = outcome.imported.map((row) => `${row.kind}:${row.name}`);
    assert.deepEqual(imported.sort(), ["instructions:AGENTS.md", "mcp:docs", "skill:demo"].sort());
    const skipped = new Map(outcome.skipped.map((row) => [`${row.kind}:${row.name}`, row.reason]));
    assert.match(skipped.get("mcp:taken") ?? "", /already configured/);
    assert.match(skipped.get("mcp:broken") ?? "", /command/);
    assert.match(skipped.get("mcp:missing") ?? "", /no longer available/);
    assert.match(skipped.get("skill:existing") ?? "", /already installed/);

    const servers = readUserMcpConfig(home).mcpServers as Record<string, unknown>;
    assert.deepEqual(servers.taken, { type: "stdio", command: "mine", enabled: true });
    const docs = servers.docs as Record<string, unknown>;
    assert.equal(docs.command, "node");
    assert.deepEqual(docs.env, { TOKEN: "keep-me" });
    assert.equal(docs.enabled, false);
    assert.equal(servers.broken, undefined, "an invalid server is not written");

    assert.match(fs.readFileSync(path.join(home, "skills", "demo", "SKILL.md"), "utf8"), /Body\./);
    assert.equal(fs.readFileSync(path.join(home, "skills", "demo", "lib", "helper.txt"), "utf8"), "helper");
    assert.match(fs.readFileSync(path.join(home, "skills", "existing", "SKILL.md"), "utf8"), /description: mine/);
    const instructions = fs.readFileSync(path.join(home, "AGENTS.md"), "utf8");
    assert.match(instructions, /^My own rules\./);
    assert.match(instructions, /Always write tests\./);
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const listed = listInstructions(work, { trustedRoot: work, home }).map((file) => path.resolve(file.path));
    assert.ok(listed.includes(path.resolve(path.join(home, "AGENTS.md"))), "the imported instructions are what a session loads");

    const again = importAgentItems({ home, userHome, selections: [{ source: ".foreign-agent", items: ["mcp:docs", "instructions:AGENTS.md"] }] });
    assert.equal(again.imported.length, 0, "a second import changes nothing");
    assert.equal(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8"), instructions);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("import agents: a skill folder containing a link is refused and leaves nothing behind", () => {
  const { root, home, userHome, foreign } = sandbox();
  try {
    writeFile(path.join(foreign, "skills", "linked", "SKILL.md"), "---\nname: linked\ndescription: x\n---\nBody.\n");
    const outside = tmp("nexon-import-outside-");
    try {
      fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
      try {
        fs.symlinkSync(outside, path.join(foreign, "skills", "linked", "link"), "junction");
      } catch {
        // A platform that refuses links cannot set up this case; the remaining assertions still hold.
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
        return;
      }
      const outcome = importAgentItems({ home, userHome, selections: [{ source: ".foreign-agent", items: ["skill:linked"] }] });
      assert.equal(outcome.imported.length, 0);
      assert.match(outcome.skipped[0]?.reason ?? "", /link/);
      assert.equal(fs.existsSync(path.join(home, "skills", "linked")), false);
      assert.deepEqual(fs.readdirSync(path.join(home, "skills")).filter((name) => name.startsWith(".import-")), []);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("import agents API: GET lists sources and POST applies the selection", async () => {
  const { root, home, userHome, foreign } = sandbox();
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  writeFile(path.join(foreign, "skills", "api-skill", "SKILL.md"), "---\nname: api-skill\ndescription: from api\n---\nBody.\n");
  writeFile(path.join(foreign, "mcp.json"), JSON.stringify({ mcpServers: { fromapi: { command: "node", args: ["x.js"], enabled: false } } }));
  const running = await startServer({ store: new SessionStore(home), mcp: false, cwd: work, userHome });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const listed = await fetch(`${url.origin}/api/import/agents`, { headers });
    assert.equal(listed.status, 200);
    const data = await listed.json() as { sources: Array<{ id: string; items: Array<{ id: string }> }> };
    const source = data.sources.find((row) => row.id === ".foreign-agent");
    assert.ok(source);
    assert.ok(source.items.some((item) => item.id === "mcp:fromapi"));
    assert.ok(source.items.some((item) => item.id === "skill:api-skill"));

    const bad = await fetch(`${url.origin}/api/import/agents/apply`, {
      method: "POST", headers, body: JSON.stringify({ selections: "not-an-array" }),
    });
    assert.equal(bad.status, 400);
    const applied = await fetch(`${url.origin}/api/import/agents/apply`, {
      method: "POST", headers,
      body: JSON.stringify({ selections: [{ source: ".foreign-agent", items: ["mcp:fromapi", "skill:api-skill"] }] }),
    });
    assert.equal(applied.status, 200);
    const result = await applied.json() as { imported: Array<{ kind: string; name: string }> };
    assert.equal(result.imported.length, 2);
    assert.equal(fs.existsSync(path.join(home, "skills", "api-skill", "SKILL.md")), true);
    assert.ok(Object.hasOwn(readUserMcpConfig(home).mcpServers as Record<string, unknown>, "fromapi"));
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
