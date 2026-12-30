/**
 * Gitee v5 adapter (https://gitee.com/api/v5).
 *
 * The swagger document defines `access_token` as a query parameter on GET endpoints and as a
 * form field on POST endpoints, so requests follow that contract instead of an undocumented
 * Authorization header. Inline comments are anchored by diff position; Gitee has no review-list
 * or request-changes API, so those operations fail explicitly rather than pretending success.
 */
import { CodeReviewError } from "../errors.js";
import { PLATFORM_CAPABILITIES, type ChangedFile, type IssueDetail, type IssueSummary, type PlatformId, type PullRequestDetail, type PullRequestSummary, type ReviewComment, type ReviewListResult } from "../types.js";
import {
  assertApiOrigin,
  assertIssueId,
  assertPullNumber,
  buildQuery,
  clampPerPage,
  expectArray,
  expectRecord,
  isoOrEmpty,
  normalizeFileStatus,
  parseRepo,
  readBoolean,
  readId,
  readNested,
  readNumber,
  readString,
  requestJson,
} from "./http.js";
import type {
  CodeReviewProvider,
  InlineCommentInput,
  ListIssuesOptions,
  ListPullRequestsOptions,
  ProviderRepository,
  ProviderRepositoryList,
  ProviderViewer,
  RepoAccess,
  SubmitReviewInput,
  SubmitReviewResult,
} from "./types.js";

const PLATFORM: PlatformId = "gitee";
const API = "https://gitee.com/api/v5";
const FILE_LIMIT = 300;
const PER_PAGE = 100;
/** A git object id: SHA-1 (40 hex) or SHA-256 (64 hex). Branch names never match this. */
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export interface GiteeProviderConfig {
  token: string;
  connectionId: string;
  fetchImpl?: typeof fetch;
}

function requireBody(body: string): string {
  if (typeof body !== "string" || body.trim() === "") {
    throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Comment body must not be empty" });
  }
  return body;
}

function requirePosition(comment: InlineCommentInput): number {
  if (comment.position === undefined || !Number.isInteger(comment.position) || comment.position <= 0) {
    throw new CodeReviewError({
      platform: PLATFORM,
      code: "unsupported",
      message: "Gitee inline comments require a diff position; line-only comments are not supported",
    });
  }
  return comment.position;
}

function mapComment(raw: Record<string, unknown>): ReviewComment {
  const user = readNested(raw, "user");
  const comment: ReviewComment = {
    id: readId(raw.id) ?? "",
    author: readString(user?.login) ?? readString(user?.name) ?? "",
    body: readString(raw.body) ?? "",
    createdAt: isoOrEmpty(raw.created_at),
    kind: "comment",
  };
  const url = readString(raw.html_url) ?? readString(raw.url);
  if (url !== undefined) comment.url = url;
  const path = readString(raw.path);
  if (path !== undefined) {
    comment.path = path;
    comment.kind = "review_comment";
  }
  const line = readNumber(raw.new_line) ?? readNumber(raw.line);
  if (line !== undefined) comment.line = line;
  const position = readNumber(raw.position) ?? readNumber(raw.original_position);
  if (position !== undefined) comment.position = position;
  const inReplyTo = readId(raw.in_reply_to_id);
  if (inReplyTo !== undefined) comment.inReplyTo = inReplyTo;
  return comment;
}

function mapSummary(connectionId: string, repo: string, raw: Record<string, unknown>): PullRequestSummary {
  const number = readNumber(raw.number);
  if (number === undefined) {
    throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "Gitee pull request was missing number" });
  }
  const user = readNested(raw, "user");
  const summary: PullRequestSummary = {
    platform: PLATFORM,
    connectionId,
    repo,
    number,
    title: readString(raw.title) ?? "",
    author: readString(user?.login) ?? readString(user?.name) ?? "",
    state: readString(raw.state) ?? "",
    updatedAt: isoOrEmpty(raw.updated_at),
    createdAt: isoOrEmpty(raw.created_at),
    url: readString(raw.html_url) ?? "",
  };
  const draft = readBoolean(raw.draft);
  if (draft !== undefined) summary.draft = draft;
  const head = raw.head;
  if (typeof head === "string" && head !== "") summary.headRef = head;
  const base = raw.base;
  if (typeof base === "string" && base !== "") summary.baseRef = base;
  const login = readString(user?.login);
  if (login !== undefined && login !== "") summary.authorLogin = login;
  return summary;
}

