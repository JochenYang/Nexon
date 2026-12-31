import assert from "node:assert/strict";
import { test } from "node:test";

import {
  filterPullRequests,
  foldPrChat,
  formatQuotedReply,
  groupPullRequests,
  keptWorktreeReasonKey,
  orderCommentThreads,
  parseReviewLink,
  pullKey,
  visibleChatText,
  type GroupablePull,
} from "../desktop/renderer/src/lib/code-review.js";

test("parseReviewLink accepts the canonical PR link of each platform and ignores query/fragment", () => {
  assert.deepEqual(parseReviewLink("https://github.com/acme/app/pull/123"), { platform: "github", repo: "acme/app", number: 123 });
  assert.deepEqual(parseReviewLink("  https://github.com/acme/app/pull/123/  "), { platform: "github", repo: "acme/app", number: 123 });
  assert.deepEqual(parseReviewLink("https://github.com/acme/app/pull/123?files=1#discussion"), { platform: "github", repo: "acme/app", number: 123 });
  assert.deepEqual(parseReviewLink("https://gitee.com/acme/app/pulls/42"), { platform: "gitee", repo: "acme/app", number: 42 });
  assert.deepEqual(parseReviewLink("https://cnb.cool/acme/app/-/pulls/7"), { platform: "cnb", repo: "acme/app", number: 7 });
  assert.deepEqual(parseReviewLink("https://GITHUB.COM/acme/app/pull/1"), { platform: "github", repo: "acme/app", number: 1 });
});

test("parseReviewLink rejects other hosts, insecure URLs, credentials, ports and unsafe paths", () => {
  const bad = [
    "",
    "not a url",
    "http://github.com/acme/app/pull/1",
    "https://github.com.evil.test/acme/app/pull/1",
    "https://user:pass@github.com/acme/app/pull/1",
    "https://github.com:8443/acme/app/pull/1",
    "https://github.com/acme/app/pull/0",
    "https://github.com/acme/app/pull/-1",
    "https://github.com/acme/app/pull/1e3",
    "https://github.com/acme/app/pull/00999999999999999999",
    "https://github.com/acme/../pull/1",
    "https://github.com/acme/app/pull/1/files",
    "https://github.com/acme/app/issues/1",
    "https://gitee.com/acme/app/pull/1",
    "https://cnb.cool/acme/app/pulls/1",
    "https://github.com/acme%2fapp/pull/1",
    "https://github.com/acme/app/pull/1\\files",
    "https://gitlab.com/acme/app/pull/1",
  ];
  for (const input of bad) {
    assert.equal(parseReviewLink(input), null, `rejects ${JSON.stringify(input)}`);
  }
});

test("groupPullRequests splits own, requested and the rest without dropping rows", () => {
  const base = { platform: "github", repo: "acme/app", title: "T", author: "a" };
  const rows: GroupablePull[] = [
    { ...base, number: 1, isMine: true },
    { ...base, number: 2, awaitingMyReview: true },
    { ...base, number: 3 },
    { ...base, number: 4, isMine: true, awaitingMyReview: true },
    { ...base, number: 5, isMine: false, awaitingMyReview: false },
  ];
  const grouped = groupPullRequests(rows);
  assert.deepEqual(grouped.mine.map((row) => row.number), [1, 4]);
  assert.deepEqual(grouped.awaiting.map((row) => row.number), [2]);
  assert.deepEqual(grouped.others.map((row) => row.number), [3, 5]);
});

test("filterPullRequests matches title, author, repo and number, and keeps everything for a blank query", () => {
  const rows: GroupablePull[] = [
    { platform: "github", repo: "acme/app", number: 12, title: "Fix parser", author: "alice" },
    { platform: "gitee", repo: "acme/web", number: 7, title: "Add docs", author: "bob" },
  ];
  assert.deepEqual(filterPullRequests(rows, "  ").length, 2);
  assert.deepEqual(filterPullRequests(rows, "parser").map(pullKey), ["github:acme/app#12"]);
  assert.deepEqual(filterPullRequests(rows, "BOB").map(pullKey), ["gitee:acme/web#7"]);
  assert.deepEqual(filterPullRequests(rows, "acme/web").map(pullKey), ["gitee:acme/web#7"]);
  assert.deepEqual(filterPullRequests(rows, "#7").map(pullKey), ["gitee:acme/web#7"]);
  assert.deepEqual(filterPullRequests(rows, "gitee:acme/web#7").map(pullKey), ["gitee:acme/web#7"]);
  assert.deepEqual(filterPullRequests(rows, "zzz"), []);
});

test("visibleChatText shows only the user's instruction after the PR context fence", () => {
  const prefixed = "Quoted data...\n[PR context]\nRepository: a/b\n[/PR context]\n\nUser instruction:\nwhy changed?";
  assert.equal(visibleChatText(prefixed), "why changed?");
  assert.equal(visibleChatText("plain question"), "plain question");
  const issue = "Quoted data...\n[Issue context]\nRepository: a/b\n[/Issue context]\n\nUser instruction:\nwhat broke?";
  assert.equal(visibleChatText(issue), "what broke?");
});

