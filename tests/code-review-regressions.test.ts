import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { CodeReviewService } from "../src/code-review/service.js";
import type { FetchLike } from "../src/code-review/types.js";
import { getStoredSecret, saveProvider, putStoredSecret, setKey } from "../src/providers/store.js";
import { loadSettings, saveSettings } from "../src/session.js";
import { formatQuotedReply } from "../desktop/renderer/src/lib/code-review.js";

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
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) {
        return json(Array.from({ length: reviewCount }, (_, index) => ({
          id: 1000 + index,
          user: { login: "carol" },
          body: `review comment ${index + 1}`,
          path: "src/a.ts",
          line: 1,
          created_at: "2026-01-01T00:00:00Z",
        })));
      }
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
    assert.equal((full.comments as unknown[]).length, 200);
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

    // 60 issue comments + 40 review comments merge to a 100-item page without either list being
    // truncated: the combined size must not be reported as truncated.
    commentCount = 60;
    reviewCount = 40;
    const mixed = await service.pull("github", "acme/app", 7);
    assert.equal((mixed.comments as unknown[]).length, 100);
    assert.equal(mixed.commentsTruncated, false);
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

/* --------------------------- third-round review --------------------------- */

test("a connect start superseded while awaiting the device code is discarded", async () => {
  const home = tmp("nexon-code-review-connect-race-");
  try {
    const gate = deferred();
    let starts = 0;
    let firstStarted: (() => void) | undefined;
    const firstRequested = new Promise<void>((resolve) => { firstStarted = resolve; });
    const fake = recordingFetch(async (call) => {
      if (call.url === "https://github.com/login/device/code") {
        starts += 1;
        if (starts === 1) {
          firstStarted?.();
          await gate.promise;
          return json({ device_code: "dev-first", user_code: "AAAA-1111", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 });
        }
        return json({ device_code: "dev-second", user_code: "BBBB-2222", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 });
      }
      if (call.url === "https://github.com/login/oauth/access_token") {
        return json({ error: "authorization_pending" });
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    const first = service.connectStart("github");
    await firstRequested;
    const second = await service.connectStart("github");
    assert.equal(second.kind, "device");
    gate.resolve();
    await assert.rejects(
      () => first,
      (error: unknown) => (error as { status?: number }).status === 409
        && (error as { code?: string }).code === "cancelled",
      "the superseded start fails instead of overwriting the newer pending flow",
    );
    const polled = await service.connectPoll("github");
    assert.deepEqual(polled, { status: "pending" });
    const tokenCalls = fake.calls.filter((call) => call.url === "https://github.com/login/oauth/access_token");
    assert.equal(tokenCalls.length, 1);
    assert.match(tokenCalls[0].body, /dev-second/);
    assert.equal(getStoredSecret(home, "code-review:github"), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("authored pin eviction keeps every bound pin when the store is full", async () => {
  const home = tmp("nexon-code-review-pin-full-");
  try {
    const authored: string[] = [];
    const chats: Record<string, string> = {};
    for (let index = 0; index < 200; index += 1) {
      const key = `github:acme/repo${index}#1`;
      authored.push(key);
      chats[key] = `sess-${index}`;
    }
    seedGithub(home, { repos: [], chats });
    saveSettings({
      code_review: {
        connections: { github: { account: "octocat", repos: [] } },
        chats,
        worktrees: {},
        authored,
      },
    }, home);
    const fake = recordingFetch((call) => {
      if (call.url === "https://api.github.com/user") return json({ login: "octocat" });
      if (call.url.startsWith("https://api.github.com/search/issues?")) {
        return json({
          total_count: 1,
          incomplete_results: false,
          items: [{
            number: 5,
            title: "New authored PR",
            user: { login: "octocat" },
            state: "open",
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-02T00:00:00Z",
            html_url: "https://github.com/acme/newrepo/pull/5",
            repository_url: "https://api.github.com/repos/acme/newrepo",
          }],
        });
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    const listed = await service.listPulls({});
    assert.equal((listed.pulls as unknown[]).length, 1, "the new authored PR is still listed");
    const after = storedAuthored(home);
    assert.equal(after.length, 200, "no bound pin was evicted");
    assert.equal(after.includes("github:acme/newrepo#5"), false, "the new pin is skipped while every slot is bound");
    for (const key of authored) {
      assert.ok(after.includes(key), `bound pin ${key} is kept`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("aiReview refuses to call the model when the sign-in changes while the snapshot loads", async () => {
  const home = tmp("nexon-code-review-ai-gen-");
  let modelHits = 0;
  const stub = http.createServer((req, res) => {
    modelHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "NO_FINDINGS" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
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
    let service!: CodeReviewService;
    let filesRead = 0;
    const fake = recordingFetch(async (call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(githubPull());
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/files")) {
        filesRead += 1;
        if (filesRead === 1) await service.disconnect("github");
        return json([{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@" }]);
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    await assert.rejects(() => service.aiReview("github", "acme/app", 7), isAccountChanged);
    assert.equal(modelHits, 0, "the model is never called after the sign-in changed");
  } finally {
    stub.closeAllConnections?.();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("queued chat messages from a previous sign-in fail before creating a session or sending", async () => {
  const home = tmp("nexon-code-review-chat-gen-");
  try {
    seedGithub(home);
    const gate = deferred();
    let detailRequested: (() => void) | undefined;
    const firstDetail = new Promise<void>((resolve) => { detailRequested = resolve; });
    let service!: CodeReviewService;
    let detailReads = 0;
    const fake = recordingFetch(async (call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") {
        detailReads += 1;
        if (detailReads === 1) {
          detailRequested?.();
          await gate.promise;
        }
        return json(githubPull());
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/files")) return json([]);
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const sent: string[] = [];
    let created = 0;
    service = new CodeReviewService({
      home,
      fetchImpl: fake.fetchImpl,
      sessionExists: () => true,
      createSession: () => {
        created += 1;
        return { id: `sess-${created}` };
      },
      sendMessage: (_sessionId, text) => {
        sent.push(text);
        return { result: "ok" };
      },
    });
    const first = service.chat("github", "acme/app", 7, "first message");
    await firstDetail;
    const second = service.chat("github", "acme/app", 7, "second message");
    // Let the queued request capture the sign-in it was composed under before it changes.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await service.disconnect("github");
    gate.resolve();
    await assert.rejects(() => first, isAccountChanged);
    await assert.rejects(() => second, isAccountChanged);
    assert.equal(created, 0, "no session was created");
    assert.equal(sent.length, 0, "no message was sent");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("writeback preview computes review, comment and reply content without sending writes", async () => {
  const home = tmp("nexon-code-review-preview-");
  try {
    seedGithub(home);
    const writes: RecordedCall[] = [];
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(githubPull());
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/files")) {
        return json([{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@" }]);
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments")) {
        return json([{ id: 11, user: { login: "alice" }, body: "note", created_at: "2026-01-01T00:00:00Z" }]);
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) return json([]);
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/reviews")) return json([]);
      if (call.method !== "GET") {
        writes.push(call);
        throw new Error(`preview must not write: ${call.method} ${call.url}`);
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    const snapshot = {
      platform: "github",
      connectionId: "code-review:github",
      repo: "acme/app",
      number: 7,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      complete: true,
      omissions: [],
    };
    const draft = {
      snapshot,
      findings: [
        { priority: "P1", title: "Null deref", path: "src/a.ts", line: 1, body: "Value can be null." },
        { priority: "P2", title: "Missing test", body: "Add coverage." },
      ],
      summary: "Summary",
      stale: false,
      createdAt: 1,
    };
    const review = await service.writeback({
      platform: "github", repo: "acme/app", number: 7, kind: "review", event: "comment",
      draft, preview: true,
    });
    assert.equal(review.ok, true, JSON.stringify(review));
    const preview = review.preview as { body: string; inlineCount: number };
    assert.equal(preview.inlineCount, 1);
    assert.equal(preview.body, "Summary\n\n[P2] Missing test\n\nAdd coverage.");
    assert.equal(writes.length, 0);

    const stale = await service.writeback({
      platform: "github", repo: "acme/app", number: 7, kind: "review", event: "comment",
      draft, confirm: true, expectedBody: "Summary", expectedInlineCount: 1,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, "stale");
    assert.equal(writes.length, 0, "an unexpected review payload is refused before any write");

    const comment = await service.writeback({
      platform: "github", repo: "acme/app", number: 7, kind: "comment",
      body: "hello", headSha: HEAD_SHA, preview: true,
    });
    assert.equal(comment.ok, true);
    const commentPreview = comment.preview as { body: string; inlineCount: number; signInToken: string };
    assert.equal(commentPreview.body, "hello");
    assert.equal(commentPreview.inlineCount, 0);
    assert.match(commentPreview.signInToken, /^[0-9a-f]{32}$/);

    const reply = await service.writeback({
      platform: "github", repo: "acme/app", number: 7, kind: "comment",
      body: "my reply", replyTo: "11", replyQuote: "> alice:\n> note\n\n", headSha: HEAD_SHA, preview: true,
    });
    assert.equal(reply.ok, true);
    const replyPreview = reply.preview as { body: string; inlineCount: number; replyBody: string; signInToken: string };
    assert.equal(replyPreview.body, "my reply");
    assert.equal(replyPreview.inlineCount, 0);
    assert.equal(replyPreview.replyBody, "> alice:\n> note\n\nmy reply");
    assert.equal(replyPreview.signInToken, commentPreview.signInToken);

    // A preview carried confirm:true is refused outright.
    await assert.rejects(
      () => service.writeback({
        platform: "github", repo: "acme/app", number: 7, kind: "comment",
        body: "hello", headSha: HEAD_SHA, preview: true, confirm: true,
      }),
      /preview request must not pass confirm/i,
    );

    // Publishing against a different sign-in token is refused with 409 before any write.
    await assert.rejects(
      () => service.writeback({
        platform: "github", repo: "acme/app", number: 7, kind: "comment",
        body: "hello", headSha: HEAD_SHA, confirm: true, expectedSignInToken: "0".repeat(32),
      }),
      (error: unknown) => (error as { status?: number; code?: string }).status === 409
        && (error as { code?: string }).code === "account_changed",
    );
    assert.equal(writes.length, 0, "no preview or mismatched-token call wrote anything");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("writeback preview rejects a final body over the length limit and listRepositories drops stale results", async () => {
  const home = tmp("nexon-code-review-body-len-");
  try {
    seedGithub(home, { repos: ["acme/app"] });
    const fake = recordingFetch((call) => {
      if (call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(githubPull());
      if (call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/files")) return json([]);
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    const snapshot = {
      platform: "github", connectionId: "code-review:github", repo: "acme/app", number: 7, headSha: HEAD_SHA, baseSha: BASE_SHA, complete: true, omissions: [],
    };
    const draft = {
      snapshot,
      findings: [{ priority: "P1", title: "t", body: "x".repeat(60_000) }, { priority: "P1", title: "u", body: "y".repeat(10_000) }],
      summary: "s",
      stale: false,
      createdAt: 1,
    };
    const res = await service.writeback({
      platform: "github", repo: "acme/app", number: 7, kind: "review", event: "comment", draft, preview: true,
    });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.reason, "invalid");

    // listRepositories must not return repositories after a disconnect replaced the sign-in.
    let releaseRepos: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { releaseRepos = resolve; });
    const slow = recordingFetch(async (call) => {
      if (call.url === "https://api.github.com/user/repos" || call.url.startsWith("https://api.github.com/user/repos?")) {
        await gate;
        return json([{ full_name: "acme/one", owner: { login: "acme" }, name: "one", private: false, html_url: "https://github.com/acme/one" }]);
      }
      if (call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(githubPull());
      return json([]);
    });
    const service2 = new CodeReviewService({ home, fetchImpl: slow.fetchImpl, sessionExists: () => true });
    const listing = service2.listRepositories("github");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await service2.disconnect("github");
    releaseRepos();
    await assert.rejects(() => listing, (error: unknown) => (error as { status?: number }).status === 409);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("an unadded-repository chat binding refuses to start when the pin store is full of bound PRs", async () => {
  const home = tmp("nexon-code-review-pin-bind-");
  try {
    const authored: string[] = [];
    const chats: Record<string, string> = {};
    for (let index = 0; index < 200; index += 1) {
      const key = `github:acme/repo${index}#1`;
      authored.push(key);
      chats[key] = `sess-${index}`;
    }
    seedGithub(home, { repos: [], chats });
    saveSettings({
      code_review: {
        connections: { github: { account: "octocat", repos: [] } },
        chats,
        worktrees: {},
        authored,
      },
    }, home);
    // Seed the short-lived authored cache by listing authored PRs containing our target.
    const fake = recordingFetch((call) => {
      if (call.url === "https://api.github.com/user") return json({ login: "octocat" });
      if (call.url.startsWith("https://api.github.com/search/issues?")) {
        return json({
          total_count: 1, incomplete_results: false,
          items: [{
            number: 5, title: "New PR", user: { login: "octocat" }, state: "open",
            created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z",
            html_url: "https://github.com/acme/newrepo/pull/5", repository_url: "https://api.github.com/repos/acme/newrepo",
          }],
        });
      }
      if (call.url === "https://api.github.com/repos/acme/newrepo/pulls/5") return json({ ...githubPull(), number: 5 });
      if (call.url.startsWith("https://api.github.com/repos/acme/newrepo/pulls/5/files")) return json([]);
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    let createdCount = 0;
    const service = new CodeReviewService({
      home,
      fetchImpl: fake.fetchImpl,
      sessionExists: () => true,
      createSession: () => { createdCount += 1; return { id: "new-sess" }; },
      sendMessage: () => ({ result: "ok" }),
    });
    await service.listPulls({});
    await assert.rejects(
      () => service.chat("github", "acme/newrepo", 5, "hello"),
      (error: unknown) => (error as { status?: number; code?: string }).status === 409
        && (error as { code?: string }).code === "authored_pin_limit",
    );
    assert.equal(createdCount, 0, "no session created when the pin cannot be persisted");

    // A PR from an added repository that is removed while the context loads is NOT authored and
    // must not get a durable authored pin.
    const home2 = tmp("nexon-code-review-unadded-removed-");
    try {
      seedGithub(home2, { repos: ["acme/app"] });
      const contextGate = deferred();
      let startedContext = false;
      const fake2 = recordingFetch(async (call) => {
        if (call.url === "https://api.github.com/repos/acme/app/pulls/9") return json({ ...githubPull(), number: 9 });
        if (call.url.startsWith("https://api.github.com/repos/acme/app/pulls/9/files")) {
          startedContext = true;
          await contextGate.promise;
          return json([]);
        }
        throw new Error(`unexpected ${call.method} ${call.url}`);
      });
      let created2 = 0;
      const service2 = new CodeReviewService({
        home: home2,
        fetchImpl: fake2.fetchImpl,
        sessionExists: () => true,
        createSession: () => { created2 += 1; return { id: "s-removed" }; },
        sendMessage: () => ({ result: "ok" }),
      });
      const pending = service2.chat("github", "acme/app", 9, "hello");
      while (!startedContext) await new Promise((resolve) => setTimeout(resolve, 5));
      service2.repos("github", "acme/app", "remove");
      contextGate.resolve();
      await assert.rejects(() => pending);
      assert.equal(created2, 0);
      assert.deepEqual(storedAuthored(home2), [], "no authored pin is created for a removed non-authored PR");
    } finally {
      fs.rmSync(home2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("writeback reply preview matches formatQuotedReply on nested quotes and long bodies", async () => {
  const home = tmp("nexon-code-review-quote-match-");
  try {
    seedGithub(home, { repos: ["acme/app"] });
    const bodies = [
      "> old\nnested > quote",
      Array.from({ length: 25 }, (_, index) => `> row ${index} ${"x".repeat(80)}`).join("\n"),
    ];
    const fake = recordingFetch((call) => {
      if (call.url === "https://api.github.com/repos/acme/app/pulls/7") return json(githubPull());
      if (call.url.startsWith("https://api.github.com/repos/acme/app/issues/7/comments")) {
        return json(bodies.map((body, index) => ({ id: index + 1, user: { login: "alice" }, body, created_at: "2026-01-01T00:00:00Z" })));
      }
      if (call.url.startsWith("https://api.github.com/repos/acme/app/pulls/7/comments")) return json([]);
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const service = new CodeReviewService({ home, fetchImpl: fake.fetchImpl, sessionExists: () => true });
    for (const [index, text] of bodies.entries()) {
      const quote = formatQuotedReply("alice", text);
      const res = await service.writeback({
        platform: "github", repo: "acme/app", number: 7, kind: "comment",
        body: "my reply", replyTo: `comment:${index + 1}`, replyQuote: quote, headSha: HEAD_SHA, preview: true,
      });
      assert.equal(res.ok, true, `reply preview must not report stale for body ${index}: ${JSON.stringify(res)}`);
      const preview = res.preview as { replyBody?: string; signInToken?: string };
      assert.equal(preview.replyBody, `${quote}my reply`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});