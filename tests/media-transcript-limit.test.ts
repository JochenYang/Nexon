import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { reduceEvent } from "../desktop/renderer/src/lib/thread-items.js";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class CaptureProvider implements Provider {
  seen: ChatMessage[][] = [];
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.seen.push(structuredClone(messages));
    return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 } };
  }
}

function imageCount(messages: ChatMessage[]): number {
  return messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((part) => part.type === "image_url").length;
}

test("media: repeated request image notes collapse into one rolling line", () => {
  let items: ReturnType<typeof reduceEvent> = [];
  for (const omitted of [20, 21, 22, 23, 24]) {
    items = reduceEvent(items, {
      type: "media_degraded", source: "request", reason: "images_per_request_exceeded", omitted,
    }, false);
  }
  const notes = items.filter((item) => item.kind === "note" && item.note === "media-degraded");
  assert.equal(notes.length, 1, "old journals with one note per call show a single line");
  assert.equal(notes[0]?.kind === "note" ? notes[0].count : null, 24, "the line carries the latest count");
});

test("media: the transcript is pruned to the low-water mark once instead of re-pruned on every call", async () => {
  const root = tmp("nexon-media-limit-");
  const session = path.join(root, "s");
  fs.mkdirSync(session, { recursive: true });
  const transcript: ChatMessage[] = [
    { role: "system", content: "sys" },
    ...Array.from({ length: 13 }, (_, index): ChatMessage => ({
      role: "user",
      content: [
        { type: "text", text: `picture ${index + 1}` },
        { type: "image_url", image_url: { url: `${PNG}#${index + 1}` } },
      ],
    })),
    { role: "user", content: "go" },
  ];
  fs.writeFileSync(path.join(session, "transcript.json"), JSON.stringify(transcript), "utf8");

  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  const first = new CaptureProvider();
  const agent = new Agent({
    sessionDir: session,
    task: "continue",
    provider: first,
    resume: true,
    configOverride: { workdir: root, stallThreshold: 0 },
    mediaLimits: () => ({ maxImageBytes: 20 * 1024 * 1024, maxImagesPerRequest: 12, maxRequestBodyBytes: 32 * 1024 * 1024 }),
    onEvent: (kind, data) => { events.push({ kind, data: data as Record<string, unknown> }); },
  });
  try {
    assert.equal((await agent.run()).status, "done");
    const degraded = events.filter((row) => row.kind === "media_degraded" && row.data?.reason === "images_per_request_exceeded");
    assert.equal(degraded.length, 1, "only the prune is announced, not every model call");
    assert.equal(degraded[0]?.data?.omitted, 10, "13 images are reduced to the low-water mark of 3, not of 6");
    assert.equal(degraded[0]?.data?.lowWater, 3);
    assert.equal(imageCount(first.seen[0] ?? []), 3, "the model request carries the three newest images");
    const sentText = JSON.stringify(first.seen[0] ?? []);
    assert.match(sentText, /history_image_dropped/, "dropped images become fixed placeholders");
    const saved = JSON.parse(fs.readFileSync(path.join(session, "transcript.json"), "utf8")) as ChatMessage[];
    assert.equal(imageCount(saved), 3, "the transcript itself stays within the cap");
    assert.match(JSON.stringify(saved), /history_image_dropped/);

    const secondEvents: Array<{ kind: string; data?: Record<string, unknown> }> = [];
    const second = new CaptureProvider();
    const resumed = new Agent({
      sessionDir: session,
      task: "again",
      provider: second,
      resume: true,
      configOverride: { workdir: root, stallThreshold: 0 },
      mediaLimits: () => ({ maxImageBytes: 20 * 1024 * 1024, maxImagesPerRequest: 12, maxRequestBodyBytes: 32 * 1024 * 1024 }),
      onEvent: (kind, data) => { secondEvents.push({ kind, data: data as Record<string, unknown> }); },
    });
    assert.equal((await resumed.run()).status, "done");
    assert.equal(
      secondEvents.filter((row) => row.kind === "media_degraded" && row.data?.reason === "images_per_request_exceeded").length,
      0,
      "later calls do not repeat the same degradation",
    );
    assert.equal(imageCount(second.seen[0] ?? []), 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("media: after a prune the transcript waits for ten new pictures before it is pruned again", async () => {
  const root = tmp("nexon-media-cadence-");
  const session = path.join(root, "s");
  fs.mkdirSync(session, { recursive: true });
  const transcript: ChatMessage[] = [
    { role: "system", content: "sys" },
    ...Array.from({ length: 13 }, (_, index): ChatMessage => ({
      role: "user",
      content: [
        { type: "text", text: `picture ${index + 1}` },
        { type: "image_url", image_url: { url: `${PNG}#${index + 1}` } },
      ],
    })),
    { role: "user", content: "go" },
  ];
  fs.writeFileSync(path.join(session, "transcript.json"), JSON.stringify(transcript), "utf8");

  /** Resume the session with `extra` more pictures followed by a plain message, and count its prunes. */
  const run = async (extra: number): Promise<{ prunes: Array<Record<string, unknown>>; sent: number }> => {
    if (extra > 0) {
      const items = JSON.parse(fs.readFileSync(path.join(session, "transcript.json"), "utf8")) as ChatMessage[];
      let next = imageCount(items) + 1;
      for (let index = 0; index < extra; index += 1) {
        items.push({
          role: "user",
          content: [
            { type: "text", text: `picture ${next}` },
            { type: "image_url", image_url: { url: `${PNG}#${next}` } },
          ],
        });
        next += 1;
      }
      items.push({ role: "user", content: "go on" });
      fs.writeFileSync(path.join(session, "transcript.json"), JSON.stringify(items), "utf8");
    }
    const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
    const capture = new CaptureProvider();
    const agent = new Agent({
      sessionDir: session,
      task: "continue",
      provider: capture,
      resume: true,
      configOverride: { workdir: root, stallThreshold: 0 },
      mediaLimits: () => ({ maxImageBytes: 20 * 1024 * 1024, maxImagesPerRequest: 12, maxRequestBodyBytes: 32 * 1024 * 1024 }),
      onEvent: (kind, data) => { events.push({ kind, data: data as Record<string, unknown> }); },
    });
    try {
      assert.equal((await agent.run()).status, "done");
    } finally {
      (agent as unknown as { dispose?: () => void }).dispose?.();
    }
    return {
      prunes: events.filter((row) => row.kind === "media_degraded" && row.data?.reason === "images_per_request_exceeded").map((row) => row.data ?? {}),
      sent: imageCount(capture.seen[0] ?? []),
    };
  };

  try {
    const first = await run(0);
    assert.equal(first.prunes.length, 1, "13 pictures are over the cap once");
    assert.equal(first.prunes[0]?.omitted, 10);
    assert.equal(first.sent, 3);

    // Seven new pictures bring the transcript to ten: under the cap, so history is not rewritten.
    // At the old mark of six this is already thirteen and the second prune would have fired here.
    const seven = await run(7);
    assert.equal(seven.prunes.length, 0, "ten pictures do not trip the cap of twelve");
    assert.equal(seven.sent, 10, "the request carries all ten");

    const three = await run(3);
    assert.equal(three.prunes.length, 1, "thirteen pictures prune once more");
    assert.equal(three.prunes[0]?.omitted, 10);
    assert.equal(three.sent, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
