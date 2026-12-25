import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore, quarantineFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A leftover temp folder must not fail the run.
    }
  }
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-file-routes-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

/** No message is sent in these tests; the provider only has to exist for a controller to be built. */
const quiet: Provider = {
  async chat(): Promise<ModelReply> {
    return { content: "", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 } };
  },
};

interface Env {
  running: RunningServer;
  origin: string;
  headers: Record<string, string>;
  get: (route: string) => Promise<{ status: number; body: Record<string, unknown> }>;
  post: (route: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
}

async function start(home: string, cwd: string): Promise<Env> {
  const running = await startServer({ store: new SessionStore(home), provider: quiet, mcp: false, cwd });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  return {
    running,
    origin: url.origin,
    headers,
    async get(route) {
      const res = await fetch(`${url.origin}${route}`, { headers });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    },
    async post(route, body) {
      const res = await fetch(`${url.origin}${route}`, {
        method: "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    },
  };
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

test("the file routes read the served, a conversation's, or a trusted folder and refuse any other", async () => {
  const root = tmp("access");
  const home = path.join(root, "home");
  const served = path.join(root, "served");
  const sessionFolder = path.join(root, "session-folder");
  const outside = path.join(root, "outside");
  for (const dir of [home, served, sessionFolder, outside]) fs.mkdirSync(dir, { recursive: true });
  write(path.join(served, "served.txt"), "x\n");
  write(path.join(sessionFolder, "session.txt"), "x\n");
  write(path.join(outside, "outside.txt"), "secret\n");
  const env = await start(home, served);
  const query = (dir: string) => `cwd=${encodeURIComponent(dir)}`;
  try {
    assert.equal((await env.get(`/api/files?${query(served)}`)).status, 200, "the served folder is listed");
    assert.equal((await env.get(`/api/files/search?${query(served)}&q=x`)).status, 403,
      "an untrusted folder's contents are not read, even when it is the served one");
    const refused = await env.get(`/api/files?${query(outside)}`);
    assert.equal(refused.status, 403, "a folder the page never opened is not listed");
    assert.match(String(refused.body.error), /not trusted/i, "the refusal says why");
    const refusedSearch = await env.get(`/api/files/search?${query(outside)}&q=secret`);
    assert.equal(refusedSearch.status, 403, "the search route follows the same rule");

    // Isolated so that opening the conversation does not trust the folder automatically: this
    // test is about the file routes' own rule, a conversation's untrusted folder is listed but
    // its contents are not read.
    quarantineFolder(sessionFolder, home, "file-routes: keep the folder untrusted");
    const made = await env.post("/api/sessions", { cwd: sessionFolder });
    assert.equal(made.status, 200);
    assert.equal((await env.get(`/api/files?${query(sessionFolder)}`)).status, 200,
      "a folder a conversation belongs to is listed");
    assert.equal((await env.get(`/api/files/search?${query(sessionFolder)}&q=x`)).status, 403,
      "a conversation's folder that is not trusted is not searched");

    const deleted = await env.post(`/api/sessions/${String(made.body.id)}/delete`, {});
    assert.equal(deleted.status, 200);
    assert.equal((await env.get(`/api/files?${query(sessionFolder)}`)).status, 403,
      "deleting the conversation drops the cached folder at once");

    const trusted = await env.post("/api/trust", { path: outside });
    assert.equal(trusted.status, 200);
    assert.equal((await env.get(`/api/files?${query(outside)}`)).status, 200,
      "a folder the person trusted is listed");
    assert.equal((await env.get(`/api/files/search?${query(outside)}&q=secret`)).status, 200,
      "a trusted folder's contents are searched");
  } finally {
    env.running.hub.close();
    env.running.http.close();
  }
});

test("the file list keeps the new contract: a default limit, a total, and an error for a missing folder", async () => {
  const root = tmp("contract");
  const home = path.join(root, "home");
  const served = path.join(root, "served");
  fs.mkdirSync(home, { recursive: true });
  for (let index = 0; index < 60; index += 1) write(path.join(served, `file-${index}.txt`), "x\n");
  const env = await start(home, served);
  try {
    const list = await env.get(`/api/files?cwd=${encodeURIComponent(served)}`);
    assert.equal(list.status, 200, "the served folder needs no trust");
    assert.equal(list.body.source, "walk", "a folder that is not a repository is listed by the walk");
    assert.equal(list.body.total, 60, "the whole count is reported");
    assert.equal((list.body.files as string[]).length, 50, "the default answer is bounded to 50 paths");
    assert.equal(list.body.matched, 60, "matched is every path when no query was given");

    const missing = path.join(served, "does-not-exist");
    const absent = await env.get(`/api/files?cwd=${encodeURIComponent(missing)}`);
    assert.equal(absent.status, 400, "a folder that does not exist is a request error, not an empty list");

    // Contents need trust; once the folder is trusted, the missing query is what is refused.
    assert.equal((await env.post("/api/trust", { path: served })).status, 200);
    const emptyQuery = await env.get(`/api/files/search?cwd=${encodeURIComponent(served)}`);
    assert.equal(emptyQuery.status, 400, "content search needs a query");
  } finally {
    env.running.hub.close();
    env.running.http.close();
  }
});

test("a plugin owns an MCP server name only when it declared the MCP capability", async () => {
  const root = tmp("owner");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  const plugin = (name: string, capabilities: string[], server: string): void => {
    write(path.join(home, "plugins", name, "plugin.json"), `${JSON.stringify({
      name, version: "1.0.0", capabilities, mcpServers: { [server]: { command: "nexon-no-such-server" } },
    }, null, 2)}\n`);
  };
  plugin("skills-only", ["skills"], "demo");
  plugin("mcp-owner", ["mcp"], "other");
  const env = await start(home, cwd);
  try {
    const free = await env.post("/api/mcp/servers", { name: "demo", config: { command: "nexon-no-such-server" } });
    assert.equal(free.status, 200, "a plugin that did not ask for MCP does not reserve the name");

    const owned = await env.post("/api/mcp/servers", { name: "other", config: { command: "nexon-no-such-server" } });
    assert.equal(owned.status, 409, "a plugin that declared MCP owns the name");
    assert.match(String(owned.body.error), /mcp-owner/, "the refusal names the owner");
  } finally {
    env.running.hub.close();
    env.running.http.close();
  }
});

test("a scratch workspace is searched like a trusted folder, matching the kernel's own rule", async () => {
  const root = tmp("scratch");
  const home = path.join(root, "home");
  const served = path.join(root, "served");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(served, { recursive: true });
  const env = await start(home, served);
  try {
    const made = await env.post("/api/sessions", { no_project: true });
    assert.equal(made.status, 200);
    const id = String(made.body.id);
    const read = await env.get(`/api/sessions/${id}`);
    const cwd = String((read.body.state as { cwd: string }).cwd);
    write(path.join(cwd, "notes.txt"), "needle in the scratch folder\n");

    const found = await env.get(`/api/files/search?cwd=${encodeURIComponent(cwd)}&q=needle`);
    assert.equal(found.status, 200, "a scratch workspace needs no trust decision");
    assert.ok((found.body.matches as unknown[]).length >= 1, "its contents are searched");
  } finally {
    env.running.hub.close();
    env.running.http.close();
  }
});

test("a PDF, a video and a recording are served as themselves; a page or a picture only ever downloads", async () => {
  const root = tmp("inline");
  const home = path.join(root, "home");
  const served = path.join(root, "served");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(served, { recursive: true });
  for (const name of ["doc.pdf", "clip.mp4", "tone.mp3", "page.html", "pic.svg"]) {
    fs.writeFileSync(path.join(served, name), "bytes\n");
  }
  const env = await start(home, served);
  const ask = (name: string, inline: boolean) => fetch(`${env.origin}/api/workbench/download?cwd=${encodeURIComponent(served)}&path=${encodeURIComponent(name)}${inline ? "&inline=1" : ""}`, { headers: env.headers });
  try {
    for (const [name, type] of [["doc.pdf", "application/pdf"], ["clip.mp4", "video/mp4"], ["tone.mp3", "audio/mpeg"]]) {
      const res = await ask(name, true);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), type, `${name} is handed over as its own type`);
      assert.equal(res.headers.get("content-disposition"), `inline; filename="${name}"`, `${name} is drawn, not saved`);
      assert.equal(res.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()", `${name} delegates no browser capabilities`);
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    }
    for (const name of ["page.html", "pic.svg"]) {
      const res = await ask(name, true);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/octet-stream", `${name} keeps its bytes opaque`);
      assert.equal(res.headers.get("content-disposition"), `attachment; filename="${name}"`, `${name} is never drawn on this origin`);
    }
    const plain = await ask("doc.pdf", false);
    assert.equal(plain.headers.get("content-type"), "application/octet-stream", "a download stays a download");
    assert.equal(plain.headers.get("content-disposition"), 'attachment; filename="doc.pdf"');
    assert.equal(plain.headers.get("content-security-policy"), "sandbox; default-src 'none'");
  } finally {
    env.running.hub.close();
    env.running.http.close();
  }
});
