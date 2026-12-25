import assert from "node:assert/strict";
import { test } from "node:test";
import { imageLowWater } from "../src/media.js";
import { limitRequestImages } from "../src/providers/image-limit.js";
import type { ChatMessage, ContentPart } from "../src/types.js";

const picture = (name: string): ContentPart => ({ type: "image_url", image_url: { url: `data:image/png;base64,${name}` } });
const user = (parts: ContentPart[]): ChatMessage => ({ role: "user", content: parts });
const pictureUrls = (messages: ChatMessage[]): string[] => messages
  .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
  .filter((part) => part.type === "image_url")
  .map((part) => (part as { image_url: { url: string } }).image_url.url);

test("a request copy keeps the newest pictures and says the older ones were left out", () => {
  const messages: ChatMessage[] = [
    user([{ type: "text", text: "first" }, picture("a")]),
    user([picture("b")]),
    user([picture("c"), { type: "text", text: "newest" }]),
  ];
  const limited = limitRequestImages(messages, 2);
  // Over the cap, the oldest pictures are dropped below the cap (never above half, so one at a
  // cap of two), not merely to the cap: that hysteresis keeps the next request from rewriting its
  // prefix again.
  assert.equal(limited.omitted, 2);
  assert.equal(limited.lowWater, 1);
  const kept = limited.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
  assert.equal(kept.filter((part) => part.type === "image_url").length, 1, "only the newest picture is sent");
  assert.ok(kept.some((part) => part.type === "text" && /left out of this request/.test(String((part as { text?: string }).text))),
    "the oldest pictures became lines saying so");
  // The conversation itself is untouched: history keeps every picture.
  const original = messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
  assert.equal(original.filter((part) => part.type === "image_url").length, 3);
});

test("a request under the limit is passed through as it is", () => {
  const messages = [user([picture("a")]), user([picture("b")])];
  const limited = limitRequestImages(messages, 100);
  assert.equal(limited.omitted, 0);
  assert.equal(limited.messages, messages, "nothing is copied when nothing is dropped");
});

test("a picture inside a tool result counts against the same limit", () => {
  const messages: ChatMessage[] = [
    { role: "assistant", content: null, tool_calls: [{ id: "t1", name: "read", arguments: { path: "x.png" } }] },
    { role: "tool", tool_call_id: "t1", content: [picture("tool")] } as unknown as ChatMessage,
    user([picture("newer")]),
  ];
  const limited = limitRequestImages(messages, 1);
  assert.equal(limited.omitted, 1);
  const tool = limited.messages[1].content as ContentPart[];
  assert.equal(tool[0].type, "text", "the older picture, wherever it sits, is the one left out");
});

test("the low-water mark is a quarter of the cap, never fewer than two and never above half", () => {
  // A prune makes the provider re-bill everything after the oldest picture it drops, so what
  // costs is how often a prune happens: a quarter of the cap waits for ten new pictures at a cap
  // of 12, where half waited for seven.
  assert.equal(imageLowWater(12), 3);
  assert.equal(imageLowWater(20), 5);
  assert.equal(imageLowWater(100), 25);
  // Small caps keep at least two pictures, but never more than half: at a cap of two, keeping two
  // would prune again on every new picture.
  assert.equal(imageLowWater(6), 2);
  assert.equal(imageLowWater(4), 2);
  assert.equal(imageLowWater(3), 1);
  assert.equal(imageLowWater(2), 1);
  assert.equal(imageLowWater(1), 1);
});

test("at a cap of 12 the request copy keeps the newest three and its earlier placeholders never change", () => {
  const pictures = Array.from({ length: 13 }, (_, index) => user([picture(String(index + 1))]));
  const first = limitRequestImages(pictures, 12);
  assert.equal(first.lowWater, 3);
  assert.equal(first.omitted, 10, "13 pictures drop to the newest three, not to six");
  assert.deepEqual(pictureUrls(first.messages), [
    "data:image/png;base64,11",
    "data:image/png;base64,12",
    "data:image/png;base64,13",
  ], "the newest three, in history order");
  const next = limitRequestImages([...pictures, user([picture("14")])], 12);
  assert.equal(next.omitted, 11, "one more picture grows the dropped prefix by one");
  for (let index = 0; index < 10; index += 1) {
    assert.equal(JSON.stringify(next.messages[index]), JSON.stringify(first.messages[index]), `placeholder ${index + 1} stays byte-identical`);
  }
});