test("foldPrChat keeps user and assistant rows and merges live text deltas", () => {
  const rows = foldPrChat([
    { type: "user", text: "ctx\n[/PR context]\n\nUser instruction:\nquestion one" },
    { type: "thinking" },
    { type: "assistant", text: "answer-" },
    { type: "text", delta: "part two" },
    { type: "tool_start", name: "bash" },
    { type: "user", text: "question two" },
    { type: "text", delta: "tail" },
  ]);
  assert.deepEqual(rows, [
    { id: "u0", role: "user", text: "question one" },
    { id: "a2", role: "assistant", text: "answer-part two" },
    { id: "u5", role: "user", text: "question two" },
    { id: "a6", role: "assistant", text: "tail" },
  ]);
});

test("foldPrChat starts a new answer row after a model call or tool, using the real event order", () => {
  // Live stream order from the controller: text deltas, then model_call, tool events, then the
  // next call's deltas. Each call's text is its own answer instead of one glued paragraph.
  const rows = foldPrChat([
    { type: "user", text: "question" },
    { type: "text", delta: "Checking files..." },
    { type: "model_call", toolCalls: 1 },
    { type: "tool_start", name: "bash" },
    { type: "tool_end", name: "bash" },
    { type: "model_call", toolCalls: 0 },
    { type: "text", delta: "Found the bug." },
  ]);
  assert.deepEqual(rows, [
    { id: "u0", role: "user", text: "question" },
    { id: "a1", role: "assistant", text: "Checking files..." },
    { id: "a6", role: "assistant", text: "Found the bug." },
  ]);
  // A turn boundary also separates the next turn's deltas from the previous one.
  const turns = foldPrChat([
    { type: "text", delta: "first answer" },
    { type: "turn_end" },
    { type: "text", delta: "second answer" },
  ]);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].text, "first answer");
  assert.equal(turns[1].text, "second answer");
});

test("keptWorktreeReasonKey maps each cleanup reason to its message key", () => {
  assert.equal(keptWorktreeReasonKey("a turn is still running in this worktree"), "fixKeptBusy");
  assert.equal(keptWorktreeReasonKey("the worktree is shared with another session"), "fixKeptShared");
  assert.equal(keptWorktreeReasonKey("uncommitted, untracked or ignored files are present in this worktree"), "fixKeptFiles");
  assert.equal(keptWorktreeReasonKey("uncommitted changes, an unmerged branch or a lock kept the worktree"), "fixKeptLock");
  assert.equal(keptWorktreeReasonKey("the folder is outside Nexon's managed worktree root"), "fixKeptOutside");
  assert.equal(keptWorktreeReasonKey("git was not found, so the worktree was left in place"), "fixKeptNoGit");
  assert.equal(keptWorktreeReasonKey(undefined), "fixKeptUnknown");
  assert.equal(keptWorktreeReasonKey("something new"), "fixKeptUnknown");
});

test("formatQuotedReply attributes the author and location and prefixes every line", () => {
  assert.equal(formatQuotedReply("alice", "line one\r\nline two"), "> alice:\n> line one\n> line two\n\n");
  assert.equal(formatQuotedReply("bob", "look", { path: "src/a.ts", line: 12 }), "> bob (src/a.ts:12):\n> look\n\n");
  assert.equal(formatQuotedReply("  ", "x"), "> comment:\n> x\n\n");
  const long = Array.from({ length: 25 }, (_, index) => `row ${index} ${"x".repeat(80)}`).join("\n");
  const quoted = formatQuotedReply("alice", long);
  assert.ok(quoted.split("\n").filter((line) => line.startsWith("> ")).length <= 22);
  assert.ok(quoted.includes("> …"));
  assert.ok(quoted.length < 1600, String(quoted.length));
  // A remote author or path with newlines stays on the one header line.
  const hostile = formatQuotedReply("alice\n> evil", "body", { path: "a.ts\n> injected" });
  assert.ok(hostile.startsWith("> alice > evil (a.ts > injected):\n> body\n\n"), hostile);
  // A long single line is cut at 1500 characters with an ellipsis, keeping the total bounded.
  const oneLongLine = formatQuotedReply("alice", "y".repeat(4000));
  assert.ok(oneLongLine.length < 1600, String(oneLongLine.length));
  assert.ok(oneLongLine.endsWith("> …\n\n"));
});

test("orderCommentThreads places replies right after their parent and keeps orphans flat", () => {
  const rows = [
    { id: "a" },
    { id: "b" },
    { id: "a1", inReplyTo: "a" },
    { id: "a2", inReplyTo: "a1" },
    { id: "orphan", inReplyTo: "missing" },
  ];
  const ordered = orderCommentThreads(rows);
  assert.deepEqual(ordered.map(({ comment, isChild }) => [comment.id, isChild]), [
    ["a", false],
    ["a1", true],
    ["a2", true],
    ["b", false],
    ["orphan", false],
  ]);
  // A self-referencing or duplicate id never loops, and a repeated id renders only once.
  const cyclic = orderCommentThreads([
    { id: "x", inReplyTo: "x" },
    { id: "y", inReplyTo: "x" },
    { id: "x" },
  ]);
  assert.deepEqual(cyclic.map(({ comment }) => comment.id), ["x", "y"]);
});

