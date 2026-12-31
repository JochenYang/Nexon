/**
 * Writeback guard for comments and reviews.
 *
 * Nothing leaves the machine until the caller confirms, the draft is not stale and the pull
 * request still has the snapshot's head/base. Findings are mapped to inline comments according to
 * platform capability; Gitee requires a diff position and has no request-changes API, so those
 * cases return an explicit unsupported result without sending anything.
 */
import { CodeReviewError, platformName } from "./errors.js";
import type {
  ChangedFile,
  PlatformId,
  ReviewComment,
  ReviewDraft,
  ReviewEvent,
  ReviewFinding,
  Snapshot,
} from "./types.js";
import type { CodeReviewProvider, InlineCommentInput, SubmitReviewResult } from "./providers/types.js";

export interface PrepareWritebackInput {
  provider: CodeReviewProvider;
  snapshot: Snapshot;
  draft: ReviewDraft;
  kind: "comment" | "review";
  event?: ReviewEvent;
  /** Summary/body for a comment or review. Defaults to draft.summary for reviews. */
  comment?: string;
  /** Must be exactly true before any external request is sent. */
  confirm?: boolean;
  /**
   * The snapshot's files. Used to compute a diff position for platforms that anchor inline
   * comments by position (Gitee) when the finding itself does not carry one.
   */
  files?: ChangedFile[];
  /**
   * Called right before the external write request is sent. Returning false aborts the write
   * (the caller reports its own reason); throwing also aborts.
   */
  beforeSend?: () => boolean | void;
  /**
   * The review body and inline count the caller confirmed. When given, a mismatch with the
   * computed review is refused as stale before any write request is sent.
   */
  expected?: { body?: string; inlineCount?: number };
}

export type WritebackFailureReason = "unconfirmed" | "stale" | "unsupported" | "invalid" | "error";

export interface WritebackFailure {
  ok: false;
  reason: WritebackFailureReason;
  message?: string;
  error?: CodeReviewError;
}

export interface WritebackSuccess {
  ok: true;
  kind: "comment" | "review";
  event?: ReviewEvent;
  inlineCount: number;
  result: ReviewComment | SubmitReviewResult;
}

export type WritebackResult = WritebackSuccess | WritebackFailure;

export function formatFinding(finding: ReviewFinding): string {
  const body = finding.body.trim();
  return body === "" ? `[${finding.priority}] ${finding.title}` : `[${finding.priority}] ${finding.title}\n\n${body}`;
}

function findingPosition(finding: ReviewFinding): number | undefined {
  const raw = (finding as ReviewFinding & { position?: unknown }).position;
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  return undefined;
}

function isLocatable(finding: ReviewFinding): boolean {
  return (
    typeof finding.path === "string" &&
    finding.path.trim() !== "" &&
    finding.line !== undefined &&
    Number.isInteger(finding.line) &&
    finding.line > 0
  );
}

/**
 * Gitee anchors inline comments by a 1-based line index inside the file's diff. Map a new-file
 * line number to that index from the snapshot's unified patch: hunk headers and context/added
 * lines advance the index, deletions do not advance the new-file line counter.
 */
function diffPositionForLine(patch: string | undefined, line: number): number | undefined {
  if (typeof patch !== "string" || patch === "") return undefined;
  const lines = patch.split("\n");
  let newNo = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) {
      newNo = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+") || raw.startsWith(" ")) {
      if (newNo === line) return index + 1;
      newNo += 1;
    }
  }
  return undefined;
}

/** The diff position for a finding: its own when present, else derived from the file's patch. */
function positionForFinding(finding: ReviewFinding, files: ChangedFile[] | undefined): number | undefined {
  const explicit = findingPosition(finding);
  if (explicit !== undefined) return explicit;
  if (!isLocatable(finding) || !files) return undefined;
  const file = files.find((entry) => entry.path === finding.path);
  if (!file?.patch) return undefined;
  return diffPositionForLine(file.patch, finding.line as number);
}

export interface ComputeReviewPayloadInput {
  platform: PlatformId;
  draft: ReviewDraft;
  event: ReviewEvent;
  /** Summary/body for the review. Defaults to draft.summary. */
  comment?: string;
  /** Snapshot files used to derive a Gitee diff position when a finding carries none. */
  files?: ChangedFile[];
}

export interface ReviewPayload {
  body: string;
  inlineComments: InlineCommentInput[];
}

export type ComputeReviewPayloadResult =
  | { ok: true; payload: ReviewPayload }
  | { ok: false; reason: "invalid" | "unsupported"; message: string };

/**
 * Compute the final review body and inline comments for a draft. Pure: the preview and the
 * actual writeback call this same function, so what the person confirms is what gets sent.
 * Findings that cannot be anchored are appended to the body; Gitee findings need a diff position.
 */
