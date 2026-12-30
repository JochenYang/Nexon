import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { CodeReviewService } from "../src/code-review/service.js";
import type { FetchLike } from "../src/code-review/types.js";
import { saveProvider, putStoredSecret, setKey } from "../src/providers/store.js";
import { loadSettings, saveSettings } from "../src/session.js";

interface RecordedCall {
  url: string;
  method: string;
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

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);

function githubPull(headSha = HEAD_SHA, baseSha = BASE_SHA): Record<string, unknown> {
  return {
    number: 7,
    title: "Fix parser",
    user: { login: "alice" },
    state: "open",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    html_url: "https://github.com/acme/app/pull/7",
    head: { ref: "feat/x", sha: headSha },
    base: { ref: "main", sha: baseSha },
    body: "pr body",
  };
}

function githubIssue(number: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: "Issue title",
    user: { login: "alice" },
    state: "open",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    html_url: `https://github.com/acme/app/issues/${number}`,
    labels: [],
    comments: 0,
    body: "issue body",
    ...extra,
  };
}

function seedGithub(home: string, options: { repos?: string[]; chats?: Record<string, string>; worktrees?: Record<string, unknown> } = {}): void {
  putStoredSecret(home, "code-review:github", JSON.stringify({ accessToken: "gh-token", account: "octocat" }));
  saveSettings({
    code_review: {
      connections: { github: { account: "octocat", repos: options.repos ?? ["acme/app"] } },
      chats: options.chats ?? {},
      worktrees: options.worktrees ?? {},
      authored: [],
    },
  }, home);
}

function storedChats(home: string): Record<string, string> {
  return ((loadSettings(home).code_review ?? {}) as { chats?: Record<string, string> }).chats ?? {};
}

function storedWorktrees(home: string): Record<string, unknown> {
  return ((loadSettings(home).code_review ?? {}) as { worktrees?: Record<string, unknown> }).worktrees ?? {};
}

function storedAuthored(home: string): string[] {
  return ((loadSettings(home).code_review ?? {}) as { authored?: string[] }).authored ?? [];
}

/* ------------------------- account generation ------------------------- */

