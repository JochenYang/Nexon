import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transcript } from "../src/transcript.js";
import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { RUNTIME_PROMPT } from "../src/prompt.js";

function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-image-")); }

const IMG = "data:image/png;base64," + "A".repeat(5000);

test("image input: transcript accepts image_url parts via adoptEdit", () => {
  const dir = tmp();
  const file = path.join(dir, "t.json");
  const t = new Transcript(file, [{ role: "system", content: "s" }]);
  t.save();
  const edited: ChatMessage[] = [
    { role: "system", content: "s" },
    { role: "user", content: [
      { type: "text", text: "what is this?" },
      { type: "image_url", image_url: { url: IMG, detail: "high" } },
    ] },
  ];
  fs.writeFileSync(file, JSON.stringify(edited));
  assert.equal(t.adoptEdit(), true, "image parts are a valid edit");
  const c = t.get()[1].content as Array<{ type: string }>;
  assert.equal(c.length, 2);
  assert.equal(c[1].type, "image_url");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("image input: estimateTokens ignores the image payload", () => {
  const dir = tmp();
  const t = new Transcript(path.join(dir, "t.json"), [
    { role: "system", content: "s" },
    { role: "user", content: [
      { type: "text", text: "hi" },
      { type: "image_url", image_url: { url: IMG } },
    ] },
  ]);
  const tokens = t.estimateTokens();
  assert.ok(tokens < 20, `image base64 must not inflate context (got ${tokens} tokens)`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("estimateTokens counts a Chinese character as a token, not as a quarter of one", () => {
  const dir = tmp();
  const ascii = new Transcript(path.join(dir, "a.json"), [{ role: "user", content: "a".repeat(400) }]);
  const chinese = new Transcript(path.join(dir, "c.json"), [{ role: "user", content: "字".repeat(400) }]);
  const asciiTokens = ascii.estimateTokens();
  const chineseTokens = chinese.estimateTokens();
  // Both carry the same role value; the 400 characters of content differ only in script.
  assert.equal(asciiTokens, 101, "ASCII text keeps the quarter-token count");
  assert.equal(chineseTokens - asciiTokens, 300, "chars/4 would have counted the Chinese text as nothing extra");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("image input: prompt teaches the model how to attach an image", () => {
  const p = RUNTIME_PROMPT("/x/t.json");
  assert.match(p, /image_url/);
  assert.match(p, /data-uri|http/);
});

test("image input: invalid image parts are rejected by transcript validation", () => {
  const dir = tmp();
  const file = path.join(dir, "t.json");
  const t = new Transcript(file, [{ role: "system", content: "s" }]);
  t.save();
  fs.writeFileSync(file, JSON.stringify([
    { role: "system", content: "s" },
    { role: "user", content: [{ type: "image_url", image_url: {} }] }, // missing url
  ]));
  assert.equal(t.adoptEdit(), false, "malformed image part rejected");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("image input: provider forwards image parts verbatim to the API", async () => {
  const dir = tmp();
  let seen: ChatMessage[] = [];
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      seen = messages;
      return { content: "I saw the image.", toolCalls: [], usage: { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 } };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(dir, "s"), task: "look", provider,
    configOverride: { workdir: dir, stallThreshold: 0 },
  });
  const file = path.join(dir, "s", "transcript.json");
  const edited: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "look" },
    { role: "user", content: [{ type: "image_url", image_url: { url: IMG } }] },
  ];
  fs.writeFileSync(file, JSON.stringify(edited));
  const result = await agent.run();
  assert.equal(result.status, "done");
  const forwarded = JSON.stringify(seen);
  assert.ok(forwarded.includes("image_url"), "image part reached the provider");
  assert.ok(forwarded.includes(IMG), "image payload intact");
  fs.rmSync(dir, { recursive: true, force: true });
});
