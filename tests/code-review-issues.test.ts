import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer, type RunningServer } from "../src/server.js";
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

/* ------------------------------- adapters ------------------------------- */

test("GitHub adapter lists issues via search, reads detail and comments", async () => {
  const fake = recordingFetch((call) => {
    if (call.url.startsWith("https://api.github.com/search/issues?")) {
      const url = new URL(call.url);
      assert.equal(url.searchParams.get("q"), "repo:acme/app is:issue state:open");
      assert.equal(url.searchParams.get("per_page"), "50");
      return json({
        total_count: 2,
        incomplete_results: false,
        items: [
          {
            number: 11,
            title: "Bug report",
            user: { login: "alice" },
            state: "open",
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-02T00:00:00Z",
            html_url: "https://github.com/acme/app/issues/11",
            labels: [{ name: "bug" }, { name: "docs" }],
            comments: 3,
            body: "issue body",
          },
          {
            number: 12,
            title: "A pull request",
            user: { login: "bob" },
            state: "open",
            created_at: "2026-01-03T00:00:00Z",
            updated_at: "2026-01-03T00:00:00Z",
            html_url: "https://github.com/acme/app/pull/12",
            pull_request: { url: "https://api.github.com/repos/acme/app/pulls/12" },
          },
        ],
      });
    }
    if (call.url === "https://api.github.com/repos/acme/app/issues/11") {
      return json({
        number: 11,
        title: "Bug report",
        user: { login: "alice" },
        state: "closed",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
        html_url: "https://github.com/acme/app/issues/11",
        labels: [{ name: "bug" }],
        comments: 1,
        body: "full body",
      });
    }
    if (call.url === "https://api.github.com/repos/acme/app/issues/11/comments?per_page=100&page=1") {
      return json([
        { id: 1, user: { login: "carol" }, body: "me too", created_at: "2026-01-04T00:00:00Z" },
      ]);
    }
    throw new Error(`unexpected request: ${call.method} ${call.url}`);
  });
  const provider = createProvider("github", { token: "gh-token", fetchImpl: fake.fetchImpl });
  const list = await provider.listIssues("acme/app", { state: "open", page: 1, perPage: 50 });
  assert.equal(list.length, 1, "pull requests are filtered out of the issue list");
  assert.deepEqual(list[0], {
    platform: "github",
    repo: "acme/app",
    number: "11",
    title: "Bug report",
    author: "alice",
    state: "open",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    url: "https://github.com/acme/app/issues/11",
    labels: ["bug", "docs"],
    commentCount: 3,
  });
  const detail = await provider.getIssue("acme/app", "11");
  assert.equal(detail.body, "full body");
  assert.equal(detail.state, "closed");
  const comments = await provider.listIssueComments("acme/app", "11");
  assert.equal(comments.length, 1);
  assert.equal(comments[0].author, "carol");
  assert.equal(comments[0].body, "me too");
  assert.equal(comments[0].kind, "comment");

  // Fetching a pull request's number as an issue is refused rather than returned as issue data.
  const prOnly = createProvider("github", {
    token: "gh-token",
    fetchImpl: recordingFetch(() => json({
      number: 12,
      title: "A pull request",
      user: { login: "bob" },
      state: "open",
      pull_request: { url: "https://api.github.com/repos/acme/app/pulls/12" },
    })).fetchImpl,
  });
  await assert.rejects(
    () => prOnly.getIssue("acme/app", "12"),
    (error: unknown) => (error as { code?: string }).code === "not_found" && /pull request/i.test((error as Error).message),
  );
});

