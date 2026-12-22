import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  WorklineError, addSpaceArtifact, addSpaceSession, createSpace, getSpace, getSpaceContext,
  isSpaceId, listSpaceArtifacts, listSpaces, removeSpaceArtifact, removeSpaceSession,
  spaceBundle, updateSpace, writeSpaceContext,
} from "../src/workline.js";
import { SessionStore } from "../src/session.js";
import { startServer } from "../src/server.js";
import { decideBuiltinTool } from "../src/policy.js";
import { runBuiltinTool } from "../src/tools/index.js";
import { parseSpaceBrief } from "../desktop/renderer/src/lib/space-brief.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

test("workline storage: spaces, context revisions, sessions and artifacts stay under NEXON_HOME/spaces", () => {
  const root = tmp("nexon-workline-");
  const home = path.join(root, "home");
  const work = path.join(root, "project");
  fs.mkdirSync(work, { recursive: true });
  try {
    const space = createSpace(home, {
      id: "release-1",
      name: "Release v1",
      objective: "Ship the first slice",
      projects: [work],
    });
    assert.equal(space.id, "release-1");
    const dir = path.join(home, "spaces", "release-1");
    assert.equal(fs.existsSync(path.join(dir, "space.json")), true);
    assert.equal(fs.existsSync(path.join(dir, "context.md")), true);
    assert.equal(fs.existsSync(path.join(dir, "context.meta.json")), true);
    assert.equal(fs.existsSync(path.join(dir, "artifacts.json")), true);
    assert.deepEqual(space.projects, [work]);
    assert.deepEqual(space.sessions, []);

    assert.equal(listSpaces(home).length, 1);
    assert.equal(getSpace(home, "release-1").name, "Release v1");

    const updated = updateSpace(home, "release-1", { name: "Release v1.1", objective: "Ship safely" });
    assert.equal(updated.name, "Release v1.1");
    assert.equal(updated.objective, "Ship safely");
    assert.deepEqual(updated.projects, [work]);
    assert.throws(() => updateSpace(home, "release-1", {}), (err: unknown) =>
      err instanceof WorklineError && err.code === "space-invalid");

    // Context starts at revision 1; each write increments it and expected_revision guards conflicts.
    let context = getSpaceContext(home, "release-1");
    assert.equal(context.revision, 1);
    assert.equal(context.content, "");
    context = writeSpaceContext(home, "release-1", { content: "# Context\nfirst", expected_revision: 1 });
    assert.equal(context.revision, 2);
    assert.equal(context.content, "# Context\nfirst");
    context = writeSpaceContext(home, "release-1", { content: "# Context\nsecond" });
    assert.equal(context.revision, 3);
    assert.throws(
      () => writeSpaceContext(home, "release-1", { content: "stale", expected_revision: 2 }),
      (err: unknown) => err instanceof WorklineError && err.status === 409 && err.code === "revision-conflict"
        && (err.extra as { revision?: number }).revision === 3,
    );
    assert.equal(getSpaceContext(home, "release-1").revision, 3, "a refused write leaves the revision alone");
    assert.equal(fs.readFileSync(path.join(dir, "context.md"), "utf8"), "# Context\nsecond");

    // Session membership is validated and idempotent.
    assert.equal(addSpaceSession(home, "release-1", "session-1").added, true);
    assert.equal(addSpaceSession(home, "release-1", "session-1").added, false);
    assert.deepEqual(getSpace(home, "release-1").sessions, ["session-1"]);
    assert.throws(() => addSpaceSession(home, "release-1", "../escape"), (err: unknown) =>
      err instanceof WorklineError && err.code === "session-invalid");
    assert.equal(removeSpaceSession(home, "release-1", "session-1").removed, true);
    assert.equal(removeSpaceSession(home, "release-1", "session-1").removed, false);

    // Deliverables Library: add, list, remove, with traversal refused.
    const added = addSpaceArtifact(home, "release-1", {
      title: "Release notes", path: path.join(work, "notes.md"), kind: "file", session_id: "session-1",
    });
    assert.equal(added.artifact.title, "Release notes");
    assert.equal(added.artifact.session_id, "session-1");
    assert.equal(listSpaceArtifacts(home, "release-1").length, 1);
    assert.throws(() => addSpaceArtifact(home, "release-1", { path: "../outside.txt" }), (err: unknown) =>
      err instanceof WorklineError && err.code === "artifact-invalid");
    assert.throws(() => removeSpaceArtifact(home, "release-1", "missing-artifact"), (err: unknown) =>
      err instanceof WorklineError && err.status === 404 && err.code === "artifact-not-found");
    const bundle = spaceBundle(home, "release-1");
    assert.equal(bundle.context.revision, 3);
    assert.equal(bundle.artifacts.length, 1);
    const removed = removeSpaceArtifact(home, "release-1", added.artifact.id);
    assert.equal(removed.removed.id, added.artifact.id);
    assert.equal(listSpaceArtifacts(home, "release-1").length, 0);

    // Unsafe ids never reach the file system.
    assert.equal(isSpaceId("release-1"), true);
    assert.equal(isSpaceId("../evil"), false);
    assert.equal(isSpaceId("a/b"), false);
    assert.equal(isSpaceId("con"), false);
    assert.throws(() => createSpace(home, { id: "../evil", name: "Escape" }), (err: unknown) =>
      err instanceof WorklineError && err.status === 400 && err.code === "space-invalid");
    assert.throws(() => getSpace(home, ".."), (err: unknown) =>
      err instanceof WorklineError && err.code === "space-invalid");
    assert.equal(fs.existsSync(path.join(root, "evil")), false);
    assert.equal(fs.existsSync(path.join(home, "evil")), false);
    assert.throws(() => createSpace(home, { id: "release-1", name: "Duplicate" }), (err: unknown) =>
      err instanceof WorklineError && err.status === 409 && err.code === "space-exists");
    assert.throws(() => getSpace(home, "missing"), (err: unknown) =>
      err instanceof WorklineError && err.status === 404 && err.code === "space-not-found");
    assert.throws(() => createSpace(home, { name: "Bad\nname" }), (err: unknown) =>
      err instanceof WorklineError && err.code === "space-invalid");
  } finally {
    cleanup(root);
  }
});

