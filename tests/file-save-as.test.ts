import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeResponseToFile } from "../desktop/file-export.js";

const tempDirs: string[] = [];

test("writeResponseToFile writes original bytes (binary, CJK filename, empty file) and refuses non-ok responses", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-file-export-"));
  tempDirs.push(root);
  try {
    // 4 MiB binary payload with NUL and 0xff bytes — byte-identical copy, never truncated text.
    const big = Buffer.alloc(4 * 1024 * 1024 + 37, 0xab);
    big[0] = 0;
    big[big.length - 1] = 0xff;
    const dest = path.join(root, "导出 结果.bin");
    await writeResponseToFile(new Response(big, { status: 200 }), dest);
    const written = fs.readFileSync(dest);
    assert.equal(written.length, big.length);
    assert.ok(written.equals(big));

    // Zero-byte file.
    const emptyDest = path.join(root, "empty.txt");
    await writeResponseToFile(new Response(new Uint8Array(0), { status: 200 }), emptyDest);
    assert.equal(fs.statSync(emptyDest).size, 0);

    // Non-OK response leaves no partial destination file.
    const failDest = path.join(root, "should-not-exist.txt");
    await assert.rejects(() => writeResponseToFile(new Response("Forbidden", { status: 403 }), failDest), /403|Forbidden/);
    assert.equal(fs.existsSync(failDest), false);
  } finally {
    for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("Electron IPC, preload bridge and packaging whitelist wire file:save-as", () => {
  const main = fs.readFileSync("desktop/app-main.js", "utf8");
  const preload = fs.readFileSync("desktop/preload.js", "utf8");
  const yml = fs.readFileSync("electron-builder.yml", "utf8");
  assert.match(main, /ipcMain\.handle\("file:save-as"/);
  assert.match(main, /dialog\.showSaveDialog/);
  assert.match(main, /assertTrusted\(event\)/);
  assert.match(preload, /saveFileAs/);
  assert.match(yml, /desktop\/file-export\.js/);
});
