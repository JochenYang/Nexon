import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer } from "../src/server.js";
import { SessionStore, saveSettings } from "../src/session.js";
import { putStoredSecret } from "../src/providers/store.js";
import { createProvider } from "../src/code-review/providers/index.js";
import type { FetchLike } from "../src/code-review/types.js";

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

function recordingFetch(handler: (call: RecordedCall) => Response | Promise<Response>): {
  fetchImpl: FetchLike;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: RecordedCall = {
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withServer(
  codeReviewFetch: FetchLike,
  fn: (ctx: {
    home: string;
    request: (method: string, route: string, body?: unknown) => Promise<{ status: number; json: Record<string, unknown>; text: string }>;
  }) => Promise<void>,
): Promise<void> {
  const home = tmp("nexon-code-review-pull-actions-home-");
  const running = await startServer({
    store: new SessionStore(home),
    mcp: false,
    codeReviewFetch,
  });
  const base = running.url.split("?")[0];
  const token = new URL(running.url).searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const request = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${base}${route}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Keep the raw text for diagnostics.
    }
    return { status: res.status, json: parsed as Record<string, unknown>, text };
  };
  try {
    await fn({ home, request });
  } finally {
    running.hub.close();
    running.http.close();
    running.http.closeAllConnections?.();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function seedGithub(home: string, repos: string[], chats: Record<string, string> = {}): void {
  putStoredSecret(home, "code-review:github", JSON.stringify({ accessToken: "gh-token", account: "octocat" }));
  saveSettings({ code_review: { connections: { github: { account: "octocat", repos } }, chats } }, home);
}

function openPull(headSha: string): Record<string, unknown> {
  return {
    number: 7,
    title: "Fix parser",
    user: { login: "alice" },
    state: "open",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    html_url: "https://github.com/acme/app/pull/7",
    head: { ref: "fix", sha: headSha },
    base: { ref: "main", sha: "basesha" },
    merged: false,
  };
}

/* ------------------------------- adapters ------------------------------- */

test("GitHub merge sends the head guard and close patches the pull request", async () => {
  const fake = recordingFetch((call) => {
    if (call.method === "PUT" && call.url === "https://api.github.com/repos/acme/app/pulls/7/merge") return json({ merged: true });
    if (call.method === "PATCH" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json({ number: 7, state: "closed" });
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  const provider = createProvider("github", { token: "gh-token", fetchImpl: fake.fetchImpl });
  await provider.mergePullRequest("acme/app", 7, "abc123");
  await provider.closePullRequest("acme/app", 7);
  const merge = fake.calls.find((call) => call.url.endsWith("/merge"));
  assert.ok(merge);
  assert.equal(merge.method, "PUT");
  assert.deepEqual(JSON.parse(merge.body), { sha: "abc123" });
  const close = fake.calls.find((call) => call.method === "PATCH");
  assert.ok(close);
  assert.deepEqual(JSON.parse(close.body), { state: "closed" });
});

test("Gitee merge uses PUT and close uses the pull request PATCH", async () => {
  const fake = recordingFetch((call) => {
    if (call.method === "PUT" && call.url === "https://gitee.com/api/v5/repos/acme/app/pulls/5/merge") return new Response("", { status: 200 });
    if (call.method === "PATCH" && call.url === "https://gitee.com/api/v5/repos/acme/app/pulls/5") return new Response("", { status: 200 });
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  const provider = createProvider("gitee", { token: "gitee-token", fetchImpl: fake.fetchImpl });
  await provider.mergePullRequest("acme/app", 5);
  await provider.closePullRequest("acme/app", 5);
  const merge = fake.calls.find((call) => call.url.endsWith("/merge"));
  assert.ok(merge);
  assert.equal(merge.method, "PUT");
  assert.ok(merge.body.includes("merge_method=merge"));
  assert.ok(!merge.body.includes("head_commit_sha"));
  const close = fake.calls.find((call) => call.method === "PATCH");
  assert.ok(close);
  assert.ok(close.body.includes("state=closed"));
});

test("CNB merge uses the merge endpoint and close patches state", async () => {
  const fake = recordingFetch((call) => {
    if (call.method === "PUT" && call.url === "https://api.cnb.cool/acme/app/-/pulls/9/merge") return json({ merged: true });
    if (call.method === "PATCH" && call.url === "https://api.cnb.cool/acme/app/-/pulls/9") return json({ state: "closed" });
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  const provider = createProvider("cnb", { token: "cnb-token", fetchImpl: fake.fetchImpl });
  await provider.mergePullRequest("acme/app", 9);
  await provider.closePullRequest("acme/app", 9);
  const merge = fake.calls.find((call) => call.url.endsWith("/merge"));
  assert.ok(merge);
  assert.equal(merge.method, "PUT");
  assert.deepEqual(JSON.parse(merge.body), { merge_style: "merge" });
  const close = fake.calls.find((call) => call.method === "PATCH");
  assert.ok(close);
  assert.deepEqual(JSON.parse(close.body), { state: "closed" });
});

/* --------------------------------- routes --------------------------------- */

test("a session binding resolves to its pull request or issue", async () => {
  await withServer(recordingFetch(() => json({})).fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"], {
      "github:acme/app#7": "sess-pull",
      "issue:github:acme/app#11": "sess-issue",
    });
    const pull = await request("GET", "api/code-review/session?sessionId=sess-pull");
    assert.equal(pull.status, 200);
    assert.deepEqual(pull.json.target, { kind: "pull", platform: "github", repo: "acme/app", number: 7 });
    const issue = await request("GET", "api/code-review/session?sessionId=sess-issue");
    assert.deepEqual(issue.json.target, { kind: "issue", platform: "github", repo: "acme/app", number: "11" });
    const none = await request("GET", "api/code-review/session?sessionId=unknown");
    assert.equal(none.json.target, null);
    const missing = await request("GET", "api/code-review/session");
    assert.equal(missing.json.target, null);
  });
});

test("a worktree fix conversation resolves to its pull request; a removed repository hides it", async () => {
  await withServer(recordingFetch(() => json({})).fetchImpl, async ({ home, request }) => {
    putStoredSecret(home, "code-review:github", JSON.stringify({ accessToken: "gh-token", account: "octocat" }));
    saveSettings({
      code_review: {
        connections: { github: { account: "octocat", repos: ["acme/app", "acme/other"] } },
        chats: { "github:acme/app#7": "sess-pull" },
        worktrees: {
          "github:acme/other#9": { sessionId: "sess-fix", projectCwd: "/tmp/x", branch: "nexon/fix-9" },
        },
      },
    }, home);
    const fix = await request("GET", "api/code-review/session?sessionId=sess-fix");
    assert.deepEqual(fix.json.target, { kind: "pull", platform: "github", repo: "acme/other", number: 9 });

    // Removing the repository from the connection hides the binding instead of hitting a 404.
    saveSettings({
      code_review: {
        connections: { github: { account: "octocat", repos: ["acme/other"] } },
        chats: { "github:acme/app#7": "sess-pull" },
        worktrees: {},
      },
    }, home);
    const removed = await request("GET", "api/code-review/session?sessionId=sess-pull");
    assert.equal(removed.json.target, null);
  });
});

test("merge and close refuse a pull request that is already merged or closed", async () => {
  let state: "closed" | "open" = "closed";
  const fake = recordingFetch((call) => {
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app") {
      return json({ permissions: { admin: true, push: true, pull: true } });
    }
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") {
      return json({ ...openPull("head-2"), state, merged: state === "closed" });
    }
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/8") {
      return json({ ...openPull("head-3"), number: 8, state: "closed", merged: false });
    }
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  await withServer(fake.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    const merged = await request("POST", "api/code-review/pull-merge", {
      platform: "github", repo: "acme/app", number: 7, confirm: true, headSha: "head-2",
    });
    assert.equal(merged.json.ok, false);
    assert.equal(merged.json.reason, "not_open");
    const closed = await request("POST", "api/code-review/pull-close", {
      platform: "github", repo: "acme/app", number: 8, confirm: true,
    });
    assert.equal(closed.json.ok, false);
    assert.equal(closed.json.reason, "not_open");
    assert.equal(fake.calls.filter((call) => call.method === "PUT" || call.method === "PATCH").length, 0);
    state = "open";
  });
});

test("pull merge requires confirmation and refuses a changed head", async () => {
  const fake = recordingFetch((call) => {
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app") {
      return json({ permissions: { admin: true, push: true, pull: true } });
    }
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(openPull("head-2"));
    if (call.method === "PUT" && call.url === "https://api.github.com/repos/acme/app/pulls/7/merge") return json({ merged: true });
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  await withServer(fake.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    const unconfirmed = await request("POST", "api/code-review/pull-merge", { platform: "github", repo: "acme/app", number: 7 });
    assert.equal(unconfirmed.json.ok, false);
    assert.equal(unconfirmed.json.reason, "unconfirmed");
    assert.equal(fake.calls.filter((call) => call.method === "PUT").length, 0);

    const stale = await request("POST", "api/code-review/pull-merge", {
      platform: "github", repo: "acme/app", number: 7, confirm: true, headSha: "head-1",
    });
    assert.equal(stale.json.ok, false);
    assert.equal(stale.json.reason, "stale");
    assert.equal(fake.calls.filter((call) => call.method === "PUT").length, 0);

    // A merge without the reviewed head commit is refused instead of trusting whatever is current.
    const noHead = await request("POST", "api/code-review/pull-merge", {
      platform: "github", repo: "acme/app", number: 7, confirm: true,
    });
    assert.equal(noHead.json.ok, false);
    assert.equal(noHead.json.reason, "stale");
    assert.equal(fake.calls.filter((call) => call.method === "PUT").length, 0);

    const merged = await request("POST", "api/code-review/pull-merge", {
      platform: "github", repo: "acme/app", number: 7, confirm: true, headSha: "head-2",
    });
    assert.equal(merged.status, 200);
    assert.equal(merged.json.ok, true);
    const put = fake.calls.find((call) => call.method === "PUT");
    assert.ok(put);
    assert.deepEqual(JSON.parse(put.body), { sha: "head-2" });
  });
});

test("pull close patches the pull request only after confirmation", async () => {
  const fake = recordingFetch((call) => {
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app") {
      return json({ permissions: { admin: true, push: true, pull: true } });
    }
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(openPull("head-2"));
    if (call.method === "PATCH" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json({ number: 7, state: "closed" });
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  await withServer(fake.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    const unconfirmed = await request("POST", "api/code-review/pull-close", { platform: "github", repo: "acme/app", number: 7 });
    assert.equal(unconfirmed.json.reason, "unconfirmed");
    assert.equal(fake.calls.filter((call) => call.method === "PATCH").length, 0);

    const closed = await request("POST", "api/code-review/pull-close", {
      platform: "github", repo: "acme/app", number: 7, confirm: true,
    });
    assert.equal(closed.json.ok, true);
    assert.equal(closed.json.state, "closed");
    const patch = fake.calls.find((call) => call.method === "PATCH");
    assert.ok(patch);
    assert.deepEqual(JSON.parse(patch.body), { state: "closed" });
  });
});

test("repository access maps to merge/close permissions on all three platforms", async () => {
  const gh = createProvider("github", {
    token: "gh-token",
    fetchImpl: recordingFetch((call) => {
      if (call.url === "https://api.github.com/repos/acme/app") {
        return json({ permissions: { admin: false, push: false, triage: true, pull: true } });
      }
      throw new Error(`unexpected ${call.url}`);
    }).fetchImpl,
  });
  assert.deepEqual(await gh.getRepoAccess?.("acme/app"), { push: false, admin: false, triage: true, known: true });

  const gt = createProvider("gitee", {
    token: "gitee-token",
    fetchImpl: recordingFetch((call) => {
      if (call.url.startsWith("https://gitee.com/api/v5/repos/acme/app?access_token=")) {
        return json({ permission: { admin: false, push: true, pull: true } });
      }
      throw new Error(`unexpected ${call.url}`);
    }).fetchImpl,
  });
  const giteeAccess = await gt.getRepoAccess?.("acme/app");
  assert.equal(giteeAccess?.push, true);
  assert.equal(giteeAccess?.known, true);

  const cn = createProvider("cnb", {
    token: "cnb-token",
    fetchImpl: recordingFetch((call) => {
      if (call.url === "https://api.cnb.cool/acme/app") return json({ access: "Developer" });
      throw new Error(`unexpected ${call.url}`);
    }).fetchImpl,
  });
  const cnbAccess = await cn.getRepoAccess?.("acme/app");
  assert.deepEqual(cnbAccess, { push: true, admin: false, known: true });
});

test("GitHub replies natively to inline comments and falls back to null for flat comments", async () => {
  const fake = recordingFetch((call) => {
    if (call.method === "POST" && call.url === "https://api.github.com/repos/acme/app/pulls/7/comments/50/replies") {
      return json({ id: 56, user: { login: "octocat" }, body: "thanks", created_at: "2026-01-06T00:00:00Z", in_reply_to_id: 50 });
    }
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  const provider = createProvider("github", { token: "gh-token", fetchImpl: fake.fetchImpl });
  const flat = await provider.postReply?.("acme/app", 7, {
    comment: { id: "11", author: "alice", body: "note", createdAt: "2026-01-01T00:00:00Z", kind: "comment" },
    body: "hello",
  });
  assert.equal(flat, null);
  assert.equal(fake.calls.length, 0);
  const inline = await provider.postReply?.("acme/app", 7, {
    comment: { id: "55", author: "alice", body: "inline", createdAt: "2026-01-01T00:00:00Z", kind: "review_comment", inReplyTo: "50" },
    body: "thanks",
  });
  assert.equal(inline?.inReplyTo, "50");
  assert.equal(inline?.kind, "review_comment");
  const post = fake.calls[0];
  assert.ok(post);
  assert.deepEqual(JSON.parse(post.body), { body: "thanks" });
});

test("pull detail exposes viewer permissions and refuses a merge without push access", async () => {
  const fake = recordingFetch((call) => {
    if (call.url === "https://api.github.com/user") return json({ login: "octocat" });
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app") {
      return json({ permissions: { admin: false, push: false, triage: false, pull: true } });
    }
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(openPull("head-2"));
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/files")) return json([]);
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments")) return json([]);
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) return json([]);
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/reviews")) return json([]);
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  await withServer(fake.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    const detail = await request("GET", "api/code-review/pull?platform=github&repo=acme/app&number=7");
    assert.equal(detail.status, 200, detail.text);
    const pull = detail.json.pull as Record<string, unknown>;
    assert.deepEqual(pull.viewerPermissions, { canMerge: false, canClose: false });

    const merge = await request("POST", "api/code-review/pull-merge", {
      platform: "github", repo: "acme/app", number: 7, confirm: true, headSha: "head-2",
    });
    assert.equal(merge.json.ok, false);
    assert.equal(merge.json.reason, "forbidden");
    assert.equal(fake.calls.filter((call) => call.method === "PUT").length, 0);
  });
});

test("permissions: author without push may close but not merge; triage may close; unknown identity stays null", async () => {
  const makeFetch = (options: { viewer: string | null; perms: Record<string, boolean>; author: string }) => recordingFetch((call) => {
    if (call.url === "https://api.github.com/user") {
      if (options.viewer === null) return json({ message: "no" }, 500);
      return json({ login: options.viewer });
    }
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app") {
      return json({ permissions: options.perms });
    }
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") {
      return json({ ...openPull("head-2"), user: { login: options.author } });
    }
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/files")) return json([]);
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments")) return json([]);
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) return json([]);
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/reviews")) return json([]);
    if (call.method === "PATCH" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json({ number: 7, state: "closed" });
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });

  // The PR author with pull-only access: cannot merge, may close.
  const author = makeFetch({ viewer: "octocat", perms: { admin: false, push: false, triage: false, pull: true }, author: "octocat" });
  await withServer(author.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    const detail = await request("GET", "api/code-review/pull?platform=github&repo=acme/app&number=7");
    const pull = detail.json.pull as Record<string, unknown>;
    assert.deepEqual(pull.viewerPermissions, { canMerge: false, canClose: true });
    const merge = await request("POST", "api/code-review/pull-merge", { platform: "github", repo: "acme/app", number: 7, confirm: true, headSha: "head-2" });
    assert.equal(merge.json.reason, "forbidden");
    const close = await request("POST", "api/code-review/pull-close", { platform: "github", repo: "acme/app", number: 7, confirm: true });
    assert.equal(close.json.ok, true, close.text);
  });

  // A triage collaborator: cannot merge (no push), may close.
  const triage = makeFetch({ viewer: "octocat", perms: { admin: false, push: false, triage: true, pull: true }, author: "someone" });
  await withServer(triage.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    const detail = await request("GET", "api/code-review/pull?platform=github&repo=acme/app&number=7");
    const pull = detail.json.pull as Record<string, unknown>;
    assert.deepEqual(pull.viewerPermissions, { canMerge: false, canClose: true });
  });

  // Identity lookup failed on someone else's PR: close cannot be confirmed (null), merge still false.
  const unknownViewer = makeFetch({ viewer: null, perms: { admin: false, push: false, triage: false, pull: true }, author: "someone" });
  await withServer(unknownViewer.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    const detail = await request("GET", "api/code-review/pull?platform=github&repo=acme/app&number=7");
    const pull = detail.json.pull as Record<string, unknown>;
    assert.deepEqual(pull.viewerPermissions, { canMerge: false, canClose: null });
    // The server check must not allow closing when the identity is unknown.
    const close = await request("POST", "api/code-review/pull-close", { platform: "github", repo: "acme/app", number: 7, confirm: true });
    assert.equal(close.json.ok, false);
    assert.equal(close.json.reason, "forbidden");
  });
});

test("replyTo rejects malformed targets and a changed quote target", async () => {
  const fake = recordingFetch((call) => {
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(openPull("head-2"));
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments")) {
      return json([{ id: 11, user: { login: "alice" }, body: "original", created_at: "2026-01-01T00:00:00Z" }]);
    }
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) return json([]);
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  await withServer(fake.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    for (const bad of [42, "", "   ", null]) {
      const res = await request("POST", "api/code-review/writeback", {
        platform: "github", repo: "acme/app", number: 7, kind: "comment", body: "x", replyTo: bad, confirm: true,
      });
      assert.equal(res.status, 400, `replyTo ${JSON.stringify(bad)} must be refused: ${res.text}`);
      assert.equal(res.json.code, "invalid_reply_to");
    }
    // A reply without its confirmed preview is a broken request, not an unverified reply.
    const noPreview = await request("POST", "api/code-review/writeback", {
      platform: "github", repo: "acme/app", number: 7, kind: "comment", body: "x", replyTo: "11", confirm: true,
    });
    assert.equal(noPreview.status, 400, noPreview.text);
    assert.equal(noPreview.json.code, "invalid_reply_to");
    // A comment without the head it was written against is refused too.
    const noHead = await request("POST", "api/code-review/writeback", {
      platform: "github", repo: "acme/app", number: 7, kind: "comment", body: "x", confirm: true,
    });
    assert.equal(noHead.status, 400, noHead.text);
    assert.equal(noHead.json.code, "invalid_head_sha");
    const stale = await request("POST", "api/code-review/writeback", {
      platform: "github", repo: "acme/app", number: 7, kind: "comment", body: "x", replyTo: "11", headSha: "head-2",
      replyQuote: "> someone else:\n> changed\n\n", confirm: true,
    });
    assert.equal(stale.json.ok, false);
    assert.equal(stale.json.reason, "stale");
    assert.equal(fake.calls.filter((call) => call.method === "POST").length, 0);
  });
});