export function computeReviewPayload(input: ComputeReviewPayloadInput): ComputeReviewPayloadResult {
  const { platform, draft, event } = input;
  if (event !== "approve" && event !== "request_changes" && event !== "comment") {
    return { ok: false, reason: "invalid", message: "A review event is required" };
  }
  if (platform === "gitee" && event === "request_changes") {
    return { ok: false, reason: "unsupported", message: "Gitee does not support requesting changes through its API" };
  }
  let body = input.comment ?? draft.summary;
  if (typeof body !== "string") {
    return { ok: false, reason: "invalid", message: "Review body must be a string" };
  }
  const inlineComments: InlineCommentInput[] = [];
  // Findings that cannot be anchored to a diff line on this platform are kept in the review
  // body instead of blocking the whole publish: a review with prose is still useful, and a
  // finding the platform cannot place must not turn into a silent no-op.
  const unplaced: ReviewFinding[] = [];
  for (const finding of draft.findings) {
    if (!isLocatable(finding)) {
      unplaced.push(finding);
      continue;
    }
    const path = finding.path as string;
    const line = finding.line as number;
    if (platform === "gitee") {
      const position = positionForFinding(finding, input.files);
      if (position === undefined) {
        unplaced.push(finding);
        continue;
      }
      inlineComments.push({ path, line, position, body: formatFinding(finding) });
    } else {
      inlineComments.push({ path, line, body: formatFinding(finding) });
    }
  }
  if (unplaced.length > 0) {
    const appended = unplaced.map(formatFinding).join("\n\n");
    body = body.trim() === "" ? appended : `${body.trim()}\n\n${appended}`;
  }
  if (body.length > 65_536) {
    return { ok: false, reason: "invalid", message: "The review body with its unplaced findings exceeds 65536 characters; shorten the summary." };
  }
  if (body.trim() === "" && inlineComments.length === 0) {
    return { ok: false, reason: "invalid", message: "Review must include a summary or at least one locatable finding" };
  }
  return { ok: true, payload: { body, inlineComments } };
}

function fail(reason: WritebackFailureReason, message?: string, error?: CodeReviewError): WritebackFailure {
  const result: WritebackFailure = { ok: false, reason };
  if (message !== undefined) result.message = message;
  if (error !== undefined) result.error = error;
  return result;
}

export async function prepareWriteback(input: PrepareWritebackInput): Promise<WritebackResult> {
  const { provider, snapshot, draft, kind } = input;
  if (input.confirm !== true) {
    return fail("unconfirmed", "Writeback requires explicit confirmation");
  }
  if (draft.stale) {
    return fail("stale", "Review draft is stale and cannot be published");
  }
  if (
    draft.snapshot.platform !== snapshot.platform ||
    draft.snapshot.repo !== snapshot.repo ||
    draft.snapshot.number !== snapshot.number ||
    draft.snapshot.headSha !== snapshot.headSha ||
    draft.snapshot.baseSha !== snapshot.baseSha
  ) {
    return fail("stale", "Review draft is bound to a different snapshot");
  }
  if (kind !== "comment" && kind !== "review") {
    return fail("invalid", "Writeback kind must be comment or review");
  }

  let current;
  try {
    current = await provider.getPullRequest(snapshot.repo, snapshot.number);
  } catch (error) {
    if (error instanceof CodeReviewError) return fail("error", error.message, error);
    throw error;
  }
  if (current.headSha !== snapshot.headSha || current.baseSha !== snapshot.baseSha) {
    return fail("stale", "Pull request head or base changed since the review snapshot");
  }

  try {
    if (kind === "comment") {
      const body = input.comment;
      if (typeof body !== "string" || body.trim() === "") {
        return fail("invalid", "Comment body must not be empty");
      }
      if (input.beforeSend?.() === false) return fail("stale", "The sign-in changed while the request was in flight; retry.");
      const created = await provider.postComment(snapshot.repo, snapshot.number, body);
      return { ok: true, kind: "comment", inlineCount: 0, result: created };
    }

    const event = input.event;
    if (event !== "approve" && event !== "request_changes" && event !== "comment") {
      return fail("invalid", "A review event is required");
    }
    const computed = computeReviewPayload({
      platform: provider.platform,
      draft,
      event,
      ...(input.comment !== undefined ? { comment: input.comment } : {}),
      ...(input.files !== undefined ? { files: input.files } : {}),
    });
    if (!computed.ok) {
      // Gitee's request-changes refusal is reported as "unsupported"; everything else is invalid.
      return fail(computed.reason, computed.message);
    }
    const { body, inlineComments } = computed.payload;
    if (input.expected !== undefined) {
      if (input.expected.body !== undefined && input.expected.body !== body) {
        return fail("stale", "The review content changed; confirm again.");
      }
      if (input.expected.inlineCount !== undefined && input.expected.inlineCount !== inlineComments.length) {
        return fail("stale", "The review content changed; confirm again.");
      }
    }

    if (input.beforeSend?.() === false) return fail("stale", "The sign-in changed while the request was in flight; retry.");
    const submitted = await provider.submitReview(snapshot.repo, snapshot.number, {
      event,
      body,
      comments: inlineComments.length > 0 ? inlineComments : undefined,
      ...(snapshot.headSha !== "" ? { headSha: snapshot.headSha } : {}),
      ...(input.beforeSend !== undefined ? { beforeStep: input.beforeSend } : {}),
    });
    return {
      ok: true,
      kind: "review",
      event,
      inlineCount: inlineComments.length,
      result: submitted,
    };
  } catch (error) {
    if (error instanceof CodeReviewError) {
      if (error.code === "unsupported") return fail("unsupported", error.message, error);
      if (error.code === "stale") return fail("stale", error.message, error);
      return fail("error", `${platformName(provider.platform)} writeback failed: ${error.message}`, error);
    }
    throw error;
  }
}
