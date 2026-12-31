import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  MAX_INDEX_LINES,
  MAX_PROMPT_CHARS,
  MAX_PROMPT_ENTRIES,
  MemoryError,
  MemoryStore,
  memoryIndexText,
  redactSecrets,
} from "../src/memory.js";
import { RUNTIME_PROMPT } from "../src/prompt.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { startServer } from "../src/server.js";

/**
 * Memory is a file store plus a prompt index. These tests exercise both layers
 * and the HTTP API, always against a temporary home folder.
 */

function tempHome(prefix = "nexon-memory-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function trustedStore(): { home: string; cwd: string; store: MemoryStore } {
  const home = tempHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-memory-cwd-"));
  trustFolder(cwd, home);
  return { home, cwd, store: new MemoryStore({ home, cwd }) };
}

test("memory: an entry round-trips through disk, the index and the prompt", () => {
  const { home, cwd, store } = trustedStore();
  const entry = store.write({
    name: "deploy-notes",
    description: "How releases are shipped",
    type: "project",
    body: "Run npm run build, then upload dist.",
  });

  assert.equal(entry.name, "deploy-notes");
  assert.equal(entry.file, "deploy-notes.md");
  assert.equal(entry.type, "project");
  assert.ok(entry.bytes > 0);

  const file = path.join(store.dir, "deploy-notes.md");
  const raw = fs.readFileSync(file, "utf8");
  assert.match(raw, /^---\nname: deploy-notes\n/);
  assert.match(raw, /metadata:\n {2}type: project/);
  assert.match(raw, /Run npm run build/);
  assert.ok(store.dir.startsWith(path.join(home, "memory") + path.sep), "entries stay under <home>/memory");

  const indexFile = fs.readFileSync(path.join(store.dir, "MEMORY.md"), "utf8");
  assert.equal(indexFile.trim(), "- [deploy-notes](deploy-notes.md) — How releases are shipped");

  const read = store.read("deploy-notes");
  assert.ok(read);
  assert.match(read.body, /upload dist/);

  const list = store.list();
  assert.deepEqual(list.map((row) => row.name), ["deploy-notes"]);

  const index = store.index();
  assert.equal(index.count, 1);
  assert.equal(index.truncated, false);
  assert.ok(index.text.includes(`Memory folder: ${store.dir}`));
  const prompt = RUNTIME_PROMPT(path.join(home, "sessions", "x", "transcript.json"), { home, cwd });
  assert.ok(prompt.includes(index.text), "the prompt carries the same index text");
  assert.equal(memoryIndexText({ home, cwd }).text, index.text, "the API helper and the prompt share one source");

  // A session folder that carries info.json injects the memory of its own folder.
  const sessionDir = path.join(home, "sessions", "abc");
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, "info.json"), JSON.stringify({ id: "abc", cwd }), "utf8");
  const viaSession = RUNTIME_PROMPT(path.join(sessionDir, "transcript.json"), { home });
  assert.ok(viaSession.includes(index.text), "the session's folder is what the trust gate checks");
});

test("memory: entries record whose words they rest on and whether the person confirmed them", () => {
  const { store } = trustedStore();
  const fromPerson = store.write({
    name: "pref", description: "Prefers tabs", type: "feedback", body: "Use tabs.",
    source: "user", confirmed: true,
  });
  assert.equal(fromPerson.source, "user");
  assert.equal(fromPerson.confirmed, true);
  const raw = fs.readFileSync(path.join(store.dir, "pref.md"), "utf8");
  assert.match(raw, /metadata:\n {2}type: feedback\n {2}source: user\n {2}confirmed: true/);
  const inferred = store.write({
    name: "guess", description: "Maybe dark mode", type: "user", body: "Dark mode.",
    source: "assistant", confirmed: false,
  });
  assert.equal(inferred.source, "assistant");
  assert.equal(inferred.confirmed, false);
  const plain = store.write({ name: "plain", description: "Plain", type: "project", body: "Body." });
  assert.equal(plain.source, undefined);
  assert.equal(plain.confirmed, undefined);
  const listed = store.list().find((entry) => entry.name === "pref");
  assert.equal(listed?.source, "user");
  assert.equal(listed?.confirmed, true);
  assert.throws(
    () => store.write({ name: "bad", description: "Bad", type: "user", body: "x", source: "rumor" }),
    (err: unknown) => err instanceof MemoryError && /source/.test(err.message),
  );
  assert.throws(
    () => store.write({ name: "faked", description: "Faked", type: "user", body: "x", source: "assistant", confirmed: true }),
    (err: unknown) => err instanceof MemoryError && /confirmed/.test(err.message),
  );
});

