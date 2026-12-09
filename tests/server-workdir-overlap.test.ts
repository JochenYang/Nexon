import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { SessionController, type UiEvent } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { startServer } from "../src/server.js";
import { SessionStore, isScratch, trustedFile } from "../src/session.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isNamingCall } from "./fixtures/naming.js";

/**
 * The 8.3 spelling of a folder, or null where the system has none to give. `cmd`'s `for %~sI`
 * mangles a quoted path passed as an argument, so the shell object is asked directly.
 */
function shortName(folder: string): string | null {
  if (process.platform !== "win32") return null;
  const out = spawnSync(
    "powershell",
    ["-NoProfile", "-Command", `(New-Object -ComObject Scripting.FileSystemObject).GetFolder("${folder}").ShortPath`],
    { encoding: "utf8" },
  );
  const text = String(out.stdout ?? "").trim();
  return out.status === 0 && text && text !== folder ? text : null;
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}

function tryLink(target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

class CountingProvider implements Provider {
  calls = 0;
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    if (isNamingCall(messages)) return { content: "", toolCalls: [], usage };
    this.calls += 1;
    return { content: "done", toolCalls: [], usage };
  }
}

/** Send one message and collect the events until the turn is idle again, or time out. */
async function runTurn(controller: SessionController, text: string): Promise<UiEvent[]> {
  const events: UiEvent[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => {
      events.push(event);
      if (event.type === "idle") {
        off();
        resolve();
      }
    });
  });
  assert.equal(controller.send(text).result, "sent");
  await Promise.race([
    idle,
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error("the turn did not finish")), 8_000)),
  ]);
  return events;
}

/**
 * The page may name any folder as a new conversation's working directory. A folder that overlaps
 * NEXON_HOME lets the model rewrite `trusted.json`, `settings.json` and `hooks.json` — the gate it
 * is supposed to obey — so the service refuses it exactly as the CLI and the scheduler do.
 */
