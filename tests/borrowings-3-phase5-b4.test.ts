import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import {
  MEDIA_SETTING_KEYS, attachmentDegradeReason, isRequestTooLargeError, limitRequestImages,
  resolveMediaLimits, validateMediaSetting,
} from "../src/media.js";
import type { Provider } from "../src/provider.js";
import { OpenAIJsonProvider } from "../src/provider.js";
import { saveProvider } from "../src/providers/store.js";
import { SessionStore, loadSettings, saveSettings } from "../src/session.js";
import { startServer } from "../src/server.js";
import type { ChatMessage, Config, ContentPart, ModelReply } from "../src/types.js";
import { reduceEvent, type Item } from "../desktop/renderer/src/lib/thread-items.js";
import { DICTIONARIES, LOCALES } from "../desktop/renderer/src/i18n.js";
import { SETTINGS_LOCALES, SETTINGS_STRINGS } from "../desktop/renderer/src/settings/strings.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows handle */ }
  }
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };
const picture = (name: string): ContentPart => ({
  type: "image_url",
  image_url: { url: `data:image/png;base64,${name}` },
});
const user = (parts: ContentPart[]): ChatMessage => ({ role: "user", content: parts });

function testConfig(workdir: string): Config {
  return {
    model: "test-model",
    apiBase: "https://example.test/v1",
    apiKeyEnv: "NEXON_TEST_B4_NO_KEY",
    workdir,
    bashTimeoutS: 5,
    toolOutputMaxChars: 1000,
    contextWindow: 0,
    maxTurns: 5,
    maxCostUsd: null,
    stallThreshold: 0,
    stallHardStop: 1,
    stallForceFinal: false,
    stallFinalTimeoutMs: 1000,
    recursionMaxDepth: 0,
    compactionEnabled: false,
    compactionKeepRecent: 2,
    compactionMaxAttempts: 1,
    pricing: { input: 0, output: 0 },
  };
}

test("B4: unsupported media degrades to a path reference at upload and reaches the model with an enum reason", async () => {
  const root = tmp("nexon-b4-attach-");
  const home = path.join(root, "home");
  const cwd = path.join(root, "cwd");
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const profile = saveProvider(home, {
      name: "Text only",
      protocol: "openai-chat",
      apiBase: "https://example.test/v1",
      models: [{ id: "text-only", inputs: ["text"] }],
    });
    saveSettings({ provider: profile.id, model: "text-only" }, home);
    const store = new SessionStore(home);
    const record = store.create(cwd);
    const seen: ChatMessage[][] = [];
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        seen.push(structuredClone(messages));
        return { content: "ok", toolCalls: [], usage };
      },
    };
    const controller = new SessionController({
      id: record.id, cwd, store, provider, providerId: profile.id,
      configOverride: { workdir: cwd, model: "text-only" },
    });
    try {
      const events: UiEvent[] = [];
      const idle = new Promise<void>((resolve) => {
        const off = controller.subscribe((event) => {
          events.push(event);
          if (event.type === "idle") { off(); resolve(); }
        });
      });

      const image = controller.addAttachment("pixel.png", PNG.toString("base64"), "image/png");
      assert.equal(image.kind, "image");
      assert.equal(image.degraded_reason, "model_does_not_accept_image");
      assert.deepEqual(controller.attachments().pending, [image.id], "the degraded image is not dropped");

      const audio = controller.addAttachment("clip.wav", Buffer.from("RIFF0000WAVEfmt "), "audio/wav");
      assert.equal(audio.kind, "file");
      assert.equal(audio.degraded_reason, "media_type_unsupported");

      const degraded = events.filter((event) => event.type === "media_degraded");
      assert.ok(degraded.some((event) => event.reason === "model_does_not_accept_image"), "attachment degradation enters the event stream");
      assert.ok(degraded.some((event) => event.reason === "media_type_unsupported"));

      assert.equal(controller.send("look").result, "sent");
      await idle;
      const firstCall = seen[0] ?? [];
      const userMessage = firstCall.find((message) => message.role === "user");
      assert.ok(userMessage && Array.isArray(userMessage.content), "user message carries parts");
      const parts = userMessage.content as ContentPart[];
      assert.equal(parts.some((part) => part.type === "image_url"), false, "the image never travels inline");
      const joined = parts.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      assert.match(joined, /media degraded \(reason: model_does_not_accept_image\)/);
      assert.match(joined, /media degraded \(reason: media_type_unsupported\)/);
      assert.ok(joined.includes(image.path) && joined.includes("bash"), "the model receives an ordinary path reference");
    } finally {
      controller.close();
    }
  } finally {
    cleanup(root);
  }
});

