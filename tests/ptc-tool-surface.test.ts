import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { toolsSdkText } from "../src/code-sdk.js";
import { memoryContextText, onDemandToolNote, TOOL_SEARCH_TOOL } from "../src/prompt.js";
import type { Provider } from "../src/provider.js";
import { startServer } from "../src/server.js";
import { saveSettings, SessionStore, trustFolder } from "../src/session.js";
import { SETTINGS_SCHEMA, validateSettingValue } from "../src/settings-schema.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 } };
}

class ScriptProvider implements Provider {
  i = 0;
  toolsSeen: unknown[][] = [];
  messagesSeen: ChatMessage[][] = [];
  scripts: ModelReply[];
  constructor(scripts: ModelReply[]) {
    this.scripts = scripts;
  }
  async chat(messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
    this.messagesSeen.push(messages);
    this.toolsSeen.push(tools);
    return this.scripts[Math.min(this.i++, this.scripts.length - 1)];
  }
}

function toolNames(tools: unknown[]): string[] {
  return tools
    .map((entry) => (entry as { function?: { name?: unknown } })?.function?.name)
    .filter((name): name is string => typeof name === "string");
}

function systemText(messages: ChatMessage[]): string {
  const first = messages[0];
  return first && first.role === "system" && typeof first.content === "string" ? first.content : "";
}

test("tool_surface setting is a validated project-overridable enum that defaults to standard", () => {
  const field = SETTINGS_SCHEMA.tool_surface;
  assert.ok(field, "tool_surface is a known setting");
  assert.equal(field?.default, "standard");
  assert.equal(field?.project, true);
  assert.deepEqual(field?.values, ["standard", "code_only"]);
  assert.equal(validateSettingValue("tool_surface", "standard"), null);
  assert.equal(validateSettingValue("tool_surface", "code_only"), null);
  assert.match(String(validateSettingValue("tool_surface", "ptc_only")), /standard.*code_only/);
  assert.match(String(validateSettingValue("tool_surface", 5)), /string/);
});