function mapIssueSummary(repo: string, raw: Record<string, unknown>): IssueSummary {
  // Gitee issue identifiers are alphanumeric strings (for example "IL6YJX"), not sequence numbers.
  const number = readId(raw.number);
  if (number === undefined) {
    throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "Gitee issue was missing number" });
  }
  const user = readNested(raw, "user");
  const summary: IssueSummary = {
    platform: PLATFORM,
    repo,
    number,
    title: readString(raw.title) ?? "",
    author: readString(user?.login) ?? readString(user?.name) ?? "",
    state: readString(raw.state) ?? "",
    createdAt: isoOrEmpty(raw.created_at),
    updatedAt: isoOrEmpty(raw.updated_at),
    url: readString(raw.html_url) ?? "",
  };
  if (Array.isArray(raw.labels)) {
    const labels = raw.labels
      .map((label) => {
        if (typeof label === "string") return label;
        if (label !== null && typeof label === "object" && !Array.isArray(label)) {
          return readString((label as Record<string, unknown>).name);
        }
        return undefined;
      })
      .filter((label): label is string => typeof label === "string" && label !== "");
    if (labels.length > 0) summary.labels = labels;
  }
  const commentCount = readNumber(raw.comments);
  if (commentCount !== undefined) summary.commentCount = commentCount;
  return summary;
}

export class GiteeProvider implements CodeReviewProvider {
  readonly platform = PLATFORM;
  readonly capabilities = PLATFORM_CAPABILITIES.gitee;
  private readonly token: string;
  private readonly connectionId: string;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(config: GiteeProviderConfig) {
    if (typeof config.token !== "string" || config.token.trim() === "") {
      throw new CodeReviewError({ platform: PLATFORM, code: "configuration", message: "Gitee token is required" });
    }
    this.token = config.token;
    this.connectionId = config.connectionId;
    this.fetchImpl = config.fetchImpl;
  }

  private repoPath(repo: string): { encoded: string } {
    const [owner, name] = parseRepo(repo, PLATFORM);
    return { encoded: `${encodeURIComponent(owner)}/${encodeURIComponent(name)}` };
  }

  private async get<T>(path: string, query: Record<string, string | number | boolean | undefined> = {}): Promise<T> {
    return requestJson<T>({
      platform: PLATFORM,
      url: `${API}${path}${buildQuery({ ...query, access_token: this.token })}`,
      headers: { Accept: "application/json" },
      fetchImpl: this.fetchImpl,
      token: this.token,
    });
  }

  private async post<T>(
    path: string,
    form: Record<string, string | number | boolean | undefined>,
    allowEmpty = false,
  ): Promise<T> {
    return requestJson<T>({
      platform: PLATFORM,
      url: `${API}${path}`,
      method: "POST",
      headers: { Accept: "application/json" },
      form: { ...form, access_token: this.token },
      fetchImpl: this.fetchImpl,
      token: this.token,
      allowEmpty,
    });
  }

  private async patch<T>(
    path: string,
    form: Record<string, string | number | boolean | undefined>,
    allowEmpty = false,
  ): Promise<T> {
    return requestJson<T>({
      platform: PLATFORM,
      url: `${API}${path}`,
      method: "PATCH",
      headers: { Accept: "application/json" },
      form: { ...form, access_token: this.token },
      fetchImpl: this.fetchImpl,
      token: this.token,
      allowEmpty,
    });
  }

  private async put<T>(
    path: string,
    form: Record<string, string | number | boolean | undefined>,
    allowEmpty = false,
  ): Promise<T> {
    return requestJson<T>({
      platform: PLATFORM,
      url: `${API}${path}`,
      method: "PUT",
      headers: { Accept: "application/json" },
      form: { ...form, access_token: this.token },
      fetchImpl: this.fetchImpl,
      token: this.token,
      allowEmpty,
    });
  }

