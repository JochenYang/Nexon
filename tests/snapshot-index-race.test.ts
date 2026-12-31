import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SnapshotStore } from "../src/snapshots.js";

test("live diff during snapshot creation never reports tracked files as deleted", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-snap-index-"));
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  // Enough files to keep `git add -A` busy for several concurrent diff polls.
  for (let i = 0; i < 400; i += 1) {
    fs.writeFileSync(path.join(cwd, `file-${i}.txt`), `line one\nline two\n`);
  }
  const store = new SnapshotStore(path.join(root, "snapshots"), cwd);
  const first = await store.create("first");

  // Edit a file and start a new snapshot; poll live diffs against the first snapshot throughout.
  fs.writeFileSync(path.join(cwd, "file-10.txt"), "line one\nline two\nline three\n");
  const creating = store.create("second");
  let polls = 0;
  while (true) {
    const patch = await store.diffRangeAsync(first.id, null, "file-0.txt");
    assert.doesNotMatch(patch, /deleted file mode/, `snapshot ${first.id} file-0.txt must not be reported deleted`);
    polls += 1;
    const done = await Promise.race([creating.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 0))]);
    if (done) break;
    if (polls > 2000) throw new Error("snapshot creation never settled");
  }
  await creating;
  const after = await store.diffRangeAsync(first.id, null, "file-10.txt");
  assert.match(after, /\+line three/);
});