test("memory: the prompt index truncates by entry count and by characters", () => {
  const { home, cwd, store } = trustedStore();
  for (let i = 0; i < MAX_PROMPT_ENTRIES + 5; i++) {
    const name = `entry-${String(i).padStart(2, "0")}`;
    store.write({ name, description: `hook ${i}`, type: "reference", body: `body ${i}` });
  }
  const byCount = memoryIndexText({ home, cwd });
  assert.equal(byCount.count, MAX_PROMPT_ENTRIES + 5);
  assert.equal(byCount.truncated, true);
  const listed = byCount.text.split("\n").filter((line) => line.startsWith("- ["));
  assert.equal(listed.length, MAX_PROMPT_ENTRIES);

  const other = trustedStore();
  for (let i = 0; i < 25; i++) {
    other.store.write({
      name: `long-${i}`,
      description: "d".repeat(190),
      type: "user",
      body: "body",
    });
  }
  const byChars = memoryIndexText({ home: other.home, cwd: other.cwd });
  assert.equal(byChars.truncated, true);
  assert.ok(byChars.text.length <= MAX_PROMPT_CHARS, `index is ${byChars.text.length} chars`);
  assert.match(byChars.text, /memory index truncated/);
});

test("memory: credential-shaped text is refused without echoing it", () => {
  const { store } = trustedStore();
  const secret = "sk-live0123456789abcdefghijklmnop";
  for (const body of [
    `Use ${secret} for the API.`,
    "-----BEGIN RSA PRIVATE KEY-----\nMIIE...",
    "password: hunter2hunter2",
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
  ]) {
    assert.throws(
      () => store.write({ name: "leak", description: "x", type: "user", body }),
      (err: unknown) => {
        assert.ok(err instanceof MemoryError);
        assert.equal(err.status, 400);
        assert.match(err.message, /credential|API key|token|password|private key/);
        assert.ok(!err.message.includes("hunter2hunter2"));
        assert.ok(!err.message.includes(secret));
        return true;
      },
    );
  }
  assert.equal(store.list().length, 0);
  assert.equal(redactSecrets(`token=${secret}`).includes(secret), false);
});

test("memory: a key split by whitespace or wrapped in base64 is refused too", () => {
  const { store } = trustedStore();
  const secret = "sk-live0123456789abcdefghijklmnop";
  for (const body of [
    `Use sk-\nlive0123456789abcdefghijklmnop for the API.`,
    `Use s\nk-live0123456789abcdefghijklmnop for the API.`,
    `Wrapped: ${Buffer.from(`key=${secret}`, "utf8").toString("base64")}`,
  ]) {
    assert.throws(
      () => store.write({ name: "leak", description: "x", type: "user", body }),
      (err: unknown) => {
        assert.ok(err instanceof MemoryError);
        assert.equal(err.status, 400);
        assert.ok(!err.message.includes(secret));
        return true;
      },
      body,
    );
  }
  assert.equal(store.list().length, 0);
});

test("memory: oversized entries, descriptions and a full index are refused", () => {
  const { store } = trustedStore();
  assert.throws(
    () => store.write({ name: "big", description: "x", type: "user", body: "x".repeat(9_000) }),
    (err: unknown) => err instanceof MemoryError && /at most 8192 bytes/.test(err.message),
  );
  assert.throws(
    () => store.write({ name: "desc", description: "d".repeat(201), type: "user", body: "x" }),
    (err: unknown) => err instanceof MemoryError && /200 characters/.test(err.message),
  );
  assert.throws(
    () => store.write({ name: "Bad_Name", description: "", type: "user", body: "x" }),
    (err: unknown) => err instanceof MemoryError && /lowercase letters/.test(err.message),
  );

  for (let i = 0; i < MAX_INDEX_LINES; i++) {
    store.write({ name: `full-${String(i).padStart(3, "0")}`, description: "h", type: "user", body: "b" });
  }
  assert.throws(
    () => store.write({ name: "one-more", description: "h", type: "user", body: "b" }),
    (err: unknown) => err instanceof MemoryError && err.message.includes(String(MAX_INDEX_LINES)),
  );
});

