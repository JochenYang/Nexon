/**
 * Platform adapter contract for remote code review. Providers are stateless per token and only
 * talk to fixed official origins; callers inject fetch in tests.
 */
import type {
  ChangedFile,
  FetchLike,
  IssueDetail,
  IssueSummary,
  ListFilesResult,
  PlatformCapabilities,
  PlatformId,
  PullRequestDetail,
  PullRequestSummary,
  ReviewComment,
  ReviewEvent,
  ReviewListResult,
} from "../types.js";

export interface ListPullRequestsOptions {
  state?: "open" | "closed" | "all";
  page?: number;
  perPage?: number;
  author?: string;
}

export interface ListIssuesOptions {
  state?: "open" | "closed" | "all";
  page?: number;
  perPage?: number;
}

export interface InlineCommentInput {
  path: string;
  line?: number;
  /** Gitee diff position; ignored by platforms that anchor on line. */
  position?: number;
  body: string;
  commitId?: string;
}

export interface SubmitReviewInput {
  event: ReviewEvent;
  body: string;
  comments?: InlineCommentInput[];
  /** The reviewed head commit; platforms that accept a commit id bind the review to it. */
  headSha?: string;
  /**
   * Optional guard called before each write request a multi-request submit makes (Gitee sends
   * approve, summary and each inline comment separately). A throw aborts the remaining requests.
   */
  beforeStep?: () => void;
}

export interface ListCommentsPageResult {
  items: ReviewComment[];
  /** True when either underlying comment list reached the platform page size. */
  truncated: boolean;
}

export interface SubmitReviewResult {
  submitted: boolean;
  reviewId?: string;
  url?: string;
  /**
   * Set when the review action itself succeeded but a later part failed (for example Gitee's
   * separate inline-comment POSTs). The caller must not treat this as a clean retry: retrying
   * would repeat the already-posted actions.
   */
  partialFailure?: {
    message: string;
    postedComments: number;
    failedComments: number;
    reviewEventApplied: boolean;
  };
}

export interface ProviderViewer {
  username: string;
  displayName?: string;
  id?: string;
}

/** One repository the signed-in account can access; `repo` is `owner/name`. */
export interface ProviderRepository {
  repo: string;
  description?: string;
  private?: boolean;
  updatedAt?: string;
  url?: string;
}

export interface ProviderRepositoryList {
  repositories: ProviderRepository[];
  /** True when the account has more repositories than the adapter read. */
  truncated: boolean;
}

/** What the signed-in account may do on one repository, as the platform reports it. */
export interface RepoAccess {
  /** May push to the repository (merge pull requests). */
  push: boolean;
  /** Repository owner or administrator. */
  admin: boolean;
  /** Member with triage/write-like rights but not owner/admin. */
  triage?: boolean;
  /** Whether the platform could report the access at all. */
  known: boolean;
}

export interface ReplyInput {
  /** Comment being replied to. */
  comment: ReviewComment;
  body: string;
}

export interface CodeReviewProvider {
  readonly platform: PlatformId;
  readonly capabilities: PlatformCapabilities;
  listRepositories(): Promise<ProviderRepositoryList>;
  listPullRequests(repo: string, options?: ListPullRequestsOptions): Promise<PullRequestSummary[]>;
  /**
   * Pull requests authored by the connected account across every repository it can reach.
   * Implemented where the platform offers a cross-repository query (GitHub search); a platform
   * without one leaves it absent and the service only sees added repositories there.
   */
  listAuthoredPullRequests?(options?: { state?: "open" | "closed" | "all" }): Promise<PullRequestSummary[]>;
  getPullRequest(repo: string, number: number): Promise<PullRequestDetail>;
  listIssues(repo: string, options?: ListIssuesOptions): Promise<IssueSummary[]>;
  /** `id` is the platform-native issue identifier (numeric on GitHub/CNB, alphanumeric on Gitee). */
  getIssue(repo: string, id: string): Promise<IssueDetail>;
  listIssueComments(repo: string, id: string): Promise<ReviewComment[]>;
  postIssueComment(repo: string, id: string, body: string): Promise<ReviewComment>;
  /** Close or reopen an issue on the platform. */
  setIssueState(repo: string, id: string, state: "open" | "closed"): Promise<void>;
  listFiles(repo: string, number: number): Promise<ListFilesResult>;
  listComments(repo: string, number: number): Promise<ReviewComment[]>;
  /**
   * Comments plus accurate pagination truncation for platforms whose comment list is the merge
   * of several independent lists (GitHub issue and review comments). Optional: callers fall back
   * to `listComments` with the page-size heuristic.
   */
  listCommentsPage?(repo: string, number: number): Promise<ListCommentsPageResult>;
  listReviews(repo: string, number: number): Promise<ReviewListResult>;
  postComment(repo: string, number: number, body: string): Promise<ReviewComment>;
  submitReview(repo: string, number: number, review: SubmitReviewInput): Promise<SubmitReviewResult>;
  postInlineComment(repo: string, number: number, comment: InlineCommentInput): Promise<ReviewComment>;
  /** Merge an open pull request on the platform; `headSha` guards against a changed head. */
  mergePullRequest(repo: string, number: number, headSha?: string): Promise<void>;
  /** Close an open pull request without merging it. */
  closePullRequest(repo: string, number: number): Promise<void>;
  /**
   * The signed-in account's repository access, or null when the platform cannot report it.
   * `repo` is `owner/name`.
   */
  getRepoAccess?(repo: string): Promise<RepoAccess | null>;
  /**
   * Post a reply under a comment where the platform supports threads; returns null when the
   * platform has no native reply for this comment kind (the caller falls back to a quoted comment).
   */
  postReply?(repo: string, number: number, input: ReplyInput): Promise<ReviewComment | null>;
  getViewer(): Promise<ProviderViewer>;
}

export interface ProviderConnectionRef {
  platform: PlatformId;
  credentialRef: string;
  /** Optional echo of the fixed API origin; validated, never trusted as a host override. */
  baseOrigin?: string;
}

export interface ProviderOptions {
  token: string;
  connectionId?: string;
  connection?: ProviderConnectionRef;
  fetchImpl?: FetchLike;
}
