import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_PREVIEW_HISTORY, currentPreviewPath, pushPreviewHistory, stepPreviewHistory,
} from "../desktop/renderer/src/lib/preview-history.js";

test("opening files builds a history; reopening the current file does not duplicate it", () => {
  let history = { paths: [] as string[], index: -1 };
  history = pushPreviewHistory(history, "a.txt");
  history = pushPreviewHistory(history, "b.txt");
  history = pushPreviewHistory(history, "b.txt");
  assert.deepEqual(history, { paths: ["a.txt", "b.txt"], index: 1 });
  assert.equal(currentPreviewPath(history), "b.txt");
});

test("stepping back and then opening a new file drops the forward branch", () => {
  let history = { paths: ["a.txt", "b.txt", "c.txt"], index: 2 };
  history = stepPreviewHistory(history, -1);
  history = stepPreviewHistory(history, -1);
  assert.equal(currentPreviewPath(history), "a.txt");
  history = pushPreviewHistory(history, "d.txt");
  assert.deepEqual(history, { paths: ["a.txt", "d.txt"], index: 1 });
});

test("stepping past the ends leaves the history unchanged", () => {
  const history = { paths: ["a.txt"], index: 0 };
  assert.deepEqual(stepPreviewHistory(history, -1), history);
  assert.deepEqual(stepPreviewHistory(history, 1), history);
  const empty = { paths: [] as string[], index: -1 };
  assert.deepEqual(stepPreviewHistory(empty, 1), empty);
  assert.equal(currentPreviewPath(empty), null);
});

test("the history is capped without dropping the newest entry", () => {
  let history = { paths: [] as string[], index: -1 };
  for (let index = 0; index < MAX_PREVIEW_HISTORY + 5; index += 1) {
    history = pushPreviewHistory(history, `file-${index}.txt`);
  }
  assert.equal(history.paths.length, MAX_PREVIEW_HISTORY);
  assert.equal(history.index, MAX_PREVIEW_HISTORY - 1);
  assert.equal(history.paths[0], "file-5.txt");
  assert.equal(currentPreviewPath(history), `file-${MAX_PREVIEW_HISTORY + 4}.txt`);
});
