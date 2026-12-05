import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { homeInside } from "../src/controller.js";

/** Nexon's home as a path of the working folder, for the change card to leave out. */
function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("homeInside: the home inside the folder, the folder inside the home, the folder being the home", (t) => {
  const root = tmpDir("nexon-home-inside-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const project = path.join(root, "project");
  const home = path.join(project, ".nexon");
  fs.mkdirSync(home, { recursive: true });

  assert.equal(homeInside(project, home), ".nexon", "the home inside the folder is named by its path");
  assert.equal(homeInside(home, project), "", "a folder inside the home leaves the home out: it is not inside the folder");
  assert.equal(homeInside(project, project), ".", "the folder that is the home itself hides everything");
  assert.equal(homeInside(home, home), ".");
});

test("homeInside: a folder whose name merely starts with two dots is still inside", (t) => {
  const root = tmpDir("nexon-home-dots-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dotted = path.join(root, "..config");
  fs.mkdirSync(dotted);
  assert.equal(homeInside(root, dotted), "..config", "a name that starts with '..' is a folder of this one");
  assert.equal(homeInside(dotted, root), "", "the parent is outside");
});

test("homeInside: the same folder spelled another way is recognised", (t) => {
  const root = tmpDir("nexon-home-case-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const home = path.join(root, "NexonHome");
  fs.mkdirSync(home);
  // Another case for the same folder is the same folder on Windows, and on POSIX it is another one.
  const otherCase = path.join(root, "NEXONHOME");
  if (process.platform === "win32") {
    assert.equal(homeInside(root, otherCase), "NexonHome", "the real spelling is what is compared");
  }
  assert.equal(homeInside(root, home), "NexonHome");
  // A folder that is not there yet cannot be looked at; when its path lies inside, it is hidden
  // all the same, so that it is hidden from the moment it appears.
  assert.equal(homeInside(root, path.join(root, "missing")), "missing", "a folder not there yet is hidden by its path");
  assert.equal(homeInside(root, path.resolve(root, "..", "elsewhere")), "", "a folder outside is not hidden");
});
