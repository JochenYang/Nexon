import { test } from "node:test";
import assert from "node:assert/strict";

import { CodeReviewError } from "../src/code-review/errors.js";
import type { CodeReviewProvider, InlineCommentInput, SubmitReviewInput } from "../src/code-review/providers/types.js";
import { parseReviewFindings } from "../src/code-review/review-prompt.js";
import { computeReviewPayload, formatFinding, prepareWriteback } from "../src/code-review/writeback.js";
import {
  PLATFORM_CAPABILITIES,
  type ChangedFile,
  type PlatformId,
  type PullRequestDetail,
  type ReviewComment,
  type ReviewDraft,
  type ReviewFinding,
  type Snapshot,
} from "../src/code-review/types.js";

function makeSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    platform: "github",
    connectionId: "conn-1",
    repo: "acme/app",
    number: 7,
    headSha: "head-a",
    baseSha: "base-a",
    complete: true,
    omissions: [],
    ...overrides,
  };
}

function makeDraft(overrides: Partial<ReviewDraft> = {}): ReviewDraft {
  const snapshot = overrides.snapshot ?? makeSnapshot();
  return {
    snapshot,
    findings: [],
    summary: "Overall summary",
    stale: false,
    createdAt: 1,
    ...overrides,
  };
}

function makeCurrent(platform: PlatformId, overrides: Partial<PullRequestDetail> = {}): PullRequestDetail {
  return {
    platform,
    connectionId: "conn-1",
    repo: "acme/app",
    number: 7,
    title: "PR",
    author: "alice",
    state: "open",
    updatedAt: "",
    createdAt: "",
    url: "https://example.test/pr/7",
    body: "",
    headSha: "head-a",
    baseSha: "base-a",
    ...overrides,
  };
}

interface SpyState {
  current: PullRequestDetail;
  getCalls: Array<{ repo: string; number: number }>;
  comments: Array<{ repo: string; number: number; body: string }>;
  reviews: Array<{ repo: string; number: number; input: SubmitReviewInput }>;
  inline: Array<{ repo: string; number: number; input: InlineCommentInput }>;
  failReviewWith?: CodeReviewError;
  failGetWith?: CodeReviewError;
}

function spyProvider(platform: PlatformId, state: SpyState): CodeReviewProvider {
  return {
    platform,
    capabilities: PLATFORM_CAPABILITIES[platform],
    async listRepositories() {
      throw new Error("not used");
    },
    async listPullRequests() {
      throw new Error("not used");
    },
    async getPullRequest(repo, number) {
      state.getCalls.push({ repo, number });
      if (state.failGetWith) throw state.failGetWith;
      return state.current;
    },
    async listFiles() {
      throw new Error("not used");
    },
    async listComments() {
      throw new Error("not used");
    },
    async listReviews() {
      throw new Error("not used");
    },
    async postComment(repo, number, body): Promise<ReviewComment> {
      state.comments.push({ repo, number, body });
      return { id: "c1", author: "bot", body, createdAt: "2026-01-01T00:00:00Z", kind: "comment" };
    },
    async submitReview(repo, number, input) {
      state.reviews.push({ repo, number, input });
      if (state.failReviewWith) throw state.failReviewWith;
      return { submitted: true, reviewId: "r1" };
    },
    async postInlineComment(repo, number, input): Promise<ReviewComment> {
      state.inline.push({ repo, number, input });
      return {
        id: "i1",
        author: "bot",
        body: input.body,
        createdAt: "2026-01-01T00:00:00Z",
        path: input.path,
        line: input.line,
        kind: "review_comment",
      };
    },
    async getViewer() {
      throw new Error("not used");
    },
  };
}

function emptyState(platform: PlatformId = "github", current?: Partial<PullRequestDetail>): SpyState {
  return {
    current: makeCurrent(platform, current),
    getCalls: [],
    comments: [],
    reviews: [],
    inline: [],
  };
}