test("listPulls drops authored PRs and viewer logins that resolve after a disconnect", async () => {
  const home = tmp("nexon-code-review-generation-");
  try {
    seedGithub(home, { repos: [] });
    const viewerGate = deferred();
    const searchGate = deferred();
    let phase: "old" | "new" = "old";
    const fake = recordingFetch(async (call) => {
      if (call.url === "https://api.github.com/user") {
        if (phase === "old") {
          await viewerGate.promise;
          return json({ login: "olduser", name: "Old User" });
        }
        return json({ login: "newuser", name: "New User" });
      }
      if (call.url.startsWith("https://api.github.com/search/issues?")) {
        if (phase === "old") {
          await searchGate.promise;
          return json({
            total_count: 1,
            incomplete_results: false,
            items: [
              {
                number: 9,
                title: "Old account PR",
                user: { login: "olduser" },
                state: "open",
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-02T00:00:00Z",
                html_url: "https://github.com/acme/elsewhere/pull/9",
                repository_url: "https://api.github.com/repos/acme/elsewhere",
              },
            ],
          });
        }
        return json({ total_count: 0, incomplete_results: false, items: [] });
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });

    const pending = service.listPulls({});
    for (let i = 0; i < 100 && fake.calls.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(fake.calls.length >= 2, "the viewer lookup and authored search are both in flight");

    await service.disconnect("github");
    // Reconnect as another account while the old requests are still waiting on their responses.
    putStoredSecret(home, "code-review:github", JSON.stringify({ accessToken: "gh-new", account: "newuser" }));
    saveSettings({
      code_review: {
        connections: { github: { account: "newuser", repos: [] } },
        chats: {},
        worktrees: {},
        authored: [],
      },
    }, home);

    viewerGate.resolve();
    searchGate.resolve();
    const result = await pending;
    assert.deepEqual(result.pulls, [], "the old account's authored PR is not listed");
    assert.equal(result.viewer, undefined, "the old login is not reported as the current viewer");
    assert.deepEqual(storedAuthored(home), [], "the old authored PR is not pinned for the new account");
    await assert.rejects(
      () => service.pull("github", "acme/elsewhere", 9),
      (error: unknown) => (error as { status?: number }).status === 404
        && (error as { code?: string }).code === "repo_not_added",
      "the old authored PR is not reachable through the cache after the sign-in changed",
    );

    phase = "new";
    const fresh = await service.listPulls({});
    assert.equal(fresh.viewer?.github, "newuser", "the next request resolves the new account's login");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ----------------------- writeback generation ----------------------- */

interface WritebackFetchOptions {
  delay: (call: RecordedCall) => boolean;
  during: () => Promise<void>;
}

function writebackFetch(options: WritebackFetchOptions): { fetchImpl: FetchLike; calls: RecordedCall[]; writes: RecordedCall[] } {
  let fired = false;
  const writes: RecordedCall[] = [];
  const fake = recordingFetch(async (call) => {
    if (!fired && options.delay(call)) {
      fired = true;
      await options.during();
    }
    if (call.method === "GET" && call.url === "https://api.github.com/user") return json({ login: "octocat" });
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app") {
      return json({ permissions: { admin: true, push: true, triage: true, pull: true } });
    }
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(githubPull());
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/files")) {
      return json([{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@" }]);
    }
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments")) {
      return json([{ id: 11, user: { login: "alice" }, body: "note", created_at: "2026-01-01T00:00:00Z" }]);
    }
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) return json([]);
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/reviews")) return json([]);
    if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/issues/3") return json(githubIssue(3));
    if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/3/comments")) return json([]);
    if (call.method === "POST" || call.method === "PATCH" || call.method === "PUT") {
      writes.push(call);
      if (call.url.endsWith("/merge")) return json({ merged: true });
      if (call.url.endsWith("/reviews")) return json({ id: 99, html_url: "https://github.com/acme/app/pull/7#pullrequestreview-99" });
      if (call.url.endsWith("/replies")) {
        return json({ id: 57, user: { login: "octocat" }, body: "reply", created_at: "2026-01-02T00:00:00Z", in_reply_to_id: 11 });
      }
      if (call.url.includes("/issues/") && call.url.endsWith("/comments")) {
        return json({ id: 55, user: { login: "octocat" }, body: "hello", created_at: "2026-01-02T00:00:00Z" }, 201);
      }
      if (call.method === "PATCH" && call.url.endsWith("/issues/3")) return json({ number: 3, state: "closed" });
      return json({});
    }
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  return { fetchImpl: fake.fetchImpl, calls: fake.calls, writes };
}

function isAccountChanged(error: unknown): boolean {
  return (error as { status?: number }).status === 409
    && (error as { code?: string }).code === "account_changed";
}

test("mergePull refuses to merge when the sign-in changes while the pull request is being read", async () => {
  const home = tmp("nexon-code-review-merge-gen-");
  try {
    seedGithub(home);
    let service!: CodeReviewService;
    const fake = writebackFetch({
      delay: (call) => call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7",
      during: async () => { await service.disconnect("github"); },
    });
    service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    await assert.rejects(
      () => service.mergePull({ platform: "github", repo: "acme/app", number: 7, confirm: true, headSha: HEAD_SHA }),
      isAccountChanged,
    );
    assert.equal(fake.writes.length, 0, "no merge request was sent");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("closePull refuses to close when the sign-in changes while the pull request is being read", async () => {
  const home = tmp("nexon-code-review-close-gen-");
  try {
    seedGithub(home);
    let service!: CodeReviewService;
    const fake = writebackFetch({
      delay: (call) => call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7",
      during: async () => { await service.disconnect("github"); },
    });
    service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    await assert.rejects(
      () => service.closePull({ platform: "github", repo: "acme/app", number: 7, confirm: true }),
      isAccountChanged,
    );
    assert.equal(fake.writes.length, 0, "no close request was sent");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("writeback comment refuses to post when the sign-in changes while the pull request is being read", async () => {
  const home = tmp("nexon-code-review-comment-gen-");
  try {
    seedGithub(home);
    let service!: CodeReviewService;
    const fake = writebackFetch({
      delay: (call) => call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7",
      during: async () => { await service.disconnect("github"); },
    });
    service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    await assert.rejects(
      () => service.writeback({
        platform: "github",
        repo: "acme/app",
        number: 7,
        kind: "comment",
        body: "hello",
        headSha: HEAD_SHA,
        confirm: true,
      }),
      isAccountChanged,
    );
    assert.equal(fake.writes.length, 0, "no comment was posted");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("writeback reply refuses to post when the sign-in changes while the comment list is being read", async () => {
  const home = tmp("nexon-code-review-reply-gen-");
  try {
    seedGithub(home);
    let service!: CodeReviewService;
    const fake = writebackFetch({
      delay: (call) => call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments"),
      during: async () => { await service.disconnect("github"); },
    });
    service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    await assert.rejects(
      () => service.writeback({
        platform: "github",
        repo: "acme/app",
        number: 7,
        kind: "comment",
        body: "my reply",
        replyTo: "11",
        replyQuote: "> alice:\n> note\n\n",
        headSha: HEAD_SHA,
        confirm: true,
      }),
      isAccountChanged,
    );
    assert.equal(fake.writes.length, 0, "no reply was posted");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("postIssueComment refuses to comment when the sign-in changes while the issue is being read", async () => {
  const home = tmp("nexon-code-review-issue-comment-gen-");
  try {
    seedGithub(home);
    let service!: CodeReviewService;
    const fake = writebackFetch({
      delay: (call) => call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/issues/3",
      during: async () => { await service.disconnect("github"); },
    });
    service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    await assert.rejects(
      () => service.postIssueComment({ platform: "github", repo: "acme/app", number: 3, body: "hello", confirm: true }),
      isAccountChanged,
    );
    assert.equal(fake.writes.length, 0, "no issue comment was posted");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("setIssueState refuses to change state when the sign-in changes while the issue is being read", async () => {
  const home = tmp("nexon-code-review-issue-state-gen-");
  try {
    seedGithub(home);
    let service!: CodeReviewService;
    const fake = writebackFetch({
      delay: (call) => call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/issues/3",
      during: async () => { await service.disconnect("github"); },
    });
    service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    await assert.rejects(
      () => service.setIssueState({ platform: "github", repo: "acme/app", number: 3, state: "closed", confirm: true }),
      isAccountChanged,
    );
    assert.equal(fake.writes.length, 0, "no issue state change was sent");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* --------------------- GitHub issue PR number guard --------------------- */

test("GitHub issue writes reject a pull request number before calling any write method", async () => {
  const home = tmp("nexon-code-review-issue-pr-");
  try {
    seedGithub(home);
    const writes: RecordedCall[] = [];
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/issues/12") {
        return json(githubIssue(12, { pull_request: { url: "https://api.github.com/repos/acme/app/pulls/12" } }));
      }
      if (call.method === "POST" || call.method === "PATCH") {
        writes.push(call);
        return json({});
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    const comment = await service.postIssueComment({
      platform: "github", repo: "acme/app", number: 12, body: "hello", confirm: true,
    });
    assert.equal(comment.ok, false, "a pull request number is not accepted as an issue");
    assert.match(String(comment.message ?? comment.error), /pull request/i);
    const state = await service.setIssueState({
      platform: "github", repo: "acme/app", number: 12, state: "closed", confirm: true,
    });
    assert.equal(state.ok, false, "a pull request number is not accepted as an issue");
    assert.match(String(state.message ?? state.error), /pull request/i);
    assert.equal(writes.length, 0, "neither the issue comment nor the state write was sent");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ------------------------------ AI review ------------------------------ */

test("aiReview reports empty and unparseable model replies instead of a clean review", async () => {
  const home = tmp("nexon-code-review-ai-reply-");
  let content = "";
  const stub = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      const body = JSON.parse(raw) as { stream?: boolean };
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const port = (stub.address() as AddressInfo).port;
  try {
    const provider = saveProvider(home, {
      name: "Reviewer",
      protocol: "openai-chat",
      apiBase: `http://127.0.0.1:${port}/v1`,
      models: ["review-model-x"],
    });
    setKey(home, provider.id, "sk-test-review-key");
    saveSettings({ review_model: "review-model-x", review_provider: provider.id, review_timeout_s: 30 }, home);
    seedGithub(home);
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(githubPull());
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/files")) {
        return json([{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@" }]);
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });

    content = "";
    const empty = await service.aiReview("github", "acme/app", 7);
    assert.equal(empty.ok, false);
    assert.equal(empty.reason, "empty_reply");
    assert.equal(empty.raw, "");

    content = "Looks fine to me.";
    const unparseable = await service.aiReview("github", "acme/app", 7);
    assert.equal(unparseable.ok, false);
    assert.equal(unparseable.reason, "unparseable_reply");
    assert.equal(unparseable.raw, "Looks fine to me.");
  } finally {
    stub.closeAllConnections?.();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* -------------------------------- pull() -------------------------------- */

test("pull returns 502 detail_unavailable when the stale re-read fails", async () => {
  const home = tmp("nexon-code-review-stale-reread-");
  try {
    seedGithub(home);
    let detailCalls = 0;
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") {
        detailCalls += 1;
        if (detailCalls === 1) return json(githubPull("head-a"));
        if (detailCalls === 2) return json(githubPull("head-b"));
        return json({ message: "boom" }, 500);
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/files")) return json([]);
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments")) return json([]);
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) return json([]);
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/reviews")) return json([]);
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    await assert.rejects(
      () => service.pull("github", "acme/app", 7),
      (error: unknown) => (error as { status?: number }).status === 502
        && (error as { code?: string }).code === "detail_unavailable",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("pull marks a full page of comments truncated and passes review truncation and omissions through", async () => {
  const home = tmp("nexon-code-review-pull-lists-");
  try {
    seedGithub(home);
    let commentCount = 100;
    let reviewCount = 100;
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(githubPull());
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/files")) return json([]);
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments")) {
        return json(Array.from({ length: commentCount }, (_, index) => ({
          id: index + 1,
          user: { login: "bob" },
          body: `comment ${index + 1}`,
          created_at: "2026-01-01T00:00:00Z",
        })));
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) return json([]);
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/reviews")) {
        return json(Array.from({ length: reviewCount }, (_, index) => ({
          id: index + 1,
          user: { login: "carol" },
          body: `review ${index + 1}`,
          state: "COMMENTED",
          submitted_at: "2026-01-02T00:00:00Z",
        })));
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });

    const full = await service.pull("github", "acme/app", 7);
    assert.equal((full.comments as unknown[]).length, 100);
    assert.equal(full.commentsTruncated, true, "a full page of comments is marked truncated");
    const reviews = full.reviews as { supported: boolean; items: unknown[]; truncated?: boolean; omissions?: string[] };
    assert.equal(reviews.supported, true);
    assert.equal(reviews.items.length, 100);
    assert.equal(reviews.truncated, true, "a full page of reviews is marked truncated");
    assert.ok(Array.isArray(reviews.omissions) && reviews.omissions.length > 0, "review omissions are passed through");

    commentCount = 99;
    reviewCount = 1;
    const short = await service.pull("github", "acme/app", 7);
    assert.equal(short.commentsTruncated, false);
    const shortReviews = short.reviews as { truncated?: boolean; omissions?: string[] };
    assert.equal(shortReviews.truncated, undefined);
    assert.equal(shortReviews.omissions, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* --------------------------- binding limits --------------------------- */

test("chat refuses a new binding at the conversation limit and still re-enters an existing binding", async () => {
  const home = tmp("nexon-code-review-chat-limit-");
  try {
    const chats: Record<string, string> = {};
    for (let index = 0; index < 500; index += 1) {
      chats[`github:acme/app#${index + 1}`] = `sess-${index + 1}`;
    }
    seedGithub(home, { chats });
    let created = 0;
    const sent: Array<{ sessionId: string; text: string }> = [];
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/501") return json(githubPull());
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/501/files")) return json([]);
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const service = new CodeReviewService({
      home,
      fetchImpl: fake.fetchImpl,
      sessionExists: () => true,
      createSession: () => {
        created += 1;
        return { id: `sess-new-${created}` };
      },
      sendMessage: (sessionId, text) => {
        sent.push({ sessionId, text });
        return { result: "ok" };
      },
    });
    await assert.rejects(
      () => service.chat("github", "acme/app", 501, "hello"),
      (error: unknown) => (error as { status?: number }).status === 409
        && (error as { code?: string }).code === "chat_binding_limit",
    );
    assert.equal(created, 0, "no session was created past the limit");
    assert.equal(sent.length, 0, "no message was sent past the limit");
    const afterLimit = storedChats(home);
    assert.equal(Object.keys(afterLimit).length, 500);
    assert.equal(afterLimit["github:acme/app#501"], undefined);

    const reentered = await service.chat("github", "acme/app", 1, "follow up");
    assert.equal(reentered.sessionId, "sess-1");
    assert.equal(reentered.created, false);
    assert.equal(created, 0, "re-entering an existing binding creates no session");
    assert.deepEqual(sent, [{ sessionId: "sess-1", text: "follow up" }]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ------------------------- reasoning effort ------------------------- */

test("chat passes an empty reasoning effort through to configureSession and rejects an unknown one", async () => {
  const home = tmp("nexon-code-review-effort-");
  try {
    seedGithub(home, { chats: { "github:acme/app#7": "sess-1" } });
    const configured: Array<{ sessionId: string; effort?: string }> = [];
    const service = new CodeReviewService({
      home,
      sessionExists: () => true,
      configureSession: (sessionId, options) => {
        configured.push({ sessionId, ...(options.effort !== undefined ? { effort: options.effort } : {}) });
      },
      sendMessage: () => ({ result: "ok" }),
    });
    const result = await service.chat("github", "acme/app", 7, "hello", { effort: "" });
    assert.equal(result.sessionId, "sess-1");
    assert.deepEqual(configured, [{ sessionId: "sess-1", effort: "" }], "the empty effort clears the earlier level");

    await assert.rejects(
      () => service.chat("github", "acme/app", 7, "hello", { effort: "turbo" }),
      (error: unknown) => (error as { status?: number }).status === 400
        && (error as { code?: string }).code === "invalid_effort",
    );
    assert.equal(configured.length, 1, "an invalid effort is rejected before configuring the session");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