test("memory: names cannot traverse and no file lands outside the project folder", () => {
  const { home, store } = trustedStore();
  for (const name of ["../escape", "..", "/etc/passwd", "a/b", "a\\b", "%2e%2e", "Upper", "x".repeat(65)]) {
    assert.throws(
      () => store.write({ name, description: "", type: "user", body: "b" }),
      (err: unknown) => err instanceof MemoryError && err.status === 400,
      `name ${JSON.stringify(name)} must be refused`,
    );
  }
  assert.equal(fs.existsSync(store.dir), false, "nothing was created for refused names");
  assert.equal(fs.existsSync(path.join(home, "escape.md")), false);
  assert.equal(fs.existsSync(path.join(path.dirname(store.dir), "..", "escape.md")), false);
});

test("memory: two projects under one home are separate stores", () => {
  const home = tempHome();
  const first = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-memory-a-"));
  const second = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-memory-b-"));
  trustFolder(first, home);
  trustFolder(second, home);
  const a = new MemoryStore({ home, cwd: first });
  const b = new MemoryStore({ home, cwd: second });
  assert.notEqual(a.dir, b.dir);
  a.write({ name: "a-note", description: "for A", type: "project", body: "A" });
  b.write({ name: "b-note", description: "for B", type: "project", body: "B" });
  assert.deepEqual(a.list().map((row) => row.name), ["a-note"]);
  assert.deepEqual(b.list().map((row) => row.name), ["b-note"]);
  assert.equal(a.remove("b-note"), false, "one project cannot delete another's entry");
  assert.deepEqual(b.list().map((row) => row.name), ["b-note"]);
  assert.ok(a.index().text.includes("a-note"));
  assert.ok(!a.index().text.includes("b-note"));
});

test("memory: an untrusted folder neither reads nor writes", () => {
  const home = tempHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-memory-cwd-"));
  const store = new MemoryStore({ home, cwd });
  assert.equal(store.trusted, false);
  assert.deepEqual(store.list(), []);
  assert.equal(store.index().text, "");
  assert.equal(memoryIndexText({ home, cwd }).text, "");
  assert.throws(
    () => store.write({ name: "nope", description: "", type: "user", body: "b" }),
    (err: unknown) => err instanceof MemoryError && err.status === 403,
  );
  assert.equal(fs.existsSync(path.join(home, "memory")), false);
  assert.ok(!RUNTIME_PROMPT("/tmp/t.json", { home, cwd }).includes("Memory folder:"));
});

/* -------------------------------------------------------------------------- */
/* HTTP                                                                        */
/* -------------------------------------------------------------------------- */

interface MemoryView {
  cwd: string;
  trusted: boolean;
  entries: { name: string; description: string; type: string; file: string; bytes: number }[];
  index: string;
  truncated: boolean;
}