  async listPullRequests(repo: string, options?: ListPullRequestsOptions): Promise<PullRequestSummary[]> {
    const { encoded } = this.repoPath(repo);
    const state = options?.state ?? "open";
    if (state !== "open" && state !== "closed" && state !== "all") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Invalid pull request state filter" });
    }
    const page = options?.page ?? 1;
    if (!Number.isInteger(page) || page <= 0) {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Page must be a positive integer" });
    }
    const perPage = clampPerPage(options?.perPage);
    const data = await this.get<unknown>(`/repos/${encoded}/pulls`, {
      state,
      page,
      per_page: perPage,
      author: options?.author,
    });
    const items = expectArray(data, PLATFORM, "pull request list");
    return items.map((item) => mapSummary(this.connectionId, repo, expectRecord(item, PLATFORM, "pull request")));
  }

  async getPullRequest(repo: string, number: number): Promise<PullRequestDetail> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const data = await this.get<unknown>(`/repos/${encoded}/pulls/${number}`);
    const raw = expectRecord(data, PLATFORM, "pull request");
    const summary = mapSummary(this.connectionId, repo, raw);
    const headRef = readString(raw.head);
    const baseRef = readString(raw.base);
    // Gitee's `PullRequest` definition exposes head/base as branch names only (no sha fields), so
    // resolve each ref to its commit SHA. The PR's own commit list is authoritative for the head
    // (a fork PR's head branch name can also exist in the target repository, where looking it up
    // would return the wrong commit); the branch lookup is only used when the head names no
    // repository (`owner:branch` fork syntax) and the commit list was unavailable.
    let headSha = readString(readNested(raw, "head")?.sha) ?? readString(raw.head_sha) ?? "";
    if (!headSha) headSha = await this.resolveHeadFromCommits(encoded, number);
    if (!headSha && headRef && !headRef.includes(":")) headSha = await this.resolveRefSha(encoded, headRef);
    let baseSha = readString(readNested(raw, "base")?.sha) ?? readString(raw.base_sha) ?? "";
    if (!baseSha && baseRef) baseSha = await this.resolveRefSha(encoded, baseRef);
    const detail: PullRequestDetail = {
      ...summary,
      body: readString(raw.body) ?? "",
      headSha,
      baseSha,
    };
    const merged = raw.merged_at !== undefined && raw.merged_at !== null;
    if (merged) detail.merged = true;
    return detail;
  }

  /** Resolve a branch name to its tip commit SHA via the branch API, then the commits API. */
  private async resolveRefSha(encodedRepo: string, ref: string): Promise<string> {
    try {
      const branch = await this.get<unknown>(`/repos/${encodedRepo}/branches/${encodeURIComponent(ref)}`);
      const record = expectRecord(branch, PLATFORM, "branch");
      const direct = readString(record.commit);
      if (direct && SHA_RE.test(direct)) return direct;
      const nested = readString(readNested(record, "commit")?.sha);
      if (nested && SHA_RE.test(nested)) return nested;
    } catch (error) {
      if (!(error instanceof CodeReviewError) || error.code === "unauthorized" || error.code === "forbidden") throw error;
    }
    try {
      const commit = await this.get<unknown>(`/repos/${encodedRepo}/commits/${encodeURIComponent(ref)}`);
      const sha = readString(expectRecord(commit, PLATFORM, "commit").sha);
      if (sha && SHA_RE.test(sha)) return sha;
    } catch (error) {
      if (!(error instanceof CodeReviewError) || error.code === "unauthorized" || error.code === "forbidden") throw error;
    }
    return "";
  }

  /**
   * Last-resort head lookup when the head branch is not readable (for example a forked PR): the
   * newest commit listed for the pull request. The list is chronological, so the newest is last;
   * branches with a merge keep the same order as the push history.
   */
  private async resolveHeadFromCommits(encodedRepo: string, number: number): Promise<string> {
    try {
      const data = await this.get<unknown>(`/repos/${encodedRepo}/pulls/${number}/commits`);
      const items = expectArray(data, PLATFORM, "pull request commits");
      const commits = items.map((item) => expectRecord(item, PLATFORM, "pull request commit"));
      for (let index = commits.length - 1; index >= 0; index -= 1) {
        const sha = readString(commits[index]?.sha);
        if (sha && SHA_RE.test(sha)) return sha;
      }
    } catch (error) {
      if (!(error instanceof CodeReviewError) || error.code === "unauthorized" || error.code === "forbidden") throw error;
    }
    return "";
  }

  async listIssues(repo: string, options?: ListIssuesOptions): Promise<IssueSummary[]> {
    const { encoded } = this.repoPath(repo);
    const state = options?.state ?? "open";
    if (state !== "open" && state !== "closed" && state !== "all") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Invalid issue state filter" });
    }
    const page = options?.page ?? 1;
    if (!Number.isInteger(page) || page <= 0) {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Page must be a positive integer" });
    }
    const perPage = clampPerPage(options?.perPage);
    // Gitee v5 documents `open|progressing|closed|rejected|all` for issues; `all` is a real value.
    const data = await this.get<unknown>(`/repos/${encoded}/issues`, {
      state,
      page,
      per_page: perPage,
    });
    const items = expectArray(data, PLATFORM, "issue list");
    return items.map((item) => mapIssueSummary(repo, expectRecord(item, PLATFORM, "issue")));
  }

  async getIssue(repo: string, id: string): Promise<IssueDetail> {
    const { encoded } = this.repoPath(repo);
    assertIssueId(id, PLATFORM);
    const data = await this.get<unknown>(`/repos/${encoded}/issues/${encodeURIComponent(id)}`);
    const raw = expectRecord(data, PLATFORM, "issue");
    const summary = mapIssueSummary(repo, raw);
    return { ...summary, body: readString(raw.body) ?? "" };
  }

  async listIssueComments(repo: string, id: string): Promise<ReviewComment[]> {
    const { encoded } = this.repoPath(repo);
    assertIssueId(id, PLATFORM);
    const data = await this.get<unknown>(`/repos/${encoded}/issues/${encodeURIComponent(id)}/comments`, {
      page: 1,
      per_page: PER_PAGE,
    });
    const items = expectArray(data, PLATFORM, "issue comments");
    return items.map((item) => mapComment(expectRecord(item, PLATFORM, "issue comment")));
  }

  async postIssueComment(repo: string, id: string, body: string): Promise<ReviewComment> {
    const { encoded } = this.repoPath(repo);
    assertIssueId(id, PLATFORM);
    requireBody(body);
    const data = await this.post<unknown>(`/repos/${encoded}/issues/${encodeURIComponent(id)}/comments`, { body }, true);
    if (data === undefined) {
      return { id: "", author: "", body, createdAt: new Date().toISOString(), kind: "comment" };
    }
    return mapComment(expectRecord(data, PLATFORM, "created issue comment"));
  }

  /** Gitee edits an issue in place with the `state` form field (`open` / `closed`). */
  async setIssueState(repo: string, id: string, state: "open" | "closed"): Promise<void> {
    const [owner, name] = parseRepo(repo, PLATFORM);
    assertIssueId(id, PLATFORM);
    // Gitee's issue update endpoint is `/repos/{owner}/issues/{number}` with `repo` in the form
    // (the `/repos/{owner}/{repo}/issues/{number}` path only serves GET).
    await this.patch<unknown>(`/repos/${encodeURIComponent(owner)}/issues/${encodeURIComponent(id)}`, { repo: name, state }, true);
  }

  async mergePullRequest(repo: string, number: number): Promise<void> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    await this.put<unknown>(`/repos/${encoded}/pulls/${number}/merge`, { merge_method: "merge" }, true);
  }

  async closePullRequest(repo: string, number: number): Promise<void> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    await this.patch<unknown>(`/repos/${encoded}/pulls/${number}`, { state: "closed" }, true);
  }

  async getRepoAccess(repo: string): Promise<RepoAccess | null> {
    const { encoded } = this.repoPath(repo);
    // The repository detail carries a `permission` object on some deployments; when it is absent
    // (or not a boolean map), ask the member permission endpoint for the signed-in account.
    try {
      const data = await this.get<unknown>(`/repos/${encoded}`);
      const raw = expectRecord(data, PLATFORM, "repository");
      const permission = readNested(raw, "permission");
      const push = permission ? readBoolean(permission.push) : undefined;
      const admin = permission ? readBoolean(permission.admin) : undefined;
      if (push !== undefined || admin !== undefined) {
        const isAdmin = admin === true;
        return { push: isAdmin || push === true, admin: isAdmin, known: true };
      }
    } catch {
      // Fall through to the collaborator permission endpoint.
    }
    let username: string;
    try {
      username = (await this.getViewer()).username;
    } catch {
      return null;
    }
    try {
      const data = await this.get<unknown>(`/repos/${encoded}/collaborators/${encodeURIComponent(username)}/permission`);
      const raw = expectRecord(data, PLATFORM, "collaborator permission");
      const level = (readString(raw.permission) ?? "").toLowerCase();
      if (level === "") return null;
      const admin = level === "admin" || level === "owner";
      const push = admin || level === "write" || level === "push" || level === "developer" || level === "maintain";
      return { push, admin, known: true };
    } catch (error) {
      // Not being a collaborator (404) is a definite "no write access"; other failures stay unknown.
      if (error instanceof CodeReviewError && error.code === "not_found") return { push: false, admin: false, known: true };
      return null;
    }
  }

  async listFiles(repo: string, number: number) {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const data = await this.get<unknown>(`/repos/${encoded}/pulls/${number}/files`);
    const items = expectArray(data, PLATFORM, "pull request files");
    const files: ChangedFile[] = items.map((item) => {
      const raw = expectRecord(item, PLATFORM, "pull request file");
      const filename = readString(raw.filename);
      if (!filename) {
        throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "Gitee file entry was missing filename" });
      }
      const file: ChangedFile = {
        path: filename,
        status: normalizeFileStatus(readString(raw.status)),
        additions: readNumber(raw.additions) ?? 0,
        deletions: readNumber(raw.deletions) ?? 0,
      };
      const patch = raw.patch;
      if (typeof patch === "string") file.patch = patch;
      else file.omission = "patch omitted by platform (binary or too large)";
      return file;
    });
    const truncated = items.length >= FILE_LIMIT;
    const omissions: string[] = [];
    if (truncated) {
      omissions.push(`Gitee returns at most ${FILE_LIMIT} changed files; the exact total is not reported`);
    }
    return { files, truncated, omissions };
  }

  async listComments(repo: string, number: number): Promise<ReviewComment[]> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    // Omit comment_type so both regular PR comments and diff comments come back (the swagger enum
    // is diff_comment/pr_comment; there is no combined "pr" value).
    const data = await this.get<unknown>(`/repos/${encoded}/pulls/${number}/comments`, {
      page: 1,
      per_page: PER_PAGE,
    });
    const items = expectArray(data, PLATFORM, "pull request comments");
    return items.map((item) => mapComment(expectRecord(item, PLATFORM, "pull request comment")));
  }

  async listReviews(_repo: string, _number: number): Promise<ReviewListResult> {
    return {
      supported: false,
      reviews: [],
      omissions: ["Gitee does not expose a review list API"],
    };
  }

  async postComment(repo: string, number: number, body: string): Promise<ReviewComment> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    requireBody(body);
    const data = await this.post<unknown>(`/repos/${encoded}/pulls/${number}/comments`, { body }, true);
    if (data === undefined) {
      return { id: "", author: "", body, createdAt: new Date().toISOString(), kind: "comment" };
    }
    return mapComment(expectRecord(data, PLATFORM, "created comment"));
  }

  async submitReview(repo: string, number: number, review: SubmitReviewInput): Promise<SubmitReviewResult> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    if (review.event === "request_changes") {
      throw new CodeReviewError({
        platform: PLATFORM,
        code: "unsupported",
        message: "Gitee does not support requesting changes through its API",
      });
    }
    if (review.event !== "approve" && review.event !== "comment") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Invalid review event" });
    }
    if (typeof review.body !== "string") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Review body must be a string" });
    }
    const comments = review.comments ?? [];
    // Validate every inline comment before any request so a bad entry cannot leave a partial review.
    for (const comment of comments) {
      requireBody(comment.body);
      if (typeof comment.path !== "string" || comment.path.trim() === "") {
        throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Gitee inline comments require a file path" });
      }
      requirePosition(comment);
    }
    if (review.event === "comment" && review.body.trim() === "" && comments.length === 0) {
      throw new CodeReviewError({
        platform: PLATFORM,
        code: "validation",
        message: "A review comment must include a body or inline comments",
      });
    }
    // Gitee has no single review endpoint that carries inline comments: approve and the summary
    // are separate requests and each inline comment is its own POST. Once the first request
    // lands, a later failure must report a partial result instead of a retryable error, or a
    // retry would repeat the approve and the already-posted comments.
    const actions: string[] = [];
    let postedComments = 0;
    const partial = (error: unknown): SubmitReviewResult => {
      const message = error instanceof Error ? error.message : String(error);
      return {
        submitted: true,
        partialFailure: {
          message: `Gitee posted ${actions.join(", ") || "nothing"} and ${postedComments} of ${comments.length} inline comments before failing: ${message}. Do not retry; check the pull request before publishing again.`,
          postedComments,
          failedComments: comments.length - postedComments,
          reviewEventApplied: actions.includes("approve"),
        },
      };
    };
    // Run the caller's guard before every write request. A throw before the first write is
    // rethrown as-is (nothing was sent); a throw after a write stops the rest of the review and
    // reports the partial result so the caller does not retry the already-posted parts.
    const guard = (): void => {
      review.beforeStep?.();
    };
    const step = async (label: string, run: () => Promise<unknown>): Promise<SubmitReviewResult | null> => {
      try {
        guard();
        await run();
        actions.push(label);
        return null;
      } catch (error) {
        // Nothing landed yet: this is an ordinary failure the caller may retry.
        if (actions.length === 0) throw error;
        return partial(error);
      }
    };
    if (review.event === "approve") {
      const failed = await step("approve", () => this.post<unknown>(`/repos/${encoded}/pulls/${number}/review`, {}, true));
      if (failed) return failed;
    }
    if (review.body.trim() !== "") {
      const failed = await step("summary", () => this.postComment(repo, number, review.body));
      if (failed) return failed;
    }
    for (const comment of comments) {
      try {
        guard();
        await this.postInlineComment(repo, number, comment);
        postedComments += 1;
      } catch (error) {
        if (actions.length === 0 && postedComments === 0) throw error;
        return partial(error);
      }
    }
    return { submitted: true };
  }

  async postInlineComment(repo: string, number: number, comment: InlineCommentInput): Promise<ReviewComment> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    requireBody(comment.body);
    if (typeof comment.path !== "string" || comment.path.trim() === "") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Gitee inline comments require a file path" });
    }
    const position = requirePosition(comment);
    const form: Record<string, string | number | boolean | undefined> = {
      body: comment.body,
      path: comment.path,
      position,
    };
    if (comment.commitId !== undefined && comment.commitId !== "") form.commit_id = comment.commitId;
    const data = await this.post<unknown>(`/repos/${encoded}/pulls/${number}/comments`, form, true);
    if (data === undefined) {
      return {
        id: "",
        author: "",
        body: comment.body,
        createdAt: new Date().toISOString(),
        path: comment.path,
        position,
        kind: "review_comment",
      };
    }
    return mapComment(expectRecord(data, PLATFORM, "created review comment"));
  }

  async listRepositories(): Promise<ProviderRepositoryList> {
    // `/user/repos` lists every repository the user owns, collaborates on or reaches through an
    // organisation; read three pages (300 repositories) newest-updated first.
    const repositories: ProviderRepository[] = [];
    let truncated = false;
    for (let page = 1; page <= 3; page += 1) {
      const data = await this.get<unknown>("/user/repos", { per_page: PER_PAGE, page, sort: "updated" });
      const items = expectArray(data, PLATFORM, "repository list");
      for (const item of items) {
        const raw = expectRecord(item, PLATFORM, "repository");
        const fullName = readString(raw.full_name);
        if (!fullName) continue;
        const repository: ProviderRepository = { repo: fullName };
        const description = readString(raw.description);
        if (description !== undefined) repository.description = description;
        const isPrivate = readBoolean(raw.private);
        if (isPrivate !== undefined) repository.private = isPrivate;
        const updatedAt = readString(raw.updated_at) ?? readString(raw.pushed_at);
        if (updatedAt !== undefined) repository.updatedAt = updatedAt;
        const url = readString(raw.html_url);
        if (url !== undefined) repository.url = url;
        repositories.push(repository);
      }
      if (items.length < PER_PAGE) break;
      if (page === 3) truncated = true;
    }
    return { repositories, truncated };
  }

  async getViewer(): Promise<ProviderViewer> {
    const data = await this.get<unknown>("/user");
    const raw = expectRecord(data, PLATFORM, "user");
    const username = readString(raw.login) ?? readString(raw.name);
    if (!username) {
      throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "Gitee user response was missing login" });
    }
    const viewer: ProviderViewer = { username };
    const displayName = readString(raw.name);
    if (displayName !== undefined) viewer.displayName = displayName;
    const id = readId(raw.id);
    if (id !== undefined) viewer.id = id;
    return viewer;
  }
}

export function createGiteeProvider(config: GiteeProviderConfig & { baseOrigin?: string }): CodeReviewProvider {
  if (config.baseOrigin !== undefined) assertApiOrigin(PLATFORM, config.baseOrigin);
  return new GiteeProvider(config);
}
