import test from "node:test";
import assert from "node:assert/strict";
import { collectSessionImages, sameSessionImage } from "../desktop/renderer/src/lib/session-images.ts";

test("collects user attachments only when the message carried them and they are usable images", () => {
  const attachments = [
    { id: "a1", name: "shot.png", kind: "image" as const, bytes: 1234 },
    { id: "a2", name: "notes.txt", kind: "text" as const },
    { id: "a3", name: "broken.png", kind: "image" as const, degraded_reason: "too_large" },
    { id: "a4", name: "pending.png", kind: "image" as const },
  ];
  const items = [
    { id: "u1", kind: "user", text: "look", attachments: ["shot.png", "notes.txt", "broken.png"] },
  ];
  const images = collectSessionImages(items, attachments, "sess/1");
  assert.equal(images.length, 1);
  assert.equal(images[0].source, "user");
  assert.equal(images[0].name, "shot.png");
  assert.equal(images[0].src, "/api/sessions/sess%2F1/attachments/a1");
  assert.equal(images[0].bytes, 1234, "the attachment size travels to the gallery");
});

test("keeps user, tool and reply images in conversation order and drops duplicate sources", () => {
  const attachments = [{ id: "a1", name: "first.png", kind: "image" as const }];
  const items = [
    { id: "u1", kind: "user", text: "hi", attachments: ["first.png"] },
    {
      id: "t1",
      kind: "tool",
      command: "computer",
      description: "screenshot",
      target: "C:\\work\\shot.png",
      image: "data:image/png;base64,AAA",
      images: ["data:image/png;base64,AAA", "data:image/png;base64,BBB"],
    },
    { id: "a1", kind: "assistant", text: "Here: ![chart](data:image/png;base64,CCC)" },
    { id: "u2", kind: "user", text: "again", attachments: ["first.png"] },
  ];
  const images = collectSessionImages(items, attachments, "s1");
  assert.deepEqual(images.map((row) => row.source), ["user", "tool", "tool", "assistant"]);
  assert.deepEqual(images.map((row) => row.src), [
    "/api/sessions/s1/attachments/a1",
    "data:image/png;base64,AAA",
    "data:image/png;base64,BBB",
    "data:image/png;base64,CCC",
  ]);
  assert.equal(images[1].path, "C:\\work\\shot.png");
  assert.equal(images[2].path, undefined);
  assert.equal(images[1].alt, "screenshot");
  assert.equal(images[3].alt, "chart");
  assert.equal(images[1].bytes, 2, "a data URL reports its decoded byte length");
  assert.equal(images[3].bytes, 2);
});

test("skips non-image markdown targets and finds same picture by source or path", () => {
  const items = [
    { id: "a1", kind: "assistant", text: "![x](javascript:alert(1)) ![ok](https://example.test/a.png)" },
  ];
  const images = collectSessionImages(items, [], null);
  assert.equal(images.length, 1);
  assert.equal(images[0].src, "https://example.test/a.png");
  assert.equal(sameSessionImage({ src: "a" }, { src: "a" }), true);
  assert.equal(sameSessionImage({ path: "p" }, { path: "p" }), true);
  assert.equal(sameSessionImage({ src: "a" }, { path: "p" }), false);
});
