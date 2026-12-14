import assert from "node:assert/strict";
import { test } from "node:test";

import { remotePathWithin, runRemoteRead, runRemoteWrite } from "../src/tools/remote-fs.js";

/**
 * The far side's folder boundary: a path that escapes the connection's folder is refused before
 * anything is sent, and a credential-shaped name is refused even inside it.
 */

test("remotePathWithin keeps every spelling inside the connection folder", () => {
  const root = "/srv/app";
  assert.equal(remotePathWithin(root, "src/index.ts"), "/srv/app/src/index.ts");
  assert.equal(remotePathWithin(root, "./src/../notes.txt"), "/srv/app/notes.txt");
  assert.equal(remotePathWithin(root, "/srv/app/data/x.txt"), "/srv/app/data/x.txt");
  assert.equal(remotePathWithin(root, "../etc/passwd"), null);
  assert.equal(remotePathWithin(root, "src/../../etc/passwd"), null);
  assert.equal(remotePathWithin(root, "/etc/passwd"), null);
  assert.equal(remotePathWithin(root, "/srv/other/x.txt"), null);
  assert.equal(remotePathWithin(root, ""), null);
  assert.equal(remotePathWithin(root, "a\0b"), null);
  assert.equal(remotePathWithin("/srv/app/", "x.txt"), "/srv/app/x.txt", "a trailing slash on the folder is one folder");
});

test("a credential-shaped remote path is refused without connecting", async () => {
  const target = { alias: "user@127.0.0.1", remoteCwd: "/srv/app" };
  const read = await runRemoteRead(target, { path: ".env" });
  assert.equal(read.ok, false);
  assert.match(read.text, /credential/);
  const write = await runRemoteWrite(target, { path: "id_rsa", content: "x" });
  assert.equal(write.ok, false);
  assert.match(write.text, /credential/);
});
