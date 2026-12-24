import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { runCodeProgram } from "../src/code-runner.js";
import { toolsSdkText } from "../src/code-sdk.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function reply(content: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 } };
}

class ScriptProvider implements Provider {
  i = 0;
  messagesSeen: ChatMessage[][] = [];
  scripts: ModelReply[];
  constructor(scripts: ModelReply[]) {
    this.scripts = scripts;
  }
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.messagesSeen.push(messages);
    return this.scripts[Math.min(this.i++, this.scripts.length - 1)];
  }
}

test("code SDK prompt: per-tool sections are sorted, carry TS signatures and cap long descriptions", () => {
  const defs = [
    {
      type: "function",
      function: {
        name: "write",
        description: "Write a file. " + "Long explanation. ".repeat(60),
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Where" },
            content: { type: "string" },
            overwrite: { type: "boolean" },
          },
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
          properties: {
            path: { type: "string" },
            offset: { type: "number" },
            limit: { type: "number" },
          },
          required: ["path"],
        },
      },
    },
  ];
  const text = toolsSdkText(defs);
  assert.match(text, /## Writing code for `code`/);
  assert.match(text, /tools\.read: \(args: \{[^}]*path: string;[^}]*\}\) => Promise<string>/);
  assert.match(text, /offset\?: number/);
  assert.match(text, /tools\.write: \(args: \{[^}]*content: string/);
  assert.ok(text.indexOf("### tools.read") < text.indexOf("### tools.write"), "tools are sorted by name");
  assert.match(text, /Read a file from disk\./);
  assert.ok(!text.includes("Long explanation. ".repeat(20)), "long descriptions are capped");
  assert.match(text, /…/, "a capped description ends with an ellipsis");
  const reversed = toolsSdkText([...defs].reverse());
  assert.equal(reversed, text, "the order of the input does not change the SDK text");
});

test("code SDK prompt: the system message carries the SDK section and keeps it byte-stable", async () => {
  const home = tmp("nexon-sdk-home-");
  const cwd = tmp("nexon-sdk-cwd-");
  const make = () => new Agent({
    sessionDir: path.join(cwd, "s"),
    task: "say hi",
    provider: new ScriptProvider([reply("hi")]),
    home,
    configOverride: { workdir: cwd, stallThreshold: 0 },
  });
  try {
    const firstProvider = new ScriptProvider([reply("hi")]);
    const first = new Agent({
      sessionDir: path.join(cwd, "s1"), task: "say hi", provider: firstProvider, home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    await first.run();
    const system = String(firstProvider.messagesSeen[0]?.[0]?.content ?? "");
    assert.match(system, /## Writing code for `code`/);
    assert.match(system, /### tools\.read/);
    assert.match(system, /tools\.read: \(args: \{/);
    const section = (content: string) => {
      const start = content.indexOf("## Writing code for `code`");
      assert.ok(start >= 0);
      return content.slice(start);
    };
    const secondProvider = new ScriptProvider([reply("hi")]);
    const second = new Agent({
      sessionDir: path.join(cwd, "s2"), task: "say hi", provider: secondProvider, home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    await second.run();
    const secondSystem = String(secondProvider.messagesSeen[0]?.[0]?.content ?? "");
    assert.equal(section(secondSystem), section(system), "the SDK section is stable for the same tool set");
    void make;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("code inspect: selected text and images reach [inspect]; an inspected program only attaches chosen images", async () => {
  const run = (code: string) => runCodeProgram(code, {
    workdir: os.tmpdir(),
    allowedTools: ["read"],
    runTool: async () => ({
      ok: true,
      text: "image bytes described",
      images: [{ id: "img-1", name: "a.png", path: "a.png" }, { id: "img-2", name: "b.png", path: "b.png" }],
    }),
  });

  const textOnly = await run(`await tools.read({ path: "a.png" }); inspect("note", { a: 1 }); result = "ok";`);
  assert.equal(textOnly.ok, true, textOnly.text);
  assert.equal(textOnly.inspected, true);
  assert.deepEqual(textOnly.inspectedImages, []);
  assert.match(textOnly.text, /\[inspect\]\nnote\n\{"a":1\}/);

  const chosen = await run(`await tools.read({ path: "a.png" }); inspect(images[0], "picked"); result = "ok";`);
  assert.equal(chosen.ok, true, chosen.text);
  assert.equal(chosen.inspected, true);
  assert.deepEqual(chosen.inspectedImages, ["img-1"]);
  assert.match(chosen.text, /\[inspect\][\s\S]*a\.png[\s\S]*picked/);

  const untouched = await run(`await tools.read({ path: "a.png" }); result = "plain";`);
  assert.equal(untouched.ok, true, untouched.text);
  assert.notEqual(untouched.inspected, true, "a program that never calls inspect keeps the old automatic image attachment");
  assert.match(untouched.text, /\[result\]\nplain/);

  const huge = await run(`for (let i = 0; i < 200; i += 1) inspect("line " + i + " " + "x".repeat(500)); result = "kept";`);
  assert.equal(huge.ok, true, huge.text.slice(0, 200));
  assert.match(huge.text, /\[inspect\]/);
  assert.match(huge.text, /\[result\]\nkept/);
  assert.ok(huge.text.length <= 60_000, `output stays bounded (${huge.text.length})`);
});

test("code structured results: tools.<name>.json() returns the structured value while the normal call stays text", async () => {
  const outcome = await runCodeProgram(`
    const data = await tools.computer.json({ actions: [{ kind: "screenshot" }] });
    const text = await tools.computer({ actions: [{ kind: "screenshot" }] });
    result = JSON.stringify({ width: data.width, items: data.elements.items.length, text });
  `, {
    workdir: os.tmpdir(),
    allowedTools: ["computer"],
    runTool: async () => ({
      ok: true,
      text: "[computer] 1 action(s) ran",
      structured: { width: 640, height: 360, changed: true, elements: { window: "Compose", items: [{ id: "#1" }] } },
    }),
  });
  assert.equal(outcome.ok, true, outcome.text);
  const line = outcome.text.split("[result]\n")[1] ?? "";
  const parsed = JSON.parse(line.trim()) as { width: number; items: number; text: string };
  assert.equal(parsed.width, 640);
  assert.equal(parsed.items, 1);
  assert.equal(parsed.text, "[computer] 1 action(s) ran");
});