async function memoryServer(): Promise<{ home: string; cwd: string; origin: string; token: string; headers: Record<string, string>; close: () => void }> {
  const home = tempHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-memory-cwd-"));
  const running = await startServer({ store: new SessionStore(home), cwd, mcp: false });
  const url = new URL(running.url);
  return {
    home,
    cwd,
    origin: url.origin,
    token: url.searchParams.get("token")!,
    headers: { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" },
    close: () => {
      running.hub.close();
      running.http.close();
    },
  };
}

test("memory API: auth, untrusted empty view, write/read/delete round trip", async () => {
  const server = await memoryServer();
  try {
    const denied = await fetch(`${server.origin}/api/memory`);
    assert.equal(denied.status, 403, "the existing token boundary applies");

    const empty = await (await fetch(`${server.origin}/api/memory`, { headers: server.headers })).json() as MemoryView;
    assert.equal(empty.cwd, path.resolve(server.cwd), "cwd omitted falls back to the served folder");
    assert.equal(empty.trusted, false);
    assert.deepEqual(empty.entries, []);
    assert.equal(empty.index, "");
    assert.equal(empty.truncated, false);

    trustFolder(server.cwd, server.home);
    const saved = await fetch(`${server.origin}/api/memory`, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ name: "style", description: "House style", type: "user", body: "Use two-space indents." }),
    });
    assert.equal(saved.status, 200);
    const savedBody = await saved.json() as { entry: MemoryView["entries"][number] };
    assert.equal(savedBody.entry.name, "style");
    assert.equal(savedBody.entry.type, "user");

    const view = await (await fetch(`${server.origin}/api/memory`, { headers: server.headers })).json() as MemoryView;
    assert.equal(view.cwd, path.resolve(server.cwd));
    assert.equal(view.trusted, true);
    assert.equal(view.entries.length, 1);
    assert.equal(view.entries[0].file, "style.md");
    assert.ok(view.index.includes("- [style](style.md) — House style"));

    // The API index and the prompt injection are one text.
    assert.equal(view.index, memoryIndexText({ home: server.home, cwd: server.cwd }).text);
    assert.ok(RUNTIME_PROMPT("/tmp/transcript.json", { home: server.home, cwd: server.cwd }).includes(view.index));

    const removed = await fetch(`${server.origin}/api/memory/style`, { method: "DELETE", headers: server.headers });
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { ok: true });
    const after = await (await fetch(`${server.origin}/api/memory`, { headers: server.headers })).json() as MemoryView;
    assert.deepEqual(after.entries, []);

    const missing = await fetch(`${server.origin}/api/memory/never`, { method: "DELETE", headers: server.headers });
    assert.equal(missing.status, 404);
  } finally {
    server.close();
  }
});

test("memory API: 400 for secrets, oversize, traversal and bad type; untrusted writes are refused", async () => {
  const server = await memoryServer();
  const trustedCwd = server.cwd;
  try {
    // Untrusted: writing is refused, not silently dropped.
    const untrusted = await fetch(`${server.origin}/api/memory`, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ cwd: trustedCwd, name: "x", description: "", type: "user", body: "b" }),
    });
    assert.equal(untrusted.status, 403);

    trustFolder(trustedCwd, server.home);
    const secret = "sk-live0123456789abcdefghijklmnop";
    const leak = await fetch(`${server.origin}/api/memory`, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ cwd: trustedCwd, name: "leak", description: "", type: "user", body: `key ${secret}` }),
    });
    assert.equal(leak.status, 400);
    const leakText = await leak.text();
    assert.equal(leakText.includes(secret), false, "the refusal must not echo the secret");

    const huge = await fetch(`${server.origin}/api/memory`, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ cwd: trustedCwd, name: "huge", description: "", type: "user", body: "x".repeat(9_000) }),
    });
    assert.equal(huge.status, 400);
    assert.match((await huge.json() as { error: string }).error, /8192/);

    for (const name of ["../escape", "%2e%2e", "/etc/passwd", "a/b", "a\\b"]) {
      const bad = await fetch(`${server.origin}/api/memory`, {
        method: "POST",
        headers: server.headers,
        body: JSON.stringify({ cwd: trustedCwd, name, description: "", type: "user", body: "b" }),
      });
      assert.equal(bad.status, 400, `name ${name} must be refused`);
    }

    const badType = await fetch(`${server.origin}/api/memory`, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ cwd: trustedCwd, name: "typo", description: "", type: "admin", body: "b" }),
    });
    assert.equal(badType.status, 400);

    // Delete with an encoded traversal is refused before it reaches the disk.
    // WHATWG URL normalizes `%2e%2e` into `..` and resolves it away (404); a
    // double-encoded segment reaches our decoder as `%2e%2e` (400).
    const query = `?cwd=${encodeURIComponent(trustedCwd)}`;
    const normalizedDots = await fetch(`${server.origin}/api/memory/%2e%2e${query}`, { method: "DELETE", headers: server.headers });
    assert.ok([400, 404].includes(normalizedDots.status), `got ${normalizedDots.status}`);
    const traversal = await fetch(`${server.origin}/api/memory/%252e%252e${query}`, { method: "DELETE", headers: server.headers });
    assert.equal(traversal.status, 400);
    const absolute = await fetch(`${server.origin}/api/memory/%2Fetc%2Fpasswd${query}`, { method: "DELETE", headers: server.headers });
    assert.equal(absolute.status, 400);
    assert.equal(fs.existsSync(path.join(server.home, "memory", "escape.md")), false);
  } finally {
    server.close();
  }
});

