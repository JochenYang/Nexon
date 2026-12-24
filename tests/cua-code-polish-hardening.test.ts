import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { runCodeProgram } from "../src/code-runner.js";
import { normalizeKeyChord, normalizeKeyName } from "../src/computer-keys.mjs";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function reply(content: string): ModelReply {
  return { content, toolCalls: [], usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 } };
}

class OneReply implements Provider {
  async chat(): Promise<ModelReply> {
    return reply("done");
  }
}

test("sandbox realm: structured results and images stay inside the vm realm", async () => {
  const outcome = await runCodeProgram(`
    const data = await tools.computer.json({ actions: [{ kind: "screenshot" }] });
    let escape = "blocked";
    try {
      const hostProcess = data.constructor.constructor("return process")();
      escape = typeof hostProcess;
    } catch (err) {
      escape = "blocked:" + (err && err.name ? err.name : "Error");
    }
    const text = await tools.computer({ actions: [{ kind: "screenshot" }] });
    result = JSON.stringify({
      width: data.width,
      nested: data.elements.items[0].id,
      protoIsLocal: Object.getPrototypeOf(data) === Object.prototype,
      escape,
      textOk: text === "ok",
    });
  `, {
    workdir: os.tmpdir(),
    allowedTools: ["computer"],
    runTool: async () => ({
      ok: true,
      text: "ok",
      structured: { width: 640, elements: { items: [{ id: "#1" }] } },
      images: [{ id: "img-1", name: "a.png" }],
    }),
  });
  assert.equal(outcome.ok, true, outcome.text);
  const line = outcome.text.split("[result]\n")[1] ?? "";
  const parsed = JSON.parse(line.trim()) as { width: number; nested: string; protoIsLocal: boolean; escape: string; textOk: boolean };
  assert.equal(parsed.width, 640);
  assert.equal(parsed.nested, "#1");
  assert.equal(parsed.protoIsLocal, true);
  assert.equal(parsed.escape, "blocked:EvalError");
  assert.equal(parsed.textOk, true);
});

test("inspect tolerates undefined and out-of-range images instead of failing the program", async () => {
  const outcome = await runCodeProgram(`
    inspect(images[0], undefined, Symbol("x"));
    result = "ok";
  `, {
    workdir: os.tmpdir(),
    allowedTools: ["read"],
    runTool: async () => ({ ok: true, text: "no image" }),
  });
  assert.equal(outcome.ok, true, outcome.text);
  assert.equal(outcome.inspected, true);
  assert.deepEqual(outcome.inspectedImages, []);
  assert.match(outcome.text, /\[inspect\]\nundefined\nundefined\nSymbol\(x\)/);
  assert.match(outcome.text, /\[result\]\nok/);
});

test("Agent exposes computer to code and lists it in the SDK section", () => {
  const home = tmp("nexon-sdk-computer-home-");
  const cwd = tmp("nexon-sdk-computer-cwd-");
  try {
    const agent = new Agent({
      sessionDir: path.join(cwd, "s"),
      task: "say hi",
      provider: new OneReply(),
      home,
      configOverride: { workdir: cwd, stallThreshold: 0 },
    });
    const names = (agent as unknown as { codeInnerToolNames(): string[] }).codeInnerToolNames();
    assert.ok(names.includes("computer"), `computer should be offered to code: ${names.join(",")}`);
    const sdk = (agent as unknown as { codeSdkSection(): string }).codeSdkSection();
    assert.match(sdk, /### tools\.computer/);
    assert.match(sdk, /tools\.computer: \(args: \{/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("key chord keeps literal minus and underscore instead of dropping them", () => {
  assert.equal(normalizeKeyName("-"), "-");
  assert.equal(normalizeKeyName("_"), "_");
  assert.deepEqual(normalizeKeyChord("-"), ["-"]);
  assert.deepEqual(normalizeKeyChord("ctrl+-"), ["ctrl", "-"]);
  assert.deepEqual(normalizeKeyChord("ctrl+_"), ["ctrl", "shift", "-"]);
  assert.deepEqual(normalizeKeyChord("minus"), ["-"]);
  assert.deepEqual(normalizeKeyChord("ctrl+plus"), ["ctrl", "shift", "="]);
});

test("Linux type keeps literal characters and holds shift for shifted symbols", () => {
  const source = read("src/computer-helper-linux.mjs");
  assert.match(source, /const SHIFTED_CHARS = \{/);
  assert.match(source, /const typeKeycode = \(ch\)/);
  assert.match(source, /typeKeycode\(base\)/);
  assert.match(source, /const needShift = Boolean\(shifted\) \|\| upper/);
});

test("pause HUD: nested waits hold the paused state until the last one resumes", async () => {
  const posted: Array<{ event?: { kind?: string; reason?: string } }> = [];
  const agent = new Agent({
    sessionDir: path.join(tmp("nexon-pause-nested-"), "s"),
    task: "nested pause",
    provider: new OneReply(),
    home: tmp("nexon-pause-nested-home-"),
    configOverride: { workdir: os.tmpdir(), stallThreshold: 0 },
    browser: {
      bridge: { url: "http://127.0.0.1:19998", token: "tok" },
      fetch: (async (_url: unknown, init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    },
  });
  (agent as unknown as { foregroundOverlayUsed: boolean }).foregroundOverlayUsed = true;
  agent.setComputerPaused(true, "approval");
  agent.setComputerPaused(true, "question");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(posted.length, 1, "a second nested wait does not send another paused event");
  assert.equal(posted[0]?.event?.kind, "paused");
  assert.equal(posted[0]?.event?.reason, "approval");
  agent.setComputerPaused(false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(posted.length, 1, "resuming one of two waits keeps the HUD paused");
  agent.setComputerPaused(false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(posted.length, 2, "the last wait resumes the HUD");
  assert.equal(posted[1]?.event?.kind, "resumed");
  agent.setComputerPaused(false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(posted.length, 2, "an unmatched resume sends nothing");
});
