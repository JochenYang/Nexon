/**
 * Shared shapes for remote code review across GitHub, Gitee and CNB.
 *
 * Everything here is transport-agnostic: OAuth, platform adapters, snapshots, AI drafts and
 * writeback all speak these types. Tokens never appear in any of them.
 */

export type PlatformId = "github" | "gitee" | "cnb";

/** Minimal fetch signature so tests and services can inject a fake transport. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PlatformCapabilities {
  /** Whether the platform exposes review records (list and review events). */
  reviews: boolean;
  /** How inline comments are anchored: new-file line, diff position, or unsupported. */
  inlineComments: "line" | "position" | "none";
  /** Whether a "review requested" filter exists. CNB only filters by reviewer membership. */
  listReviewRequests: boolean;
  /** Whether a merge request can carry the reviewed head sha so the platform rejects a moved head. */
  mergeHeadGuard: boolean;
  /** Hard cap reported by the platform for changed files, when one is documented. */
  fileLimit?: number;
}

export const PLATFORM_CAPABILITIES: Record<PlatformId, PlatformCapabilities> = {
  github: {
    reviews: true,
    inlineComments: "line",
    listReviewRequests: false,
    mergeHeadGuard: true,
  },
  gitee: {
    reviews: false,
    inlineComments: "position",
    listReviewRequests: false,
    // Gitee's merge endpoint takes no commit sha; the head is checked just before the request.
    mergeHeadGuard: false,
    fileLimit: 300,
  },
  cnb: {
    reviews: true,
    inlineComments: "line",
    // CNB's `reviewers` filter matches reviewer membership, not an explicit review request.
    listReviewRequests: true,
    // The merge form has no head sha field; the head is checked just before the request.
    mergeHeadGuard: false,
  },
};

export interface PullRequestSummary {
  platform: PlatformId;
  connectionId: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  /** Stable login/username of the author when the platform exposes one; used for "created by me". */
  authorLogin?: string;
  state: string;
  draft?: boolean;
  updatedAt: string;
  createdAt: string;
  url: string;
  headRef?: string;
  baseRef?: string;
  reviewDecision?: string;
  commentCount?: number;
  /** Logins/groups explicitly requested to review this pull request (GitHub REST list). */
  requestedReviewers?: string[];
  /** Set by the service after comparing the viewer identity with the author. */
  isMine?: boolean;
  /** Set by the service when the viewer is an explicitly requested reviewer. */
  awaitingMyReview?: boolean;
}

export interface PullRequestDetail extends PullRequestSummary {
  body: string;
  headSha: string;
  baseSha: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  merged?: boolean;
  /** What the signed-in account may do on this pull request; null when the platform cannot tell. */
  viewerPermissions?: ViewerPermissions;
}

/** Per-action rights of the signed-in account on one pull request. */
export interface ViewerPermissions {
  canMerge: boolean | null;
  canClose: boolean | null;
}

export type ChangedFileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "changed";

export interface ChangedFile {
  path: string;
  previousPath?: string;
  status: ChangedFileStatus;
  additions: number;
  deletions: number;
  /** Unified diff for the file; absent when the platform omits it (binary or too large). */
  patch?: string;
  /** Set when the platform or a size limit confirms the patch cannot be inspected. */
  binary?: boolean;
  /** Human-readable reason the patch is missing or shortened. */
  omission?: string;
}

export interface IssueSummary {
  platform: PlatformId;
  repo: string;
  /** Platform-native issue identifier: numeric on GitHub/CNB, alphanumeric on Gitee ("IL6YJX"). */
  number: string;
  title: string;
  author: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  url: string;
  labels?: string[];
  commentCount?: number;
}

export interface IssueDetail extends IssueSummary {
  body: string;
}

export interface ReviewComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url?: string;
  path?: string;
  line?: number;
  position?: number;
  inReplyTo?: string;
  kind: "comment" | "review" | "review_comment";
  /** Review the comment belongs to (CNB review comments), needed to post a native reply. */
  reviewId?: string;
}

/** Review event sent on writeback. */
export type ReviewEvent = "approve" | "request_changes" | "comment";

export interface ReviewRecord {
  id: string;
  author: string;
  body: string;
  state: string;
  submittedAt?: string;
  url?: string;
}

export interface ReviewListResult {
  supported: boolean;
  reviews: ReviewRecord[];
  truncated?: boolean;
  omissions?: string[];
}

export interface ListFilesResult {
  files: ChangedFile[];
  truncated: boolean;
  total?: number;
  omissions: string[];
}

export interface Snapshot {
  platform: PlatformId;
  connectionId: string;
  repo: string;
  number: number;
  headSha: string;
  baseSha: string;
  /** True only when no file or patch was omitted from this snapshot. */
  complete: boolean;
  omissions: string[];
}

export type ReviewPriority = "P0" | "P1" | "P2" | "P3";

export interface ReviewFinding {
  priority: ReviewPriority;
  title: string;
  path?: string;
  line?: number;
  body: string;
}

export interface ReviewDraft {
  snapshot: Snapshot;
  findings: ReviewFinding[];
  summary: string;
  stale: boolean;
  /** Epoch milliseconds. */
  createdAt: number;
}