test("memory API: projects are isolated and cwd is validated", async () => {
  const server = await memoryServer();
  const projectA = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-memory-a-"));
  const projectB = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-memory-b-"));
  const projectC = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-memory-c-")); // left untrusted
  const filePath = path.join(server.cwd, "not-a-folder.txt");
  fs.writeFileSync(filePath, "x", "utf8");
  trustFolder(projectA, server.home);
  trustFolder(projectB, server.home);

  const postEntry = (cwd: string, name: string) => fetch(`${server.origin}/api/memory`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ cwd, name, description: `for ${name}`, type: "project", body: `body of ${name}` }),
  });
  const view = async (cwd: string) => (await (await fetch(
    `${server.origin}/api/memory?cwd=${encodeURIComponent(cwd)}`, { headers: server.headers },
  )).json()) as MemoryView;

  try {
    assert.equal((await postEntry(projectA, "a-note")).status, 200);
    assert.equal((await postEntry(projectB, "b-note")).status, 200);

    const a = await view(projectA);
    const b = await view(projectB);
    assert.equal(a.trusted, true);
    assert.deepEqual(a.entries.map((row) => row.name), ["a-note"]);
    assert.equal(b.trusted, true);
    assert.deepEqual(b.entries.map((row) => row.name), ["b-note"]);
    assert.ok(!a.index.includes("b-note"), "A must not see B's index");
    assert.ok(!b.index.includes("a-note"), "B must not see A's index");

    const removed = await fetch(
      `${server.origin}/api/memory/a-note?cwd=${encodeURIComponent(projectA)}`, { method: "DELETE", headers: server.headers },
    );
    assert.equal(removed.status, 200);
    assert.deepEqual((await view(projectA)).entries, []);
    assert.deepEqual((await view(projectB)).entries.map((row) => row.name), ["b-note"], "B is untouched");

    const untrusted = await view(projectC);
    assert.equal(untrusted.trusted, false);
    assert.deepEqual(untrusted.entries, []);
    assert.equal(untrusted.index, "");
    assert.equal((await postEntry(projectC, "c-note")).status, 403);

    const relative = await fetch(`${server.origin}/api/memory?cwd=some%2Frelative%2Fpath`, { headers: server.headers });
    assert.equal(relative.status, 400);
    assert.equal((await postEntry("some/relative/path", "rel")).status, 400);

    const missing = path.join(os.tmpdir(), `nexon-memory-missing-${Date.now()}`);
    const missingRes = await fetch(`${server.origin}/api/memory?cwd=${encodeURIComponent(missing)}`, { headers: server.headers });
    assert.equal(missingRes.status, 400);
    assert.match((await missingRes.json() as { error: string }).error, /does not exist/);

    const notFolder = await fetch(`${server.origin}/api/memory?cwd=${encodeURIComponent(filePath)}`, { headers: server.headers });
    assert.equal(notFolder.status, 400);
    assert.match((await notFolder.json() as { error: string }).error, /not a folder/);

    // The prompt of a session in project A uses the same index text.
    const index = (await view(projectA)).index;
    assert.equal(index, memoryIndexText({ home: server.home, cwd: projectA }).text);
    assert.ok(RUNTIME_PROMPT(path.join(server.home, "sessions", "s1", "transcript.json"), {
      home: server.home, cwd: projectA,
    }).includes(index));
  } finally {
    server.close();
  }
});

