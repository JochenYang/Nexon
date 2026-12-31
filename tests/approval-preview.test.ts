import assert from "node:assert/strict";
import { test } from "node:test";

import { buildApprovalPreview, formatApprovalPreview } from "../src/approval-preview.js";

test("an approval preview clips each block and stops at 20 edits", () => {
  const write = buildApprovalPreview({
    name: "write",
    args: { path: "a.txt", content: "x".repeat(2500) },
  });
  assert.ok(write);
  assert.equal(write.kind, "write");
  assert.equal(write.blocks[0].after.length, 2000);
  assert.equal(write.truncated, true);
  assert.match(formatApprovalPreview(write), /预览已截断/);

  const edits = Array.from({ length: 25 }, (_, index) => ({
    oldText: `old ${index}`,
    newText: "n".repeat(2500),
  }));
  const edit = buildApprovalPreview({ name: "edit", args: { path: "b.txt", edits } });
  assert.ok(edit);
  assert.equal(edit.kind, "edit");
  assert.equal(edit.blocks.length, 20);
  assert.equal(edit.blocks[0].before, "old 0");
  assert.equal(edit.blocks[0].after.length, 2000);
  assert.equal(edit.truncated, true);

  assert.equal(buildApprovalPreview({ name: "read", args: { path: "a.txt" } }), undefined);
});

test("a mail send preview keeps recipients and attachments in their own block and shows both bodies", () => {
  const preview = buildApprovalPreview({
    name: "mail",
    args: {
      action: "send",
      to: ["alice@example.com"],
      cc: ["carol@example.com"],
      bcc: ["hidden@example.com"],
      subject: "Quarterly report",
      text: "plain body",
      html: "<p>html body</p>",
      attachments: [{ filename: "report.pdf", path: "out/report.pdf" }],
    },
  });
  assert.ok(preview);
  assert.equal(preview.kind, "mail");
  assert.equal(preview.blocks.length, 7);
  const header = preview.blocks.map((block) => block.after).join("\n");
  assert.match(header, /Bcc: hidden@example\.com/);
  assert.match(header, /Attachments: report\.pdf \(out\/report\.pdf\)/);
  assert.match(preview.blocks[5].after, /plain body/);
  assert.match(preview.blocks[6].after, /<p>html body<\/p>/);
  assert.equal(buildApprovalPreview({ name: "mail", args: { action: "search", query: "x" } }), undefined);
});
