/**
 * CNB adapter (https://api.cnb.cool).
 *
 * Field names follow the public swagger: api.PullRequest / api.Pull / api.PullFile /
 * api.PullRequestComment / api.PullReview and api.PullReviewCreationForm. Inline comments use
 * api.PullReviewCommentCreationForm (`subject_type`, `start_line`/`end_line`,
 * `start_side`/`end_side`) because the standalone comment form only documents `body`/`work_mode`;
 * single inline comments are therefore submitted as a one-comment review with event `comment`.
 * `GET /user` returns dto.UsersResult where `username` is the account and `nickname` the display
 * name.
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
  ListIssuesOptions,
  ListPullRequestsOptions,
  ProviderRepository,
  ProviderRepositoryList,
  ProviderViewer,
  RepoAccess,
  SubmitReviewInput,
  SubmitReviewResult,
} from "./types.js";

const PLATFORM: PlatformId = "cnb";
const API = "https://api.cnb.cool";
const PER_PAGE = 100;

export interface CnbProviderConfig {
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

function refName(ref: string | undefined): string | undefined {
  if (!ref) return undefined;
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

function mapAuthor(raw: Record<string, unknown>, key = "author"): string {
  const author = readNested(raw, key);
  return readString(author?.username) ?? readString(author?.nickname) ?? "";
}

function mapComment(raw: Record<string, unknown>): ReviewComment {
  const comment: ReviewComment = {
    id: readId(raw.id) ?? "",
    author: mapAuthor(raw),
    body: readString(raw.body) ?? "",
    createdAt: isoOrEmpty(raw.created_at),
    kind: "comment",
  };
  const path = readString(raw.path);
  if (path !== undefined) {
    comment.path = path;
    comment.kind = "review_comment";
  }
  const line = readNumber(raw.end_line) ?? readNumber(raw.line);
  if (line !== undefined) comment.line = line;
  const inReplyTo = readId(raw.reply_to_comment_id);
  if (inReplyTo !== undefined) comment.inReplyTo = inReplyTo;
  return comment;
}

function mapSummary(connectionId: string, repo: string, raw: Record<string, unknown>): PullRequestSummary {
  const number = readNumber(raw.number);
  if (number === undefined) {
    throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "CNB pull request was missing number" });
  }
  const repoRecord = readNested(raw, "repo");
  const webUrl = readString(repoRecord?.web_url);
  const baseUrl = webUrl && webUrl !== "" ? webUrl.replace(/\/+$/, "") : `https://cnb.cool/${repo}`;
  const head = readNested(raw, "head");
  const base = readNested(raw, "base");
  const summary: PullRequestSummary = {
    platform: PLATFORM,
    connectionId,
    repo,
    number,
    title: readString(raw.title) ?? "",
    author: mapAuthor(raw),
    state: readString(raw.state) ?? "",
    updatedAt: readString(raw.updated_at) ?? readString(raw.last_acted_at) ?? "",
    createdAt: isoOrEmpty(raw.created_at),
    url: `${baseUrl}/-/pulls/${number}`,
  };
  const draft = readBoolean(raw.is_wip);
  if (draft !== undefined) summary.draft = draft;
  const headRef = refName(readString(head?.ref));
  if (headRef !== undefined) summary.headRef = headRef;
  const baseRef = refName(readString(base?.ref));
  if (baseRef !== undefined) summary.baseRef = baseRef;
  const commentCount = readNumber(raw.comment_count);
  if (commentCount !== undefined) summary.commentCount = commentCount;
  const author = readNested(raw, "author");
  const login = readString(author?.username);
  if (login !== undefined && login !== "") summary.authorLogin = login;
  return summary;
}

function mapIssueSummary(repo: string, raw: Record<string, unknown>): IssueSummary {
  const number = readId(raw.number);
  if (number === undefined) {
    throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "CNB issue was missing number" });
  }
  const summary: IssueSummary = {
    platform: PLATFORM,
    repo,
    number,
    title: readString(raw.title) ?? "",
    author: mapAuthor(raw),
    state: readString(raw.state) ?? "",
    createdAt: isoOrEmpty(raw.created_at),
    updatedAt: isoOrEmpty(raw.updated_at),
    url: `https://cnb.cool/${repo}/-/issues/${number}`,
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
  const commentCount = readNumber(raw.comment_count);
  if (commentCount !== undefined) summary.commentCount = commentCount;
  return summary;
}

function reviewCommentForm(comment: InlineCommentInput): Record<string, unknown> {
  requireBody(comment.body);
  if (typeof comment.path !== "string" || comment.path.trim() === "") {
    throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "CNB inline comments require a file path" });
  }
  if (comment.line !== undefined) {
    if (!Number.isInteger(comment.line) || comment.line <= 0) {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "CNB inline comment line must be a positive integer" });
    }
    return {
      body: comment.body,
      path: comment.path,
      subject_type: "line",
      start_line: comment.line,
      start_side: "right",
      end_line: comment.line,
      end_side: "right",
    };
  }
  // api.PullReviewCommentCreationForm: subject_type=file needs no line or side fields.
  return { body: comment.body, path: comment.path, subject_type: "file" };
}

export class CnbProvider implements CodeReviewProvider {
  readonly platform = PLATFORM;
  readonly capabilities = PLATFORM_CAPABILITIES.cnb;
  private readonly token: string;
  private readonly connectionId: string;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(config: CnbProviderConfig) {
    if (typeof config.token !== "string" || config.token.trim() === "") {
      throw new CodeReviewError({ platform: PLATFORM, code: "configuration", message: "CNB token is required" });
    }
    this.token = config.token;
    this.connectionId = config.connectionId;
    this.fetchImpl = config.fetchImpl;
  }

  private repoPath(repo: string): string {
    const [owner, name] = parseRepo(repo, PLATFORM);
    return `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  }

  private async request<T>(
    path: string,
    init?: { method?: "GET" | "POST" | "PATCH" | "PUT"; json?: unknown; allowEmpty?: boolean },
  ): Promise<T> {
    return requestJson<T>({
      platform: PLATFORM,
      url: `${API}${path}`,
      method: init?.method ?? "GET",
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.cnb.api+json",
      },
      json: init?.json,
      fetchImpl: this.fetchImpl,
      token: this.token,
      allowEmpty: init?.allowEmpty,
    });
  }

  async listPullRequests(repo: string, options?: ListPullRequestsOptions): Promise<PullRequestSummary[]> {
    const repoPath = this.repoPath(repo);
    const state = options?.state ?? "open";
    if (state !== "open" && state !== "closed" && state !== "all") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Invalid pull request state filter" });
    }
    const page = options?.page ?? 1;
    if (!Number.isInteger(page) || page <= 0) {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Page must be a positive integer" });
    }
    const pageSize = clampPerPage(options?.perPage);
    const path = `${repoPath}/-/pulls${buildQuery({
      state,
      page,
      page_size: pageSize,
      authors: options?.author,
    })}`;
    const data = await this.request<unknown>(path);
    const items = expectArray(data, PLATFORM, "pull request list");
    return items.map((item) => mapSummary(this.connectionId, repo, expectRecord(item, PLATFORM, "pull request")));
  }

  async getPullRequest(repo: string, number: number): Promise<PullRequestDetail> {
    const repoPath = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const data = await this.request<unknown>(`${repoPath}/-/pulls/${number}`);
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
    const merged = readBoolean(raw.is_merged);
    if (merged !== undefined) detail.merged = merged;
    return detail;
  }

  async listIssues(repo: string, options?: ListIssuesOptions): Promise<IssueSummary[]> {
    const repoPath = this.repoPath(repo);
    const state = options?.state ?? "open";
    if (state !== "open" && state !== "closed" && state !== "all") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Invalid issue state filter" });
    }
    const page = options?.page ?? 1;
    if (!Number.isInteger(page) || page <= 0) {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Page must be a positive integer" });
    }
    const pageSize = clampPerPage(options?.perPage);
    // The CNB swagger only accepts open/closed for issues; "all" omits the filter.
    const path = `${repoPath}/-/issues${buildQuery({
      state: state === "all" ? undefined : state,
      page,
      page_size: pageSize,
    })}`;
    const data = await this.request<unknown>(path);
    const items = expectArray(data, PLATFORM, "issue list");
    return items.map((item) => mapIssueSummary(repo, expectRecord(item, PLATFORM, "issue")));
  }

  async getIssue(repo: string, id: string): Promise<IssueDetail> {
    const repoPath = this.repoPath(repo);
    assertIssueId(id, PLATFORM);
    const data = await this.request<unknown>(`${repoPath}/-/issues/${encodeURIComponent(id)}`);
    const raw = expectRecord(data, PLATFORM, "issue");
    const summary = mapIssueSummary(repo, raw);
    return { ...summary, body: readString(raw.body) ?? "" };
  }

  async listIssueComments(repo: string, id: string): Promise<ReviewComment[]> {
    const repoPath = this.repoPath(repo);
    assertIssueId(id, PLATFORM);
    const data = await this.request<unknown>(
      `${repoPath}/-/issues/${encodeURIComponent(id)}/comments${buildQuery({ page: 1, page_size: PER_PAGE })}`,
    );
    const items = expectArray(data, PLATFORM, "issue comments");
    return items.map((item) => mapComment(expectRecord(item, PLATFORM, "issue comment")));
  }

  async postIssueComment(repo: string, id: string, body: string): Promise<ReviewComment> {
    const repoPath = this.repoPath(repo);
    assertIssueId(id, PLATFORM);
    requireBody(body);
    const data = await this.request<unknown>(`${repoPath}/-/issues/${encodeURIComponent(id)}/comments`, {
      method: "POST",
      json: { body },
      allowEmpty: true,
    });
    if (data === undefined) {
      return { id: "", author: "", body, createdAt: new Date().toISOString(), kind: "comment" };
    }
    return mapComment(expectRecord(data, PLATFORM, "created issue comment"));
  }

  /** CNB patches an issue with `api.PatchIssueForm` (`state`: `open` / `closed`). */
  async setIssueState(repo: string, id: string, state: "open" | "closed"): Promise<void> {
    const repoPath = this.repoPath(repo);
    assertIssueId(id, PLATFORM);
    await this.request<unknown>(`${repoPath}/-/issues/${encodeURIComponent(id)}`, {
      method: "PATCH",
      json: { state },
      allowEmpty: true,
    });
  }

  /** CNB merges with `api.MergePullRequest`; `merge_style` picks a merge commit. */
  async mergePullRequest(repo: string, number: number): Promise<void> {
    const repoPath = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const data = await this.request<unknown>(`${repoPath}/-/pulls/${number}/merge`, {
      method: "PUT",
      json: { merge_style: "merge" },
      allowEmpty: true,
    });
    // The merge response reports whether the merge actually happened; `merged: false` with a
    // 200 must not be reported as success.
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const raw = data as Record<string, unknown>;
      if (raw.merged === false) {
        const message = readString(raw.message) ?? "CNB did not merge the pull request";
        throw new CodeReviewError({ platform: PLATFORM, code: "http", message });
      }
    }
  }

  /** CNB patches a pull request with `api.PatchPullRequest` (`state`: `open` / `closed`). */
  async closePullRequest(repo: string, number: number): Promise<void> {
    const repoPath = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    await this.request<unknown>(`${repoPath}/-/pulls/${number}`, {
      method: "PATCH",
      json: { state: "closed" },
      allowEmpty: true,
    });
  }

  /** CNB reports the visitor's access level on the repository detail (`access`). */
  async getRepoAccess(repo: string): Promise<RepoAccess | null> {
    const repoPath = this.repoPath(repo);
    const data = await this.request<unknown>(repoPath);
    const raw = expectRecord(data, PLATFORM, "repository");
    const access = (readString(raw.access) ?? "").toLowerCase();
    if (access === "") return null;
    const admin = access === "owner" || access === "master";
    const push = admin || access === "developer";
    return { push, admin, known: true };
  }

  async listFiles(repo: string, number: number) {
    const repoPath = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const data = await this.request<unknown>(`${repoPath}/-/pulls/${number}/files`);
    const items = expectArray(data, PLATFORM, "pull request files");
    const files: ChangedFile[] = items.map((item) => {
      const raw = expectRecord(item, PLATFORM, "pull request file");
      const filename = readString(raw.filename);
      if (!filename) {
        throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "CNB file entry was missing filename" });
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
    // The CNB files endpoint is documented as unpaginated and returns every changed file.
    return { files, truncated: false, total: files.length, omissions: [] as string[] };
  }

  async listComments(repo: string, number: number): Promise<ReviewComment[]> {
    const repoPath = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const data = await this.request<unknown>(
      `${repoPath}/-/pulls/${number}/comments${buildQuery({ page: 1, page_size: PER_PAGE })}`,
    );
    const items = expectArray(data, PLATFORM, "pull request comments");
    return items.map((item) => mapComment(expectRecord(item, PLATFORM, "pull request comment")));
  }

  async listReviews(repo: string, number: number): Promise<ReviewListResult> {
    const repoPath = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const data = await this.request<unknown>(
      `${repoPath}/-/pulls/${number}/reviews${buildQuery({ page: 1, page_size: PER_PAGE })}`,
    );
    const items = expectArray(data, PLATFORM, "pull request reviews");
    const reviews: ReviewRecord[] = items.map((item) => {
      const raw = expectRecord(item, PLATFORM, "pull request review");
      const review: ReviewRecord = {
        id: readId(raw.id) ?? "",
        author: mapAuthor(raw),
        body: readString(raw.body) ?? "",
        state: readString(raw.state) ?? "",
      };
      const submittedAt = readString(raw.created_at);
      if (submittedAt !== undefined) review.submittedAt = submittedAt;
      return review;
    });
    const truncated = items.length >= PER_PAGE;
    const result: ReviewListResult = { supported: true, reviews };
    if (truncated) {
      result.truncated = true;
      result.omissions = [`CNB review list limited to the first ${PER_PAGE} entries`];
    }
    return result;
  }

  async postComment(repo: string, number: number, body: string): Promise<ReviewComment> {
    const repoPath = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    requireBody(body);
    const data = await this.request<unknown>(`${repoPath}/-/pulls/${number}/comments`, {
      method: "POST",
      json: { body },
      allowEmpty: true,
    });
    if (data === undefined) {
      return { id: "", author: "", body, createdAt: new Date().toISOString(), kind: "comment" };
    }
    return mapComment(expectRecord(data, PLATFORM, "created comment"));
  }

  async submitReview(repo: string, number: number, review: SubmitReviewInput): Promise<SubmitReviewResult> {
    const repoPath = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    if (review.event !== "approve" && review.event !== "request_changes" && review.event !== "comment") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Invalid review event" });
    }
    if (typeof review.body !== "string") {
      throw new CodeReviewError({ platform: PLATFORM, code: "validation", message: "Review body must be a string" });
    }
    const comments = (review.comments ?? []).map((comment) => reviewCommentForm(comment));
    const payload: Record<string, unknown> = { event: review.event, body: review.body };
    if (comments.length > 0) payload.comments = comments;
    const data = await this.request<unknown>(`${repoPath}/-/pulls/${number}/reviews`, {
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
    const repoPath = this.repoPath(repo);
    assertPullNumber(number, PLATFORM);
    const form = reviewCommentForm(comment);
    // No documented standalone endpoint accepts line coordinates on a plain comment; the review
    // creation form is the documented inline-comment path, so post a one-comment review.
    const data = await this.request<unknown>(`${repoPath}/-/pulls/${number}/reviews`, {
      method: "POST",
      json: { event: "comment", body: "", comments: [form] },
      allowEmpty: true,
    });
    const created: ReviewComment = {
      id: data !== undefined ? readId(expectRecord(data, PLATFORM, "created review").id) ?? "" : "",
      author: "",
      body: comment.body,
      createdAt: new Date().toISOString(),
      path: comment.path,
      kind: "review_comment",
    };
    if (comment.line !== undefined) created.line = comment.line;
    return created;
  }

  async listRepositories(): Promise<ProviderRepositoryList> {
    // CNB's `/user/repos` is paginated (page_size up to 100, default 10) and returns `path` as
    // the full owner/repo name; read up to three pages newest-created first.
    const repositories: ProviderRepository[] = [];
    let truncated = false;
    for (let page = 1; page <= 3; page += 1) {
      const data = await this.request<unknown>(`/user/repos${buildQuery({ page, page_size: PER_PAGE })}`);
      const items = expectArray(data, PLATFORM, "repository list");
      for (const item of items) {
        const raw = expectRecord(item, PLATFORM, "repository");
        const fullName = readString(raw.path);
        if (!fullName) continue;
        const repository: ProviderRepository = { repo: fullName };
        const description = readString(raw.description);
        if (description !== undefined) repository.description = description;
        const visibility = readString(raw.visibility_level);
        // CNB spells the enum `Public` / `Private` / `Secret`; compare case-insensitively.
        if (visibility !== undefined) repository.private = visibility.toLowerCase() !== "public";
        const updatedAt = readString(raw.last_updated_at) ?? readString(raw.updated_at);
        if (updatedAt !== undefined) repository.updatedAt = updatedAt;
        const url = readString(raw.web_url);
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
    const username = readString(raw.username);
    if (!username) {
      throw new CodeReviewError({ platform: PLATFORM, code: "invalid_response", message: "CNB user response was missing username" });
    }
    const viewer: ProviderViewer = { username };
    const nickname = readString(raw.nickname);
    if (nickname !== undefined) viewer.displayName = nickname;
    const id = readId(raw.id);
    if (id !== undefined) viewer.id = id;
    return viewer;
  }
}

export function createCnbProvider(config: CnbProviderConfig & { baseOrigin?: string }): CodeReviewProvider {
  if (config.baseOrigin !== undefined) assertApiOrigin(PLATFORM, config.baseOrigin);
  return new CnbProvider(config);
}
