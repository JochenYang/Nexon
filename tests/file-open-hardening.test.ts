import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";

import { writeResponseToFile } from "../desktop/file-export.js";
import { filterCandidatesForPurpose, filePurposeOf } from "../src/file-apps.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

const quiet: Provider = {
  async chat(): Promise<ModelReply> {
    return { content: "", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 } };
  },
};

const tempDirs: string[] = [];
after(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-hardening-${prefix}-`));
  tempDirs.push(d);
  return d;
}

test("packaged Windows precompiles and ships file-open-helper.exe via extraResources and prefers it at runtime", () => {
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts["build:core"] ?? "", /precompile-file-open-helper\.mjs/);
  const yml = fs.readFileSync("electron-builder.yml", "utf8");
  assert.match(yml, /from: resources\/file-open-helper[\s\S]*?to: file-open-helper/);
  const runner = fs.readFileSync("src/file-open-helper.mjs", "utf8");
  assert.match(runner, /packagedExePath\(\)/, "runner checks resourcesPath before compiling anything");
  if (process.platform === "win32") {
    assert.ok(fs.existsSync("resources/file-open-helper/file-open-helper.exe"), "build:core produced the precompiled exe");
  }
});

test("file-apps choose action also refuses unconfirmed executable files without calling backend.choose", async () => {
  const root = tmp("choose-gate");
  const home = path.join(root, "home");
  const cwd = path.join(root, "work");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, "run.cmd"), "@echo off");

  const { setFileAppBackendForTests } = await import("../src/file-apps.js");
  let chooseCalls = 0;
  setFileAppBackendForTests({
    async list() { return []; },
    async open() { return { ok: true }; },
    async choose() { chooseCalls += 1; return { ok: true }; },
  });
  try {
    const running = await startServer({ store: new SessionStore(home), provider: quiet, mcp: false, cwd });
    try {
      const url = new URL(running.url);
      const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
      const route = `${url.origin}/api/workbench/file-apps?cwd=${encodeURIComponent(cwd)}`;
      const r1 = await (await fetch(route, { method: "POST", headers, body: JSON.stringify({ path: "run.cmd", action: "choose" }) })).json() as { needsConfirmation?: boolean };
      assert.equal(r1.needsConfirmation, true);
      assert.equal(chooseCalls, 0, "choose must not open its picker for an executable before confirmation");
      if (process.platform === "win32") {
        await fetch(route, { method: "POST", headers, body: JSON.stringify({ path: "run.cmd", action: "choose", confirmed: true }) });
        assert.equal(chooseCalls, 1);
      }
    } finally {
      await running.close();
    }
  } finally {
    setFileAppBackendForTests(null);
  }
});

test("atomic save-as: mid-stream failure while overwriting an existing file never destroys the original", async () => {
  const root = tmp("atomic");
  const dest = path.join(root, "existing.txt");
  fs.writeFileSync(dest, "ORIGINAL PRECIOUS CONTENT", "utf8");

  // Simulate a response that sends half its body and then errors mid-transfer.
  const stream = new PassThrough();
  const response = new Response(Readable.toWeb(stream) as ReadableStream, { status: 200 });
  const pending = writeResponseToFile(response, dest);
  stream.write("partial bytes that must never overwrite ");
  setTimeout(() => stream.destroy(new Error("connection reset mid-transfer")), 20);
  await assert.rejects(pending, /connection reset/);
  assert.equal(fs.readFileSync(dest, "utf8"), "ORIGINAL PRECIOUS CONTENT");
  // No leftover .part files next to the target.
  const leftovers = fs.readdirSync(root).filter((f) => f.includes(".part") || f.startsWith(".nexon-save-"));
  assert.deepEqual(leftovers, []);
});

test("player filtering by file purpose: media players hidden for code/images, media suites kept on images, kept for media", () => {
  const candidates = [
    { id: "pot", name: "PotPlayer", iconDataUrl: null, isDefault: false, kind: "mediaPlayer" },
    { id: "suite", name: "Video Suite", iconDataUrl: null, isDefault: false, kind: "mediaEditor" },
    { id: "code", name: "Code", iconDataUrl: null, isDefault: true, kind: "general" },
  ];
  assert.equal(filePurposeOf("a/b.ts"), "text");
  assert.equal(filePurposeOf("a/b.mp4"), "media");
  assert.equal(filePurposeOf("a/b.png"), "image");
  assert.deepEqual(filterCandidatesForPurpose("a/b.ts", candidates).map((c) => c.id), ["code"]);
  assert.deepEqual(filterCandidatesForPurpose("a/b.png", candidates).map((c) => c.id), ["suite", "code"]);
  assert.deepEqual(filterCandidatesForPurpose("a/b.mp4", candidates).map((c) => c.id), ["pot", "suite", "code"]);
  assert.deepEqual(filterCandidatesForPurpose("a/b.mp3", candidates).map((c) => c.id), ["pot", "suite", "code"]);
});

test("file-apps GET refuses root=session exemption for an untrusted cwd", async () => {
  const root = tmp("trust");
  const home = path.join(root, "home");
  const cwd = path.join(root, "trusted");
  const outside = path.join(root, "outside");
  for (const d of [home, cwd, outside]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cwd, "a.txt"), "ok");
  fs.writeFileSync(path.join(outside, "b.txt"), "secret");

  const running = await startServer({ store: new SessionStore(home), provider: quiet, mcp: false, cwd });
  try {
    const url = new URL(running.url);
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
    // Create a session bound to cwd.
    const created = await fetch(`${url.origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd }),
    });
    const createdBody = await created.json() as { id?: string; session?: { id?: string } };
    const sid = createdBody.id ?? createdBody.session?.id ?? "";
    const probeUrl = `${url.origin}/api/workbench/file-apps?root=session&session=${encodeURIComponent(sid)}&cwd=${encodeURIComponent(outside)}&path=b.txt`;
    const res = await fetch(probeUrl, { headers });
    assert.equal(res.status, 403, `expected 403 for untrusted cwd via root=session, got ${res.status}`);

    // workbench/system (the primary button's OS association path) also gates executable files.
    fs.writeFileSync(path.join(cwd, "run.exe"), "MZ");
    const sysUnconfirmed = await (await fetch(`${url.origin}/api/workbench/system?cwd=${encodeURIComponent(cwd)}`, {
      method: "POST", headers, body: JSON.stringify({ path: "run.exe" }),
    })).json() as { ok: boolean; needsConfirmation?: boolean };
    if (process.platform === "win32") {
      assert.equal(sysUnconfirmed.ok, false);
      assert.equal(sysUnconfirmed.needsConfirmation, true);
    }
  } finally {
    await running.close();
  }
});
