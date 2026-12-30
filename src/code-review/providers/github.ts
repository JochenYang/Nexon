/**
 * GitHub REST adapter (API version 2022-11-28).
 *
 * Reads use GET endpoints under /repos/{owner}/{repo}; writeback uses issue comments, review
 * submission and single review comments anchored by path/line/side. Missing patches are recorded
 * as omissions instead of being treated as empty diffs.
 */
import { CodeReviewError } from "../errors.js";
import { PLATFORM_CAPABILITIES, type ChangedFile, type IssueDetail, type IssueSummary, type PlatformId, type PullRequestDetail, type PullRequestSummary, type ReviewComment, type ReviewListResult, type ReviewRecord } from "../types.js";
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
  ListCommentsPageResult,
  ListIssuesOptions,
  ListPullRequestsOptions,
  ProviderRepository,
  ProviderRepositoryList,
  ProviderViewer,
  RepoAccess,
  ReplyInput,
  SubmitReviewInput,
  SubmitReviewResult,
} from "./types.js";

const PLATFORM: PlatformId = "github";
const API = "https://api.github.com";
const PER_PAGE = 100;

export interface GitHubProviderConfig {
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

function mapReviewComment(raw: Record<string, unknown>, kind: ReviewComment["kind"]): ReviewComment {
  const user = readNested(raw, "user");
  const comment: ReviewComment = {
    id: readId(raw.id) ?? "",
    author: readString(user?.login) ?? "",
    body: readString(raw.body) ?? "",
    createdAt: isoOrEmpty(raw.created_at),
    kind,
  };
  const url = readString(raw.html_url);
  if (url !== undefined) comment.url = url;
  const path = readString(raw.path);
  if (path !== undefined) comment.path = path;
  const line = readNumber(raw.line) ?? readNumber(raw.original_line);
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
    throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "GitHub pull request was missing number" });
  }
  const user = readNested(raw, "user");
  const head = readNested(raw, "head");
  const base = readNested(raw, "base");
  const summary: PullRequestSummary = {
    platform: PLATFORM,
    connectionId,
    repo,
    number,
    title: readString(raw.title) ?? "",
    author: readString(user?.login) ?? "",
    state: readString(raw.state) ?? "",
    updatedAt: isoOrEmpty(raw.updated_at),
    createdAt: isoOrEmpty(raw.created_at),
    url: readString(raw.html_url) ?? "",
  };
  const draft = readBoolean(raw.draft);
  if (draft !== undefined) summary.draft = draft;
  const headRef = readString(head?.ref);
  if (headRef !== undefined) summary.headRef = headRef;
  const baseRef = readString(base?.ref);
  if (baseRef !== undefined) summary.baseRef = baseRef;
  const commentCount = readNumber(raw.comments);
  if (commentCount !== undefined) summary.commentCount = commentCount;
  const login = readString(user?.login);
  if (login !== undefined && login !== "") summary.authorLogin = login;
  if (Array.isArray(raw.requested_reviewers)) {
    const reviewers = raw.requested_reviewers
      .map((item) => {
        if (item === null || typeof item !== "object" || Array.isArray(item)) return undefined;
        return readString((item as Record<string, unknown>).login);
      })
      .filter((login): login is string => typeof login === "string" && login !== "");
    if (reviewers.length > 0) summary.requestedReviewers = reviewers;
  }
  return summary;
}