test("server: a new conversation cannot be given a folder that overlaps NEXON_HOME", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-overlap-"));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const inside = path.join(home, "not-a-workspace");
  const scratch = path.join(home, "workspaces", "one");
  for (const dir of [home, project, inside, scratch]) fs.mkdirSync(dir, { recursive: true });
  // A junction is how a folder that is not the home can still be the home.
  const link = path.join(root, "link");
  fs.symlinkSync(home, link, "junction");

  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = {
    Authorization: `Bearer ${url.searchParams.get("token")}`,
    "Content-Type": "application/json",
  };
  const create = async (body: unknown) => {
    const res = await fetch(`${url.origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as { id?: string; error?: string } };
  };

  try {
    const before = running.hub.store.list().length;
    const refused: Array<[string, string]> = [
      ["the home folder itself", home],
      ["a folder that contains the home", root],
      ["a folder inside the home that is not a workspace", inside],
      ["a junction that points at the home", link],
      ["a path that walks into the home through ..", path.join(project, "..", "home")],
    ];
    // Windows alone: another case is the same folder there, and only there does an 8.3 name exist.
    if (process.platform === "win32") {
      refused.push(["the home spelled in another case", path.join(root, "HOME")]);
      const short = shortName(home);
      if (short) refused.push(["the home's 8.3 short name", short]);
    }

    for (const [label, cwd] of refused) {
      const answer = await create({ cwd });
      assert.equal(answer.status, 400, `${label} is refused`);
      assert.match(String(answer.body.error), /NEXON_HOME/, `${label} says why`);
      assert.equal(answer.body.id, undefined, `${label} creates nothing`);
    }
    assert.equal(running.hub.store.list().length, before, "a refused request leaves no session behind");

    // What the product does allow: a project of its own, and Nexon's own scratch workspace.
    const own = await create({ cwd: project });
    assert.equal(own.status, 200, "a project folder outside the home is allowed");
    assert.ok(own.body.id);
    const inScratch = await create({ cwd: scratch });
    assert.equal(inScratch.status, 200, "a scratch workspace inside the home is allowed");
    const blank = await create({ no_project: true });
    assert.equal(blank.status, 200, "a conversation that belongs to no project is allowed");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
});

/**
 * Resolving a UNC name, a `\\?\` device name or a volume-GUID path with `realpathSync.native` can
 * block the whole process for minutes, so such a path must be refused before any file system call.
 * The probe swaps in a resolver that throws and counts calls: a refusal that reached the file
 * system fails the count, and one that blocked would have called the (throwing) resolver instead.
 */
test("server: a cwd the service cannot safely resolve is refused before any file system call", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-boundary-"));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  for (const dir of [home, project]) fs.mkdirSync(dir, { recursive: true });

  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = {
    Authorization: `Bearer ${url.searchParams.get("token")}`,
    "Content-Type": "application/json",
  };
  const create = async (body: unknown) => {
    const started = Date.now();
    const res = await fetch(`${url.origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(3_000),
    });
    const answer = await res.json() as { id?: string; error?: string };
    return { status: res.status, body: answer, elapsed: Date.now() - started };
  };

  const originalRealpath = fs.realpathSync;
  const originalNative = fs.realpathSync.native;
  let touched = 0;
  const trip = (): string => {
    touched += 1;
    throw new Error("file system resolution must not run before the boundary check");
  };
  (fs.realpathSync as unknown as { native: unknown }).native = trip;
  (fs as unknown as { realpathSync: unknown }).realpathSync = trip;

  try {
    const before = running.hub.store.list().length;
    const refused: Array<[string, unknown]> = [
      ["a UNC path", "\\\\localhost\\C$\\work"],
      ["a \\\\?\\ path", "\\\\?\\C:\\work"],
      ["a \\\\.\\ path", "\\\\.\\C:\\work"],
      ["a volume-GUID path", "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\work"],
      ["an empty string", ""],
      ["a relative path", "relative\\work"],
      ["a number", 42],
      ["null", null],
      ["a last part ending with a dot", "C:\\work\\tmp."],
      ["a last part ending with a space", "C:\\work\\tmp "],
    ];
    for (const [label, cwd] of refused) {
      const answer = await create({ cwd });
      assert.equal(answer.status, 400, `${label} is refused`);
      assert.ok(answer.body.error, `${label} says why`);
      assert.equal(answer.body.id, undefined, `${label} creates nothing`);
      assert.ok(answer.elapsed < 3_000, `${label} answers promptly`);
    }
    assert.equal(touched, 0, "none of the refused paths reached the file system");
    assert.equal(running.hub.store.list().length, before, "a refused request leaves no session behind");
  } finally {
    (fs as unknown as { realpathSync: unknown }).realpathSync = originalRealpath;
    (fs.realpathSync as unknown as { native: unknown }).native = originalNative;
  }

  try {
    // A path that is safe to resolve is still accepted, stored as its absolute form.
    const own = await create({ cwd: project });
    assert.equal(own.status, 200);
    assert.ok(own.body.id);
    assert.equal(running.hub.store.get(own.body.id!)?.cwd, path.resolve(project), "the record keeps an absolute path");
    // A missing cwd keeps meaning a server-made scratch folder, as the page's "No project" sends.
    const blank = await create({});
    assert.equal(blank.status, 200);
    const scratchCwd = running.hub.store.get(blank.body.id!)?.cwd ?? "";
    assert.ok(scratchCwd.startsWith(path.join(home, "workspaces")), "no cwd means a scratch folder");
  } finally {
    running.hub.close();
    running.http.close();
    cleanup(root);
  }
});

/**
 * A scratch folder is exempt from the trust gate because nothing of the person's is in it. That is
 * only true of a folder that really sits inside `<home>/workspaces`: a junction there can point
 * elsewhere, and a link outside can point into it.
 */