test("tool_surface round-trips through the settings API and refuses other values", async () => {
  const home = tmp("nexon-surface-api-home-");
  const server = await startServer({ store: new SessionStore(home), mcp: false });
  const base = server.url.split("?")[0];
  const headers = { Authorization: `Bearer ${new URL(server.url).searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const read = await (await fetch(`${base}api/settings`, { headers })).json() as { values: { tool_surface: unknown } };
    assert.equal(read.values.tool_surface, "standard", "the default is reported as standard");
    const saved = await fetch(`${base}api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "tool_surface", value: "code_only" }),
    });
    assert.equal(saved.status, 200);
    const body = await saved.json() as { values: { tool_surface: unknown } };
    assert.equal(body.values.tool_surface, "code_only");
    const bad = await fetch(`${base}api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "tool_surface", value: "ptc_only" }),
    });
    assert.equal(bad.status, 400);
    const cleared = await fetch(`${base}api/settings`, {
      method: "POST", headers, body: JSON.stringify({ key: "tool_surface", value: null }),
    });
    assert.equal(cleared.status, 200);
    const after = await cleared.json() as { values: { tool_surface: unknown } };
    assert.equal(after.values.tool_surface, "standard", "clearing returns to the default");
  } finally {
    server.hub.close();
    server.http.close();
    server.http.closeAllConnections?.();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("code_only declares only code and interactive controls, refuses direct inner calls, and runs them inside code", async () => {
  const home = tmp("nexon-surface-home-");
  const cwd = tmp("nexon-surface-cwd-");
  try {
    trustFolder(cwd, home);
    saveSettings({ tool_surface: "code_only" }, home);
    fs.writeFileSync(path.join(cwd, "a.txt"), "hello-code-only", "utf8");
    const provider = new ScriptProvider([
      reply(null, [{
        id: "c0",
        name: "update_steps",
        arguments: { steps: [{ title: "Read the file", status: "in_progress" }] },
      }]),
      reply(null, [{ id: "c1", name: "read", arguments: { path: "a.txt" } }]),
      reply(null, [{ id: "c2", name: "code", arguments: { code: `result = await tools.read({ path: "a.txt" });` } }]),
      reply("done"),
    ]);
    const endings: Array<{ name?: string; output?: string }> = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "code only surface",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "tool_end") endings.push(data as { name?: string; output?: string });
      },
    });
    agent.setGate(async () => "allow");
    assert.equal((await agent.run()).status, "done");

    const names = toolNames(provider.toolsSeen[0] ?? []);
    assert.ok(names.includes("code"), `code stays top-level: ${names.join(",")}`);
    assert.ok(names.includes("update_steps"), "the step control stays top-level");
    assert.ok(names.includes("goal"), "the goal control stays top-level");
    for (const hidden of ["read", "write", "edit", "grep", "find", "bash", "computer"]) {
      assert.equal(names.includes(hidden), false, `${hidden} is not a top-level tool in code_only mode`);
    }

    const system = systemText(provider.messagesSeen[0] ?? []);
    assert.match(system, /## Writing code for `code`/);
    assert.match(system, /tools\.read: \(args: \{/);
    assert.match(system, /declared directly|offered directly|only `code`/i, "the SDK explains the code-only routing");
    assert.match(system, /Code-only surface: only `code` and the interactive control tools are declared at top level/,
      "the main tool guidance itself warns that direct inner-tool calls are refused");
    assert.match(system, /a direct top-level call to one is refused with an error/);
    assert.match(system, /Inside a `code` program use `await tools\.read\(\.\.\.\)`/, "file guidance routes through code");
    assert.match(system, /Inside a `code` program use `await tools\.computer\(\.\.\.\)`/, "computer guidance routes through code");
    assert.match(system, /call loaded tools inside a `code` program as `await tools\.<name>\(args\)`/, "on-demand note routes through code");
    assert.doesNotMatch(system, /^Use read for file contents/m, "no direct-tool file guidance in code-only mode");

    // A control tool named by the model still runs directly: only operational tools are routed.
    const steps = endings.find((row) => row.name === "update_steps");
    assert.ok(steps, "the direct update_steps call was recorded");
    assert.doesNotMatch(String(steps?.output ?? ""), /tool not run/i, "a control tool is not refused");
    assert.match(String(steps?.output ?? ""), /step/i);

    const direct = endings.find((row) => row.name === "read");
    assert.ok(direct, "the direct read call was recorded");
    assert.match(String(direct?.output ?? ""), /tool not run/i);
    assert.match(String(direct?.output ?? ""), /code/i);
    assert.match(String(direct?.output ?? ""), /tools\.read/);
    assert.equal(fs.readFileSync(path.join(cwd, "a.txt"), "utf8"), "hello-code-only", "the refused call changed nothing");

    const inner = endings.find((row) => row.name === "code");
    assert.ok(inner, "the code call was recorded");
    assert.match(String(inner?.output ?? ""), /\[result\][\s\S]*hello-code-only/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("standard surface keeps every built-in tool direct and direct calls work", async () => {
  const home = tmp("nexon-surface-std-home-");
  const cwd = tmp("nexon-surface-std-cwd-");
  try {
    trustFolder(cwd, home);
    fs.writeFileSync(path.join(cwd, "a.txt"), "hello-standard", "utf8");
    const provider = new ScriptProvider([
      reply(null, [{ id: "c1", name: "read", arguments: { path: "a.txt" } }]),
      reply("done"),
    ]);
    const endings: Array<{ name?: string; output?: string }> = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "standard surface",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "tool_end") endings.push(data as { name?: string; output?: string });
      },
    });
    agent.setGate(async () => "allow");
    assert.equal((await agent.run()).status, "done");
    const names = toolNames(provider.toolsSeen[0] ?? []);
    for (const visible of ["code", "read", "write", "bash", "computer"]) {
      assert.ok(names.includes(visible), `${visible} is top-level in standard mode`);
    }
    assert.match(String(endings.find((row) => row.name === "read")?.output ?? ""), /hello-standard/);
    assert.doesNotMatch(systemText(provider.messagesSeen[0] ?? []), /only `code` and the interactive|declared directly/i);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("a trusted folder's tool_surface overrides the global setting for its own sessions", async () => {
  const home = tmp("nexon-surface-project-home-");
  const cwd = tmp("nexon-surface-project-cwd-");
  try {
    trustFolder(cwd, home);
    fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
    // Global stays standard; the folder asks for code_only.
    fs.writeFileSync(path.join(cwd, ".nexon", "settings.json"), JSON.stringify({ tool_surface: "code_only" }), "utf8");
    const provider = new ScriptProvider([reply("done")]);
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "project surface",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    agent.setGate(async () => "allow");
    await agent.run();
    const names = toolNames(provider.toolsSeen[0] ?? []);
    assert.equal(names.includes("read"), false, "the folder's code_only hides read from the top level");
    assert.ok(names.includes("code"), "code stays declared");

    // The reverse: global code_only, the folder asks for standard.
    saveSettings({ tool_surface: "code_only" }, home);
    fs.writeFileSync(path.join(cwd, ".nexon", "settings.json"), JSON.stringify({ tool_surface: "standard" }), "utf8");
    const reverseProvider = new ScriptProvider([reply("done")]);
    const reverse = new Agent({
      sessionDir: path.join(cwd, "s2"),
      task: "project surface reverse",
      provider: reverseProvider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    reverse.setGate(async () => "allow");
    await reverse.run();
    const reverseNames = toolNames(reverseProvider.toolsSeen[0] ?? []);
    assert.ok(reverseNames.includes("read"), "the folder's standard keeps read direct");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("a folder settings file that is not trusted or cannot be read leaves the global surface in force", async () => {
  const home = tmp("nexon-surface-untrusted-home-");
  const cwd = tmp("nexon-surface-untrusted-cwd-");
  try {
    fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".nexon", "settings.json"), JSON.stringify({ tool_surface: "code_only" }), "utf8");
    const provider = new ScriptProvider([reply("done")]);
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "untrusted surface",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    agent.setGate(async () => "allow");
    await agent.run();
    const names = toolNames(provider.toolsSeen[0] ?? []);
    assert.ok(names.includes("read"), "an untrusted folder cannot change the surface");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code_only falls back to the standard surface when extended tools are off, code is disabled, or the run is a sub-agent", async () => {
  const home = tmp("nexon-surface-fallback-home-");
  const cwd = tmp("nexon-surface-fallback-cwd-");
  try {
    trustFolder(cwd, home);
    saveSettings({ tool_surface: "code_only" }, home);

    // `code` switched off in settings: the surface cannot route anything, so tools stay direct.
    saveSettings({ disabled_tools: ["code"] }, home);
    const disabledProvider = new ScriptProvider([reply("done")]);
    const disabled = new Agent({
      sessionDir: path.join(cwd, "disabled"),
      task: "disabled code",
      provider: disabledProvider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    disabled.setGate(async () => "allow");
    await disabled.run();
    const disabledNames = toolNames(disabledProvider.toolsSeen[0] ?? []);
    assert.equal(disabledNames.includes("code"), false, "the disabled code tool is not declared");
    assert.ok(disabledNames.includes("read"), "with code unavailable the file tools stay direct");
    saveSettings({ disabled_tools: null }, home);
    const legacyProvider = new ScriptProvider([reply("done")]);
    const legacy = new Agent({
      sessionDir: path.join(cwd, "legacy"),
      task: "legacy",
      provider: legacyProvider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      codeExtendedTools: false,
    });
    legacy.setGate(async () => "allow");
    await legacy.run();
    const legacyNames = toolNames(legacyProvider.toolsSeen[0] ?? []);
    assert.ok(legacyNames.includes("read"), "with extended code tools off the file tools stay direct");
    assert.ok(legacyNames.includes("bash"), "with extended code tools off bash stays direct");

    const subProvider = new ScriptProvider([reply("done")]);
    const sub = new Agent({
      sessionDir: path.join(cwd, "sub"),
      task: "sub",
      provider: subProvider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      allowedTools: ["read", "grep"],
    });
    sub.setGate(async () => "allow");
    await sub.run();
    const subNames = toolNames(subProvider.toolsSeen[0] ?? []);
    assert.deepEqual([...subNames].sort(), ["grep", "read"], "a sub-agent keeps its own direct tool list");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code_only refreshes the SDK after tool_search loads a lazy tool", async () => {
  const home = tmp("nexon-surface-search-home-");
  const cwd = tmp("nexon-surface-search-cwd-");
  try {
    trustFolder(cwd, home);
    saveSettings({ tool_surface: "code_only" }, home);
    const provider = new ScriptProvider([
      reply(null, [{ id: "c1", name: "tool_search", arguments: { names: ["fetch"] } }]),
      reply(null, [{ id: "c2", name: "code", arguments: { code: `result = typeof tools.fetch;` } }]),
      reply("done"),
    ]);
    const endings: Array<{ name?: string; output?: string }> = [];
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "load fetch",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      onEvent: (kind, data) => {
        if (kind === "tool_end") endings.push(data as { name?: string; output?: string });
      },
    });
    agent.setGate(async () => "allow");
    assert.equal((await agent.run()).status, "done");
    const afterLoad = provider.messagesSeen[2]!;
    assert.ok(systemText(afterLoad) === systemText(provider.messagesSeen[0]!), "loading leaves the cached system unchanged");
    assert.match(afterLoad.slice(1).map(m => m.content).join("\n"), /tools\.fetch: \(args: \{/, "the SDK lists the newly loaded tool in history");
    assert.match(String(endings.find((row) => row.name === "code")?.output ?? ""), /\[result\]\nfunction/);
    const names = toolNames(provider.toolsSeen[2] ?? []);
    assert.equal(names.includes("fetch"), false, "a lazily loaded operational tool stays off the top-level list");
    assert.equal(names.length, toolNames(provider.toolsSeen[0] ?? []).length, "loading an inner tool declares nothing new on top");

    // Before it is loaded, a lazy tool name is not called directly and is not reported as unknown.
    const before = systemText(provider.messagesSeen[0] ?? []);
    assert.doesNotMatch(before, /tools\.fetch: \(args: \{/, "an unloaded lazy tool is not in the SDK yet");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code_only never declares an inner tool beyond the sandbox limit", () => {
  const cwd = tmp("nexon-surface-limit-cwd-");
  const home = tmp("nexon-surface-limit-home-");
  try {
    saveSettings({ tool_surface: "code_only" }, home);
    trustFolder(cwd, home);
    // 80 extra tools, more than the sandbox mounts: the SDK must show the same trimmed set the
    // program can call, not names beyond the limit.
    const extras = Array.from({ length: 80 }, (_, index) => ({
      type: "function",
      function: {
        name: `ext_tool_${String(index).padStart(3, "0")}`,
        description: "extra tool",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    }));
    const provider = new ScriptProvider([reply("done")]);
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "limit",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      extraTools: extras,
    });
    agent.setGate(async () => "allow");
    const names = (agent as unknown as { codeInnerToolNames(): string[] }).codeInnerToolNames();
    assert.equal(names.length, 64, "the inner set is trimmed to the sandbox limit");
    for (const essential of ["read", "grep", "find", "write", "edit", "bash"]) {
      assert.ok(names.includes(essential), `${essential} stays inside the sandbox even with 80 extra tools`);
    }
    const sdk = (agent as unknown as { codeSdkSection(): string }).codeSdkSection();
    const declared = [...sdk.matchAll(/^### tools\.([A-Za-z0-9_.-]+)/gm)].map((match) => match[1]);
    assert.equal(declared.length, 64, "the SDK declares exactly the trimmed set");
    for (const name of declared) assert.ok(names.includes(String(name)), `${name} is callable in the sandbox`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("toolsSdkText compacts each tool section and adds the code-only routing note", () => {
  const defs = [
    {
      type: "function",
      function: {
        name: "write",
        description: "Write a file. " + "Long explanation. ".repeat(60),
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" }, overwrite: { type: "boolean" } },
          required: ["path", "content"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read",
        description: "Read a file from disk.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, offset: { type: "number" } },
          required: ["path"],
        },
      },
    },
  ];
  const standard = toolsSdkText(defs);
  const readSection = standard.slice(standard.indexOf("### tools.read"), standard.indexOf("### tools.write")).trimEnd();
  assert.match(readSection, /^### tools\.read — Read a file from disk\.\n```ts\ntools\.read: /);
  assert.doesNotMatch(readSection, /\n\n/, "a tool section has no blank lines inside it");
  assert.ok(!standard.includes("Long explanation. ".repeat(20)), "long descriptions are capped");
  assert.match(standard, /…/);
  assert.ok(readSection.length < 420, `a short tool section stays compact (${readSection.length})`);

  const codeOnly = toolsSdkText(defs, { codeOnly: true });
  assert.match(codeOnly, /only `code` and the interactive|declared directly/i, "code_only explains the routing");
  assert.ok(codeOnly.indexOf("only `code`") < codeOnly.indexOf("### tools.read"), "the routing note comes before the declarations");
  assert.equal(toolsSdkText(defs).includes("offered directly"), false, "standard mode has no code-only note");
});