test("Gitee adapter maps alphanumeric issue ids and passes state=all through", async () => {
  // Real Gitee payload shape: the issue identifier is a short alphanumeric string, not a number.
  const fake = recordingFetch((call) => {
    if (call.url.startsWith("https://gitee.com/api/v5/repos/acme/app/issues?")) {
      assert.ok(call.url.includes("state=closed"));
      assert.ok(call.url.includes("access_token=gitee-token"));
      return json([
        {
          number: "IL6YJX",
          title: "Gitee issue",
          user: { login: "alice", name: "Alice" },
          state: "closed",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-02T00:00:00Z",
          html_url: "https://gitee.com/acme/app/issues/IL6YJX",
          labels: [{ name: "bug" }],
          comments: 2,
          body: "body",
        },
      ]);
    }
    if (call.url.startsWith("https://gitee.com/api/v5/repos/acme/app/issues/IL6YJX?")) {
      return json({
        number: "IL6YJX",
        title: "Gitee issue",
        user: { login: "alice" },
        state: "closed",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
        html_url: "https://gitee.com/acme/app/issues/IL6YJX",
        labels: [],
        comments: 1,
        body: "detail body",
      });
    }
    if (call.url.startsWith("https://gitee.com/api/v5/repos/acme/app/issues/IL6YJX/comments?")) {
      return json([
        { id: 9, user: { login: "bob" }, body: "a note", created_at: "2026-01-03T00:00:00Z" },
      ]);
    }
    throw new Error(`unexpected request: ${call.method} ${call.url}`);
  });
  const provider = createProvider("gitee", { token: "gitee-token", fetchImpl: fake.fetchImpl });
  const list = await provider.listIssues("acme/app", { state: "closed", page: 1, perPage: 50 });
  assert.equal(list.length, 1);
  assert.equal(list[0].number, "IL6YJX");
  assert.equal(list[0].author, "alice");
  assert.equal(list[0].commentCount, 2);
  assert.deepEqual(list[0].labels, ["bug"]);
  const detail = await provider.getIssue("acme/app", "IL6YJX");
  assert.equal(detail.body, "detail body");
  const comments = await provider.listIssueComments("acme/app", "IL6YJX");
  assert.equal(comments[0].author, "bob");
  assert.equal(comments[0].kind, "comment");

  const all = recordingFetch(() => json([]));
  const allProvider = createProvider("gitee", { token: "gitee-token", fetchImpl: all.fetchImpl });
  await allProvider.listIssues("acme/app", { state: "all" });
  assert.equal(new URL(all.calls[0].url).searchParams.get("state"), "all", "Gitee accepts state=all");
});

test("CNB adapter maps issue fields with string numbers, users and labels", async () => {
  let authHeader = "";
  const fake = recordingFetch((call) => {
    authHeader = call.headers.get("authorization") ?? "";
    if (call.url === "https://api.cnb.cool/acme/app/-/issues?state=open&page=1&page_size=50") {
      return json([
        {
          number: "7",
          title: "CNB issue",
          author: { username: "alice", nickname: "Alice" },
          state: "open",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-02T00:00:00Z",
          comment_count: 4,
          labels: [{ name: "bug" }],
        },
      ]);
    }
    if (call.url === "https://api.cnb.cool/acme/app/-/issues/7") {
      return json({
        number: "7",
        title: "CNB issue",
        author: { username: "alice" },
        state: "open",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
        body: "cnb detail",
      });
    }
    if (call.url === "https://api.cnb.cool/acme/app/-/issues/7/comments?page=1&page_size=100") {
      return json([
        { id: "c1", author: { username: "bob" }, body: "hi", created_at: "2026-01-03T00:00:00Z" },
      ]);
    }
    throw new Error(`unexpected request: ${call.method} ${call.url}`);
  });
  const provider = createProvider("cnb", { token: "cnb-token", fetchImpl: fake.fetchImpl });
  const list = await provider.listIssues("acme/app");
  assert.equal(authHeader, "Bearer cnb-token");
  assert.equal(list.length, 1);
  assert.equal(list[0].number, "7");
  assert.equal(list[0].author, "alice");
  assert.equal(list[0].url, "https://cnb.cool/acme/app/-/issues/7");
  assert.equal(list[0].commentCount, 4);
  assert.deepEqual(list[0].labels, ["bug"]);
  const detail = await provider.getIssue("acme/app", "7");
  assert.equal(detail.body, "cnb detail");
  const comments = await provider.listIssueComments("acme/app", "7");
  assert.equal(comments[0].author, "bob");
  assert.equal(comments[0].kind, "comment");
});