test("memory API: one entry's body can be read for preview and an edit keeps provenance", async () => {
  const server = await memoryServer();
  try {
    trustFolder(server.cwd, server.home);
    // An assistant-extracted entry carries provenance the settings page must not drop on edit.
    const store = new MemoryStore({ home: server.home, cwd: server.cwd });
    store.write({
      name: "pref-tabs", description: "Indent style", type: "feedback",
      body: "Use tabs.", source: "assistant", confirmed: false,
      anchor: { sessionId: "s-1", messageIndex: 3, excerpt: "use tabs please" },
    });

    const view = await (await fetch(`${server.origin}/api/memory/entry?name=pref-tabs`, { headers: server.headers })).json() as {
      entry: { name: string; description: string; type: string }; body: string;
    };
    assert.equal(view.entry.name, "pref-tabs");
    assert.equal(view.entry.type, "feedback");
    assert.match(view.body, /Use tabs\./);

    const missing = await fetch(`${server.origin}/api/memory/entry?name=never`, { headers: server.headers });
    assert.equal(missing.status, 404);
    const traversal = await fetch(`${server.origin}/api/memory/entry?name=..%2Fsecret`, { headers: server.headers });
    assert.equal(traversal.status, 404);
    const badScope = await fetch(`${server.origin}/api/memory/entry?name=pref-tabs&scope=elsewhere`, { headers: server.headers });
    assert.equal(badScope.status, 400);

    // Editing through the page's route updates description and body and keeps source, confirmed and anchor.
    const edited = await fetch(`${server.origin}/api/memory`, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ name: "pref-tabs", description: "Indent style (edited)", type: "project", body: "Use two spaces." }),
    });
    assert.equal(edited.status, 200);
    const after = await (await fetch(`${server.origin}/api/memory/entry?name=pref-tabs`, { headers: server.headers })).json() as {
      entry: { description: string; type: string; source?: string; confirmed?: boolean; anchor?: { sessionId: string } }; body: string;
    };
    assert.equal(after.entry.description, "Indent style (edited)");
    assert.equal(after.entry.type, "project");
    assert.match(after.body, /Use two spaces\./);
    assert.equal(after.entry.source, "assistant", "source survives an edit");
    assert.equal(after.entry.confirmed, false, "confirmation survives an edit");
    assert.equal(after.entry.anchor?.sessionId, "s-1", "anchor survives an edit");

    // Global scope reads its own entry and does not leak project entries.
    const globalMissing = await fetch(`${server.origin}/api/memory/entry?name=pref-tabs&scope=global`, { headers: server.headers });
    assert.equal(globalMissing.status, 404);
    await fetch(`${server.origin}/api/memory`, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ scope: "global", name: "global-note", description: "Global", type: "user", body: "Remember this." }),
    });
    const globalView = await (await fetch(`${server.origin}/api/memory/entry?name=global-note&scope=global`, { headers: server.headers })).json() as {
      entry: { name: string }; body: string;
    };
    assert.equal(globalView.entry.name, "global-note");
    assert.match(globalView.body, /Remember this\./);

    // An untrusted project never reveals a body.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-memory-untrusted-"));
    try {
      const untrusted = await fetch(`${server.origin}/api/memory/entry?name=pref-tabs&cwd=${encodeURIComponent(other)}`, { headers: server.headers });
      assert.equal(untrusted.status, 404);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  } finally {
    server.close();
  }
});

test("memory: only an explicit page edit keeps provenance, and a confirmation never outlives its source", () => {
  const { store } = trustedStore();
  store.write({
    name: "pref-language", description: "Reply language", type: "user", body: "Reply in Chinese.",
    source: "user", confirmed: true,
    anchor: { sessionId: "s-1", messageIndex: 2, excerpt: "reply in chinese" },
  });

  // A model extraction rewriting the same name without provenance must not inherit the person's
  // confirmation or source: the new body is the model's own claim.
  const extracted = store.write({ name: "pref-language", description: "Reply language", type: "user", body: "Reply in English." });
  assert.equal(extracted.source, undefined, "extraction does not inherit source");
  assert.equal(extracted.confirmed, undefined, "extraction does not inherit confirmed");
  assert.equal(extracted.anchor, undefined, "extraction does not inherit anchor");

  store.write({ name: "pref-language", description: "Reply language", type: "user", body: "Reply in Chinese.", source: "user", confirmed: true });
  // The page edit keeps provenance, but switching the source to the assistant drops confirmation.
  const changedSource = store.write(
    { name: "pref-language", description: "Reply language", type: "user", body: "Reply in Japanese.", source: "assistant" },
    { preserveMetadata: true },
  );
  assert.equal(changedSource.source, "assistant");
  assert.notEqual(changedSource.confirmed, true, "confirmed must not survive an assistant source");

  const kept = store.write(
    { name: "pref-language", description: "Reply language (edited)", type: "user", body: "Reply in Chinese, please." },
    { preserveMetadata: true },
  );
  assert.equal(kept.source, "assistant");
  assert.equal(kept.description, "Reply language (edited)");
});