test("B4: a tool image the model cannot accept degrades with an enum reason and event", async () => {
  const root = tmp("nexon-b4-tool-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    fs.writeFileSync(path.join(work, "pixel.png"), PNG);
    let calls = 0;
    let toolContent: ChatMessage["content"] | undefined;
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        calls += 1;
        if (calls === 1) {
          return { content: null, toolCalls: [{ id: "r1", name: "read", arguments: { path: "pixel.png" } }], usage };
        }
        toolContent = messages.find((message) => message.role === "tool" && message.tool_call_id === "r1")?.content;
        return { content: "done", toolCalls: [], usage };
      },
    };
    const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "read the image",
      provider,
      home: path.join(root, "home"),
      configOverride: { workdir: work, apiBase: "http://x/v1", maxTurns: 5 },
      imageInput: () => false,
      onEvent: (kind, data) => { events.push({ kind, data: data as Record<string, unknown> }); },
    });
    agent.setGate(async () => "allow");
    const result = await agent.run();
    assert.equal(result.status, "done");
    assert.equal(typeof toolContent, "string");
    assert.match(String(toolContent), /media degraded \(reason: model_does_not_accept_image\)/);
    const degraded = events.find((row) => row.kind === "media_degraded");
    assert.ok(degraded, "tool media degradation is observed");
    assert.equal(degraded?.data?.source, "tool");
    assert.equal(degraded?.data?.reason, "model_does_not_accept_image");
  } finally {
    cleanup(root);
  }
});

test("B4: per-request image limiting uses the low-water mark, keeps history order and a stable prefix", () => {
  const prefix: ChatMessage = { role: "user", content: "prefix text" };
  const messages: ChatMessage[] = [
    prefix,
    user([picture("a")]),
    user([picture("b")]),
    user([picture("c")]),
    user([picture("d")]),
    user([picture("e")]),
  ];
  const first = limitRequestImages(messages, 4);
  assert.equal(first.lowWater, 2);
  assert.equal(first.omitted, 3, "over 4 images drops down to 2, not to 4");
  assert.equal(first.messages[0], prefix, "unchanged prefix message stays the same object");
  for (const index of [1, 2, 3]) {
    const content = first.messages[index].content as ContentPart[];
    assert.equal(content[0].type, "text");
    assert.match(String((content[0] as { text?: string }).text), /left out of this request/);
    assert.match(String((content[0] as { text?: string }).text), /history_image_dropped/);
  }
  assert.equal(first.messages[4].content, messages[4].content, "newest two stay in history order");
  assert.equal(first.messages[5].content, messages[5].content);

  const six = [...messages, user([picture("f")])];
  const second = limitRequestImages(six, 4);
  assert.equal(second.omitted, 4, "one more image grows the dropped prefix by one, not four");
  for (const index of [1, 2, 3]) {
    assert.equal(
      JSON.stringify(second.messages[index]),
      JSON.stringify(first.messages[index]),
      "already-dropped placeholders stay byte-identical",
    );
  }
  assert.equal((second.messages[4].content as ContentPart[])[0].type, "text");
  assert.equal(second.messages[5].content, six[5].content, "newest two kept");
  assert.equal(second.messages[6].content, six[6].content);

  // The conversation itself is never mutated.
  const originalImages = messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((part) => part.type === "image_url");
  assert.equal(originalImages.length, 5);
});