test("isScratch: only a folder that really sits inside <home>/workspaces is scratch", (t) => {
  const root = tempDir("nexon-scratch-link-");
  const home = path.join(root, "home");
  const workspaces = path.join(home, "workspaces");
  const outside = path.join(root, "outside");
  fs.mkdirSync(workspaces, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  try {
    const real = path.join(workspaces, "real");
    const nested = path.join(real, "nested");
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(isScratch(real, home), true, "a real workspace is scratch");
    assert.equal(isScratch(nested, home), true, "a folder inside a workspace is scratch");
    // The root holds every conversation's own scratch folder, so a run there would see them all.
    assert.equal(isScratch(path.join(home, "workspaces"), home), false, "the workspaces root is not a scratch folder");

    // A junction that sits under workspaces but names a folder elsewhere is not a scratch folder.
    const outLink = path.join(workspaces, "out");
    if (!tryLink(outside, outLink)) {
      t.skip("this environment cannot create directory links");
      return;
    }
    assert.equal(isScratch(outLink, home), false, "a workspace junction to the outside is not scratch");

    // A link outside the home that points into a workspace is not scratch either: it names another
    // folder, and treating it as scratch would run commands without trust there.
    const intoScratch = path.join(root, "into-scratch");
    if (tryLink(real, intoScratch)) {
      assert.equal(isScratch(intoScratch, home), false, "a link outside pointing into a workspace is not scratch");
    }
  } finally {
    cleanup(root);
  }
});

/**
 * A record can predate the boundary check, or be written by hand. Such a conversation must not run:
 * the model could rewrite the very files the gate obeys. Reading its history still works.
 */
test("an existing conversation whose folder overlaps NEXON_HOME cannot trust, send or shell", async () => {
  const root = tempDir("nexon-overlap-existing-");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const store = new SessionStore(home);
  // The record the review reproduced: a session whose working directory is NEXON_HOME itself.
  const record = store.create(home, home);
  const provider = new CountingProvider();
  const running = await startServer({ store, provider, mcp: false });
  const url = new URL(running.url);
  const headers = {
    Authorization: `Bearer ${url.searchParams.get("token")}`,
    "Content-Type": "application/json",
  };
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${url.origin}${route}`, {
      method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(3_000),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  try {
    const view = await fetch(`${url.origin}/api/sessions/${record.id}`, {
      headers, signal: AbortSignal.timeout(3_000),
    });
    assert.equal(view.status, 200, "the conversation can still be opened");
    const read = await view.json() as {
      state: { overlap?: boolean; trusted?: boolean; config_trusted?: boolean; busy?: boolean };
      history: unknown[];
    };
    assert.equal(read.state.overlap, true, "the page is told the folder overlaps NEXON_HOME");
    assert.equal(read.state.trusted, false, "nothing may run there");
    assert.equal(read.state.config_trusted, false, "its configuration is not the person's");
    assert.equal(read.state.busy, false);
    assert.ok(Array.isArray(read.history), "history reads stay available");

    const trust = await post(`/api/sessions/${record.id}/trust`, {});
    assert.equal(trust.status, 400, "the folder cannot be trusted");
    assert.match(String(trust.body.error), /NEXON_HOME/, "the refusal says which folder overlaps");
    assert.equal(fs.existsSync(trustedFile(home)), false, "nothing was written to the trust list");

    const hubTrust = await post("/api/trust", { path: home });
    assert.equal(hubTrust.status, 400, "the hub-level trust route refuses it too");
    assert.match(String(hubTrust.body.error), /NEXON_HOME/);

    const sent = await post(`/api/sessions/${record.id}/message`, { text: "run something" });
    assert.equal(sent.status, 400, "the message is refused");
    assert.match(String(sent.body.error), /NEXON_HOME/);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(provider.calls, 0, "no model call was made");

    const shell = await post(`/api/sessions/${record.id}/shell`, { command: "echo hi" });
    assert.equal(shell.status, 400, "a shell command is refused");
    assert.match(String(shell.body.error), /NEXON_HOME/);

    const after = await fetch(`${url.origin}/api/sessions/${record.id}`, {
      headers, signal: AbortSignal.timeout(3_000),
    });
    assert.equal(after.status, 200);
    const settled = await after.json() as { state: { busy?: boolean; overlap?: boolean } };
    assert.equal(settled.state.busy, false, "the refused turn never marked the session busy");
    assert.equal(settled.state.overlap, true);
  } finally {
    running.hub.close();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    cleanup(root);
  }
});

test("a scratch conversation still runs and reports no overlap", async () => {
  const root = tempDir("nexon-overlap-scratch-");
  const home = path.join(root, "home");
  const scratch = path.join(home, "workspaces", "one");
  fs.mkdirSync(scratch, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(scratch, null);
  const provider = new CountingProvider();
  const controller = new SessionController({ id: record.id, cwd: scratch, store, provider });
  try {
    assert.equal(controller.state().overlap, false, "a scratch folder does not overlap NEXON_HOME");
    assert.equal(controller.state().trusted, true, "commands may run in a scratch folder");
    const events = await runTurn(controller, "say hi");
    assert.ok(events.some((event) => event.type === "turn_end"), "the turn ran");
    assert.ok(provider.calls > 0, "the model was called");
    assert.equal(controller.state().overlap, false);
  } finally {
    controller.close();
    cleanup(root);
  }
});