test("a comment or reply written against a moved head is refused as stale", async () => {
  const fake = recordingFetch((call) => {
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(openPull("head-new"));
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  await withServer(fake.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    const res = await request("POST", "api/code-review/writeback", {
      platform: "github", repo: "acme/app", number: 7, kind: "comment", body: "hello", headSha: "head-old", confirm: true,
    });
    assert.equal(res.json.ok, false, res.text);
    assert.equal(res.json.reason, "stale");
    assert.equal(fake.calls.filter((call) => call.method === "POST").length, 0, "nothing was posted");
  });
});

test("a reply to a flat comment is posted as a quoted comment; a native thread is used where available", async () => {
  const fake = recordingFetch((call) => {
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(openPull("head-2"));
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments")) {
      return json([{ id: 11, user: { login: "alice" }, body: "line one\nline two", created_at: "2026-01-01T00:00:00Z" }]);
    }
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) {
      return json([{ id: 55, user: { login: "alice" }, body: "inline", created_at: "2026-01-01T00:00:00Z", path: "src/a.ts", line: 3 }]);
    }
    if (call.method === "POST" && call.url === "https://api.github.com/repos/acme/app/issues/7/comments") {
      return json({ id: 12, user: { login: "octocat" }, body: JSON.parse(call.body).body, created_at: "2026-01-02T00:00:00Z" });
    }
    if (call.method === "POST" && call.url === "https://api.github.com/repos/acme/app/pulls/7/comments/55/replies") {
      return json({ id: 57, user: { login: "octocat" }, body: "thread answer", created_at: "2026-01-02T00:00:00Z", in_reply_to_id: 55 });
    }
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  await withServer(fake.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    const quote = await request("POST", "api/code-review/writeback", {
      platform: "github", repo: "acme/app", number: 7, kind: "comment", body: "my reply", replyTo: "11",
      replyQuote: "> alice:\n> line one\n> line two\n\n", headSha: "head-2", confirm: true,
    });
    assert.equal(quote.json.ok, true, quote.text);
    assert.equal((quote.json.reply as Record<string, unknown>).mode, "quote");
    const posted = fake.calls.find((call) => call.method === "POST" && call.url.endsWith("/issues/7/comments"));
    assert.ok(posted);
    const quotedBody = JSON.parse(posted.body).body as string;
    assert.ok(quotedBody.startsWith("> alice:\n> line one\n> line two\n\nmy reply"));

    const quotePreview = "> alice (src/a.ts:3):\n> inline\n\n";
    const thread = await request("POST", "api/code-review/writeback", {
      platform: "github", repo: "acme/app", number: 7, kind: "comment", body: "thread answer", replyTo: "55",
      replyQuote: quotePreview, headSha: "head-2", confirm: true,
    });
    assert.equal(thread.json.ok, true, thread.text);
    assert.equal((thread.json.reply as Record<string, unknown>).mode, "thread");

    const missing = await request("POST", "api/code-review/writeback", {
      platform: "github", repo: "acme/app", number: 7, kind: "comment", body: "x", replyTo: "999",
      replyQuote: "> alice:\n> line one\n> line two\n\n", headSha: "head-2", confirm: true,
    });
    assert.equal(missing.json.ok, false);
    assert.equal(missing.json.reason, "not_found");

    // A malformed replyQuote is a broken request, not "no quote".
    const badQuote = await request("POST", "api/code-review/writeback", {
      platform: "github", repo: "acme/app", number: 7, kind: "comment", body: "x", replyTo: "11", replyQuote: 42, confirm: true,
    });
    assert.equal(badQuote.status, 400);
    assert.equal(badQuote.json.code, "invalid_reply_to");
  });
});