test("writeback requires explicit confirmation and sends nothing when unconfirmed", async () => {
  const state = emptyState();
  const provider = spyProvider("github", state);
  const snapshot = makeSnapshot();
  const draft = makeDraft({ snapshot });
  const result = await prepareWriteback({
    provider,
    snapshot,
    draft,
    kind: "comment",
    comment: "hello",
  });
  assert.deepEqual(result, { ok: false, reason: "unconfirmed", message: "Writeback requires explicit confirmation" });
  assert.equal(state.getCalls.length, 0);
  assert.equal(state.comments.length, 0);
  assert.equal(state.reviews.length, 0);

  const explicitFalse = await prepareWriteback({
    provider,
    snapshot,
    draft,
    kind: "comment",
    comment: "hello",
    confirm: false,
  });
  assert.equal(explicitFalse.ok, false);
  assert.equal(!explicitFalse.ok && explicitFalse.reason, "unconfirmed");
  assert.equal(state.getCalls.length, 0);
});

test("writeback refuses stale drafts and mismatched snapshots before any network call", async () => {
  const state = emptyState();
  const provider = spyProvider("github", state);
  const snapshot = makeSnapshot();
  const staleDraft = makeDraft({ snapshot, stale: true });
  const staleResult = await prepareWriteback({
    provider,
    snapshot,
    draft: staleDraft,
    kind: "review",
    event: "approve",
    comment: "ok",
    confirm: true,
  });
  assert.equal(staleResult.ok, false);
  assert.equal(!staleResult.ok && staleResult.reason, "stale");
  assert.equal(state.getCalls.length, 0);

  const otherSnapshot = makeSnapshot({ headSha: "head-other" });
  const mismatch = await prepareWriteback({
    provider,
    snapshot: otherSnapshot,
    draft: makeDraft({ snapshot }),
    kind: "review",
    event: "approve",
    comment: "ok",
    confirm: true,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(!mismatch.ok && mismatch.reason, "stale");
  assert.equal(state.getCalls.length, 0);
});

test("writeback re-checks the pull request head and base before sending", async () => {
  const headState = emptyState("github", { headSha: "head-new" });
  const headResult = await prepareWriteback({
    provider: spyProvider("github", headState),
    snapshot: makeSnapshot(),
    draft: makeDraft(),
    kind: "review",
    event: "comment",
    comment: "summary",
    confirm: true,
  });
  assert.equal(headResult.ok, false);
  assert.equal(!headResult.ok && headResult.reason, "stale");
  assert.equal(headState.getCalls.length, 1);
  assert.equal(headState.reviews.length, 0);

  const baseState = emptyState("github", { baseSha: "base-new" });
  const baseResult = await prepareWriteback({
    provider: spyProvider("github", baseState),
    snapshot: makeSnapshot(),
    draft: makeDraft(),
    kind: "comment",
    comment: "summary",
    confirm: true,
  });
  assert.equal(baseResult.ok, false);
  assert.equal(!baseResult.ok && baseResult.reason, "stale");
  assert.equal(baseState.comments.length, 0);
});

test("writeback posts a confirmed comment", async () => {
  const state = emptyState();
  const result = await prepareWriteback({
    provider: spyProvider("github", state),
    snapshot: makeSnapshot(),
    draft: makeDraft(),
    kind: "comment",
    comment: "Looks good",
    confirm: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.kind, "comment");
  assert.equal(result.ok && result.inlineCount, 0);
  assert.deepEqual(state.comments, [{ repo: "acme/app", number: 7, body: "Looks good" }]);
});

test("writeback maps findings to GitHub and CNB inline review comments", async () => {
  const findings: ReviewFinding[] = [
    { priority: "P1", title: "Null deref", path: "src/a.ts", line: 12, body: "Value can be null." },
    { priority: "P2", title: "Missing test", body: "Add coverage." },
  ];
  for (const platform of ["github", "cnb"] as const) {
    const state = emptyState(platform);
    const snapshot = makeSnapshot({ platform });
    const draft = makeDraft({ snapshot, findings });
    const result = await prepareWriteback({
      provider: spyProvider(platform, state),
      snapshot,
      draft,
      kind: "review",
      event: "request_changes",
      comment: "Please address the findings",
      confirm: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.kind, "review");
    assert.equal(result.ok && result.inlineCount, 1);
    assert.equal(state.reviews.length, 1);
    assert.equal(state.reviews[0].input.event, "request_changes");
    // The unlocated finding cannot become an inline comment; it is kept in the review body.
    assert.equal(state.reviews[0].input.body, "Please address the findings\n\n[P2] Missing test\n\nAdd coverage.");
    assert.deepEqual(state.reviews[0].input.comments, [
      { path: "src/a.ts", line: 12, body: "[P1] Null deref\n\nValue can be null." },
    ]);
  }
});

test("writeback defaults review body to the draft summary and rejects empty reviews", async () => {
  const state = emptyState();
  const snapshot = makeSnapshot();
  const draft = makeDraft({ snapshot, summary: "Summary from draft" });
  const result = await prepareWriteback({
    provider: spyProvider("github", state),
    snapshot,
    draft,
    kind: "review",
    event: "approve",
    confirm: true,
  });
  assert.equal(result.ok, true);
  assert.equal(state.reviews[0].input.body, "Summary from draft");

  const emptyState2 = emptyState();
  const empty = await prepareWriteback({
    provider: spyProvider("github", emptyState2),
    snapshot,
    draft: makeDraft({ snapshot, summary: "" }),
    kind: "review",
    event: "comment",
    confirm: true,
  });
  assert.equal(empty.ok, false);
  assert.equal(!empty.ok && empty.reason, "invalid");
  assert.equal(emptyState2.reviews.length, 0);

  const missingEvent = await prepareWriteback({
    provider: spyProvider("github", emptyState2),
    snapshot,
    draft,
    kind: "review",
    confirm: true,
  });
  assert.equal(missingEvent.ok, false);
  assert.equal(!missingEvent.ok && missingEvent.reason, "invalid");
});

test("Gitee writeback rejects request_changes, maps findings to diff positions, and degrades unplaced ones into the body", async () => {
  const state = emptyState("gitee");
  const snapshot = makeSnapshot({ platform: "gitee" });
  const draft = makeDraft({ snapshot });
  const requestChanges = await prepareWriteback({
    provider: spyProvider("gitee", state),
    snapshot,
    draft,
    kind: "review",
    event: "request_changes",
    comment: "no",
    confirm: true,
  });
  assert.equal(requestChanges.ok, false);
  assert.equal(!requestChanges.ok && requestChanges.reason, "unsupported");
  assert.match(!requestChanges.ok ? requestChanges.message ?? "" : "", /request/i);
  assert.equal(state.reviews.length, 0);

  // Findings come from the real parser output (no fabricated fields). A snapshot file's patch
  // gives the diff position: line 3 is the fourth line of the diff (hunk header counts as 1).
  const parsed = parseReviewFindings("[P1] Bug — a.ts:3\n\nFix the off-by-one.");
  assert.equal(parsed.length, 1);
  const files: ChangedFile[] = [
    { path: "a.ts", status: "modified", additions: 4, deletions: 0, patch: "@@ -0,0 +1,4 @@\n+one\n+two\n+three\n+four" },
  ];
  const state2 = emptyState("gitee");
  const mapped = await prepareWriteback({
    provider: spyProvider("gitee", state2),
    snapshot,
    draft: { ...makeDraft({ snapshot, summary: "" }), findings: parsed },
    files,
    kind: "review",
    event: "approve",
    comment: "ok",
    confirm: true,
  });
  assert.equal(mapped.ok, true);
  assert.equal(mapped.ok && mapped.inlineCount, 1);
  assert.equal(state2.reviews[0].input.comments?.[0].position, 4);
  assert.equal(state2.reviews[0].input.comments?.[0].line, 3);
  assert.match(state2.reviews[0].input.comments?.[0].body ?? "", /\[P1\] Bug/);

  // Without the patch, the finding cannot be placed: it goes into the review body instead of
  // rejecting the whole publish.
  const state3 = emptyState("gitee");
  const degraded = await prepareWriteback({
    provider: spyProvider("gitee", state3),
    snapshot,
    draft: { ...makeDraft({ snapshot, summary: "" }), findings: parsed },
    kind: "review",
    event: "approve",
    comment: "ok",
    confirm: true,
  });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.ok && degraded.inlineCount, 0);
  assert.match(state3.reviews[0].input.body, /ok/);
  assert.match(state3.reviews[0].input.body, /\[P1\] Bug/);
  assert.equal(state3.reviews[0].input.comments, undefined);
});

test("writeback preserves the draft and provider error on failure", async () => {
  const state = emptyState();
  state.failReviewWith = new CodeReviewError({
    platform: "github",
    code: "forbidden",
    status: 403,
    message: "GitHub API request failed (HTTP 403): forbidden",
  });
  const snapshot = makeSnapshot();
  const draft = makeDraft({ snapshot, summary: "Keep me" });
  const result = await prepareWriteback({
    provider: spyProvider("github", state),
    snapshot,
    draft,
    kind: "review",
    event: "comment",
    comment: "Keep me",
    confirm: true,
  });
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "error");
  assert.ok(!result.ok && result.error instanceof CodeReviewError);
  assert.equal(draft.stale, false);
  assert.equal(draft.summary, "Keep me");

  const getState = emptyState();
  getState.failGetWith = new CodeReviewError({
    platform: "github",
    code: "network",
    message: "GitHub API request could not be completed",
  });
  const getFailed = await prepareWriteback({
    provider: spyProvider("github", getState),
    snapshot,
    draft,
    kind: "comment",
    comment: "hi",
    confirm: true,
  });
  assert.equal(getFailed.ok, false);
  assert.equal(!getFailed.ok && getFailed.reason, "error");
  assert.ok(!getFailed.ok && getFailed.error instanceof CodeReviewError);
});

test("writeback aborts without sending when beforeSend reports the sign-in changed", async () => {
  const snapshot = makeSnapshot();
  const commentState = emptyState();
  const commentResult = await prepareWriteback({
    provider: spyProvider("github", commentState),
    snapshot,
    draft: makeDraft({ snapshot }),
    kind: "comment",
    comment: "hello",
    confirm: true,
    beforeSend: () => false,
  });
  assert.deepEqual(commentResult, {
    ok: false,
    reason: "stale",
    message: "The sign-in changed while the request was in flight; retry.",
  });
  assert.equal(commentState.getCalls.length, 1);
  assert.equal(commentState.comments.length, 0, "no comment was posted");

  const reviewState = emptyState();
  const reviewResult = await prepareWriteback({
    provider: spyProvider("github", reviewState),
    snapshot,
    draft: makeDraft({ snapshot }),
    kind: "review",
    event: "approve",
    comment: "ok",
    confirm: true,
    beforeSend: () => false,
  });
  assert.equal(reviewResult.ok, false);
  assert.equal(!reviewResult.ok && reviewResult.reason, "stale");
  assert.equal(reviewState.reviews.length, 0, "no review was submitted");
});

test("writeback refuses a review whose computed content differs from the confirmed expected payload", async () => {
  const snapshot = makeSnapshot();
  const draft = makeDraft({
    snapshot,
    summary: "Summary",
    findings: [{ priority: "P1", title: "Null deref", path: "src/a.ts", line: 12, body: "Value can be null." }],
  });
  const computed = computeReviewPayload({ platform: "github", draft, event: "comment", comment: "Summary" });
  assert.equal(computed.ok, true);
  assert.equal(computed.ok && computed.payload.body, "Summary");
  assert.equal(computed.ok && computed.payload.inlineComments.length, 1);

  const mismatchState = emptyState();
  const mismatch = await prepareWriteback({
    provider: spyProvider("github", mismatchState),
    snapshot,
    draft,
    kind: "review",
    event: "comment",
    comment: "Summary",
    confirm: true,
    expected: { body: "Summary", inlineCount: 0 },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(!mismatch.ok && mismatch.reason, "stale");
  assert.equal(mismatchState.reviews.length, 0, "nothing is sent when the expected payload differs");

  const matchState = emptyState();
  const match = await prepareWriteback({
    provider: spyProvider("github", matchState),
    snapshot,
    draft,
    kind: "review",
    event: "comment",
    comment: "Summary",
    confirm: true,
    expected: { body: "Summary", inlineCount: 1 },
  });
  assert.equal(match.ok, true);
  assert.equal(matchState.reviews.length, 1);
});

test("formatFinding includes priority, title and body", () => {
  assert.equal(
    formatFinding({ priority: "P0", title: "Critical", path: "a.ts", line: 1, body: "detail" }),
    "[P0] Critical\n\ndetail",
  );
  assert.equal(formatFinding({ priority: "P3", title: "Minor", body: "  " }), "[P3] Minor");
});
