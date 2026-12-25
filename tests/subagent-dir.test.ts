import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AGENT_TOOL, SUBAGENT_LIST_MAX_CHARS } from "../src/prompt.js";
import { loadSettings, saveSettings } from "../src/session.js";
import {
  BUILTIN_SUBAGENTS, listSubagents, resolveSubagent, subagentDirProblems, subagentSourceOf,
  syncUserSubagents, takenSubagentNames, userSubagents, validateSubagents,
} from "../src/subagents.js";

/**
 * The user's own sub-agents live in `<home>/agents/*.md`: the settings page writes those files,
 * a hand-written file is the same thing, and an old `settings.json` list migrates into the folder.
 */

function home(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-subagent-dir-"));
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function agentFile(name: string | null, extra: string, body = "Do the thing and report back."): string {
  const named = name === null ? "" : `name: ${name}\n`;
  return `---\n${named}${extra}---\n${body}\n`;
}

test("a directory file is a sub-agent: frontmatter name, or the file name when it has none", () => {
  const dir = home();
  try {
    write(path.join(dir, "agents", "alpha.md"), agentFile("alpha-one", "description: Alpha work.\ntools: Glob, Read\n"));
    write(path.join(dir, "agents", "beta.md"), agentFile(null, "description: Beta work.\n"));

    const names = listSubagents(dir).map((row) => row.name);
    assert.deepEqual(names, ["general-purpose", "explore", "alpha-one", "beta"]);
    const alpha = resolveSubagent(dir, "alpha-one");
    assert.equal(alpha?.dir, true);
    assert.equal(alpha?.file, "alpha.md");
    assert.deepEqual(alpha?.tools, ["find", "read"], "foreign tool names are mapped to this host's");
    assert.equal(alpha?.instructions, "Do the thing and report back.\n");
    assert.equal(resolveSubagent(dir, "beta")?.description, "Beta work.");
    assert.ok(takenSubagentNames(dir).has("alpha-one"), "a directory name is taken for plugins");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a directory file may name where it sends and this host's own and MCP tool names", () => {
  const dir = home();
  try {
    write(path.join(dir, "agents", "routed.md"), agentFile("routed", [
      "description: Routed work.\n",
      "model: cheap-model\n",
      "provider: some-profile\n",
      "effort: low\n",
      "inherit_instructions: false\n",
      "tools: [find, \"mcp__demo__ping\", fetch]\n",
    ].join("")));
    const routed = resolveSubagent(dir, "routed");
    assert.equal(routed?.model, "cheap-model");
    assert.equal(routed?.provider, "some-profile");
    assert.equal(routed?.effort, "low");
    assert.equal(routed?.inheritInstructions, false);
    assert.deepEqual(routed?.tools, ["find", "mcp__demo__ping", "fetch"], "native and MCP names survive");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no agents folder is an empty source, not an error", () => {
  const dir = home();
  try {
    assert.deepEqual(listSubagents(dir).map((row) => row.name), ["general-purpose", "explore"]);
    assert.deepEqual(subagentDirProblems(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an unusable directory file is skipped with its reason and does not hide the others", () => {
  const dir = home();
  try {
    write(path.join(dir, "agents", "good.md"), agentFile("good-one", "description: Good work.\n"));
    write(path.join(dir, "agents", "nodesc.md"), agentFile("nodesc", ""));
    write(path.join(dir, "agents", "badname.md"), agentFile("x", "description: Short name.\n"));
    write(path.join(dir, "agents", "builtin.md"), agentFile("explore", "description: A built-in name.\n"));
    write(path.join(dir, "agents", "wordy.md"), agentFile("wordy", `description: ${"x".repeat(4001)}\n`));
    write(path.join(dir, "agents", "long.md"), agentFile("long-one", "description: Long body.\n", "y".repeat(8001)));
    write(path.join(dir, "agents", "alien.md"), agentFile("alien", "description: Only foreign tools.\ntools: NotebookRead\n"));
    write(path.join(dir, "agents", "notes.txt"), "not an agent file");

    assert.deepEqual(
      listSubagents(dir).filter((row) => row.dir).map((row) => row.name),
      ["good-one"],
      "only the good file is offered",
    );
    const problems = Object.fromEntries(subagentDirProblems(dir).map((row) => [row.file, row.problem]));
    assert.match(String(problems["nodesc.md"]), /description/);
    assert.match(String(problems["badname.md"]), /3 to 50/);
    assert.match(String(problems["builtin.md"]), /built-in/);
    assert.match(String(problems["wordy.md"]), /4000/);
    assert.match(String(problems["long.md"]), /8000/);
    assert.match(String(problems["alien.md"]), /tools this host does not have/);
    assert.equal("notes.txt" in problems, false, "a non-.md file is not an agent at all");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("between the built-ins, the directory and a plugin, the earlier source keeps the name", () => {
  const dir = home();
  try {
    write(path.join(dir, "agents", "shared.md"), agentFile("shared", "description: The directory one.\n"));
    write(path.join(dir, "agents", "mine.md"), agentFile("mine", "description: Directory mine.\n"));
    const pluginDir = path.join(dir, "plugins", "demo");
    write(path.join(pluginDir, "plugin.json"), JSON.stringify({ name: "demo", version: "1.0.0", agents: ["agents"] }));
    write(path.join(pluginDir, "agents", "shared.md"), agentFile("shared", "description: The plugin one.\n"));
    write(path.join(pluginDir, "agents", "explore.md"), agentFile("explore", "description: Plugin explore.\n"));
    write(path.join(dir, "plugins.json"), JSON.stringify({ demo: { enabled: true, source: "" } }));

    assert.equal(resolveSubagent(dir, "shared")?.description, "The directory one.");
    assert.equal(resolveSubagent(dir, "shared")?.plugin, undefined);
    assert.equal(resolveSubagent(dir, "explore")?.builtIn, true);
    assert.deepEqual(
      listSubagents(dir).map((row) => row.name),
      ["general-purpose", "explore", "mine", "shared"],
      "the plugin's shared file is not offered twice; directory files come in file-name order",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an old settings list migrates into files once, clears the key, and an existing file wins", () => {
  const dir = home();
  try {
    saveSettings({
      subagents: [
        { name: "legacy-one", description: "From settings.", model: "m1", tools: ["read"], instructions: "Legacy instructions." },
        { name: "clash", description: "The settings one.", instructions: "Settings body." },
      ],
    }, dir);
    write(path.join(dir, "agents", "clash.md"), agentFile("clash", "description: The hand-written one.\n", "Hand body."));

    const names = listSubagents(dir).map((row) => row.name);
    assert.ok(names.includes("legacy-one") && names.includes("clash"), "both survive the migration");
    assert.equal(fs.existsSync(path.join(dir, "agents", "legacy-one.md")), true, "the legacy entry became a file");
    assert.ok(!("subagents" in (loadSettings(dir) as Record<string, unknown>)), "the settings key is cleared");
    assert.equal(resolveSubagent(dir, "clash")?.description, "The hand-written one.", "the existing file is not overwritten");
    assert.equal(resolveSubagent(dir, "legacy-one")?.model, "m1");
    assert.deepEqual(resolveSubagent(dir, "legacy-one")?.tools, ["read"]);

    const before = fs.readFileSync(path.join(dir, "agents", "legacy-one.md"), "utf8");
    listSubagents(dir);
    assert.equal(fs.readFileSync(path.join(dir, "agents", "legacy-one.md"), "utf8"), before, "a second read changes nothing");
    assert.deepEqual(userSubagents(dir).map((row) => row.name).sort(), ["clash", "legacy-one"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("syncing the settings list writes, renames and deletes files, and leaves a broken file alone", () => {
  const dir = home();
  try {
    write(path.join(dir, "agents", "broken.md"), agentFile("broken", ""));
    syncUserSubagents(dir, [{
      name: "page-agent",
      description: "Written by the page.",
      model: "m2",
      provider: "profile-one",
      effort: "high",
      tools: ["read", "mcp__demo__ping"],
      instructions: "Page instructions.\nSecond line.",
      inherit_instructions: false,
    }]);
    const file = path.join(dir, "agents", "page-agent.md");
    assert.equal(fs.existsSync(file), true, "saving the list wrote the file");
    const saved = resolveSubagent(dir, "page-agent");
    assert.equal(saved?.description, "Written by the page.");
    assert.equal(saved?.model, "m2");
    assert.equal(saved?.provider, "profile-one");
    assert.equal(saved?.effort, "high");
    assert.deepEqual(saved?.tools, ["read", "mcp__demo__ping"], "tool names round-trip");
    assert.equal(saved?.instructions, "Page instructions.\nSecond line.", "instructions round-trip exactly, no trailing line added");
    assert.equal(saved?.inheritInstructions, false);

    // Rename: the old name leaves the list, a new one arrives.
    syncUserSubagents(dir, [{ name: "renamed-agent", description: "The new name." }]);
    assert.equal(fs.existsSync(file), false, "the old file is gone");
    assert.equal(fs.existsSync(path.join(dir, "agents", "renamed-agent.md")), true);
    assert.equal(resolveSubagent(dir, "page-agent"), null);

    // Clearing the list deletes the page's files but not the hand-written broken one.
    syncUserSubagents(dir, []);
    assert.equal(fs.existsSync(path.join(dir, "agents", "renamed-agent.md")), false);
    assert.equal(fs.existsSync(path.join(dir, "agents", "broken.md")), true, "a broken file is never deleted by a save");
    assert.match(String(subagentDirProblems(dir).find((row) => row.file === "broken.md")?.problem), /description/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a directory file may name this host's own tools beyond the page's short list", () => {
  const dir = home();
  try {
    // `code` and `schedule` are this host's own tool names the settings validator accepts; the
    // folder reader must keep them too, or a saved entry vanishes or loses its only tool.
    write(path.join(dir, "agents", "coder.md"), agentFile("coder", "description: Codes.\ntools: [code, schedule]\n"));
    assert.deepEqual(resolveSubagent(dir, "coder")?.tools, ["code", "schedule"]);
    syncUserSubagents(dir, [{ name: "only-code", description: "Only code.", tools: ["code"] }]);
    assert.deepEqual(resolveSubagent(dir, "only-code")?.tools, ["code"], "a synced single-tool entry round-trips");
    assert.equal(subagentDirProblems(dir).some((row) => row.file === "only-code.md"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("migration does not lose an entry whose file name is taken by a differently-named file", () => {
  const dir = home();
  try {
    write(path.join(dir, "agents", "foo.md"), agentFile("bar", "description: The other one.\n"));
    saveSettings({ subagents: [{ name: "foo", description: "The legacy one.", instructions: "Legacy body." }] }, dir);
    assert.equal(resolveSubagent(dir, "foo")?.description, "The legacy one.", "the legacy entry survives beside the other file");
    assert.equal(resolveSubagent(dir, "bar")?.description, "The other one.");
    assert.ok(!("subagents" in (loadSettings(dir) as Record<string, unknown>)), "the key still clears");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("syncing refuses to overwrite a broken file that carries the new entry's file name", () => {
  const dir = home();
  try {
    const brokenPath = path.join(dir, "agents", "broken.md");
    write(brokenPath, agentFile("broken", ""));
    assert.throws(
      () => syncUserSubagents(dir, [{ name: "broken", description: "Now valid." }]),
      /broken\.md/,
    );
    assert.equal(fs.readFileSync(brokenPath, "utf8"), agentFile("broken", ""), "the broken file is untouched");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("saving an unchanged entry does not rewrite its hand-written file", () => {
  const dir = home();
  try {
    const path1 = path.join(dir, "agents", "hand.md");
    const text = "---\n# a comment only a hand-written file has\nname: hand\ndescription: Hand written.\n---\nDo the thing and report back.\n";
    write(path1, text);
    syncUserSubagents(dir, [{ name: "hand", description: "Hand written.", instructions: "Do the thing and report back.\n" }]);
    assert.equal(fs.readFileSync(path1, "utf8"), text, "an unchanged file keeps its bytes");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("two entries whose names differ only by case cannot both be saved", () => {
  const dir = home();
  try {
    assert.throws(
      () => validateSubagents([
        { name: "Foo-Agent", description: "One." },
        { name: "foo-agent", description: "Two." },
      ], dir),
      /share/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the agent tool list stays within its budget: full text first, then names only", () => {
  const choices = [
    ...BUILTIN_SUBAGENTS,
    ...Array.from({ length: 30 }, (_, i) => ({ name: `agent-${i}`, description: "x".repeat(400), tools: null, instructions: "" })),
  ];
  const description = String((AGENT_TOOL(choices) as { function: { description: string } }).function.description);
  const segment = description.slice(description.indexOf(" Available agent types: ") + " Available agent types: ".length);
  assert.ok(segment.length <= SUBAGENT_LIST_MAX_CHARS + 1, `the list segment (${segment.length}) fits the budget`);
  assert.match(segment, /general-purpose — General-purpose sub-agent/, "the built-ins keep their full text");
  assert.match(segment, /agent-29/, "a late agent is still named, description dropped");
});

test("sources derive from the profile flags the server reports", () => {
  const dir = home();
  try {
    write(path.join(dir, "agents", "mine.md"), agentFile("mine", "description: Mine.\n"));
    const rows = listSubagents(dir);
    assert.equal(subagentSourceOf(rows.find((row) => row.name === "explore")!), "builtin");
    assert.equal(subagentSourceOf(rows.find((row) => row.name === "mine")!), "dir");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
