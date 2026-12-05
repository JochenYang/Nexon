import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AttachmentStore, sniffMime } from "../src/attachments.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { SessionStore } from "../src/session.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-attach-"));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);

function attachDir(dir: string): string {
  return path.resolve(dir, "attachments");
}

test("attachments: add/list/get/remove round-trip and safe file names", () => {
  const dir = tmp();
  try {
    const store = new AttachmentStore(dir);
    const first = store.add("hello.txt", Buffer.from("hi"));
    assert.equal(first.name, "hello.txt");
    assert.equal(first.mime, "text/plain");
    assert.equal(first.kind, "text");
    assert.equal(first.bytes, 2);
    assert.equal(store.list().length, 1);
    assert.deepEqual(store.get(first.id), first);
    assert.equal(fs.existsSync(first.path), true);

    assert.equal(store.remove(first.id), true);
    assert.equal(store.get(first.id), null);
    assert.equal(store.remove(first.id), false);

    // Same name gets a numeric suffix instead of overwriting.
    const a = store.add("same.txt", "aGk=");
    const b = store.add("same.txt", "aGk=");
    assert.equal(a.name, "same.txt");
    assert.equal(b.name, "same-1.txt");
    assert.notEqual(a.path, b.path);
    assert.equal(fs.readFileSync(a.path, "utf8"), "hi");

    const root = attachDir(dir);
    const hostile = ["../evil.png", "/etc/passwd", "C:\\Windows\\evil.png", "..\\..\\x.txt", "..", "../../"];
    for (const name of hostile) {
      const item = store.add(name, "aGk=");
      const resolved = path.resolve(item.path);
      assert.ok(resolved.startsWith(root + path.sep), `${name} stayed inside ${root}`);
      assert.ok(!item.name.includes("/") && !item.name.includes("\\"), `${name} -> ${item.name} has no separators`);
      assert.notEqual(item.name, "..");
      assert.notEqual(item.name, ".");
    }
    assert.equal(store.list().length, 2 + hostile.length);
  } finally {
    cleanup(dir);
  }
});

test("attachments: size, count, data URL and invalid base64", () => {
  const sizeDir = tmp();
  const countDir = tmp();
  const urlDir = tmp();
  try {
    const small = new AttachmentStore(sizeDir, { maxBytes: 3 });
    assert.throws(() => small.add("big.txt", Buffer.from("1234")), /over the 3-byte limit/);
    assert.equal(small.list().length, 0, "a rejected upload leaves no record");

    const two = new AttachmentStore(countDir, { maxCount: 2 });
    two.add("a.txt", Buffer.from("a"));
    two.add("b.txt", Buffer.from("b"));
    assert.throws(() => two.add("c.txt", Buffer.from("c")), /Attachment limit reached/);

    const store = new AttachmentStore(urlDir);
    const b64 = PNG.toString("base64");
    const fromUrl = store.add("pic.png", `data:image/png;base64,${b64}`);
    assert.equal(fromUrl.mime, "image/png");
    assert.equal(fromUrl.kind, "image");
    assert.equal(fromUrl.bytes, PNG.length);
    assert.deepEqual(fs.readFileSync(fromUrl.path), PNG);

    const multiline = `${b64.slice(0, 8)}\n${b64.slice(8)}`;
    const wrapped = store.add("wrapped.png", `data:image/png;base64,${multiline}`);
    assert.deepEqual(fs.readFileSync(wrapped.path), PNG);

    assert.throws(() => store.add("bad.txt", "not base64!!"), /Invalid base64/);
    assert.throws(() => store.add("bad2.txt", "data:text/plain,hello"), /base64/);
    assert.throws(() => new AttachmentStore(path.join(urlDir, "invalid-limits"), { maxBytes: -1 }), /positive integer/);
  } finally {
    cleanup(sizeDir);
    cleanup(countDir);
    cleanup(urlDir);
  }
});