/* ---------------------------- service + routes ---------------------------- */

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withServer(
  codeReviewFetch: FetchLike,
  fn: (ctx: {
    home: string;
    running: RunningServer;
    request: (method: string, route: string, body?: unknown) => Promise<{ status: number; json: Record<string, unknown>; text: string }>;
  }) => Promise<void>,
): Promise<void> {
  const home = tmp("nexon-code-review-issues-home-");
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
    await fn({ home, running, request });
  } finally {
    running.hub.close();
    running.http.close();
    running.http.closeAllConnections?.();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function seedGithub(home: string, repos: string[]): void {
  putStoredSecret(home, "code-review:github", JSON.stringify({ accessToken: "gh-token", account: "octocat" }));
  saveSettings({ code_review: { connections: { github: { account: "octocat", repos } }, chats: {} } }, home);
}

test("issue routes aggregate repositories, isolate failures and expose detail", async () => {
  const fake = recordingFetch((call) => {
    if (call.url.startsWith("https://api.github.com/search/issues?") && call.url.includes("repo%3Aacme%2Fone")) {
      return json({
        total_count: 1,
        incomplete_results: false,
        items: [{
          number: 1,
          title: "One",
          user: { login: "alice" },
          state: "open",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-02T00:00:00Z",
          html_url: "https://github.com/acme/one/issues/1",
          labels: [],
        }],
      });
    }
    if (call.url.startsWith("https://api.github.com/search/issues?") && call.url.includes("repo%3Aacme%2Ftwo")) {
      return json({ message: "boom" }, 500);
    }
    if (call.url === "https://api.github.com/repos/acme/one/issues/1") {
      return json({
        number: 1,
        title: "One",
        user: { login: "alice" },
        state: "open",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
        html_url: "https://github.com/acme/one/issues/1",
        labels: [{ name: "bug" }],
        comments: 1,
        body: "detail",
      });
    }
    if (call.url === "https://api.github.com/repos/acme/one/issues/1/comments?per_page=100&page=1") {
      return json([{ id: 1, user: { login: "bob" }, body: "comment", created_at: "2026-01-03T00:00:00Z" }]);
    }
    throw new Error(`unexpected request: ${call.method} ${call.url}`);
  });
  await withServer(fake.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/one", "acme/two"]);

    const all = await request("GET", "api/code-review/issues");
    assert.equal(all.status, 200, all.text);
    const issues = all.json.issues as Array<Record<string, unknown>>;
    assert.equal(issues.length, 1);
    assert.equal(issues[0].repo, "acme/one");
    const errors = all.json.errors as Array<Record<string, unknown>>;
    assert.equal(errors.length, 1);
    assert.equal(errors[0].repo, "acme/two");
    assert.equal(errors[0].platform, "github");
    assert.equal(all.json.truncated, false);

    const filtered = await request("GET", "api/code-review/issues?platform=github&repo=acme/one");
    assert.equal(filtered.status, 200);
    assert.deepEqual(filtered.json.errors, []);
    assert.equal((filtered.json.issues as unknown[]).length, 1);

    const missing = await request("GET", "api/code-review/issues?platform=github&repo=acme/none");
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, "repo_not_added");

    const badState = await request("GET", "api/code-review/issues?state=weird");
    assert.equal(badState.status, 400);
    assert.equal(badState.json.code, "invalid_state");

    const detail = await request("GET", "api/code-review/issue?platform=github&repo=acme/one&number=1");
    assert.equal(detail.status, 200, detail.text);
    assert.equal((detail.json.issue as Record<string, unknown>).body, "detail");
    assert.equal((detail.json.comments as unknown[]).length, 1);
    assert.deepEqual(detail.json.errors, []);
    assert.equal(detail.json.fix, null);

    const noNumber = await request("GET", "api/code-review/issue?platform=github&repo=acme/one&number=a/b");
    assert.equal(noNumber.status, 400);
    assert.equal(noNumber.json.code, "invalid_number");
  });
});