test("B4: a 413/request_too_large response triggers one degrade-and-resend without history images", async () => {
  const root = tmp("nexon-b4-413-");
  try {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      user([{ type: "text", text: "look" }, picture("AAAA")]),
      { role: "assistant", content: "ok" },
      user([{ type: "text", text: "now" }]),
    ];
    const bodies: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      bodies.push(body);
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ error: { type: "request_too_large", message: "payload too large" } }), { status: 413 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: "recovered" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const events: Array<Record<string, unknown>> = [];
    try {
      const provider = new OpenAIJsonProvider({ apiKey: null, baseUrl: "https://example.test/v1", model: "test" });
      const reply = await provider.chat(messages, [], testConfig(root), (event) => {
        events.push(event as Record<string, unknown>);
      }, { mediaLimits: { maxImageBytes: 100_000, maxImagesPerRequest: 12, maxRequestBodyBytes: 1_000_000 } });
      assert.equal(reply.content, "recovered");
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(bodies.length, 2, "exactly one resend");
    assert.ok(bodies[0].includes("image_url"), "the first request carried the image");
    const second = JSON.parse(bodies[1]) as { messages: Array<{ content: unknown }> };
    assert.equal(bodies[1].includes("image_url"), false, "the resent request dropped history media");
    const secondText = JSON.stringify(second);
    assert.match(secondText, /history_image_dropped/);
    const degraded = events.find((event) => event.type === "media_degraded");
    assert.ok(degraded);
    assert.equal(degraded?.reason, "request_body_too_large");
    assert.equal(degraded?.retried, true);

    assert.equal(isRequestTooLargeError(Object.assign(new Error("x"), { status: 413 })), true);
    assert.equal(isRequestTooLargeError(new Error("request_too_large")), true);
    assert.equal(isRequestTooLargeError(new Error("payload too large")), true);
    assert.equal(isRequestTooLargeError(new Error("context_length_exceeded")), false);
  } finally {
    cleanup(root);
  }
});

test("B4: a serialized body over the configured limit drops history images before sending", async () => {
  const root = tmp("nexon-b4-body-");
  try {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      user([{ type: "text", text: "look" }, picture("A".repeat(5000))]),
      { role: "assistant", content: "ok" },
      user([{ type: "text", text: "now" }]),
    ];
    let captured = "";
    let calls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      captured = String(init?.body ?? "");
      return new Response(JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const events: Array<Record<string, unknown>> = [];
    try {
      const provider = new OpenAIJsonProvider({ apiKey: null, baseUrl: "https://example.test/v1", model: "test" });
      await provider.chat(messages, [], testConfig(root), (event) => {
        events.push(event as Record<string, unknown>);
      }, { mediaLimits: { maxImageBytes: 100_000, maxImagesPerRequest: 12, maxRequestBodyBytes: 1000 } });
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(calls, 1, "the oversized body is degraded before the single request");
    assert.equal(captured.includes("image_url"), false);
    assert.match(captured, /history_image_dropped/);
    const degraded = events.find((event) => event.type === "media_degraded");
    assert.equal(degraded?.reason, "request_body_too_large");
  } finally {
    cleanup(root);
  }
});

test("B4: a body over the limit because of the person's own picture is refused before sending", async () => {
  const root = tmp("nexon-b4-body-own-");
  try {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      user([{ type: "text", text: "look" }, picture("A".repeat(5000))]),
    ];
    let calls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
    }) as typeof fetch;
    try {
      const provider = new OpenAIJsonProvider({ apiKey: null, baseUrl: "https://example.test/v1", model: "test" });
      await assert.rejects(
        () => provider.chat(messages, [], testConfig(root), undefined, {
          mediaLimits: { maxImageBytes: 100_000, maxImagesPerRequest: 12, maxRequestBodyBytes: 1000 },
        }),
        /cannot be sent/,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(calls, 0, "nothing is sent when the person's own picture cannot fit");
  } finally {
    cleanup(root);
  }
});

test("B4: a 413 on a request whose only picture is the person's own is not answered by dropping it", async () => {
  const root = tmp("nexon-b4-413-own-");
  try {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      user([{ type: "text", text: "look" }, picture("AAAA")]),
    ];
    let calls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { type: "request_too_large", message: "payload too large" } }), { status: 413 });
    }) as typeof fetch;
    try {
      const provider = new OpenAIJsonProvider({ apiKey: null, baseUrl: "https://example.test/v1", model: "test" });
      await assert.rejects(
        () => provider.chat(messages, [], testConfig(root), undefined, {
          mediaLimits: { maxImageBytes: 100_000, maxImagesPerRequest: 12, maxRequestBodyBytes: 1_000_000 },
        }),
        /413/,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(calls, 1, "the person's own picture is not dropped to resend");
  } finally {
    cleanup(root);
  }
});