test("sniffMime: extension, declared MIME, magic bytes and unknown fallback", () => {
  assert.equal(sniffMime("photo.png"), "image/png");
  assert.equal(sniffMime("PHOTO.PNG"), "image/png");
  assert.equal(sniffMime("notes.md"), "text/markdown");
  assert.equal(sniffMime("data.json"), "application/json");
  assert.equal(sniffMime("archive.zip"), "application/zip");
  assert.equal(sniffMime("mystery.zzz"), "application/octet-stream");
  assert.equal(sniffMime("mystery.zzz", undefined, PNG), "image/png");
  assert.equal(sniffMime("notes.txt", "application/json; charset=utf-8"), "application/json");
  assert.equal(sniffMime("notes.txt", "not a mime"), "text/plain", "invalid declaration falls back to extension");
  assert.equal(sniffMime("drawing.svg"), "image/svg+xml", "SVG keeps its real MIME type");

  const dir = tmp();
  try {
    const store = new AttachmentStore(dir);
    const svg = store.add("drawing.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
    assert.equal(svg.mime, "image/svg+xml");
    assert.equal(svg.kind, "text", "SVG is treated as text, never as an image_url");
    const parts = store.contentParts("look");
    assert.equal(parts.some((part) => part.type === "image_url"), false);
  } finally {
    cleanup(dir);
  }
});

test("attachments: SVG bytes beat a declared image MIME and never reach an image_url", () => {
  const dir = tmp();
  try {
    const store = new AttachmentStore(dir, { maxCount: 32 });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${svg}`;
    const bom = `\uFEFF\n  ${svg}`;

    const declared = store.add("fake.png", Buffer.from(svg), "image/png");
    assert.equal(declared.mime, "image/png", "the declared MIME is still recorded");
    assert.equal(declared.kind, "text", "SVG bytes win over a declared image MIME");

    const fromUrl = store.add("fake-url.png", `data:image/png;base64,${Buffer.from(svg).toString("base64")}`);
    assert.equal(fromUrl.kind, "text", "a data: URL cannot smuggle SVG in as an image");
    assert.equal(store.add("prologue.png", Buffer.from(xml), "image/png").kind, "text", "<?xml … <svg counts");
    assert.equal(store.add("bom.png", Buffer.from(bom), "image/png").kind, "text", "BOM and leading whitespace count");
    assert.equal(store.add("comment.png", Buffer.from(`<!-- note -->${svg}`), "image/jpeg").kind, "text");
    // A re-encoded SVG is still never an image, and is not inlined as mojibake either.
    assert.equal(store.add("utf16.png", Buffer.from(svg, "utf16le"), "image/png").kind, "file");

    // Real image bytes stay images.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const gif = Buffer.from("GIF89a");
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBP")]);
    assert.equal(store.add("real.png", PNG, "image/png").kind, "image");
    assert.equal(store.add("real.jpg", jpeg, "image/jpeg").kind, "image");
    assert.equal(store.add("real.gif", gif, "image/gif").kind, "image");
    assert.equal(store.add("real.webp", webp, "image/webp").kind, "image");
    assert.equal(store.add("declared.svg", PNG, "image/svg+xml").kind, "text", "a declared SVG MIME stays text");

    // A declared text MIME must still not make binary content inline as text.
    assert.equal(store.add("binary.txt", Buffer.from([0x00, 0x01, 0x02]), "text/plain").kind, "file");

    const parts = store.contentParts("look");
    const images = parts.filter((part) => part.type === "image_url");
    assert.equal(images.length, 4, "only the four real images become image_url parts");
    assert.ok(
      parts.some((part) => part.type === "text" && part.text.includes("<script>alert(1)</script>")),
      "SVG reaches the model as text, never as an image data URL",
    );
    assert.equal(parts.length, 1 + store.list().length, "one part per attachment, in insertion order");
  } finally {
    cleanup(dir);
  }
});

test("attachments: a stored kind claiming image cannot turn SVG bytes into an image_url", () => {
  const dir = tmp();
  try {
    const attachments = attachDir(dir);
    fs.mkdirSync(attachments, { recursive: true });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const file = path.join(attachments, "spoofed.png");
    fs.writeFileSync(file, svg, "utf8");
    // An index entry written by an older version, or edited by hand.
    fs.writeFileSync(
      path.join(attachments, ".index.json"),
      JSON.stringify([
        {
          id: "spoofed",
          name: "spoofed.png",
          path: file,
          bytes: Buffer.byteLength(svg),
          mime: "image/png",
          kind: "image",
          createdAt: Date.now(),
        },
      ]),
      "utf8",
    );

    const store = new AttachmentStore(dir);
    assert.equal(store.list().length, 1);
    const parts = store.contentParts("");
    assert.equal(
      parts.some((part) => part.type === "image_url"),
      false,
      "the persisted kind must not force an image data URL",
    );
    assert.ok(parts.some((part) => part.type === "text" && part.text.includes("<script>alert(1)</script>")));
  } finally {
    cleanup(dir);
  }
});

test("contentParts: text first, image data URL, inline text with truncation, binary path", () => {
  const dir = tmp();
  try {
    const store = new AttachmentStore(dir, { maxTextChars: 10 });
    const note = store.add("note.txt", Buffer.from("0123456789ABCDEF"));
    const image = store.add("pic.png", PNG);
    const binary = store.add("data.bin", Buffer.from([0, 1, 2, 3]));

    const pure = new AttachmentStore(path.join(dir, "pure"));
    assert.deepEqual(pure.contentParts("only text"), [{ type: "text", text: "only text" }]);

    const parts = store.contentParts("prompt");
    assert.equal(parts.length, 4);
    const head = parts[0];
    assert.equal(head.type, "text");
    assert.equal(head.type === "text" ? head.text : "", "prompt", "the person's text comes first");

    const imagePart = parts.find((part) => part.type === "image_url");
    assert.ok(imagePart && imagePart.type === "image_url");
    assert.ok(imagePart.image_url.url.startsWith("data:image/png;base64,"));
    assert.equal(imagePart.image_url.url, `data:image/png;base64,${PNG.toString("base64")}`);
    assert.equal(imagePart.image_url.detail, "auto");

    const notePart = parts.find((part) => part.type === "text" && part.text.includes(note.name));
    assert.ok(notePart && notePart.type === "text");
    assert.ok(notePart.text.includes("0123456789"));
    assert.ok(!notePart.text.includes("ABCDEF"), "only maxTextChars characters are inlined");
    assert.match(notePart.text, /truncated/i);

    const binaryPart = parts.find((part) => part.type === "text" && part.text.includes(binary.name));
    assert.ok(binaryPart && binaryPart.type === "text");
    assert.ok(binaryPart.text.includes(binary.path), "binary content is referenced by path");
    assert.match(binaryPart.text, /bash/);

    assert.equal(image.kind, "image");
    assert.equal(binary.kind, "file");
    assert.equal(note.kind, "text");
  } finally {
    cleanup(dir);
  }
});

/** A provider that answers at once, so a controller turn needs no network. */
class TextProvider implements Provider {
  async chat(
    _messages: ChatMessage[],
    _tools: unknown[],
    _cfg: unknown,
    onEvent?: (event: unknown) => void,
  ): Promise<ModelReply> {
    onEvent?.({ type: "delta", text: "ok" });
    return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
  }
}

test("controller: sending clears the pending attachments and tells the page", async () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "cwd");
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const store = new SessionStore(home);
    const record = store.create(cwd);
    const controller = new SessionController({ id: record.id, cwd, store, provider: new TextProvider() });
    try {
      const events: UiEvent[] = [];
      const idle = new Promise<void>((resolve) => {
        const off = controller.subscribe((event) => {
          events.push(event);
          if (event.type === "idle") {
            off();
            resolve();
          }
        });
      });

      controller.addAttachment("note.txt", Buffer.from("hi"));
      assert.equal(controller.attachments().pending.length, 1);
      assert.equal(controller.send("hello").result, "sent");
      await idle;

      const changed = events.filter((event) => event.type === "attachments_changed");
      assert.ok(changed.length >= 2, "adding and sending both report the pending list");
      assert.deepEqual(changed[changed.length - 1]?.pending, [], "the page is told the badge is empty");
      assert.deepEqual(controller.attachments().pending, []);
    } finally {
      controller.close();
    }
  } finally {
    cleanup(dir);
  }
});