test("a kind-prefixed reply target picks the right comment when ids collide across lists", async () => {
  const fake = recordingFetch((call) => {
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(openPull("head-2"));
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments")) {
      return json([{ id: 11, user: { login: "alice" }, body: "issue note", created_at: "2026-01-01T00:00:00Z" }]);
    }
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) {
      return json([{ id: 11, user: { login: "bob" }, body: "inline note", created_at: "2026-01-01T00:00:00Z", path: "src/a.ts", line: 2 }]);
    }
    if (call.method === "POST" && call.url === "https://api.github.com/repos/acme/app/pulls/7/comments/11/replies") {
      return json({ id: 99, user: { login: "octocat" }, body: "inline answer", created_at: "2026-01-02T00:00:00Z", in_reply_to_id: 11 });
    }
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  await withServer(fake.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    const res = await request("POST", "api/code-review/writeback", {
      platform: "github", repo: "acme/app", number: 7, kind: "comment", body: "inline answer", replyTo: "review_comment:11",
      replyQuote: "> bob (src/a.ts:2):\n> inline note\n\n", headSha: "head-2", confirm: true,
    });
    assert.equal(res.json.ok, true, res.text);
    assert.equal((res.json.reply as Record<string, unknown>).mode, "thread");
    assert.ok(fake.calls.some((call) => call.method === "POST" && call.url.endsWith("/pulls/7/comments/11/replies")));
    assert.equal(fake.calls.some((call) => call.method === "POST" && call.url.endsWith("/issues/7/comments")), false);
  });
});

