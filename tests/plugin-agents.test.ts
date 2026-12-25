import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionController } from "../src/controller.js";
import { agentFileSlots, listSubagents, resolveSubagent, takenSubagentNames } from "../src/subagents.js";
import { listPlugins, PluginError, readPluginManifest } from "../src/plugins.js";
import type { Provider } from "../src/provider.js";
import { SessionStore } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

/**
 * A plugin's `agents` folders hold sub-agent files. What they bring is offered like an installed
 * sub-agent: named on the delegation command line, described in the shell tool, bounded the same
 * way, and never over a name that is already taken.
 */

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A leftover temp folder must not fail the run.
    }
  }
});

function sandbox(): { home: string; cwd: string; plugins: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-plugin-agents-"));
  tempDirs.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { home, cwd, plugins: path.join(home, "plugins") };
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

/** A sub-agent file: front matter with a name and a description, then the instructions. */
function agentFile(
  name: string,
  opts: { description?: string; tools?: string; extra?: string; body?: string } = {},
): string {
  const tools = opts.tools === undefined ? "" : `tools: ${opts.tools}\n`;
  return `---\nname: ${name}\ndescription: ${opts.description ?? `${name} sub-agent.`}\n${tools}${opts.extra ?? ""}---\n${opts.body ?? "Do the thing and report back."}\n`;
}

/** A user plugin with one agents folder, switched on or off. */
function plugin(
  base: string,
  name: string,
  files: Record<string, string>,
  opts: { enabled?: boolean; manifest?: Record<string, unknown> } = {},
): string {
  const dir = path.join(base, name);
  write(path.join(dir, "plugin.json"), `${JSON.stringify({ name, version: "1.0.0", agents: ["agents"], ...opts.manifest }, null, 2)}\n`);
  for (const [file, text] of Object.entries(files)) write(path.join(dir, file), text);
  const stateFile = path.join(path.dirname(base), "plugins.json");
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown> : {};
  state[name] = { enabled: opts.enabled !== false, source: "" };
  write(stateFile, `${JSON.stringify(state)}\n`);
  return dir;
}

function slotsOf(home: string, cwd: string): ReturnType<typeof agentFileSlots> {
  return agentFileSlots(listPlugins({ home, cwd, trusted: true }), takenSubagentNames(home));
}

test("the manifest accepts agents folders under the same path rule as the other folders", () => {
  const { home, cwd, plugins } = sandbox();
  const dir = plugin(plugins, "demo", { "agents/a.md": agentFile("abc") });

  assert.deepEqual(readPluginManifest(dir).agents, ["agents"]);
  assert.deepEqual(slotsOf(home, cwd).map((slot) => slot.profile?.name), ["abc"]);

  write(path.join(dir, "plugin.json"), JSON.stringify({ name: "demo", version: "1.0.0", agents: ["../elsewhere"] }));
  assert.throws(
    () => readPluginManifest(dir),
    (err: unknown) => err instanceof PluginError && err.status === 400 && err.message.includes("agents[0]"),
  );
  write(path.join(dir, "plugin.json"), JSON.stringify({ name: "demo", version: "1.0.0", agents: "agents" }));
  assert.throws(
    () => readPluginManifest(dir),
    (err: unknown) => err instanceof PluginError && /agents/.test(err.message),
  );
});

test("an enabled plugin's agent is offered and can be named; a disabled plugin's is not", () => {
  const { home, cwd, plugins } = sandbox();
  const dir = plugin(
    plugins,
    "demo",
    { "agents/reviewer.md": agentFile("reviewer", { extra: "model: sonnet\n" }) },
    { enabled: false },
  );

  assert.equal(listSubagents(home).some((row) => row.name === "reviewer"), false);
  assert.equal(resolveSubagent(home, "reviewer"), null);

  const stateFile = path.join(home, "plugins.json");
  write(stateFile, JSON.stringify({ demo: { enabled: true, source: "" } }));
  const offered = listSubagents(home).find((row) => row.name === "reviewer");
  assert.ok(offered, "the agent is in the list once the plugin is on");
  assert.equal(offered.plugin, "demo");
  assert.equal(offered.builtIn, false);
  assert.equal(offered.model, undefined, "a model named by another host's alias is not read");
  assert.equal(offered.tools, null, "no tools line means every tool");
  // The instructions are the file's body as it stands, the last line break included.
  assert.equal(offered.instructions, "Do the thing and report back.\n");
  assert.equal(resolveSubagent(home, "reviewer")?.plugin, "demo");
  assert.equal(resolveSubagent(home, "no-such-agent"), null);
  assert.equal(dir !== "", true);
});

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

/** Answers every call and keeps the agent tool's text, where the sub-agents are named. */
class RecordingProvider implements Provider {
  descriptions: string[] = [];
  async chat(_messages: ChatMessage[], tools: unknown[], _cfg: Config): Promise<ModelReply> {
    const agent = tools.find((tool) => (tool as { function?: { name?: string } }).function?.name === "agent") as
      | { function: { description: string } }
      | undefined;
    this.descriptions.push(agent?.function.description ?? "");
    return { content: "ok", toolCalls: [], usage };
  }
}

test("a session that is already open offers a plugin's agents once the plugin is switched on", async () => {
  const { home, cwd, plugins } = sandbox();
  plugin(plugins, "demo", { "agents/explorer.md": agentFile("explorer") }, { enabled: false });
  const store = new SessionStore(home);
  const record = store.create(cwd);
  const provider = new RecordingProvider();
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  const idle = () => new Promise<void>((resolve) => {
    const off = controller.subscribe((ev) => { if (ev.type === "idle") { off(); resolve(); } });
  });
  try {
    assert.equal(controller.send("first").result, "sent");
    await idle();
    assert.ok(provider.descriptions.length > 0);
    assert.ok(provider.descriptions.every((text) => !text.includes("explorer")), "off: not named");

    write(path.join(home, "plugins.json"), JSON.stringify({ demo: { enabled: true, source: "" } }));
    controller.refreshExtensions();
    const before = provider.descriptions.length;
    assert.equal(controller.send("second").result, "sent");
    await idle();
    const after = provider.descriptions.slice(before);
    assert.ok(after.length > 0);
    assert.ok(after.every((text) => text.includes("explorer sub-agent.")), "on: named in the shell tool");
  } finally {
    controller.close();
  }
});

test("a name that is already taken is not taken again: built-in, installed, then the first plugin", () => {
  const { home, cwd, plugins } = sandbox();
  write(path.join(home, "settings.json"), JSON.stringify({
    subagents: [{ name: "mine", description: "Installed by the person.", instructions: "Do it." }],
  }));
  plugin(plugins, "bbb", {
    "agents/code-reviewer.md": agentFile("code-reviewer", { description: "The later plugin's reviewer." }),
    "agents/mine.md": agentFile("mine"),
    "agents/explore.md": agentFile("explore"),
  });
  plugin(plugins, "aaa", {
    "agents/code-reviewer.md": agentFile("code-reviewer", { description: "The earlier plugin's reviewer." }),
  });

  const names = listSubagents(home).map((row) => row.name);
  assert.deepEqual(names, ["general-purpose", "explore", "mine", "code-reviewer"]);
  assert.equal(resolveSubagent(home, "code-reviewer")?.plugin, "aaa", "between two plugins the first by name wins");
  assert.equal(resolveSubagent(home, "mine")?.plugin, undefined, "the person's own sub-agent keeps its name");
  assert.equal(resolveSubagent(home, "explore")?.builtIn, true, "the built-in keeps its name");

  const refused = Object.fromEntries(slotsOf(home, cwd).flatMap((slot) => (slot.problem ? [[`${slot.plugin}/${slot.file}`, slot.problem]] : [])));
  assert.match(refused["bbb/agents/code-reviewer.md"], /already named "code-reviewer"/);
  assert.match(refused["bbb/agents/mine.md"], /already named "mine"/);
  assert.match(refused["bbb/agents/explore.md"], /built-in/);
});

test("tool names are mapped to this host's names and the ones it does not have are left out", () => {
  const { home, plugins } = sandbox();
  const dir = plugin(plugins, "demo", {
    "agents/reader.md": agentFile("reader", { tools: "Glob, Grep, LS, Read, NotebookRead, WebFetch, WebSearch" }),
    "agents/editor.md": agentFile("editor", { tools: "[\"Edit\", \"write\", \"Bash\"]" }),
    "agents/delegator.md": agentFile("delegator", { tools: "Task" }),
    "agents/empty.md": agentFile("empty", { tools: "\"\"" }),
  });

  const byName = Object.fromEntries(listSubagents(home).filter((row) => row.plugin === "demo").map((row) => [row.name, row.tools]));
  assert.deepEqual(byName.reader, ["find", "grep", "read", "fetch", "websearch"]);
  assert.deepEqual(byName.editor, ["edit", "write", "bash"]);

  const refused = Object.fromEntries(slotsOf(home, path.join(home, "nowhere")).map((slot) => [path.basename(slot.file, ".md"), slot.problem]));
  assert.match(String(refused.delegator), /only tools this host does not have/);
  assert.match(String(refused.empty), /must be a list of tool names/);
  assert.equal(listSubagents(home).some((row) => row.name === "delegator" || row.name === "empty"), false);
  assert.equal(fs.existsSync(path.join(dir, "agents", "reader.md")), true);
});

test("a file that cannot be used is skipped with its reason and does not hide the others", () => {
  const { home, plugins } = sandbox();
  plugin(plugins, "demo", {
    "agents/good.md": agentFile("good"),
    // A description with an unquoted ": " is not valid YAML; a strict reader refuses the block.
    "agents/broken.md": "---\nname: broken\ndescription: Use it when: something happens\n---\nBody.\n",
    "agents/x.md": "---\ndescription: No name field and a one-letter file name.\n---\nBody.\n",
    "agents/wordy.md": agentFile("wordy", { description: "x".repeat(4001) }),
    "agents/long.md": agentFile("long", { body: "y".repeat(8001) }),
    "agents/notes.txt": "not an agent file",
    "agents/no-front.md": "Just a body.\n",
  });

  const problems = Object.fromEntries(slotsOf(home, path.join(home, "nowhere")).map((slot) => [path.basename(slot.file), slot.problem]));
  assert.equal(problems["good.md"], null);
  assert.match(String(problems["broken.md"]), /invalid YAML frontmatter/);
  assert.match(String(problems["x.md"]), /must be 3 to 50 letters/);
  assert.match(String(problems["wordy.md"]), /longer than 4000/);
  assert.match(String(problems["long.md"]), /longer than 8000/);
  assert.match(String(problems["no-front.md"]), /missing YAML frontmatter/);
  assert.equal("notes.txt" in problems, false, "a file that is not .md is not an agent at all");
  assert.deepEqual(listSubagents(home).filter((row) => row.plugin === "demo").map((row) => row.name), ["good"]);
});

test("a plugin offers every agent it brings, and only when it asked for that surface", () => {
  const { home, plugins } = sandbox();
  const many: Record<string, string> = {};
  for (let index = 1; index <= 18; index += 1) many[`agents/a${String(index).padStart(2, "0")}.md`] = agentFile(`a${String(index).padStart(2, "0")}`);
  plugin(plugins, "many", many);
  plugin(plugins, "quiet", { "agents/hidden.md": agentFile("hidden") }, { manifest: { capabilities: ["skills"] } });

  // No count ceiling: the agent tool's text budget bounds what many descriptions cost.
  const offered = listSubagents(home).filter((row) => row.plugin === "many");
  assert.equal(offered.length, 18);
  const over = slotsOf(home, path.join(home, "nowhere")).filter((slot) => slot.plugin === "many" && slot.problem !== null);
  assert.equal(over.length, 0);
  assert.equal(listSubagents(home).some((row) => row.name === "hidden"), false, "an undeclared agents folder is not offered");
});

test("a project folder's plugin never offers sub-agents to a session", () => {
  const { home, cwd } = sandbox();
  plugin(path.join(cwd, ".nexon", "plugins"), "folder", { "agents/from-folder.md": agentFile("from-folder") });

  // The control: the same plugin, listed for a folder that is trusted, does bring its agent. So
  // the assertion below is about what a session asks for, not about the file being unreadable.
  const trusted = listPlugins({ home, cwd, trusted: true });
  assert.equal(agentFileSlots(trusted, takenSubagentNames(home)).some((slot) => slot.profile?.name === "from-folder"), true);

  // A session lists the plugins of the folder it runs in, without vouching for that folder.
  const before = process.cwd();
  try {
    process.chdir(cwd);
    assert.equal(listSubagents(home).some((row) => row.name === "from-folder"), false);
  } finally {
    process.chdir(before);
  }
  assert.equal(resolveSubagent(home, "from-folder"), null);
});

test("a plugin with more unusable agent files than are read gets one line for the rest", () => {
  const { home, plugins } = sandbox();
  const many: Record<string, string> = {};
  for (let index = 1; index <= 200; index += 1) many[`agents/x${String(index).padStart(3, "0")}.md`] = "No front matter here.\n";
  plugin(plugins, "flood", many);

  const slots = slotsOf(home, path.join(home, "nowhere")).filter((slot) => slot.plugin === "flood");
  // Sixty-four files are read and reported each, then one line says the rest were not read.
  assert.equal(slots.length, 65);
  assert.match(String(slots[64].problem), /more than 64 agent files/);
  assert.equal(slots.slice(0, 64).every((slot) => /missing YAML frontmatter/.test(String(slot.problem))), true);
  assert.equal(listSubagents(home).some((row) => row.plugin === "flood"), false);
});