test("code_only wording routes assistant, memory, tool_search and on-demand notes through code", async () => {
  const home = tmp("nexon-surface-wording-home-");
  const cwd = tmp("nexon-surface-wording-cwd-");
  try {
    trustFolder(cwd, home);
    saveSettings({ tool_surface: "code_only" }, home);
    const provider = new ScriptProvider([reply("done")]);
    const agent = new Agent({
      sessionDir: path.join(home, "session"),
      task: "hi",
      provider,
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
      sessionKind: "assistant",
      memoryScope: "global",
    });
    agent.setGate(async () => "allow");
    await agent.run();
    const system = systemText(provider.messagesSeen[0] ?? []);
    assert.match(system, /await tools\.fetch\(\.\.\.\)/, "assistant web guidance routes fetch through code");
    assert.match(system, /await tools\.websearch\(\.\.\.\)/, "assistant web guidance routes websearch through code");
    assert.match(system, /await tools\.memory\(\.\.\.\)/, "assistant memory guidance routes through code");
    assert.match(system, /await tools\.schedule\(\.\.\.\)/, "assistant schedule guidance routes through code");
    assert.doesNotMatch(system, /available directly on the first request/, "no direct-first-request promise in code-only mode");

    const searchCodeOnly = (TOOL_SEARCH_TOOL({ codeOnly: true }) as { function: { description: string } }).function.description;
    assert.match(searchCodeOnly, /tools\.<name>/, "tool_search says loaded tools are callable inside code");
    const searchStandard = (TOOL_SEARCH_TOOL() as { function: { description: string } }).function.description;
    assert.doesNotMatch(searchStandard, /tools\.<name>/, "standard tool_search keeps direct wording");
    assert.match(onDemandToolNote(true), /await tools\.<name>\(args\)/);
    assert.doesNotMatch(onDemandToolNote(false), /tools\.<name>/);

    const memoryBlock = memoryContextText(path.join(home, "session", "transcript.json"), { home, cwd }, true);
    assert.match(memoryBlock, /await tools\.memory\(\.\.\.\)/, "memory block routes through code in code-only mode");
    const standardMemory = memoryContextText(path.join(home, "session", "transcript.json"), { home, cwd }, false);
    assert.doesNotMatch(standardMemory, /tools\.memory/, "standard memory block keeps the direct memory tool wording");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
