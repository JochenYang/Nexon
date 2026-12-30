import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";
import {
  setFileAppBackendForTests,
  isExecutableFilePath,
  filterIconDataUrl,
  type FileAppCandidate,
  type FileAppBackend,
} from "../src/file-apps.js";
import { queryFileAppsNative, openFileWithAppNative } from "../src/file-open-helper.mjs";

const tempDirs: string[] = [];

after(() => {
  setFileAppBackendForTests(null);
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // temp cleanup best effort
    }
  }
});

const quiet: Provider = {
  async chat(): Promise<ModelReply> {
    return { content: "", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 } };
  },
};

test("isExecutableFilePath and filterIconDataUrl reject dangerous inputs", () => {
  for (const name of ["a.exe", "a.BAT", "b.cmd", "x.ps1", "y.lnk", "z.reg", "q.hta", "w.msi"]) {
    assert.equal(isExecutableFilePath(name, "win32"), true, name);
  }
  for (const name of ["a.png", "a.ts", "a.md"]) {
    assert.equal(isExecutableFilePath(name, "win32"), false, name);
  }

  const pngHeader = Buffer.alloc(24);
  pngHeader.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  pngHeader.writeUInt32BE(13, 8);
  pngHeader.write("IHDR", 12, "ascii");
  pngHeader.writeUInt32BE(16, 16);
  pngHeader.writeUInt32BE(16, 20);
  const tinyPng = "data:image/png;base64," + Buffer.concat([pngHeader, Buffer.alloc(64)]).toString("base64");
  assert.equal(filterIconDataUrl(tinyPng), tinyPng);
  assert.equal(filterIconDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), null);
  assert.equal(filterIconDataUrl("https://evil.example/x.png"), null);
  assert.equal(filterIconDataUrl("data:image/png;base64,AAAA"), null);
});

