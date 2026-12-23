import assert from "node:assert/strict";
import { test } from "node:test";
import { taskNoticePending } from "../desktop/renderer/src/lib/task-notices.js";

test("task notice: only a notice that is really owed reads as pending", () => {
  const ended = { status: "exited", notified: false };
  assert.equal(taskNoticePending(ended), true, "an ended task whose notice was never delivered is pending");
  assert.equal(taskNoticePending({ status: "running", notified: false }), false, "a running task has no notice yet");
  assert.equal(taskNoticePending({ ...ended, delivered: true }), false, "a task whose output the model read owes no notice");
  assert.equal(taskNoticePending({ ...ended, notified: true }), false, "a delivered notice is not pending");
  assert.equal(taskNoticePending({ ...ended, stopReason: "stopped_by_user" }), false, "a user stop is never announced");
  assert.equal(taskNoticePending({ ...ended, delivered: true, notified: undefined }), false, "a pre-latch record with delivered output owes nothing");
});