test("B4: media limits validate, resolve, and the HTTP settings route reads them back", async () => {
  assert.deepEqual(resolveMediaLimits({}), {
    maxImageBytes: 20 * 1024 * 1024,
    maxImagesPerRequest: 12,
    maxRequestBodyBytes: 32 * 1024 * 1024,
  });
  assert.equal(validateMediaSetting(MEDIA_SETTING_KEYS.maxImageBytes, 0).ok, false);
  assert.equal(validateMediaSetting(MEDIA_SETTING_KEYS.maxImageBytes, 1.5).ok, false);
  assert.equal(validateMediaSetting(MEDIA_SETTING_KEYS.maxImagesPerRequest, "abc").ok, false);
  assert.deepEqual(validateMediaSetting(MEDIA_SETTING_KEYS.maxImagesPerRequest, "4"), { ok: true, value: 4 });
  assert.deepEqual(validateMediaSetting(MEDIA_SETTING_KEYS.maxImageBytes, null), { ok: true, value: null });
  assert.equal(attachmentDegradeReason(
    { kind: "image", mime: "image/png", bytes: 50 },
    { takesImages: true, maxImageBytes: 10 },
  ), "image_too_large");

  const home = tmp("nexon-b4-http-home-");
  const cwd = tmp("nexon-b4-http-cwd-");
  const running = await startServer({ store: new SessionStore(home), cwd, mcp: false });
  const url = new URL(running.url);
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${url.origin}${route}`, {
      method,
      headers: { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const initial = await call("GET", "/api/settings");
    const values = initial.body.values as Record<string, unknown>;
    assert.equal(values.media_max_image_bytes, 20 * 1024 * 1024);
    assert.equal(values.media_max_images_per_request, 12);
    assert.equal(values.media_max_request_body_bytes, 32 * 1024 * 1024);

    for (const [key, value] of [
      ["media_max_image_bytes", 0],
      ["media_max_images_per_request", -1],
      ["media_max_request_body_bytes", "not-a-number"],
      ["media_max_images_per_request", 1.5],
    ] as const) {
      const refused = await call("POST", "/api/settings", { key, value });
      assert.equal(refused.status, 400, `${key}=${String(value)} refused`);
    }
    assert.equal(loadSettings(home).media_max_image_bytes, undefined, "a refused write stores nothing");

    const saved = await call("POST", "/api/settings", { key: "media_max_image_bytes", value: 1234 });
    assert.equal(saved.status, 200);
    assert.equal((saved.body.values as Record<string, unknown>).media_max_image_bytes, 1234);
    assert.equal(loadSettings(home).media_max_image_bytes, 1234);

    const savedString = await call("POST", "/api/settings", { key: "media_max_images_per_request", value: "4" });
    assert.equal(savedString.status, 200);
    assert.equal((savedString.body.values as Record<string, unknown>).media_max_images_per_request, 4);

    const cleared = await call("POST", "/api/settings", { key: "media_max_image_bytes", value: null });
    assert.equal(cleared.status, 200);
    assert.equal((cleared.body.values as Record<string, unknown>).media_max_image_bytes, 20 * 1024 * 1024);
  } finally {
    running.hub.close();
    running.http.close();
    cleanup(home, cwd);
  }
});

test("B4: degradation enters the thread as a note with its enumerated reason", () => {
  const rows = reduceEvent([], {
    type: "media_degraded", source: "request", reason: "request_body_too_large", omitted: 2,
  }, false);
  const note = rows.at(-1) as Extract<Item, { kind: "note" }> | undefined;
  assert.equal(note?.kind, "note");
  assert.equal(note?.note, "media-degraded");
  assert.equal(note?.reason, "request_body_too_large");
  assert.equal(note?.count, 2);
});

test("B4: the new settings and app strings exist in all six languages", () => {
  const settingsKeys = [
    "cardAttachments", "mediaImageMaxBytes", "mediaImageMaxBytesHint",
    "mediaImagesPerRequest", "mediaImagesPerRequestHint",
    "mediaRequestBodyBytes", "mediaRequestBodyBytesHint",
  ] as const;
  for (const locale of SETTINGS_LOCALES) {
    for (const key of settingsKeys) {
      assert.ok(SETTINGS_STRINGS[locale][key]?.trim().length, `${locale}.${key} is present`);
    }
  }
  for (const locale of LOCALES) {
    const app = DICTIONARIES[locale].app;
    for (const key of ["mediaDegradedNote", "mediaDegradedAttachment", "mediaRequestLabel"] as const) {
      assert.ok(String(app[key] ?? "").trim().length, `${locale}.${key} is present`);
    }
    assert.ok(String(app.attachmentsTooLarge).includes("{size}"), `${locale}.attachmentsTooLarge keeps {size}`);
  }
});