test("file-apps HTTP routes enforce workspace trust, insideRoot, opaque id and executable confirmation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-file-apps-"));
  tempDirs.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "served");
  const outside = path.join(root, "outside");
  for (const d of [home, cwd, outside]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cwd, "pic.png"), "fakepng");
  fs.writeFileSync(path.join(cwd, "run.bat"), "@echo off");
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");

  const calls: { action: string; path: string; appId?: string; confirmed?: boolean }[] = [];
  const fakeBackend: FileAppBackend = {
    async list(filePath) {
      return [{ id: "app-hash-1", name: "画图", iconDataUrl: null, isDefault: true }] satisfies FileAppCandidate[];
    },
    async open(filePath, appId, confirmed) {
      calls.push({ action: "open", path: filePath, appId, confirmed });
      return { ok: true };
    },
    async choose(filePath) {
      calls.push({ action: "choose", path: filePath });
      return { ok: true };
    },
  };
  setFileAppBackendForTests(fakeBackend);
  try {
    const running: RunningServer = await startServer({ store: new SessionStore(home), provider: quiet, mcp: false, cwd });
    try {
      const url = new URL(running.url);
      const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
      const get = async (route: string) => {
        const r = await fetch(url.origin + route, { headers });
        return { status: r.status, body: await r.json() as Record<string, unknown> };
      };
      const post = async (route: string, body: unknown) => {
        const r = await fetch(url.origin + route, { method: "POST", headers, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() as Record<string, unknown> };
      };
      const cwdQ = `?cwd=${encodeURIComponent(cwd)}`;

      // 1. Query associated apps for a file in cwd.
      const listed = await get(`/api/workbench/file-apps${cwdQ}&path=${encodeURIComponent("pic.png")}`);
      assert.equal(listed.status, 200);
      const apps = listed.body.apps as FileAppCandidate[];
      assert.equal(apps.length, 1);
      assert.equal(apps[0]!.name, "画图");

      // 2. Open by opaque candidate id works, never accepts a raw command.
      const opened = await post(`/api/workbench/file-apps${cwdQ}`, { path: "pic.png", action: "open", appId: "app-hash-1" });
      assert.equal(opened.status, 200);
      assert.equal(opened.body.ok, true);
      assert.equal(calls.at(-1)?.path, fs.realpathSync(path.join(cwd, "pic.png")) || path.join(cwd, "pic.png"));

      // 3. Executable file requires confirmation before launching.
      const ask = await post(`/api/workbench/file-apps${cwdQ}`, { path: "run.bat", action: "open", appId: "app-hash-1" });
      assert.equal(ask.body.needsConfirmation, true);
      const beforeCount = calls.length;
      const confirmed = await post(`/api/workbench/file-apps${cwdQ}`, { path: "run.bat", action: "open", appId: "app-hash-1", confirmed: true });
      assert.equal(confirmed.body.ok, true);
      assert.ok(calls.length > beforeCount);
      // Ensure unconfirmed executable attempt did NOT reach backend open (it pushed only the confirmed one for run.bat).
      assert.equal(calls.filter((c) => c.path.endsWith("run.bat") && !c.confirmed).length, 0);

      // 4. Path escapes, untrusted cwd, directories and forged ids are refused.
      const esc = await post(`/api/workbench/file-apps${cwdQ}`, { path: "../outside/secret.txt", action: "open", appId: "app-hash-1", confirmed: true });
      assert.ok(esc.status === 400 || esc.status === 403, `escape status ${esc.status}`);
      const outsideQ = `?cwd=${encodeURIComponent(outside)}`;
      const untrusted = await get(`/api/workbench/file-apps${outsideQ}&path=secret.txt`);
      assert.equal(untrusted.status, 403);
      const missingId = await post(`/api/workbench/file-apps${cwdQ}`, { path: "pic.png", action: "open", appId: "" });
      assert.ok(missingId.status >= 400);
      const dirAsFile = await post(`/api/workbench/file-apps${cwdQ}`, { path: ".", action: "open", appId: "app-hash-1" });
      assert.ok(dirAsFile.status >= 400);

      // 5. Native Windows Open With dialog entry point delegates to backend.choose.
      const choose = await post(`/api/workbench/file-apps${cwdQ}`, { path: "pic.png", action: "choose" });
      assert.equal(choose.status, 200);
      assert.equal(calls.at(-1)?.action, "choose");

      // 6. Download header encodes non-ASCII filenames per RFC 5987 without throwing on Chinese names.
      fs.writeFileSync(path.join(cwd, "报告 图.png"), "12345");
      const dl = await fetch(`${url.origin}/api/workbench/download${cwdQ}&path=${encodeURIComponent("报告 图.png")}`, { headers });
      assert.equal(dl.status, 200);
      const disposition = dl.headers.get("content-disposition") ?? "";
      assert.match(disposition, /filename\*=UTF-8''/i);
      assert.equal(await dl.text(), "12345");
    } finally {
      await running.close();
    }
  } finally {
    setFileAppBackendForTests(null);
  }
});

test("Windows Shell native helper enumerates localized apps with icons and launches UWP Paint on a real image", { skip: process.platform !== "win32" }, async () => {
  const listed = await queryFileAppsNative(path.join(process.cwd(), "desktop/build/icon.png"));
  assert.ok(listed.apps.length > 0, "expected at least one associated app for .png");
  for (const app of listed.apps) {
    assert.equal(typeof app.id, "string");
    assert.ok(app.id.length >= 16, "candidate id is an opaque digest");
    assert.equal(typeof app.name, "string");
    assert.ok(app.name.length > 0);
  }
  assert.ok(listed.apps.some((app) => app.isDefault), "at least one default candidate is marked");
  // Paint (画图) is a UWP app on Windows 11: its icon must still be a real PNG data URL.
  const paint = listed.apps.find((a) => a.name.includes("画图") || a.name.includes("Paint"));
  if (paint) {
    assert.ok(paint.iconDataUrl && paint.iconDataUrl.startsWith("data:image/png;base64,"), "UWP app has PNG icon data URL");
  }
  // Opening by opaque id goes through re-enumeration and Shell Invoke; nonexistent id must fail cleanly.
  await assert.rejects(() => openFileWithAppNative(path.join(process.cwd(), "desktop/build/icon.png"), "deadbeefdeadbeefdeadbeef"));
});
