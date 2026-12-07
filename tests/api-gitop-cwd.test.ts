import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "../desktop/renderer/src/api";

/**
 * The Git panel's writes must name their folder in the query: the service's POST route reads the
 * folder from there, and one sent only in the body is ignored — the write then lands in whatever
 * folder the service was started in. A test on the route alone cannot see this, so the client's
 * own request is checked here.
 */
test("a git write names its folder in the query and not in the body", async (t) => {
  const calls: { url: string; body: unknown }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ ok: true, output: "", status: { root: "/repo", files: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });

  await api.gitOp("/repo/one", "stage", { paths: ["a.txt"] });
  await api.gitOp("/repo/two", "apply-hunk", { mode: "stage", patch: "diff --git a/a b/a\n" });

  assert.equal(calls.length, 2);
  for (const call of calls) {
    const url = new URL(call.url, "http://127.0.0.1");
    assert.equal(url.pathname, "/api/workbench/git");
    assert.ok(url.searchParams.get("cwd"), `no cwd in the query: ${call.url}`);
    assert.equal((call.body as { cwd?: unknown }).cwd, undefined, "the body must not carry the folder");
  }
  assert.equal(new URL(calls[0].url, "http://127.0.0.1").searchParams.get("cwd"), "/repo/one");
  assert.equal(new URL(calls[1].url, "http://127.0.0.1").searchParams.get("cwd"), "/repo/two");
  assert.deepEqual((calls[0].body as { paths?: unknown }).paths, ["a.txt"]);
  assert.equal((calls[1].body as { action?: unknown }).action, "apply-hunk");
});