test("space API: create, get, update, context conflict, sessions and artifacts over HTTP", async (t) => {
  const dir = tmp("nexon-workline-http-");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(path.join(dir, "home"));
  const running = await startServer({ store, mcp: false });
  t.after(() => {
    running.hub.close();
    running.http.close();
    running.http.closeAllConnections?.();
    cleanup(dir);
  });
  const url = new URL(running.url);
  const headers = {
    Authorization: `Bearer ${url.searchParams.get("token")}`,
    "Content-Type": "application/json",
  };
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${url.origin}${route}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  const created = await call("POST", "/api/spaces", {
    name: "Launch", objective: "Ship the slice", projects: [work],
  });
  assert.equal(created.status, 200);
  const space = created.body.space as { id: string; name: string; objective: string; projects: string[] };
  assert.ok(space.id);
  assert.equal(space.name, "Launch");
  assert.deepEqual(space.projects, [work]);

  const list = await call("GET", "/api/spaces");
  assert.equal(list.status, 200);
  assert.equal((list.body.spaces as { id: string }[]).some((row) => row.id === space.id), true);

  const bundle = await call("GET", `/api/spaces/${space.id}`);
  assert.equal(bundle.status, 200);
  assert.equal((bundle.body.context as { revision: number }).revision, 1);

  const renamed = await call("POST", `/api/spaces/${space.id}/update`, { name: "Launch v2" });
  assert.equal(renamed.status, 200);
  assert.equal((renamed.body.space as { name: string }).name, "Launch v2");
  assert.equal((renamed.body.space as { objective: string }).objective, "Ship the slice");

  const wrote = await call("PUT", `/api/spaces/${space.id}/context`, {
    content: "# Plan\none", expected_revision: 1,
  });
  assert.equal(wrote.status, 200);
  assert.equal((wrote.body.context as { revision: number }).revision, 2);
  assert.equal((wrote.body.context as { content: string }).content, "# Plan\none");

  const conflict = await call("PUT", `/api/spaces/${space.id}/context`, {
    content: "stale", expected_revision: 1,
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "revision-conflict");
  assert.equal(conflict.body.revision, 2);

  const context = await call("GET", `/api/spaces/${space.id}/context`);
  assert.equal(context.status, 200);
  assert.equal((context.body.context as { content: string }).content, "# Plan\none");
  assert.equal((context.body.context as { revision: number }).revision, 2);

  const addedSession = await call("POST", `/api/spaces/${space.id}/sessions/add`, { session_id: "sess-1" });
  assert.equal(addedSession.status, 200);
  assert.equal(addedSession.body.added, true);
  const badSession = await call("POST", `/api/spaces/${space.id}/sessions/add`, { session_id: "../x" });
  assert.equal(badSession.status, 400);
  assert.equal(badSession.body.code, "session-invalid");
  const removedSession = await call("POST", `/api/spaces/${space.id}/sessions/remove`, { session_id: "sess-1" });
  assert.equal(removedSession.status, 200);
  assert.equal(removedSession.body.removed, true);

  const addedArtifact = await call("POST", `/api/spaces/${space.id}/artifacts/add`, {
    title: "Summary", path: path.join(work, "summary.md"), kind: "report",
  });
  assert.equal(addedArtifact.status, 200);
  const artifact = addedArtifact.body.artifact as { id: string; title: string };
  assert.equal(artifact.title, "Summary");
  const artifacts = await call("GET", `/api/spaces/${space.id}/artifacts`);
  assert.equal(artifacts.status, 200);
  assert.equal((artifacts.body.artifacts as { id: string }[]).length, 1);
  const removedArtifact = await call("POST", `/api/spaces/${space.id}/artifacts/remove`, { artifact_id: artifact.id });
  assert.equal(removedArtifact.status, 200);
  assert.equal((removedArtifact.body.artifacts as unknown[]).length, 0);

  const missing = await call("GET", "/api/spaces/no-such-space");
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, "space-not-found");
});