test("issue comment and state writes hit each platform's documented endpoint and shape", async () => {
  const github = recordingFetch((call) => {
    if (call.method === "POST" && call.url === "https://api.github.com/repos/acme/app/issues/11/comments") {
      assert.equal(call.headers.get("authorization"), "Bearer gh-token");
      assert.deepEqual(JSON.parse(call.body), { body: "fixed in next commit" });
      return json({ id: 91, user: { login: "octocat" }, body: "fixed in next commit", created_at: "2026-01-05T00:00:00Z" }, 201);
    }
    if (call.method === "PATCH" && call.url === "https://api.github.com/repos/acme/app/issues/11") {
      assert.deepEqual(JSON.parse(call.body), { state: "closed" });
      return json({ number: 11, state: "closed" });
    }
    throw new Error(`unexpected request: ${call.method} ${call.url}`);
  });
  const gh = createProvider("github", { token: "gh-token", fetchImpl: github.fetchImpl });
  const ghComment = await gh.postIssueComment("acme/app", "11", "fixed in next commit");
  assert.equal(ghComment.body, "fixed in next commit");
  assert.equal(ghComment.author, "octocat");
  assert.equal(ghComment.kind, "comment");
  await gh.setIssueState("acme/app", "11", "closed");
  await assert.rejects(() => gh.postIssueComment("acme/app", "11", "   "), (error: unknown) => (error as { code?: string }).code === "validation");
  await assert.rejects(() => gh.postIssueComment("acme/app", "../bad", "x"), (error: unknown) => (error as { code?: string }).code === "validation");

  const gitee = recordingFetch((call) => {
    if (call.method === "POST" && call.url === "https://gitee.com/api/v5/repos/acme/app/issues/IL6YJX/comments") {
      const form = new URLSearchParams(call.body);
      assert.equal(form.get("body"), "gitee reply");
      assert.equal(form.get("access_token"), "gitee-token");
      return json({ id: 5, user: { login: "bob" }, body: "gitee reply", created_at: "2026-01-05T00:00:00Z" });
    }
    if (call.method === "PATCH" && call.url === "https://gitee.com/api/v5/repos/acme/issues/IL6YJX") {
      const form = new URLSearchParams(call.body);
      assert.equal(form.get("state"), "closed");
      assert.equal(form.get("repo"), "app");
      assert.equal(form.get("access_token"), "gitee-token");
      return json({});
    }
    throw new Error(`unexpected request: ${call.method} ${call.url}`);
  });
  const gt = createProvider("gitee", { token: "gitee-token", fetchImpl: gitee.fetchImpl });
  const gtComment = await gt.postIssueComment("acme/app", "IL6YJX", "gitee reply");
  assert.equal(gtComment.body, "gitee reply");
  await gt.setIssueState("acme/app", "IL6YJX", "closed");

  const cnb = recordingFetch((call) => {
    if (call.method === "POST" && call.url === "https://api.cnb.cool/acme/app/-/issues/7/comments") {
      assert.deepEqual(JSON.parse(call.body), { body: "cnb reply" });
      return json({ id: "c2", author: { username: "carol" }, body: "cnb reply", created_at: "2026-01-05T00:00:00Z" });
    }
    if (call.method === "PATCH" && call.url === "https://api.cnb.cool/acme/app/-/issues/7") {
      assert.deepEqual(JSON.parse(call.body), { state: "closed" });
      return json({});
    }
    throw new Error(`unexpected request: ${call.method} ${call.url}`);
  });
  const cn = createProvider("cnb", { token: "cnb-token", fetchImpl: cnb.fetchImpl });
  const cnComment = await cn.postIssueComment("acme/app", "7", "cnb reply");
  assert.equal(cnComment.author, "carol");
  await cn.setIssueState("acme/app", "7", "closed");
});