test("an unknown or failed repository access refuses merge and close instead of guessing", async () => {
  const failedAccess = recordingFetch((call) => {
    if (call.method === "GET" && call.url === "https://api.github.com/user") return json({ login: "octocat" });
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app") return json({ message: "boom" }, 500);
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json({ ...openPull("head-2"), user: { login: "octocat" } });
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/files")) return json([]);
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments")) return json([]);
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) return json([]);
    if (call.method === "PATCH" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json({ number: 7, state: "closed" });
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/reviews")) return json([]);
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  await withServer(failedAccess.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/app"]);
    const detail = await request("GET", "api/code-review/pull?platform=github&repo=acme/app&number=7");
    assert.equal(detail.status, 200, detail.text);
    const pull = detail.json.pull as Record<string, unknown>;
    // Known author may still close their own PR; merge cannot be confirmed when access fails.
    assert.deepEqual(pull.viewerPermissions, { canMerge: null, canClose: true });
    const merge = await request("POST", "api/code-review/pull-merge", {
      platform: "github", repo: "acme/app", number: 7, confirm: true, headSha: "head-2",
    });
    assert.equal(merge.json.ok, false);
    assert.equal(merge.json.reason, "forbidden");
    // The page enables close for the known author, so the server must allow the same action.
    const close = await request("POST", "api/code-review/pull-close", {
      platform: "github", repo: "acme/app", number: 7, confirm: true,
    });
    assert.equal(close.json.ok, true, close.text);
    assert.equal(failedAccess.calls.filter((call) => call.method === "PUT").length, 0);
    assert.equal(failedAccess.calls.filter((call) => call.method === "PATCH").length, 1);
  });
});
