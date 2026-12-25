import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Transcript } from "../src/transcript.js";
import type { ChatMessage } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function pngDataUrl(bytes: Buffer): string {
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

function imageUrlAt(transcript: Transcript, index: number): string {
  const content = transcript.get()[index]?.content;
  assert.ok(Array.isArray(content), "message content is an array");
  const part = content.find((entry) => entry.type === "image_url");
  assert.ok(part && part.type === "image_url", "message has an image_url part");
  return part.image_url.url;
}

test("transcript storage: base64 images are externalized and round-trip exactly", () => {
  const dir = tmp("nexon-transcript-media-");
  try {
    const file = path.join(dir, "transcript.json");
    const imageBytes = crypto.randomBytes(200 * 1024);
    const imageUrl = pngDataUrl(imageBytes);
    const messages: ChatMessage[] = [
      { role: "system", content: "system prompt" },
      {
        role: "user",
        content: [
          { type: "text", text: "look at this" },
          { type: "image_url", image_url: { url: imageUrl } },
        ],
      },
      ...Array.from({ length: 100 }, (_, index): ChatMessage => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `message ${index} ${"x".repeat(20)}`,
      })),
    ];

    const t = new Transcript(file, messages);
    t.save();

    const raw = fs.readFileSync(file, "utf8");
    assert.equal(raw.includes("data:image/"), false, "no inline image payload reaches the transcript file");
    assert.ok(Buffer.byteLength(raw, "utf8") < 50 * 1024, `transcript stays small (got ${Buffer.byteLength(raw, "utf8")} bytes)`);

    const mediaDir = path.join(dir, "log", "media");
    const mediaFiles = fs.readdirSync(mediaDir);
    assert.equal(mediaFiles.length, 1);
    assert.match(mediaFiles[0] ?? "", /^transcript-[a-f0-9]{32}\.png$/);
    assert.deepEqual(fs.readFileSync(path.join(mediaDir, mediaFiles[0] ?? "")), imageBytes);

    const loaded = Transcript.load(file);
    assert.equal(imageUrlAt(loaded, 1), imageUrl, "the original data URI is restored character for character");
    assert.equal(loaded.get().length, messages.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("transcript storage: legacy inline base64 transcripts still load and are not treated as edited", () => {
  const dir = tmp("nexon-transcript-legacy-");
  try {
    const file = path.join(dir, "transcript.json");
    const imageUrl = pngDataUrl(crypto.randomBytes(4096));
    const legacy: ChatMessage[] = [
      { role: "system", content: "s" },
      { role: "user", content: [{ type: "image_url", image_url: { url: imageUrl } }] },
    ];
    // Old format: indented JSON with the data URI embedded.
    fs.writeFileSync(file, JSON.stringify(legacy, null, 1) + "\n", "utf8");

    const t = Transcript.load(file);
    assert.equal(imageUrlAt(t, 1), imageUrl);
    assert.equal(t.adoptEdit(), false, "loading our own file is not an external edit");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("transcript storage: adoptEdit skips reading unchanged files and adopts real external writes", () => {
  const dir = tmp("nexon-transcript-stat-");
  try {
    const file = path.join(dir, "transcript.json");
    const messages: ChatMessage[] = [
      { role: "system", content: "s" },
      ...Array.from({ length: 20 }, (_, index): ChatMessage => ({
        role: "user",
        content: `text-${index}`,
      })),
    ];
    const t = new Transcript(file, messages);
    t.save();

    const target = fs as unknown as { readFileSync: (...args: unknown[]) => unknown };
    const original = target.readFileSync;
    let reads = 0;
    target.readFileSync = (...args: unknown[]) => {
      reads++;
      return (original as (...a: unknown[]) => unknown).apply(fs, args);
    };
    try {
      for (let i = 0; i < 10; i++) assert.equal(t.adoptEdit(), false);
      assert.equal(reads, 0, "unchanged file is rejected from stat alone, with no readFileSync");

      // Same length, different text: only stat separates this external edit from our write.
      const disk = fs.readFileSync(file, "utf8");
      const edited = disk.replace('"text-0"', '"TEXT-0"');
      assert.notEqual(edited, disk);
      assert.equal(Buffer.byteLength(edited), Buffer.byteLength(disk));
      fs.writeFileSync(file, edited, "utf8");
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(file, future, future);
      assert.equal(t.adoptEdit(), true, "external edit is adopted");
      assert.equal(t.get()[1]?.content, "TEXT-0");
    } finally {
      target.readFileSync = original;
    }

    const beforeInvalid = JSON.stringify(t.get());
    fs.writeFileSync(file, "{ not json", "utf8");
    const later = new Date(Date.now() + 4000);
    fs.utimesSync(file, later, later);
    assert.equal(t.adoptEdit(), false, "invalid JSON is ignored");
    assert.equal(JSON.stringify(t.get()), beforeInvalid, "state preserved");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("transcript storage: saved file is compact JSON with a single trailing newline", () => {
  const dir = tmp("nexon-transcript-compact-");
  try {
    const file = path.join(dir, "transcript.json");
    const messages: ChatMessage[] = [
      { role: "system", content: "s" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ];
    new Transcript(file, messages).save();

    const raw = fs.readFileSync(file, "utf8");
    assert.equal(raw.endsWith("\n"), true);
    assert.equal(raw.split("\n").length, 2, "no multi-line indentation, only the trailing newline");
    assert.equal(raw.includes("\n "), false);
    assert.deepEqual(JSON.parse(raw), messages);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("transcript storage: media placeholders with traversal paths are never resolved", () => {
  const dir = tmp("nexon-transcript-traversal-");
  try {
    const file = path.join(dir, "transcript.json");
    const placeholders = [
      "nexon-media:../../../etc/passwd",
      "nexon-media:..%2f..%2fetc%2fpasswd",
      "nexon-media:/etc/passwd",
      "nexon-media:transcript-0123456789abcdef0123456789abcdef.png",
    ];
    const transcript: ChatMessage[] = [
      { role: "system", content: "s" },
      {
        role: "user",
        content: placeholders.map((url) => ({ type: "image_url" as const, image_url: { url } })),
      },
    ];
    fs.writeFileSync(file, JSON.stringify(transcript), "utf8");

    const target = fs as unknown as { readFileSync: (...args: unknown[]) => unknown };
    const original = target.readFileSync;
    let reads = 0;
    target.readFileSync = (...args: unknown[]) => {
      reads++;
      return (original as (...a: unknown[]) => unknown).apply(fs, args);
    };
    try {
      const loaded = Transcript.load(file);
      const content = loaded.get()[1]?.content;
      assert.ok(Array.isArray(content));
      const urls = content.map((part) => (part.type === "image_url" ? part.image_url.url : ""));
      for (const u of urls) {
        assert.match(u, /^data:image\/png;base64,/, "unresolvable placeholders become a safe inline blank PNG, never raw nexon-media URLs or outside file bytes");
      }
      // One read for the transcript itself and one attempted read for the missing well-formed name;
      // traversal names must not touch the filesystem at all.
      assert.equal(reads, 2);
    } finally {
      target.readFileSync = original;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
