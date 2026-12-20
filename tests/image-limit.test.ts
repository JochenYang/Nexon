import assert from "node:assert/strict";
import { test } from "node:test";
import { limitRequestImages } from "../src/providers/image-limit.js";
import type { ChatMessage, ContentPart } from "../src/types.js";

const picture = (name: string): ContentPart => ({ type: "image_url", image_url: { url: `data:image/png;base64,${name}` } });
const user = (parts: ContentPart[]): ChatMessage => ({ role: "user", content: parts });

test("a request copy keeps the newest pictures and says the older ones were left out", () => {
  const messages: ChatMessage[] = [
    user([{ type: "text", text: "first" }, picture("a")]),
    user([picture("b")]),
    user([picture("c"), { type: "text", text: "newest" }]),
  ];
  const limited = limitRequestImages(messages, 2);
  // Over the cap, the oldest pictures are dropped down to the low-water mark (half the cap, 1),
  // not merely to the cap: that hysteresis keeps the next request from rewriting its prefix again.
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