function mapIssueSummary(repo: string, raw: Record<string, unknown>): IssueSummary {
  const number = readId(raw.number);
  if (number === undefined) {
    throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "GitHub issue was missing number" });
  }
  const user = readNested(raw, "user");
  const summary: IssueSummary = {
    platform: PLATFORM,
    repo,
    number,
    title: readString(raw.title) ?? "",
    author: readString(user?.login) ?? "",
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

export class GitHubProvider implements CodeReviewProvider {
  readonly platform = PLATFORM;
  readonly capabilities = PLATFORM_CAPABILITIES.github;
  private readonly token: string;
  private readonly connectionId: string;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(config: GitHubProviderConfig) {
    if (typeof config.token !== "string" || config.token.trim() === "") {
      throw new CodeReviewError({ platform: PLATFORM, code: "configuration", message: "GitHub token is required" });
    }
    this.token = config.token;
    this.connectionId = config.connectionId;
    this.fetchImpl = config.fetchImpl;
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  private async request<T>(path: string, init?: { method?: "GET" | "POST" | "PATCH" | "PUT"; json?: unknown; allowEmpty?: boolean }): Promise<T> {
    return requestJson<T>({
      platform: PLATFORM,
      url: `${API}${path}`,
      method: init?.method ?? "GET",
      headers: this.headers(),
      json: init?.json,
      fetchImpl: this.fetchImpl,
      token: this.token,
      allowEmpty: init?.allowEmpty,
    });
  }

  private repoPath(repo: string): { owner: string; name: string; encoded: string } {
    const [owner, name] = parseRepo(repo, PLATFORM);
    return { owner, name, encoded: `${encodeURIComponent(owner)}/${encodeURIComponent(name)}` };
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
    const path = `/repos/${encoded}/pulls${buildQuery({ state, per_page: perPage, page })}`;
    const data = await this.request<unknown>(path);
    const items = expectArray(data, PLATFORM, "pull request list");
    const summaries = items.map((item) => mapSummary(this.connectionId, repo, expectRecord(item, PLATFORM, "pull request")));
    if (options?.author) {
      const wanted = options.author.toLowerCase();
      return summaries.filter((item) => item.author.toLowerCase() === wanted);
    }
    return summaries;
  }

  async listAuthoredPullRequests(options?: { state?: "open" | "closed" | "all" }): Promise<PullRequestSummary[]> {
    // GitHub search spans every repository the token can read; only the added repositories keep
    // their no-implicit-authorization boundary, so the service filters these by the added list.
    const state = options?.state ?? "open";
    if (state !== "open" && state !== "closed" && state !== "all") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Invalid pull request state filter" });
    }
    const query = `is:pr author:@me${state === "all" ? "" : ` state:${state}`}`;
    const path = `/search/issues${buildQuery({ q: query, per_page: PER_PAGE, page: 1, sort: "updated", order: "desc" })}`;
    const data = await this.request<unknown>(path);
    const record = expectRecord(data, PLATFORM, "authored pull request search");
    const items = expectArray(record.items, PLATFORM, "authored pull request search");
    const out: PullRequestSummary[] = [];
    for (const item of items) {
      const raw = expectRecord(item, PLATFORM, "pull request");
      const repoUrl = readString(raw.repository_url) ?? "";
      const repoMatch = /\/repos\/([^/]+)\/([^/]+)$/.exec(repoUrl);
      if (!repoMatch) continue;
      const repo = `${repoMatch[1]}/${repoMatch[2]}`;
      const number = readNumber(raw.number);
      if (number === undefined) continue;
      const summary: PullRequestSummary = {
        platform: PLATFORM,
        connectionId: this.connectionId,
        repo,
        number,
        title: readString(raw.title) ?? "",
        author: readString(readNested(raw, "user")?.login) ?? "",
        state: readString(raw.state) ?? "",
        updatedAt: isoOrEmpty(raw.updated_at),
        createdAt: isoOrEmpty(raw.created_at),
        url: readString(raw.html_url) ?? "",
      };
      const draft = readBoolean(raw.draft);
      if (draft !== undefined) summary.draft = draft;
      const login = readString(readNested(raw, "user")?.login);
      if (login !== undefined && login !== "") summary.authorLogin = login;
      const commentCount = readNumber(raw.comments);
      if (commentCount !== undefined) summary.commentCount = commentCount;
      out.push(summary);
    }
    return out;
  }

  async getPullRequest(repo: string, number: number): Promise<PullRequestDetail> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const data = await this.request<unknown>(`/repos/${encoded}/pulls/${number}`);
    const raw = expectRecord(data, PLATFORM, "pull request");
    const summary = mapSummary(this.connectionId, repo, raw);
    const head = readNested(raw, "head");
    const base = readNested(raw, "base");
    const detail: PullRequestDetail = {
      ...summary,
      body: readString(raw.body) ?? "",
      headSha: readString(head?.sha) ?? "",
      baseSha: readString(base?.sha) ?? "",
    };
    const additions = readNumber(raw.additions);
    if (additions !== undefined) detail.additions = additions;
    const deletions = readNumber(raw.deletions);
    if (deletions !== undefined) detail.deletions = deletions;
    const changedFiles = readNumber(raw.changed_files);
    if (changedFiles !== undefined) detail.changedFiles = changedFiles;
    const merged = readBoolean(raw.merged);
    if (merged !== undefined) detail.merged = merged;
    return detail;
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
    // The repository issues endpoint returns pull requests alongside issues, which both shrinks
    // the page and needs client-side filtering; search excludes pull requests on the server.
    const query = `repo:${repo} is:issue${state === "all" ? "" : ` state:${state}`}`;
    const path = `/search/issues${buildQuery({ q: query, per_page: perPage, page, sort: "updated", order: "desc" })}`;
    const data = await this.request<unknown>(path);
    const record = expectRecord(data, PLATFORM, "issue search");
    const items = expectArray(record.items, PLATFORM, "issue search");
    return items
      .map((item) => expectRecord(item, PLATFORM, "issue"))
      .filter((raw) => raw.pull_request === undefined || raw.pull_request === null)
      .map((raw) => mapIssueSummary(repo, raw));
  }

  async getIssue(repo: string, id: string): Promise<IssueDetail> {
    const { encoded } = this.repoPath(repo);
    assertIssueId(id, PLATFORM);
    const data = await this.request<unknown>(`/repos/${encoded}/issues/${encodeURIComponent(id)}`);
    const raw = expectRecord(data, PLATFORM, "issue");
    // GitHub serves a pull request through the issues endpoint too; that is not an issue.
    if (raw.pull_request !== undefined && raw.pull_request !== null) {
      throw new CodeReviewError({
        platform: PLATFORM,
        code: "not_found",
        message: "That number is a pull request, not an issue",
      });
    }
    const summary = mapIssueSummary(repo, raw);
    return { ...summary, body: readString(raw.body) ?? "" };
  }

  async listIssueComments(repo: string, id: string): Promise<ReviewComment[]> {
    const { encoded } = this.repoPath(repo);
    assertIssueId(id, PLATFORM);
    const data = await this.request<unknown>(
      `/repos/${encoded}/issues/${encodeURIComponent(id)}/comments${buildQuery({ per_page: PER_PAGE, page: 1 })}`,
    );
    const items = expectArray(data, PLATFORM, "issue comments");
    return items.map((item) => mapReviewComment(expectRecord(item, PLATFORM, "issue comment"), "comment"));
  }

  async postIssueComment(repo: string, id: string, body: string): Promise<ReviewComment> {
    const { encoded } = this.repoPath(repo);
    assertIssueId(id, PLATFORM);
    requireBody(body);
    const data = await this.request<unknown>(`/repos/${encoded}/issues/${encodeURIComponent(id)}/comments`, {
      method: "POST",
      json: { body },
      allowEmpty: true,
    });
    if (data === undefined) {
      return { id: "", author: "", body, createdAt: new Date().toISOString(), kind: "comment" };
    }
    return mapReviewComment(expectRecord(data, PLATFORM, "created issue comment"), "comment");
  }

  async setIssueState(repo: string, id: string, state: "open" | "closed"): Promise<void> {
    const { encoded } = this.repoPath(repo);
    assertIssueId(id, PLATFORM);
    await this.request<unknown>(`/repos/${encoded}/issues/${encodeURIComponent(id)}`, {
      method: "PATCH",
      json: { state },
      allowEmpty: true,
    });
  }

  async mergePullRequest(repo: string, number: number, headSha?: string): Promise<void> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const data = await this.request<unknown>(`/repos/${encoded}/pulls/${number}/merge`, {
      method: "PUT",
      json: headSha ? { sha: headSha } : {},
      allowEmpty: true,
    });
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const raw = data as Record<string, unknown>;
      if (raw.merged === false) {
        const message = readString(raw.message) ?? "GitHub did not merge the pull request";
        throw new CodeReviewError({ platform: PLATFORM, code: "http", message });
      }
    }
  }

  async closePullRequest(repo: string, number: number): Promise<void> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    await this.request<unknown>(`/repos/${encoded}/pulls/${number}`, {
      method: "PATCH",
      json: { state: "closed" },
      allowEmpty: true,
    });
  }

  async getRepoAccess(repo: string): Promise<RepoAccess | null> {
    const { encoded } = this.repoPath(repo);
    const data = await this.request<unknown>(`/repos/${encoded}`);
    const raw = expectRecord(data, PLATFORM, "repository");
    const permissions = readNested(raw, "permissions");
    if (!permissions) return null;
    const push = readBoolean(permissions.push) === true;
    const admin = readBoolean(permissions.admin) === true;
    const triage = readBoolean(permissions.triage) === true;
    return { push, admin, triage, known: true };
  }

  async postReply(repo: string, number: number, input: ReplyInput): Promise<ReviewComment | null> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    // GitHub threads only review (inline) comments; issue-style conversation comments are flat.
    if (input.comment.kind !== "review_comment" || input.comment.id === "") return null;
    const target = input.comment.inReplyTo && input.comment.inReplyTo !== "" ? input.comment.inReplyTo : input.comment.id;
    const data = await this.request<unknown>(
      `/repos/${encoded}/pulls/${number}/comments/${encodeURIComponent(target)}/replies`,
      { method: "POST", json: { body: requireBody(input.body) }, allowEmpty: true },
    );
    if (data === undefined) {
      return {
        id: "",
        author: "",
        body: input.body,
        createdAt: new Date().toISOString(),
        inReplyTo: target,
        kind: "review_comment",
      };
    }
    const created = mapReviewComment(expectRecord(data, PLATFORM, "created reply"), "review_comment");
    if (created.inReplyTo === undefined) created.inReplyTo = target;
    return created;
  }

  async listFiles(repo: string, number: number) {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const path = `/repos/${encoded}/pulls/${number}/files${buildQuery({ per_page: PER_PAGE, page: 1 })}`;
    const data = await this.request<unknown>(path);
    const items = expectArray(data, PLATFORM, "pull request files");
    const files: ChangedFile[] = items.map((item) => {
      const raw = expectRecord(item, PLATFORM, "pull request file");
      const filename = readString(raw.filename);
      if (!filename) {
        throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "GitHub file entry was missing filename" });
      }
      const file: ChangedFile = {
        path: filename,
        status: normalizeFileStatus(readString(raw.status)),
        additions: readNumber(raw.additions) ?? 0,
        deletions: readNumber(raw.deletions) ?? 0,
      };
      const previousPath = readString(raw.previous_filename);
      if (previousPath !== undefined) file.previousPath = previousPath;
      const patch = raw.patch;
      if (typeof patch === "string") file.patch = patch;
      else {
        file.omission = "patch omitted by platform (binary or too large)";
      }
      return file;
    });
    const truncated = items.length >= PER_PAGE;
    const omissions: string[] = [];
    if (truncated) {
      omissions.push(`GitHub file list limited to the first ${PER_PAGE} entries; additional files may exist`);
    }
    return { files, truncated, omissions };
  }

  async listComments(repo: string, number: number): Promise<ReviewComment[]> {
    const page = await this.listCommentsPage(repo, number);
    return page.items;
  }

  async listCommentsPage(repo: string, number: number): Promise<ListCommentsPageResult> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    // Issue and review comments are independent lists; read both in one round trip each.
    const [issueData, reviewData] = await Promise.all([
      this.request<unknown>(`/repos/${encoded}/issues/${number}/comments${buildQuery({ per_page: PER_PAGE, page: 1 })}`),
      this.request<unknown>(`/repos/${encoded}/pulls/${number}/comments${buildQuery({ per_page: PER_PAGE, page: 1 })}`),
    ]);
    const issueItems = expectArray(issueData, PLATFORM, "issue comments");
    const comments: ReviewComment[] = issueItems.map((item) =>
      mapReviewComment(expectRecord(item, PLATFORM, "issue comment"), "comment"),
    );
    const reviewItems = expectArray(reviewData, PLATFORM, "review comments");
    for (const item of reviewItems) {
      comments.push(mapReviewComment(expectRecord(item, PLATFORM, "review comment"), "review_comment"));
    }
    // Each list is paginated independently: a full page on either means later entries exist,
    // while a combined count at the page size (for example 60 + 40) does not.
    return {
      items: comments,
      truncated: issueItems.length >= PER_PAGE || reviewItems.length >= PER_PAGE,
    };
  }

  async listReviews(repo: string, number: number): Promise<ReviewListResult> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const data = await this.request<unknown>(
      `/repos/${encoded}/pulls/${number}/reviews${buildQuery({ per_page: PER_PAGE, page: 1 })}`,
    );
    const items = expectArray(data, PLATFORM, "pull request reviews");
    const reviews: ReviewRecord[] = items.map((item) => {
      const raw = expectRecord(item, PLATFORM, "pull request review");
      const user = readNested(raw, "user");
      const review: ReviewRecord = {
        id: readId(raw.id) ?? "",
        author: readString(user?.login) ?? "",
        body: readString(raw.body) ?? "",
        state: readString(raw.state) ?? "",
      };
      const submittedAt = readString(raw.submitted_at);
      if (submittedAt !== undefined) review.submittedAt = submittedAt;
      const url = readString(raw.html_url);
      if (url !== undefined) review.url = url;
      return review;
    });
    const truncated = items.length >= PER_PAGE;
    const result: ReviewListResult = { supported: true, reviews };
    if (truncated) {
      result.truncated = true;
      result.omissions = [`GitHub review list limited to the first ${PER_PAGE} entries`];
    }
    return result;
  }

  async postComment(repo: string, number: number, body: string): Promise<ReviewComment> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    requireBody(body);
    const data = await this.request<unknown>(`/repos/${encoded}/issues/${number}/comments`, {
      method: "POST",
      json: { body },
      allowEmpty: true,
    });
    if (data === undefined) {
      return { id: "", author: "", body, createdAt: new Date().toISOString(), kind: "comment" };
    }
    return mapReviewComment(expectRecord(data, PLATFORM, "created comment"), "comment");
  }

  async submitReview(repo: string, number: number, review: SubmitReviewInput): Promise<SubmitReviewResult> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const event = githubEvent(review.event);
    if (typeof review.body !== "string") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Review body must be a string" });
    }
    const comments = (review.comments ?? []).map((comment) => {
      requireBody(comment.body);
      if (typeof comment.path !== "string" || comment.path.trim() === "") {
        throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "GitHub inline comments require a file path" });
      }
      if (comment.line === undefined || !Number.isInteger(comment.line) || comment.line <= 0) {
        throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "GitHub inline comments require a positive line number" });
      }
      return { path: comment.path, line: comment.line, side: "RIGHT", body: comment.body };
    });
    const payload: Record<string, unknown> = { event, body: review.body };
    // Bind the review to the commit that was reviewed: without commit_id GitHub attaches it to
    // whatever head is current when the POST arrives.
    if (typeof review.headSha === "string" && review.headSha.trim() !== "") payload.commit_id = review.headSha;
    if (comments.length > 0) payload.comments = comments;
    const data = await this.request<unknown>(`/repos/${encoded}/pulls/${number}/reviews`, {
      method: "POST",
      json: payload,
      allowEmpty: true,
    });
    const result: SubmitReviewResult = { submitted: true };
    if (data !== undefined) {
      const raw = expectRecord(data, PLATFORM, "submitted review");
      const reviewId = readId(raw.id);
      if (reviewId !== undefined) result.reviewId = reviewId;
      const url = readString(raw.html_url);
      if (url !== undefined) result.url = url;
    }
    return result;
  }

  async postInlineComment(repo: string, number: number, comment: InlineCommentInput): Promise<ReviewComment> {
    const { encoded } = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    requireBody(comment.body);
    if (typeof comment.path !== "string" || comment.path.trim() === "") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "GitHub inline comments require a file path" });
    }
    if (comment.line === undefined || !Number.isInteger(comment.line) || comment.line <= 0) {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "GitHub inline comments require a positive line number" });
    }
    let commitId = comment.commitId;
    if (commitId === undefined || commitId === "") {
      const detail = await this.getPullRequest(repo, number);
      commitId = detail.headSha;
    }
    if (!commitId) {
      throw new CodeReviewError({
        platform: PLATFORM,
        code: "invalid_response",
        message: "Could not resolve the pull request head commit for the inline comment",
      });
    }
    const data = await this.request<unknown>(`/repos/${encoded}/pulls/${number}/comments`, {
      method: "POST",
      json: { body: comment.body, commit_id: commitId, path: comment.path, line: comment.line, side: "RIGHT" },
      allowEmpty: true,
    });
    if (data === undefined) {
      return {
        id: "",
        author: "",
        body: comment.body,
        createdAt: new Date().toISOString(),
        path: comment.path,
        line: comment.line,
        kind: "review_comment",
      };
    }
    return mapReviewComment(expectRecord(data, PLATFORM, "created review comment"), "review_comment");
  }

  async listRepositories(): Promise<ProviderRepositoryList> {
    // Read up to three pages (300 repositories), newest activity first; that covers a personal
    // account without paging through hundreds of organisation repositories.
    const repositories: ProviderRepository[] = [];
    let truncated = false;
    for (let page = 1; page <= 3; page += 1) {
      const data = await this.request<unknown>(`/user/repos${buildQuery({ per_page: PER_PAGE, page, sort: "updated" })}`);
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
        const updatedAt = readString(raw.updated_at);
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
    const data = await this.request<unknown>("/user");
    const raw = expectRecord(data, PLATFORM, "user");
    const username = readString(raw.login);
    if (!username) {
      throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "GitHub user response was missing login" });
    }
    const viewer: ProviderViewer = { username };
    const displayName = readString(raw.name);
    if (displayName !== undefined) viewer.displayName = displayName;
    const id = readId(raw.id);
    if (id !== undefined) viewer.id = id;
    return viewer;
  }
}

function githubEvent(event: SubmitReviewInput["event"]): "APPROVE" | "REQUEST_CHANGES" | "COMMENT" {
  switch (event) {
    case "approve":
      return "APPROVE";
    case "request_changes":
      return "REQUEST_CHANGES";
    case "comment":
      return "COMMENT";
    default:
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Invalid review event" });
  }
}

export function createGitHubProvider(config: GitHubProviderConfig & { baseOrigin?: string }): CodeReviewProvider {
  if (config.baseOrigin !== undefined) assertApiOrigin(PLATFORM, config.baseOrigin);
  return new GitHubProvider(config);
}