test("issue comment and state routes require confirmation and send the right request", async () => {
  const fake = recordingFetch((call) => {
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/one/issues/1") {
      return json({ number: 1, title: "Issue 1", user: { login: "octocat" }, state: "open", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", html_url: "https://github.com/acme/one/issues/1", body: "body" });
    }
    if (call.method === "POST" && call.url === "https://api.github.com/repos/acme/one/issues/1/comments") {
      return json({ id: 55, user: { login: "octocat" }, body: "hello", created_at: "2026-01-03T00:00:00Z" }, 201);
    }
    if (call.method === "PATCH" && call.url === "https://api.github.com/repos/acme/one/issues/1") {
      return json({ number: 1, state: "closed" });
    }
    throw new Error(`unexpected request: ${call.method} ${call.url}`);
  });
  await withServer(fake.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/one"]);

    const unconfirmed = await request("POST", "api/code-review/issue-comment", {
      platform: "github", repo: "acme/one", number: 1, body: "hello", confirm: false,
    });
    assert.equal(unconfirmed.status, 200);
    assert.equal(unconfirmed.json.ok, false);
    assert.equal(unconfirmed.json.reason, "unconfirmed");
    assert.equal(fake.calls.length, 0, "nothing sent before confirmation");

    const empty = await request("POST", "api/code-review/issue-comment", {
      platform: "github", repo: "acme/one", number: 1, body: "  ", confirm: true,
    });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.code, "invalid_body");

    const huge = await request("POST", "api/code-review/issue-comment", {
      platform: "github", repo: "acme/one", number: 1, body: "x".repeat(65_537), confirm: true,
    });
    assert.equal(huge.status, 400);
    assert.equal(huge.json.code, "invalid_body");

    const missingRepo = await request("POST", "api/code-review/issue-comment", {
      platform: "github", repo: "acme/none", number: 1, body: "hello", confirm: true,
    });
    assert.equal(missingRepo.status, 404);
    assert.equal(missingRepo.json.code, "repo_not_added");

    const posted = await request("POST", "api/code-review/issue-comment", {
      platform: "github", repo: "acme/one", number: 1, body: "hello", confirm: true,
    });
    assert.equal(posted.status, 200, posted.text);
    assert.equal(posted.json.ok, true);
    assert.equal((posted.json.comment as Record<string, unknown>).body, "hello");
    const postedComment = fake.calls.find((call) => call.method === "POST");
    assert.ok(postedComment);
    assert.deepEqual(JSON.parse(postedComment.body), { body: "hello" });
    assert.equal(fake.calls[0].method, "GET", "GitHub issue writes confirm the target is an issue first");

    const badState = await request("POST", "api/code-review/issue-state", {
      platform: "github", repo: "acme/one", number: 1, state: "merged", confirm: true,
    });
    assert.equal(badState.status, 400);
    assert.equal(badState.json.code, "invalid_state");

    const stateUnconfirmed = await request("POST", "api/code-review/issue-state", {
      platform: "github", repo: "acme/one", number: 1, state: "closed", confirm: false,
    });
    assert.equal(stateUnconfirmed.status, 200);
    assert.equal(stateUnconfirmed.json.ok, false);
    assert.equal(stateUnconfirmed.json.reason, "unconfirmed");
    assert.equal(fake.calls.length, 2, "nothing sent before confirmation");

    const closed = await request("POST", "api/code-review/issue-state", {
      platform: "github", repo: "acme/one", number: 1, state: "closed", confirm: true,
    });
    assert.equal(closed.status, 200, closed.text);
    assert.equal(closed.json.ok, true);
    assert.equal(closed.json.state, "closed");
    const patch = fake.calls.find((call) => call.method === "PATCH");
    assert.ok(patch);
    assert.equal(patch.url, "https://api.github.com/repos/acme/one/issues/1");
    assert.deepEqual(JSON.parse(patch.body), { state: "closed" });
  });
});

test("issue detail keeps the issue when comments fail and marks a full page truncated", async () => {
  const fullPage = Array.from({ length: 50 }, (_, index) => ({
    number: index + 1,
    title: `Issue ${index + 1}`,
    user: { login: "alice" },
    state: "open",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    html_url: `https://github.com/acme/one/issues/${index + 1}`,
  }));
  const fake = recordingFetch((call) => {
    if (call.url.startsWith("https://api.github.com/search/issues?")) {
      const q = new URL(call.url).searchParams.get("q");
      assert.equal(q, "repo:acme/one is:issue");
      return json({ total_count: 50, incomplete_results: false, items: fullPage });
    }
    if (call.url === "https://api.github.com/repos/acme/one/issues/1") {
      return json({
        number: 1,
        title: "Issue 1",
        user: { login: "alice" },
        state: "open",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
        html_url: "https://github.com/acme/one/issues/1",
        body: "body",
      });
    }
    if (call.url === "https://api.github.com/repos/acme/one/issues/1/comments?per_page=100&page=1") {
      return json({ message: "comments unavailable" }, 500);
    }
    throw new Error(`unexpected request: ${call.method} ${call.url}`);
  });
  await withServer(fake.fetchImpl, async ({ home, request }) => {
    seedGithub(home, ["acme/one"]);
    const list = await request("GET", "api/code-review/issues?platform=github&repo=acme/one&state=all");
    assert.equal(list.status, 200, list.text);
    assert.equal((list.json.issues as unknown[]).length, 50);
    assert.equal(list.json.truncated, true);

    const detail = await request("GET", "api/code-review/issue?platform=github&repo=acme/one&number=1");
    assert.equal(detail.status, 200, detail.text);
    assert.equal((detail.json.issue as Record<string, unknown>).number, "1");
    assert.deepEqual(detail.json.comments, []);
    assert.equal((detail.json.errors as unknown[]).length, 1);
    assert.match(String((detail.json.errors as string[])[0]), /comments unavailable/);
  });
});