test("space tools: assistant-only workline tools guard the brief with revisions and keep the person's edit", async () => {
  const root = tmp("nexon-space-tools-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    // Outside the assistant conversation there is no space configuration: the runner refuses.
    const outside = await runBuiltinTool("space_list", {}, undefined, {});
    assert.equal(outside.ok, false);
    assert.match(outside.text, /assistant conversation/);

    const opts = { space: { home } };
    const empty = await runBuiltinTool("space_list", {}, undefined, opts);
    assert.equal(empty.ok, true);
    assert.match(empty.text, /No spaces yet/);

    const created = await runBuiltinTool("space_create", {
      name: "Launch", objective: "Ship the slice", projects: [work],
    }, undefined, opts);
    assert.equal(created.ok, true, created.text);
    const id = /space (sp-[a-z0-9-]+)/.exec(created.text)?.[1];
    assert.ok(id, created.text);

    const list = await runBuiltinTool("space_list", {}, undefined, opts);
    assert.equal(list.ok, true);
    assert.ok(list.text.includes(id as string), list.text);
    assert.match(list.text, /Ship the slice/);

    const got = await runBuiltinTool("space_get", { id }, undefined, opts);
    assert.equal(got.ok, true, got.text);
    assert.match(got.text, /brief revision: 1/);
    assert.match(got.text, /objective: Ship the slice/);

    const updated = await runBuiltinTool("space_update", { id, objective: "Ship safely" }, undefined, opts);
    assert.equal(updated.ok, true, updated.text);
    assert.match(updated.text, /Ship safely/);

    const read = await runBuiltinTool("space_context_read", { id }, undefined, opts);
    assert.equal(read.ok, true, read.text);
    assert.match(read.text, /revision: 1/);

    // The brief write requires the revision the caller read.
    const noRevision = await runBuiltinTool("space_context_write", { id, content: "x" }, undefined, opts);
    assert.equal(noRevision.ok, false);
    assert.match(noRevision.text, /expected_revision/);

    const wrote = await runBuiltinTool("space_context_write", {
      id,
      expected_revision: 1,
      content: "## 最新进展\nBuilt the parser.\n\n## 推进建议\nWire the panel.",
    }, undefined, opts);
    assert.equal(wrote.ok, true, wrote.text);
    assert.match(wrote.text, /revision is now 2/);

    // The person saves an edit in the panel while the assistant still holds revision 2.
    writeSpaceContext(home, id as string, {
      content: "## 最新进展\nPerson's edit.", expected_revision: 2,
    });

    const stale = await runBuiltinTool("space_context_write", {
      id,
      expected_revision: 2,
      content: "## 最新进展\nAssistant's stale write.",
    }, undefined, opts);
    assert.equal(stale.ok, false);
    assert.match(stale.text, /conflict/);
    assert.match(stale.text, /revision 3/);
    assert.match(stale.text, /Person's edit\./, "the conflict returns the latest content");
    assert.match(stale.text, /expected_revision 3/);
    // Nothing was overwritten: the person's edit stays the brief.
    assert.equal(getSpaceContext(home, id).content, "## 最新进展\nPerson's edit.");
    assert.equal(getSpaceContext(home, id).revision, 3);

    // Merging on the latest revision succeeds.
    const merged = await runBuiltinTool("space_context_write", {
      id,
      expected_revision: 3,
      content: "## 最新进展\nPerson's edit.\n\n## 推进建议\nWire the panel.",
    }, undefined, opts);
    assert.equal(merged.ok, true, merged.text);
    assert.equal(getSpaceContext(home, id).revision, 4);

    // The panel pulls the two sections out for display; other text stays in the editor.
    assert.deepEqual(parseSpaceBrief(getSpaceContext(home, id).content), {
      progress: "Person's edit.",
      advice: "Wire the panel.",
    });
    assert.deepEqual(parseSpaceBrief("plain text with no headings"), { progress: "", advice: "" });
    assert.deepEqual(parseSpaceBrief("## Latest progress\nDone.\n## Next steps:\n1. Ship"), {
      progress: "Done.", advice: "1. Ship",
    });
    assert.deepEqual(parseSpaceBrief("## 最新进展\n### 子标题\n细节\n\n### 另一节\n更多\n## 推进建议\n下一步"), {
      progress: "### 子标题\n细节\n\n### 另一节\n更多", advice: "下一步",
    });

    // Reads are allowed in every mode; writes follow the mode's write rule.
    assert.equal(decideBuiltinTool("space_list", {}, "plan").action, "allow");
    assert.equal(decideBuiltinTool("space_get", { id }, "plan").action, "allow");
    assert.equal(decideBuiltinTool("space_context_read", { id }, "plan").action, "allow");
    assert.equal(decideBuiltinTool("space_context_write", { id }, "plan").action, "deny");
    assert.equal(decideBuiltinTool("space_context_write", { id }, "confirm").action, "ask");
    assert.equal(decideBuiltinTool("space_context_write", { id }, "autonomous").action, "allow");
    assert.equal(decideBuiltinTool("space_create", { name: "x" }, "confirm").action, "ask");
    assert.equal(decideBuiltinTool("space_update", { id }, "plan").action, "deny");
  } finally {
    cleanup(root);
  }
});
