import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  WorklineError, addSpaceArtifact, addSpaceSession, applyContextSections, createSpace, getSpace, getSpaceContext,
  isSpaceId, listContextHeadings, listSpaceArtifacts, listSpaces, removeSpaceArtifact, removeSpaceSession,
  runSpaceTidyPass, spaceBundle, spacesNeedingTidy, tidySpaceContext, updateSpace, writeSpaceContext,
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

test("workline: space_context_write supports partial section patches with code-fence awareness", async () => {
  const root = tmp("nexon-workline-sections-");
  try {
    const space = createSpace(root, { name: "Alpha" });
    const initial = [
      "## 最新进展",
      "",
      "旧进展。",
      "",
      "### 细节",
      "```bash",
      "# ## 推进建议",
      "echo ok",
      "```",
      "",
      "## 推进建议",
      "",
      "旧建议。",
      "",
      "## 待清理",
      "",
      "删掉这一节。",
      "",
    ].join("\n");
    const seeded = writeSpaceContext(root, space.id, { content: initial, expected_revision: 1 });
    assert.equal(seeded.revision, 2);

    // Passing both content and sections is refused.
    assert.throws(
      () => writeSpaceContext(root, space.id, { content: "x", sections: [{ heading: "## A", content: "b" }], expected_revision: 2 }),
      (err: unknown) => err instanceof WorklineError && err.status === 400,
    );

    // Update one section, delete another, append a new one — while keeping fenced `#` intact.
    const patched = await runBuiltinTool("space_context_write", {
      id: space.id,
      expected_revision: 2,
      sections: [
        { heading: "## 最新进展", content: "新进展，已验证。" },
        { heading: "## 待清理", content: "" },
        { heading: "## 备注", content: "新增备注。" },
      ],
    }, undefined, { space: { home: root } });
    assert.equal(patched.ok, true, patched.text);
    const after = getSpaceContext(root, space.id);
    assert.equal(after.revision, 3);
    assert.match(after.content, /新进展，已验证。/);
    assert.match(after.content, /## 推进建议\n\n旧建议。/, "sibling heading preserved");
    assert.doesNotMatch(after.content, /### 细节/, "subsection replaced with its parent section");
    assert.doesNotMatch(after.content, /## 待清理/, "empty section deleted");
    assert.match(after.content, /## 备注\n\n新增备注。/, "unmatched section appended");

    // Stale revision conflict refuses section patch without modifying the brief.
    const stale = await runBuiltinTool("space_context_write", {
      id: space.id,
      expected_revision: 2,
      sections: [{ heading: "## 备注", content: "不应覆盖" }],
    }, undefined, { space: { home: root } });
    assert.equal(stale.ok, false);
    assert.match(stale.text, /conflict/i);
    assert.match(getSpaceContext(root, space.id).content, /新增备注。/);

    // Code-fence headings inside a section do not terminate that section prematurely.
    const fenceSpace = createSpace(root, { name: "Fence" });
    writeSpaceContext(root, fenceSpace.id, {
      content: "## 笔记\n\n```sh\n## 不是标题\necho 1\n```\n\n尾部文本。\n\n## 下节\n\n保持。\n",
      expected_revision: 1,
    });
    const afterFence = writeSpaceContext(root, fenceSpace.id, {
      sections: [{ heading: "## 笔记", content: "替换后。" }],
      expected_revision: 2,
    });
    assert.doesNotMatch(afterFence.content, /尾部文本/);
    assert.match(afterFence.content, /## 下节\n\n保持。/);
  } finally {
    cleanup(root);
  }
});

test("workline: tidy enforces shrinking, soft limit, locked sections, and archives the old brief", async () => {
  const root = tmp("nexon-workline-tidy-");
  try {
    const space = createSpace(root, { name: "LongBrief" });
    const longBody = "详情内容。".repeat(300);
    const original = `## 最新进展\n\n${longBody}\n\n## 推进建议\n\n继续推进。\n`;
    const seeded = writeSpaceContext(root, space.id, { content: original, expected_revision: 1 });
    assert.equal(spacesNeedingTidy(root, 200).length, 1);

    assert.throws(
      () => tidySpaceContext(root, space.id, { content: `${original}extra`, expected_revision: seeded.revision, soft_limit: 200 }),
      (err: unknown) => err instanceof WorklineError && err.code === "tidy-not-shorter",
    );
    assert.throws(
      () => tidySpaceContext(root, space.id, { content: longBody.slice(0, 250), expected_revision: seeded.revision, soft_limit: 200 }),
      (err: unknown) => err instanceof WorklineError && err.code === "tidy-still-too-long",
    );
    assert.throws(
      () => tidySpaceContext(root, space.id, { content: "## 最新进展\n\n精简。\n", expected_revision: seeded.revision, soft_limit: 200 }),
      (err: unknown) => err instanceof WorklineError && err.code === "tidy-locked-section-missing",
    );
    assert.throws(
      () => tidySpaceContext(root, space.id, { content: "## 最新进展\n\n精简。\n\n## 推进建议\n\n下步。\n", expected_revision: 99, soft_limit: 200 }),
      (err: unknown) => err instanceof WorklineError && err.code === "revision-conflict",
    );

    const pass = await runSpaceTidyPass(
      root,
      async () => "## 最新进展\n\n精简完成。\n\n## 推进建议\n\n下一步。\n",
      { softLimit: 200, maxSpaces: 2, now: 1_700_000_000_000 },
    );
    assert.deepEqual(pass.tidied, [space.id]);
    assert.equal(pass.checked, 1);
    const updated = getSpaceContext(root, space.id);
    assert.equal(updated.revision, seeded.revision + 1);
    assert.match(updated.content, /精简完成。/);
    const archiveDir = path.join(root, "spaces", space.id, "context-archive");
    const archives = fs.readdirSync(archiveDir).filter((name) => name.endsWith(".md"));
    assert.equal(archives.length, 1);
    assert.equal(fs.readFileSync(path.join(archiveDir, archives[0]), "utf8"), original);

    // Rate-limited within minIntervalMs.
    const blocked = await runSpaceTidyPass(root, async () => "x", {
      softLimit: 10,
      lastRunAt: 1_700_000_000_000,
      now: 1_700_000_000_000 + 60_000,
    });
    assert.equal(blocked.stopped, true);
    assert.equal(blocked.checked, 0);
  } finally {
    cleanup(root);
  }
});

test("workline: fence edge cases, CRLF patches, patch size caps, XOR wording, and tidy HTTP routes", async () => {
  const root = tmp("nexon-workline-audit-");
  try {
    // Backtick info string containing backtick is inline code (not a fence opener), so headings after it stay visible.
    const inlineTick = "```js`\n\n## 推进建议\n\n保持可见。\n";
    assert.deepEqual(listContextHeadings(inlineTick), ["## 推进建议"]);

    // Mixed closing fences must not close an open fence prematurely.
    const mixedClose = [
      "## 笔记",
      "",
      "```sh",
      "## 假标题1",
      "```~",
      "## 假标题2",
      "```",
      "",
      "## 推进建议",
      "",
      "真正标题。",
      "",
    ].join("\n");
    assert.deepEqual(listContextHeadings(mixedClose), ["## 笔记", "## 推进建议"]);
    const patchedMixed = applyContextSections(mixedClose, [{ heading: "## 笔记", content: "已替换。" }]);
    assert.doesNotMatch(patchedMixed, /假标题/);
    assert.match(patchedMixed, /## 推进建议\n\n真正标题。/);

    // Tilde fence cannot be closed by backticks.
    const tildeFence = "## 甲\n\n~~~md\n## 假甲\n```\n## 假乙\n~~~\n\n## 乙\n\n内容。\n";
    assert.deepEqual(listContextHeadings(tildeFence), ["## 甲", "## 乙"]);

    // CRLF input is normalized cleanly on section patch.
    const crlfDoc = "## 最新进展\r\n\r\n旧内容。\r\n\r\n## 推进建议\r\n\r\n旧建议。\r\n";
    const crlfPatched = applyContextSections(crlfDoc, [{ heading: "## 最新进展", content: "新一行\r\n第二行" }]);
    assert.equal(crlfPatched, "## 最新进展\n\n新一行\n第二行\n\n## 推进建议\n\n旧建议。\n");

    // Cumulative / per-patch size limit is enforced before applyContextSections allocates.
    const sizeSpace = createSpace(root, { name: "SizeCheck" });
    assert.throws(
      () => writeSpaceContext(root, sizeSpace.id, {
        expected_revision: 1,
        sections: [
          { heading: "## A", content: "a".repeat(600_000) },
          { heading: "## B", content: "b".repeat(500_000) },
        ],
      }),
      (err: unknown) => err instanceof WorklineError && err.status === 400,
    );
    assert.throws(
      () => writeSpaceContext(root, sizeSpace.id, {
        expected_revision: 1,
        sections: [{ heading: "## A", content: "a".repeat(1_000_001) }],
      }),
      (err: unknown) => err instanceof WorklineError && err.status === 400,
    );

    // space_context_write XOR message distinguishes missing both vs passing both.
    const missingBoth = await runBuiltinTool("space_context_write", {
      id: sizeSpace.id,
      expected_revision: 1,
    }, undefined, { space: { home: root } });
    assert.equal(missingBoth.ok, false);
    assert.doesNotMatch(missingBoth.text, /not both/);
    const passedBoth = await runBuiltinTool("space_context_write", {
      id: sizeSpace.id,
      expected_revision: 1,
      content: "x",
      sections: [{ heading: "## A", content: "y" }],
    }, undefined, { space: { home: root } });
    assert.equal(passedBoth.ok, false);
    assert.match(passedBoth.text, /not both/);

    // HTTP routes: GET /api/spaces/tidy-candidates is not shadowed by GET /api/spaces/:id,
    // and PUT /api/spaces/:id/context/tidy ignores untrusted now/soft_limit from request body.
    const longSpace = createSpace(root, { name: "HttpTidy" });
    const longText = `## 最新进展\n\n${"细节。".repeat(4_500)}\n\n## 推进建议\n\n继续。\n`;
    const seeded = writeSpaceContext(root, longSpace.id, { content: longText, expected_revision: 1 });
    const running = await startServer({ store: new SessionStore(root), mcp: false });
    const url = new URL(running.url);
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
    try {
      const candRes = await fetch(`${url.origin}/api/spaces/tidy-candidates`, { headers });
      assert.equal(candRes.status, 200);
      const candBody = await candRes.json() as { candidates: Array<{ id: string; revision: number }> };
      assert.ok(candBody.candidates.some((row) => row.id === longSpace.id && row.revision === seeded.revision));

      // Untrusted soft_limit cannot raise the 12,000-char limit.
      const tooLong = `## 最新进展\n\n${"短。".repeat(6_200)}\n\n## 推进建议\n\n继续。\n`;
      assert.ok(tooLong.length > 12_000 && tooLong.length < longText.length);
      const deniedSoft = await fetch(`${url.origin}/api/spaces/${longSpace.id}/context/tidy`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          content: tooLong,
          expected_revision: seeded.revision,
          soft_limit: 999_999,
          now: 1e20,
        }),
      });
      assert.equal(deniedSoft.status, 400);
      const deniedBody = await deniedSoft.json() as { code?: string };
      assert.equal(deniedBody.code, "tidy-still-too-long");

      // Valid tidy with bogus now: 1e20 succeeds using server time (never throws RangeError 500).
      const beforeAt = Date.now();
      const okRes = await fetch(`${url.origin}/api/spaces/${longSpace.id}/context/tidy`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          content: "## 最新进展\n\n精简。\n\n## 推进建议\n\n下一步。\n",
          expected_revision: seeded.revision,
          now: 1e20,
        }),
      });
      assert.equal(okRes.status, 200);
      const okBody = await okRes.json() as { context: { revision: number; updated_at: number } };
      assert.equal(okBody.context.revision, seeded.revision + 1);
      assert.ok(okBody.context.updated_at >= beforeAt && okBody.context.updated_at < beforeAt + 60_000);
    } finally {
      running.hub.close();
      running.http.close();
    }
  } finally {
    cleanup(root);
  }
});
