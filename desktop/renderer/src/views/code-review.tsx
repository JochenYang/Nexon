"use client";

/**
 * Remote code review: the pull requests of connected repositories as a page of the main area.
 *
 * Three parts, top to bottom and left to right: connections (the three platforms, their
 * repositories and sign-in), the open pull requests of the selected scope, and one pull
 * request's changes, comments, AI review draft and publish actions. Publishing asks for
 * confirmation because it posts to the platform for everyone watching.
 *
 * Nothing secret reaches this page: the service keeps tokens and every payload here is the
 * non-secret projection it returns.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleDot,
  Copy,
  ExternalLink,
  Folder,
  FolderOpen,
  GitPullRequest,
  LoaderCircle,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/motion/button";
import { ModelPicker, ModelPickerButton } from "@/components/model-picker";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  ComboboxValue,
} from "@/components/motion/combobox";
import { Textarea } from "@/components/motion/textarea";
import { Input as MotionInput } from "@/components/motion/input";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { ResizeHandle } from "@/components/motion/resize-handle";
import { TooltipButton } from "@/components/tooltip-button";
import { useCopy } from "@/lib/hooks/use-copy";
import { useLayoutSize } from "@/lib/layout";
import { useMessages } from "@/lib/i18n";
import { createMarkdownComponents } from "@/lib/markdown";
import { cn, normalizeBase } from "@/lib/utils";
import { parseFilePatch, type PatchLine } from "@/lib/review-patch";
import { filterPullRequests, formatQuotedReply, groupPullRequests, keptWorktreeReasonKey, orderCommentThreads, parseReviewLink, pullKey, type ReviewLink } from "@/lib/code-review";
import {
  api,
  type CodeReviewAiResult,
  type CodeReviewChatOptions,
  type CodeReviewConnectStart,
  type CodeReviewDraft,
  type CodeReviewFile,
  type CodeReviewFix,
  type CodeReviewIssueDetail,
  type CodeReviewIssueResponse,
  type CodeReviewIssueSummary,
  type CodeReviewPlatform,
  type CodeReviewPlatformState,
  type CodeReviewPullDetail,
  type CodeReviewPullResponse,
  type CodeReviewPullSummary,
  type CodeReviewRepository,
  type CodeReviewState,
  type ProviderRow,
  type ProviderTemplate,
} from "../api";
import { useI18n } from "../i18n";
import { Card, Input } from "../settings/shared";
import { useSettingsStrings } from "../settings/use-settings-strings";
import { PrChatThread } from "./code-review-chat";

/** Gitee has no device flow: each user registers an OAuth app in their own account. */
const GITEE_APP_URL = "https://gitee.com/oauth/applications/new";

const PLATFORMS: readonly CodeReviewPlatform[] = ["github", "gitee", "cnb"];
const PLATFORM_LABEL: Record<CodeReviewPlatform, string> = { github: "GitHub", gitee: "Gitee", cnb: "CNB" };

type ReviewEvent = "approve" | "request_changes" | "comment";
type ChatPermissionMode = "plan" | "confirm" | "autonomous" | "full";

const codeReviewMessages = {
  title: "Code review",
  lede: "Review pull requests from connected repositories and hold the conversation around them.",
  connections: "Connections & repositories",
  connect: "Connect",
  disconnect: "Disconnect",
  connectedAs: "Connected as {account}",
  notConnected: "Not connected",
  notConfiguredGitee: "Gitee sign-in needs an OAuth app of your own on Gitee. Create one with the link below, then paste its Client ID and Client Secret.",
  createGiteeApp: "Create a Gitee OAuth app",
  appConfigure: "Configure OAuth app",
  appFormHintGitee: "In your Gitee account’s third-party applications, create an app with this callback URL, then paste its Client ID and Client Secret.",
  appClientId: "Client ID",
  appClientSecret: "Client secret",
  appCallback: "Callback URL",
  appCallbackCopied: "Callback URL copied",
  copyCallback: "Copy callback URL",
  appSave: "Save",
  appClear: "Remove app credentials",
  deviceHint: "Open {url} and enter this code:",
  copyCode: "Copy code",
  copiedText: "Copied",
  signInWaiting: "Waiting for your authorization…",
  signInFailed: "Sign-in failed",
  openSignIn: "Open sign-in page",
  repos: "Repositories",
  addRepoPlaceholder: "Add repository…",
  repoSearch: "Search repositories…",
  noReposFound: "No matching repositories.",
  reposLoading: "Loading repositories…",
  reposLoadFailed: "Could not load repositories: {error}",
  reposTruncated: "Showing the most recently updated repositories. Type owner/repo to add another.",
  removeRepo: "Remove {repo}",
  noRepos: "Pick a repository from your account to list its pull requests.",
  allPlatforms: "All platforms",
  allRepos: "All repositories",
  refresh: "Refresh",
  loading: "Loading…",
  noPulls: "No pull requests.",
  stateFilterLabel: "State",
  stateFilterOpen: "Open",
  stateFilterClosed: "Closed",
  stateFilterAll: "All states",
  noConnections: "Connect a platform to start reviewing pull requests.",
  partialFailures: "{count} repository failed to load",
  truncated: "Showing the first page of results.",
  selectPull: "Select a pull request to see its changes.",
  files: "Files ({count})",
  noFiles: "No changed files.",
  binaryFile: "Binary or oversized file: no diff to show.",
  patchMissing: "The platform did not include a diff for this file.",
  notIncluded: "Not included: {detail}",
  stale: "The pull request changed while loading. Refresh to see its latest state.",
  comments: "Comments ({count})",
  noComments: "No comments yet.",
  reviews: "Reviews",
  noReviews: "No reviews yet.",
  commentsTruncated: "Showing the first page of comments; later comments were not loaded.",
  reviewsTruncated: "Showing the first page of reviews; later reviews were not loaded.",
  openOnPlatform: "Open on {platform}",
  aiTitle: "AI review",
  aiRun: "Run AI review",
  aiRunning: "Reviewing the pull request…",
  aiNoReviewer: "Choose a reviewer model in Settings → Models first.",
  aiSentTo: "Reviewed by {model}",
  aiBeforeSend: "The PR title, body and diffs are sent to your reviewer model ({model}).",
  aiNoFindings: "No actionable findings.",
  aiEmptyReply: "The reviewer model returned an empty reply. Try again.",
  aiUnparseableReply: "The reviewer model's reply could not be parsed as findings. Run the review again.",
  aiRawReply: "Model reply",
  aiStale: "This review is stale because the pull request changed. Run the review again before publishing.",
  aiCopy: "Copy review",
  aiCopied: "Copied",
  aiFailed: "AI review failed",
  publish: "Publish",
  publishReviewHint: "Posts a formal review with a decision and a summary.",
  publishCommentHint: "Posts one plain comment on the pull request.",
  eventLabel: "Review decision",
  eventApprove: "Approve",
  eventRequestChanges: "Request changes",
  eventComment: "Comment",
  reviewBodyLabel: "Review summary",
  publishReview: "Publish review",
  postComment: "Post comment",
  commentPlaceholder: "Write a comment…",
  confirmTitle: "Publish to {platform}?",
  confirmDetail: "This posts to {repo} #{number}. Anyone watching the pull request will see it.",
  issueConfirmTitle: "Publish to {platform}?",
  issueConfirmDetail: "This posts to {repo} #{number}. Anyone watching the issue will see it.",
  confirmPublish: "Publish",
  confirmInlineCount: "Posts {count} inline comment(s) from the findings.",
  cancel: "Cancel",
  publishing: "Publishing…",
  published: "Published",
  publishFailed: "Publishing failed: {error}",
  staleRefused: "The pull request changed since this review. Refresh and run the review again.",
  chatTitle: "Talk about this pull request",
  chatPlaceholder: "Ask about this pull request…",
  chatSend: "Send",
  chatFailed: "Could not start the conversation",
  chatContext: "Reviewing {repo} #{number}",
  chatPrivatePrompt: "Review this privately: Look for bugs and regressions.",
  detailTabOverview: "Overview",
  detailTabChanges: "Changes",
  descriptionTitle: "Description",
  statusTitle: "Status",
  statusOpen: "Open",
  statusDraft: "Draft",
  statusMerged: "Merged",
  statusClosed: "Closed",
  metaAuthor: "Author",
  reviewsSummary: "Review records",
  reviewsCount: "{count} reviews",
  commentsCount: "{count} comments",
  searchPulls: "Search or paste a PR link",
  groupMine: "Created by me",
  groupAwaiting: "Awaiting my review",
  groupOthers: "Other pull requests",
  scopeRelated: "Related to me",
  showAllRepoPulls: "All repo PRs",
  noRelatedPulls: "No pull requests from you or waiting for your review right now.",
  noMatchingPulls: "No matching pull requests.",
  linkNeedsConnection: "Connect {platform} before opening that link.",
  linkNeedsRepo: "Add {repo} to {platform} before opening that link.",
  detailNotReady: "Loading {repo} #{number}…",
  conversationTitle: "Conversation",
  chatOpenFull: "Open full conversation",
  chatLoading: "Loading conversation…",
  chatOpenFailed: "Could not load the conversation: {error}",
  composerModel: "Model",
  composerPermission: "Permissions",
  composerDefaultModel: "Default model",
  composerDefaultPermission: "Default",
  issueChatContext: "Issue {repo} #{number}",
  issueChatPrompt: "Investigate this issue: find the cause and suggest a fix.",
  issueChatPlaceholder: "Ask about this issue…",
  labelsTitle: "Labels",
  quoteReply: "Quote",
  reply: "Reply",
  replyPlaceholder: "Reply to {author}…",
  replySend: "Send reply",
  replyThreadHint: "Posts a reply under this comment.",
  replyQuoteHint: "This platform has no nested replies here; it will be posted as a comment quoting this one.",
  replyConfirm: "Reply to {author}",
  replyPublished: "Reply posted",
  replyStale: "The comment changed since it was shown. Check it and reply again.",
  replyFailed: "Reply failed: {error}",
  noMergePermission: "You do not have permission to merge pull requests in this repository.",
  noClosePermission: "You do not have permission to close pull requests in this repository.",
  permissionUnknown: "Could not confirm your repository permission.",
  issueCommentPlaceholder: "Write a comment on this issue…",
  postIssueComment: "Post comment",
  issueCommentPublished: "Comment posted",
  issueCommentFailed: "Could not post the comment: {error}",
  issueWriteUnconfirmed: "Posting needs confirmation.",
  closeIssue: "Close issue",
  reopenIssue: "Reopen issue",
  issueClosed: "Issue closed",
  issueReopened: "Issue reopened",
  issueStateFailed: "Could not change the issue state: {error}",
  tabPulls: "Pull requests",
  tabIssues: "Issues",
  noIssues: "No open issues.",
  selectIssue: "Select an issue.",
  repoPrivate: "private",
  issueComments: "Comments ({count})",
  noIssueComments: "No comments yet.",
  fixTitle: "Work on this in a separate worktree",
  fixCheckout: "Check out & fix",
  fixCheckingOut: "Checking out…",
  fixOpenSession: "Open fix conversation",
  fixMerge: "Merge into project",
  fixMerging: "Merging…",
  fixMerged: "Merged {branch} into {target}",
  fixMergedKept: "Merged {branch} into {target}; the worktree was kept ({reason}).",
  fixKeptBusy: "a turn is still running",
  fixKeptShared: "the worktree is shared with another session",
  fixKeptFiles: "untracked or ignored files are present",
  fixKeptLock: "uncommitted changes, an unmerged branch or a lock kept it",
  fixKeptOutside: "it is outside the managed worktree folder",
  fixKeptNoGit: "git was not found",
  fixKeptUnknown: "it could not be checked",
  fixMergeFailed: "Merge failed: {error}",
  fixBranch: "Worktree branch {branch}",
  fixFailed: "Could not start the fix: {error}",
  issueFix: "Fix in a worktree",
  issueFixHint: "Creates a separate worktree and opens a conversation there.",
  issueFixSent: "Started a conversation in a worktree",
  issueFixFailed: "Could not start the fix: {error}",
  foldConversation: "Collapse conversation",
  unfoldConversation: "Expand conversation",
  parseFailed: "Could not read this diff.",
  mergePull: "Merge",
  closePull: "Close pull request",
  mergeConfirmTitle: "Merge this pull request?",
  closeConfirmTitle: "Close this pull request?",
  mergeConfirmDetail: "Merges {repo} #{number} on {platform}.",
  mergeHeadGuardNote: "This platform cannot reject a moved head atomically; the head is re-checked just before merging.",
  closeConfirmDetail: "Closes {repo} #{number} on {platform} without merging it.",
  pullMerged: "Pull request merged",
  pullClosed: "Pull request closed",
  pullMergeFailed: "Merge failed: {error}",
  pullCloseFailed: "Close failed: {error}",
  pullUnconfirmed: "This action needs confirmation.",
  sideTitle: "Pull request",
  sideLoading: "Loading pull request…",
  sideFailed: "Could not load the pull request: {error}",
  sideHide: "Hide pull request panel",
  sideShow: "Show pull request panel",
  resizeList: "Resize pull request list",
  resizeFileTree: "Resize file tree",
  resizeStatusPanel: "Resize status panel",
  resizePanel: "Resize pull request panel",
  noDescription: "No description.",
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const remoteMarkdownComponents = createMarkdownComponents();

/**
 * Markdown of remote content (issue and pull request descriptions, comments). Raw HTML stays
 * escaped: react-markdown does not render embedded HTML, so remote text is shown as text.
 */
function RemoteMarkdown({ text, testId, className }: { text: string; testId?: string; className?: string }) {
  return (
    <div
      data-testid={testId}
      className={cn("prose prose-sm max-w-none break-words [overflow-wrap:anywhere] text-body text-foreground", className)}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={remoteMarkdownComponents}>{text}</ReactMarkdown>
    </div>
  );
}

function shortTime(value: string | undefined | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function openExternalUrl(url: string): void {
  // Platform data (for example CNB's `web_url`) becomes the address shown: only http(s) may be
  // handed to the browser or desktop bridge, never a script or file scheme.
  if (!/^https?:\/\//i.test(url)) return;
  const bridge = (window as { nexonDesktop?: { openExternal?: (value: string) => Promise<unknown> } }).nexonDesktop;
  if (bridge?.openExternal) {
    void bridge.openExternal(url).catch(() => undefined);
    return;
  }
  window.open(url, "_blank", "noopener");
}

/** Which review decisions the platform can actually submit. */
function reviewEvents(platform: CodeReviewPlatform): ReviewEvent[] {
  // Gitee has no request-changes API; approving and plain comments stay.
  return platform === "gitee" ? ["comment", "approve"] : ["comment", "approve", "request_changes"];
}

/** A draft for the findings list: each finding as the line it would be posted as. */
function draftToText(draft: CodeReviewDraft): string {
  const lines: string[] = [];
  for (const finding of draft.findings) {
    const where = finding.path ? ` — ${finding.path}${finding.line ? `:${finding.line}` : ""}` : "";
    lines.push(`[${finding.priority}] ${finding.title}${where}`);
    if (finding.body.trim()) lines.push(finding.body.trim());
    lines.push("");
  }
  if (draft.summary.trim()) lines.push(draft.summary.trim());
  return lines.join("\n").trim();
}

interface Selection {
  platform: CodeReviewPlatform;
  repo: string;
  number: number;
  title: string;
}

/** A selected issue; its id is the platform-native string (Gitee issue ids are alphanumeric). */
interface IssueSelection {
  platform: CodeReviewPlatform;
  repo: string;
  number: string;
  title: string;
}

export interface CodeReviewViewProps {
  onClose: () => void;
  /** Opens a conversation (created or continued for a pull request) in the main chat view. */
  onOpenSession: (sessionId: string) => void;
}

export function CodeReviewView({ onClose, onOpenSession }: CodeReviewViewProps) {
  const { t: at } = useI18n();
  const t = useMessages("codeReview", codeReviewMessages);

  const [state, setState] = useState<CodeReviewState | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  // null = follow the default (open while no platform is connected); a click records the choice.
  const [manageOpen, setManageOpen] = useState<boolean | null>(null);
  const [platformError, setPlatformError] = useState<Partial<Record<CodeReviewPlatform, string>>>({});
  // Repositories the connected account can access, per platform (read on first open).
  const [repoOptions, setRepoOptions] = useState<Partial<Record<CodeReviewPlatform, CodeReviewRepository[]>>>({});
  const [repoListBusy, setRepoListBusy] = useState<Partial<Record<CodeReviewPlatform, boolean>>>({});
  const [repoListError, setRepoListError] = useState<Partial<Record<CodeReviewPlatform, string>>>({});
  const [repoListTruncated, setRepoListTruncated] = useState<Partial<Record<CodeReviewPlatform, boolean>>>({});
  const [connecting, setConnecting] = useState<{ platform: CodeReviewPlatform; start: CodeReviewConnectStart } | null>(null);
  // A connect request whose start call is still in flight; the button must already read as busy.
  const [connectStarting, setConnectStarting] = useState<CodeReviewPlatform | null>(null);
  const pollRef = useRef<{ timer: number | null; active: boolean; platform: CodeReviewPlatform | null }>({ timer: null, active: false, platform: null });
  // Monotonic id of the current sign-in attempt; an older start/poll result is ignored.
  const connectRef = useRef(0);
  // The platform of the current attempt, so cancelling while start is in flight still stops it.
  const connectPlatformRef = useRef<CodeReviewPlatform | null>(null);
  // Per-platform repository read ids: a read started before a disconnect must not write back.
  const repoLoadRef = useRef<Partial<Record<CodeReviewPlatform, number>>>({});

  const [platformFilter, setPlatformFilter] = useState<"all" | CodeReviewPlatform>("all");
  const [repoFilter, setRepoFilter] = useState("all");
  // The PR list shows open PRs by default; closed and merged ones are one pick away, so the
  // default list stays focused on what still needs attention.
  const [pullState, setPullState] = useState<"open" | "all" | "closed">("open");
  // By default the list only shows PRs related to the signed-in account (authored by me or
  // awaiting my review); a scope toggle shows other PRs in the added repositories on demand.
  const [showOtherPulls, setShowOtherPulls] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  // The list column's width, dragged at its right edge and kept for the next start.
  const [listWidth, setListWidth] = useLayoutSize("codeReviewListWidth", 24 * 16);
  const listWidthStart = useRef(listWidth);

  const [pulls, setPulls] = useState<CodeReviewPullSummary[]>([]);
  const [pullErrors, setPullErrors] = useState<{ platform: string; repo: string; message: string }[]>([]);
  const [pullsTruncated, setPullsTruncated] = useState(false);
  const [pullsLoading, setPullsLoading] = useState(false);
  const [pullsError, setPullsError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [linkNotice, setLinkNotice] = useState<string | null>(null);

  const [selected, setSelected] = useState<Selection | null>(null);
  const [detail, setDetail] = useState<CodeReviewPullResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<"overview" | "changes">("changes");

  const [aiBusy, setAiBusy] = useState(false);
  const [aiResult, setAiResult] = useState<CodeReviewAiResult | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiRaw, setAiRaw] = useState<string | null>(null);
  // The body the AI last filled in, so a failed retry clears only that text. Using a ref also
  // lets a failure arriving after further typing compare against the latest body.
  const aiFilledBodyRef = useRef<string | null>(null);
  const clearAiFilledBody = (): void => {
    const filled = aiFilledBodyRef.current;
    aiFilledBodyRef.current = null;
    if (filled !== null) setReviewBody((current) => (current === filled ? "" : current));
  };
  const [copied, setCopied] = useState(false);

  const [reviewEvent, setReviewEvent] = useState<ReviewEvent>("comment");
  const [reviewBody, setReviewBody] = useState("");
  const [commentBody, setCommentBody] = useState("");
  const [confirm, setConfirm] = useState<
    | { kind: "comment"; body: string; headSha: string; signInToken: string }
    | { kind: "review"; event: ReviewEvent; body: string; draft: CodeReviewDraft; headSha: string; inlineCount: number; previewBody: string; previewInline: number; signInToken: string }
    | { kind: "merge"; headSha: string | undefined }
    | { kind: "close" }
    | { kind: "reply"; commentId: string; author: string; body: string; quote: string; headSha: string; previewBody?: string; previewInline?: number; signInToken: string }
    | null
  >(null);
  // Monotonic id for preview requests; cancellation/switching/starting a write invalidates it.
  const previewSeqRef = useRef(0);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [replyTarget, setReplyTarget] = useState<{ id: string; author: string; quote: string } | null>(null);
  // One draft per comment, so switching reply targets or reopening the box keeps what was typed.
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const replyText = replyTarget ? (replyDrafts[replyTarget.id] ?? "") : "";
  const setReplyText = (value: string) => {
    if (!replyTarget) return;
    setReplyDrafts((current) => ({ ...current, [replyTarget.id]: value }));
  };
  const [busyKind, setBusyKind] = useState<"comment" | "review" | null>(null);
  const [pullBusy, setPullBusy] = useState<"merge" | "close" | null>(null);
  const [pullNotice, setPullNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const [chatText, setChatText] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatFolded, setChatFolded] = useState(false);
  // Model, reasoning effort and permission chosen in the PR/issue composer. A model is a
  // `providerId::model` pick, or "" to leave the conversation on its own default.
  const [providerRows, setProviderRows] = useState<ProviderRow[]>([]);
  const [chatModel, setChatModel] = useState("");
  // null = not chosen for this conversation; "" = the person chose the model default explicitly.
  const [chatEffort, setChatEffort] = useState<string | null>(null);
  const [chatMode, setChatMode] = useState<"default" | ChatPermissionMode>("default");
  const [issueChatText, setIssueChatText] = useState("");
  const [issueChatBusy, setIssueChatBusy] = useState(false);
  const [issueChatError, setIssueChatError] = useState<string | null>(null);
  const [issueChatFolded, setIssueChatFolded] = useState(false);

  // Pull requests and issues share the repository filter; the list below swaps with the tab.
  const [tab, setTab] = useState<"pulls" | "issues">("pulls");
  const [issues, setIssues] = useState<CodeReviewIssueSummary[]>([]);
  const [issueErrors, setIssueErrors] = useState<{ platform: string; repo: string; message: string }[]>([]);
  const [issuesTruncated, setIssuesTruncated] = useState(false);
  const [issuesLoading, setIssuesLoading] = useState(false);
  const [issuesError, setIssuesError] = useState<string | null>(null);
  const [selectedIssue, setSelectedIssue] = useState<IssueSelection | null>(null);
  const [issueDetail, setIssueDetail] = useState<CodeReviewIssueResponse | null>(null);
  const [issueDetailLoading, setIssueDetailLoading] = useState(false);
  const [issueDetailError, setIssueDetailError] = useState<string | null>(null);
  const [issueBusy, setIssueBusy] = useState(false);
  const [issueNotice, setIssueNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  // Writing back to an issue (a comment or closing/reopening it) asks for confirmation first.
  const [issueCommentBody, setIssueCommentBody] = useState("");
  const [issueWriteBusy, setIssueWriteBusy] = useState(false);
  const [issueWriteNotice, setIssueWriteNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [issueConfirm, setIssueConfirm] = useState<
    | { kind: "comment"; platform: CodeReviewPlatform; repo: string; number: string; body: string }
    | { kind: "state"; state: "open" | "closed"; platform: CodeReviewPlatform; repo: string; number: string }
    | null
  >(null);

  // Worktree fixing: one request at a time per pull request or issue.
  const [fixBusy, setFixBusy] = useState(false);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [issueMergeBusy, setIssueMergeBusy] = useState(false);
  const [fixNotice, setFixNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const stopPolling = useCallback(() => {
    pollRef.current.active = false;
    if (pollRef.current.timer !== null) {
      window.clearTimeout(pollRef.current.timer);
      pollRef.current.timer = null;
    }
  }, []);
  useEffect(() => stopPolling, [stopPolling]);

  const reloadState = useCallback(async (): Promise<CodeReviewState | null> => {
    try {
      const next = await api.codeReviewState();
      setState(next);
      setStateError(null);
      return next;
    } catch (error) {
      setStateError(errorText(error));
      return null;
    }
  }, []);

  useEffect(() => {
    void reloadState();
  }, [reloadState]);

  // The composer's model menu uses the same panel as the main composer: the profiles the person
  // configured, with the provider marks from the template catalogue.
  useEffect(() => {
    let alive = true;
    void Promise.all([
      api.providers(),
      api.providerTemplates().catch(() => ({ templates: [] as ProviderTemplate[] })),
    ]).then(([data, catalogue]) => {
      if (!alive) return;
      const marks = new Map(catalogue.templates.map((row) => [`${normalizeBase(row.apiBase)}\u0000${row.protocol}`, row.logoKey]));
      setProviderRows(data.providers.filter((row) => row.enabled !== false).map((row) => ({
        ...row,
        logoKey: marks.get(`${normalizeBase(row.apiBase)}\u0000${row.protocol}`),
      })));
    }).catch(() => undefined);
    return () => { alive = false; };
  }, []);

  const pickedModel = useMemo(() => {
    if (chatModel === "") return null;
    const split = chatModel.indexOf("::");
    if (split <= 0) return null;
    return { providerId: chatModel.slice(0, split), model: chatModel.slice(split + 2) };
  }, [chatModel]);
  // The levels the picked model was said to have; yes when nothing is said about it.
  const pickedProfile = providerRows.find((row) => row.id === pickedModel?.providerId);
  const pickedModelRow = pickedProfile?.models?.find((model) => model.id === pickedModel?.model);
  const chatEfforts = pickedModelRow?.efforts;
  const chatReasoningOff = pickedModelRow?.reasoningOff !== false;

  const chatOptions = useCallback((): CodeReviewChatOptions | undefined => {
    const options: CodeReviewChatOptions = {};
    if (pickedModel !== null) options.model = pickedModel;
    if (chatMode !== "default") options.mode = chatMode;
    if (chatEffort !== null) options.effort = chatEffort;
    return Object.keys(options).length > 0 ? options : undefined;
  }, [chatEffort, chatMode, pickedModel]);

  const refreshAll = useCallback(() => {
    void reloadState();
    setRefreshTick((n) => n + 1);
  }, [reloadState]);

  // Keep filters inside what exists: a removed repository or a platform switch resets them.
  useEffect(() => {
    if (!state) return;
    setRepoFilter((current) => {
      if (current === "all") return current;
      const split = current.indexOf(":");
      const platform = current.slice(0, split) as CodeReviewPlatform;
      const repo = current.slice(split + 1);
      const row = state.platforms[platform];
      if (!row || !row.connected || !row.repos.includes(repo)) return "all";
      if (platformFilter !== "all" && platformFilter !== platform) return "all";
      return current;
    });
    setPlatformFilter((current) => {
      if (current === "all") return current;
      const row = state.platforms[current];
      if (!row || !row.connected) return "all";
      return current;
    });
  }, [state, platformFilter]);

  const connectedRepos = useMemo(() => {
    if (!state) return 0;
    return PLATFORMS.reduce((total, platform) => {
      const row = state.platforms[platform];
      return total + (row.connected ? row.repos.length : 0);
    }, 0);
  }, [state]);
  /** How many platforms are signed in; listing works on connected platforms even without added repos. */
  const connectedPlatforms = useMemo(() => {
    if (!state) return 0;
    return PLATFORMS.reduce((total, platform) => total + (state.platforms[platform].connected ? 1 : 0), 0);
  }, [state]);
  // The connections panel starts open only when nothing is connected (onboarding); otherwise it is
  // collapsed and the person opens it from the header button.
  const connectionsOpen = manageOpen ?? (connectedPlatforms === 0);

  const filterOptions = useMemo(() => {
    if (!state) return [] as { value: string; platform: CodeReviewPlatform; repo: string }[];
    const options: { value: string; platform: CodeReviewPlatform; repo: string }[] = [];
    for (const platform of PLATFORMS) {
      const row = state.platforms[platform];
      if (!row.connected) continue;
      if (platformFilter !== "all" && platformFilter !== platform) continue;
      for (const repo of row.repos) options.push({ value: `${platform}:${repo}`, platform, repo });
    }
    return options;
  }, [state, platformFilter]);

  // Reloading state builds a new object even when nothing changed; the list only refetches when
  // the connected repositories really differ.
  const reposSignature = useMemo(() => {
    if (!state) return "";
    return PLATFORMS.map((platform) => {
      const row = state.platforms[platform];
      return row && row.connected ? `${platform}:${row.repos.join(",")}` : `${platform}:-`;
    }).join("|");
  }, [state]);

  useEffect(() => {
    if (!state) return;
    // The list loads for every connected platform even with no added repository: authored pull
    // requests still appear (the service searches them per platform). Only an empty connection
    // set skips the request.
    if (connectedPlatforms === 0) {
      setPulls([]);
      setPullErrors([]);
      setPullsTruncated(false);
      setPullsLoading(false);
      setPullsError(null);
      return;
    }
    let cancelled = false;
    setPullsLoading(true);
    setPullsError(null);
    const split = repoFilter.indexOf(":");
    const options = {
      state: pullState,
      ...(platformFilter === "all" ? {} : { platform: platformFilter }),
      ...(repoFilter === "all" ? {} : { platform: repoFilter.slice(0, split) as CodeReviewPlatform, repo: repoFilter.slice(split + 1) }),
    };
    api.codeReviewPulls(options)
      .then((res) => {
        if (cancelled) return;
        setPulls(res.pulls);
        setPullErrors(res.errors ?? []);
        setPullsTruncated(Boolean(res.truncated));
      })
      .catch((error) => {
        if (cancelled) return;
        setPulls([]);
        setPullErrors([]);
        setPullsError(errorText(error));
      })
      .finally(() => {
        if (!cancelled) setPullsLoading(false);
      });
    return () => { cancelled = true; };
    // `state` is represented by reposSignature: the same repositories must not refetch the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reposSignature, connectedPlatforms, platformFilter, repoFilter, pullState, refreshTick]);

  const selectedKey = selected ? pullKey(selected) : "";
  const selectedKeyRef = useRef(selectedKey);
  selectedKeyRef.current = selectedKey;
  // The detail currently shown belongs to this key; anything else is a stale response or not loaded.
  const detailForSelected = detail !== null && detail.pull && selected !== null && pullKey(detail.pull) === selectedKey ? detail : null;

  useEffect(() => {
    if (!selected) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    let cancelled = false;
    // Clear the previous PR at once so its title, diff and chat never show under the new selection.
    setDetail(null);
    setDetailLoading(true);
    setDetailError(null);
    api.codeReviewPull(selected.platform, selected.repo, selected.number)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch((error) => {
        if (cancelled) return;
        setDetail(null);
        setDetailError(errorText(error));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => { cancelled = true; };
  }, [selectedKey, refreshTick]);

  // A sign-out invalidates pending previews and closes confirmations from the old account.
  useEffect(() => {
    if (connectedPlatforms === 0) {
      previewSeqRef.current += 1;
      setPreviewBusy(false);
      setConfirm(null);
      setIssueConfirm(null);
    }
  }, [connectedPlatforms]);

  const openConfirm = (next: NonNullable<typeof confirm>): void => {
    previewSeqRef.current += 1;
    setPreviewBusy(false);
    setConfirm(next);
  };
  const dismissConfirm = (): void => {
    previewSeqRef.current += 1;
    setPreviewBusy(false);
    setConfirm(null);
  };

  // Switching pull requests starts from a clean review and writeback draft.
  useEffect(() => {
    setAiResult(null);
    setAiRaw(null);
    aiFilledBodyRef.current = null;
    setAiError(null);
    setCopied(false);
    setReviewEvent("comment");
    setReviewBody("");
    setCommentBody("");
    setConfirm(null);
    previewSeqRef.current += 1;
    setPreviewBusy(false);
    setNotice(null);
    setChatText("");
    setChatError(null);
    setChatFolded(false);
    setFixNotice(null);
    setPullNotice(null);
    setReplyTarget(null);
    setReplyDrafts({});
    setDetailTab("changes");
  }, [selectedKey]);

  // A pasted link opens a PR outside the loaded page; it must belong to a connected platform and
  // an already added repository (no implicit repository registration or authorization).
  const openPastedLink = useCallback((link: ReviewLink): void => {
    if (!state) return;
    const row = state.platforms[link.platform];
    if (!row || !row.connected) {
      setLinkNotice(t("linkNeedsConnection", { platform: PLATFORM_LABEL[link.platform] }));
      return;
    }
    if (!row.repos.includes(link.repo)) {
      setLinkNotice(t("linkNeedsRepo", { repo: link.repo, platform: PLATFORM_LABEL[link.platform] }));
      return;
    }
    setLinkNotice(null);
    setTab("pulls");
    setSelected({ platform: link.platform, repo: link.repo, number: link.number, title: `${link.repo}#${link.number}` });
  }, [state, t]);

  // Issues load only while the issues tab is showing, from the same platform/repository filters.
  useEffect(() => {
    if (tab !== "issues" || !state) return;
    if (connectedPlatforms === 0) {
      setIssues([]);
      setIssueErrors([]);
      setIssuesTruncated(false);
      setIssuesLoading(false);
      setIssuesError(null);
      return;
    }
    let cancelled = false;
    setIssuesLoading(true);
    setIssuesError(null);
    const split = repoFilter.indexOf(":");
    const options = {
      state: "open",
      ...(platformFilter === "all" ? {} : { platform: platformFilter }),
      ...(repoFilter === "all" ? {} : { platform: repoFilter.slice(0, split) as CodeReviewPlatform, repo: repoFilter.slice(split + 1) }),
    };
    api.codeReviewIssues(options)
      .then((res) => {
        if (cancelled) return;
        setIssues(res.issues);
        setIssueErrors(res.errors ?? []);
        setIssuesTruncated(Boolean(res.truncated));
      })
      .catch((error) => {
        if (cancelled) return;
        setIssues([]);
        setIssueErrors([]);
        setIssuesError(errorText(error));
      })
      .finally(() => {
        if (!cancelled) setIssuesLoading(false);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, reposSignature, connectedPlatforms, platformFilter, repoFilter, refreshTick]);

  const selectedIssueKey = selectedIssue ? `${selectedIssue.platform}:${selectedIssue.repo}#${selectedIssue.number}` : "";
  const selectedIssueKeyRef = useRef(selectedIssueKey);
  selectedIssueKeyRef.current = selectedIssueKey;

  useEffect(() => {
    if (!selectedIssue) {
      setIssueDetail(null);
      setIssueDetailError(null);
      setIssueDetailLoading(false);
      return;
    }
    let cancelled = false;
    // Clear the previous issue at once: its body, comments and actions must never show or apply
    // under the newly selected issue while its own detail is loading.
    setIssueDetail(null);
    setIssueDetailLoading(true);
    setIssueDetailError(null);
    api.codeReviewIssue(selectedIssue.platform, selectedIssue.repo, selectedIssue.number)
      .then((res) => {
        if (!cancelled) setIssueDetail(res);
      })
      .catch((error) => {
        if (cancelled) return;
        setIssueDetail(null);
        setIssueDetailError(errorText(error));
      })
      .finally(() => {
        if (!cancelled) setIssueDetailLoading(false);
      });
    return () => { cancelled = true; };
  }, [selectedIssue, refreshTick]);

  // The issue detail currently shown belongs to this key; anything else is stale or not loaded.
  const issueDetailForSelected = issueDetail !== null && selectedIssue !== null
    && `${issueDetail.issue.platform}:${issueDetail.issue.repo}#${issueDetail.issue.number}` === selectedIssueKey
    ? issueDetail
    : null;

  useEffect(() => {
    setIssueNotice(null);
    setFixNotice(null);
    setIssueChatText("");
    setIssueChatError(null);
    setIssueChatFolded(false);
    setIssueCommentBody("");
    setIssueWriteNotice(null);
    setIssueConfirm(null);
  }, [selectedIssueKey]);

  /** Post a comment on the selected issue after the person confirmed it. */
  const runIssueComment = useCallback(async (target: { platform: CodeReviewPlatform; repo: string; number: string; body: string }) => {
    if (issueWriteBusy) return;
    const targetKey = selectedIssueKey;
    setIssueWriteBusy(true);
    setIssueWriteNotice(null);
    try {
      const res = await api.codeReviewIssueComment(target.platform, target.repo, target.number, target.body, true);
      if (selectedIssueKeyRef.current !== targetKey) { setIssueConfirm(null); return; }
      setIssueConfirm(null);
      if (res.ok) {
        setIssueCommentBody("");
        setIssueWriteNotice({ tone: "ok", text: t("issueCommentPublished") });
        setRefreshTick((n) => n + 1);
      } else if (res.reason === "unconfirmed") {
        setIssueWriteNotice({ tone: "error", text: t("issueWriteUnconfirmed") });
      } else {
        setIssueWriteNotice({ tone: "error", text: t("issueCommentFailed", { error: res.message || res.error || res.reason || "error" }) });
      }
    } catch (error) {
      if (selectedIssueKeyRef.current === targetKey) {
        setIssueConfirm(null);
        setIssueWriteNotice({ tone: "error", text: t("issueCommentFailed", { error: errorText(error) }) });
      }
    } finally {
      setIssueWriteBusy(false);
    }
  }, [issueWriteBusy, selectedIssueKey, t]);

  /** Close or reopen the selected issue after the person confirmed it. */
  const runIssueState = useCallback(async (target: { platform: CodeReviewPlatform; repo: string; number: string }, state: "open" | "closed") => {
    if (issueWriteBusy) return;
    const targetKey = selectedIssueKey;
    setIssueWriteBusy(true);
    setIssueWriteNotice(null);
    try {
      const res = await api.codeReviewIssueState(target.platform, target.repo, target.number, state, true);
      if (selectedIssueKeyRef.current !== targetKey) { setIssueConfirm(null); return; }
      setIssueConfirm(null);
      if (res.ok) {
        setIssueWriteNotice({ tone: "ok", text: state === "closed" ? t("issueClosed") : t("issueReopened") });
        setRefreshTick((n) => n + 1);
      } else if (res.reason === "unconfirmed") {
        setIssueWriteNotice({ tone: "error", text: t("issueWriteUnconfirmed") });
      } else {
        setIssueWriteNotice({ tone: "error", text: t("issueStateFailed", { error: res.message || res.error || res.reason || "error" }) });
      }
    } catch (error) {
      if (selectedIssueKeyRef.current === targetKey) {
        setIssueConfirm(null);
        setIssueWriteNotice({ tone: "error", text: t("issueStateFailed", { error: errorText(error) }) });
      }
    } finally {
      setIssueWriteBusy(false);
    }
  }, [issueWriteBusy, selectedIssueKey, t]);

  /** Merge or close the selected pull request on the platform after confirmation. */
  const runPullAction = useCallback(async (pending: { kind: "merge"; headSha: string | undefined } | { kind: "close" }) => {
    if (!selected || pullBusy) return;
    const kind = pending.kind;
    const targetKey = selectedKey;
    setPullBusy(kind);
    setPullNotice(null);
    try {
      const res = kind === "merge"
        ? await api.codeReviewPullMerge(selected.platform, selected.repo, selected.number, true, pending.headSha)
        : await api.codeReviewPullClose(selected.platform, selected.repo, selected.number, true);
      if (selectedKeyRef.current !== targetKey) { setConfirm(null); return; }
      setConfirm(null);
      if (res.ok) {
        setPullNotice({ tone: "ok", text: kind === "merge" ? t("pullMerged") : t("pullClosed") });
        setRefreshTick((n) => n + 1);
      } else if (res.reason === "unconfirmed") {
        setPullNotice({ tone: "error", text: t("pullUnconfirmed") });
      } else {
        setPullNotice({
          tone: "error",
          text: t(kind === "merge" ? "pullMergeFailed" : "pullCloseFailed", { error: res.message || res.error || res.reason || "error" }),
        });
      }
    } catch (error) {
      if (selectedKeyRef.current === targetKey) {
        setConfirm(null);
        setPullNotice({
          tone: "error",
          text: t(kind === "merge" ? "pullMergeFailed" : "pullCloseFailed", { error: errorText(error) }),
        });
      }
    } finally {
      setPullBusy(null);
    }
  }, [detailForSelected, pullBusy, selected, selectedKey, t]);

  /** Check the selected pull request out into its own worktree and open the fix conversation. */
  const checkoutFix = useCallback(async () => {
    if (!selected || fixBusy) return;
    const targetKey = selectedKey;
    setFixBusy(true);
    setFixNotice(null);
    try {
      const res = await api.codeReviewCheckout(selected.platform, selected.repo, selected.number);
      if (selectedKeyRef.current !== targetKey) return;
      if (res.ok && res.sessionId) {
        setRefreshTick((n) => n + 1);
        if (res.warning) {
          // The worktree exists but its conversation did not receive the PR context: stay on
          // the page so the warning is seen, and let the person open the session themselves.
          setFixNotice({ tone: "error", text: res.warning });
        } else {
          onOpenSession(res.sessionId);
        }
      } else {
        setFixNotice({ tone: "error", text: res.error || t("fixFailed", { error: res.code || "error" }) });
      }
    } catch (error) {
      if (selectedKeyRef.current === targetKey) setFixNotice({ tone: "error", text: t("fixFailed", { error: errorText(error) }) });
    } finally {
      setFixBusy(false);
    }
  }, [fixBusy, onOpenSession, selected, selectedKey, t]);

  /** Merge the fix worktree branch back into the project's current branch. */
  const mergeFix = useCallback(async () => {
    if (!selected || mergeBusy) return;
    const targetKey = selectedKey;
    setMergeBusy(true);
    setFixNotice(null);
    try {
      const res = await api.codeReviewMerge(selected.platform, selected.repo, selected.number);
      if (selectedKeyRef.current !== targetKey) return;
      if (res.ok) {
        setFixNotice({
          tone: "ok",
          text: res.worktree?.kept
            ? t("fixMergedKept", {
              branch: res.branch || "",
              target: res.targetBranch || "",
              reason: t(keptWorktreeReasonKey(res.worktree.reason) as keyof typeof codeReviewMessages),
            })
            : t("fixMerged", { branch: res.branch || "", target: res.targetBranch || "" }),
        });
        setRefreshTick((n) => n + 1);
      } else {
        setFixNotice({ tone: "error", text: t("fixMergeFailed", { error: res.error || res.code || "error" }) });
      }
    } catch (error) {
      if (selectedKeyRef.current === targetKey) setFixNotice({ tone: "error", text: t("fixMergeFailed", { error: errorText(error) }) });
    } finally {
      setMergeBusy(false);
    }
  }, [mergeBusy, selected, selectedKey, t]);

  /** Merge the selected issue's fix worktree branch back into its project. */
  const mergeIssueFix = useCallback(async () => {
    if (!selectedIssue || issueMergeBusy) return;
    const targetKey = selectedIssueKey;
    setIssueMergeBusy(true);
    setIssueNotice(null);
    try {
      const res = await api.codeReviewIssueMerge(selectedIssue.platform, selectedIssue.repo, selectedIssue.number);
      if (selectedIssueKeyRef.current !== targetKey) return;
      if (res.ok) {
        setIssueNotice({
          tone: "ok",
          text: res.worktree?.kept
            ? t("fixMergedKept", {
              branch: res.branch || "",
              target: res.targetBranch || "",
              reason: t(keptWorktreeReasonKey(res.worktree.reason) as keyof typeof codeReviewMessages),
            })
            : t("fixMerged", { branch: res.branch || "", target: res.targetBranch || "" }),
        });
        setRefreshTick((n) => n + 1);
      } else {
        setIssueNotice({ tone: "error", text: t("fixMergeFailed", { error: res.error || res.code || "error" }) });
      }
    } catch (error) {
      if (selectedIssueKeyRef.current === targetKey) setIssueNotice({ tone: "error", text: t("fixMergeFailed", { error: errorText(error) }) });
    } finally {
      setIssueMergeBusy(false);
    }
  }, [issueMergeBusy, selectedIssue, selectedIssueKey, t]);

  /** Start a worktree session from the project's HEAD to fix the selected issue. */
  const startIssueFix = useCallback(async () => {
    if (!selectedIssue || !issueDetailForSelected || issueBusy) return;
    const targetKey = selectedIssueKey;
    setIssueBusy(true);
    setIssueNotice(null);
    try {
      const res = await api.codeReviewIssueCheckout(
        selectedIssue.platform,
        selectedIssue.repo,
        selectedIssue.number,
      );
      if (selectedIssueKeyRef.current !== targetKey) return;
      if (res.ok && res.sessionId) {
        if (res.warning) {
          // The worktree exists but its conversation did not get the issue context: stay on the
          // page so the warning is seen, and let the person open the session themselves.
          setIssueNotice({ tone: "error", text: res.warning });
        } else {
          setIssueNotice({ tone: "ok", text: t("issueFixSent") });
          onOpenSession(res.sessionId);
        }
        setRefreshTick((n) => n + 1);
      } else {
        setIssueNotice({ tone: "error", text: t("issueFixFailed", { error: res.error || res.code || "error" }) });
      }
    } catch (error) {
      if (selectedIssueKeyRef.current === targetKey) setIssueNotice({ tone: "error", text: t("issueFixFailed", { error: errorText(error) }) });
    } finally {
      setIssueBusy(false);
    }
  }, [issueBusy, issueDetailForSelected, onOpenSession, selectedIssue, selectedIssueKey, t]);

  const startConnect = useCallback(async (platform: CodeReviewPlatform) => {
    stopPolling();
    // Each attempt gets its own id: a start that returns after a newer attempt (or after the
    // dialog was cancelled) must not hijack the polling loop. A stale result is dropped here;
    // the service drops its own flow too (a newer start or cancel bumps its generation).
    const attempt = (connectRef.current + 1);
    connectRef.current = attempt;
    connectPlatformRef.current = platform;
    const mine = (): boolean => connectRef.current === attempt;
    setPlatformError((current) => ({ ...current, [platform]: undefined }));
    setConnecting(null);
    setConnectStarting(platform);
    try {
      const start = await api.codeReviewConnectStart(platform);
      if (!mine()) return;
      setConnectStarting(null);
      setConnecting({ platform, start });
      if (start.kind === "browser") openExternalUrl(start.authorizeUrl);
      pollRef.current.active = true;
      pollRef.current.platform = platform;
      let interval = start.kind === "device" ? Math.max(1500, start.intervalMs ?? 5000) : 1500;
      const tick = async (): Promise<void> => {
        if (!pollRef.current.active || !mine()) return;
        try {
          const res = await api.codeReviewConnectPoll(platform);
          if (!pollRef.current.active || !mine()) return;
          if (res.status === "success") {
            stopPolling();
            setConnecting(null);
            await reloadState();
            return;
          }
          if (res.status === "error") {
            stopPolling();
            setConnecting(null);
            setPlatformError((current) => ({ ...current, [platform]: res.error || t("signInFailed") }));
            return;
          }
          // The platform may ask for a slower cadence (slow_down); follow it from the next poll.
          if (res.intervalMs !== undefined) interval = Math.max(1500, res.intervalMs);
          pollRef.current.timer = window.setTimeout(() => { void tick(); }, interval);
        } catch (error) {
          if (mine()) {
            stopPolling();
            setConnecting(null);
            setPlatformError((current) => ({ ...current, [platform]: errorText(error) }));
          }
        }
      };
      pollRef.current.timer = window.setTimeout(() => { void tick(); }, interval);
    } catch (error) {
      if (mine()) {
        setConnectStarting(null);
        setPlatformError((current) => ({ ...current, [platform]: errorText(error) }));
      }
    }
  }, [reloadState, stopPolling, t]);

  const cancelConnect = useCallback(() => {
    // Closing the dialog must also stop the service-side flow (device poll or the Gitee callback
    // listener), not just the page's own timer. Bumping the attempt id makes any in-flight start
    // or poll result from this attempt irrelevant.
    connectRef.current += 1;
    const platform = connectPlatformRef.current ?? pollRef.current.platform ?? connecting?.platform ?? null;
    connectPlatformRef.current = null;
    stopPolling();
    pollRef.current.platform = null;
    setConnecting(null);
    setConnectStarting(null);
    if (platform) void api.codeReviewConnectCancel(platform).catch(() => undefined);
  }, [connecting, stopPolling]);

  // Per-platform repository reads in flight for a disconnect: automatic and manual loads skip.
  const [disconnecting, setDisconnecting] = useState<Partial<Record<CodeReviewPlatform, boolean>>>({});

  const invalidatePreviews = (): void => {
    previewSeqRef.current += 1;
    setPreviewBusy(false);
  };
  const disconnect = useCallback(async (platform: CodeReviewPlatform) => {
    if (disconnecting[platform]) return;
    previewSeqRef.current += 1;
    setPreviewBusy(false);
    if (connecting?.platform === platform || connectStarting === platform) cancelConnect();
    setPlatformError((current) => ({ ...current, [platform]: undefined }));
    setDisconnecting((current) => ({ ...current, [platform]: true }));
    // Invalidate any in-flight repository read and clear everything it could have shown.
    repoLoadRef.current[platform] = (repoLoadRef.current[platform] ?? 0) + 1;
    setRepoOptions((current) => ({ ...current, [platform]: undefined }));
    setRepoListError((current) => ({ ...current, [platform]: undefined }));
    setRepoListTruncated((current) => ({ ...current, [platform]: undefined }));
    setRepoListBusy((current) => ({ ...current, [platform]: false }));
    try {
      await api.codeReviewDisconnect(platform);
      setSelected((current) => (current?.platform === platform ? null : current));
      setSelectedIssue((current) => (current?.platform === platform ? null : current));
      await reloadState();
    } catch (error) {
      setPlatformError((current) => ({ ...current, [platform]: errorText(error) }));
    } finally {
      // Bump once more so a load that started before disconnect cannot write after it returns.
      repoLoadRef.current[platform] = (repoLoadRef.current[platform] ?? 0) + 1;
      setDisconnecting((current) => ({ ...current, [platform]: false }));
    }
  }, [cancelConnect, connectStarting, connecting, disconnecting, reloadState]);

  /** Read the connected account's repositories for one platform; a failure stays beside that card. */
  const loadRepos = useCallback(async (platform: CodeReviewPlatform) => {
    if (disconnecting[platform]) return;
    const seq = (repoLoadRef.current[platform] ?? 0) + 1;
    repoLoadRef.current[platform] = seq;
    const current = (): boolean => repoLoadRef.current[platform] === seq;
    setRepoListBusy((prev) => ({ ...prev, [platform]: true }));
    setRepoListError((prev) => ({ ...prev, [platform]: undefined }));
    try {
      const res = await api.codeReviewRepos(platform);
      if (!current()) return;
      setRepoOptions((prev) => ({ ...prev, [platform]: res.repositories }));
      setRepoListTruncated((prev) => ({ ...prev, [platform]: Boolean(res.truncated) }));
    } catch (error) {
      if (current()) setRepoListError((prev) => ({ ...prev, [platform]: errorText(error) }));
    } finally {
      if (current()) setRepoListBusy((prev) => ({ ...prev, [platform]: false }));
    }
  }, [disconnecting]);

  // Repositories are read as soon as the panel is visible and the platform is connected, so
  // adding one is a pick from the account's own list rather than a typed owner/repo name.
  useEffect(() => {
    if (!state || !connectionsOpen) return;
    for (const platform of PLATFORMS) {
      const row = state.platforms[platform];
      if (!row.connected || disconnecting[platform]) continue;
      // A failed read stays until the person taps refresh: retrying on every render would loop.
      if (repoOptions[platform] !== undefined || repoListBusy[platform] || repoListError[platform] !== undefined) continue;
      void loadRepos(platform);
    }
  }, [state, connectionsOpen, repoOptions, repoListBusy, repoListError, disconnecting, loadRepos]);

  const addRepo = useCallback(async (platform: CodeReviewPlatform, repo: string) => {
    const value = repo.trim();
    if (!value) return;
    setPlatformError((current) => ({ ...current, [platform]: undefined }));
    try {
      await api.codeReviewRepo(platform, value, "add");
      await reloadState();
    } catch (error) {
      setPlatformError((current) => ({ ...current, [platform]: errorText(error) }));
    }
  }, [reloadState]);

  const removeRepo = useCallback(async (platform: CodeReviewPlatform, repo: string) => {
    setPlatformError((current) => ({ ...current, [platform]: undefined }));
    try {
      await api.codeReviewRepo(platform, repo, "remove");
      await reloadState();
    } catch (error) {
      setPlatformError((current) => ({ ...current, [platform]: errorText(error) }));
    }
  }, [reloadState]);

  const runAiReview = useCallback(async () => {
    if (!selected || aiBusy) return;
    const targetKey = selectedKey;
    setAiBusy(true);
    setAiError(null);
    setNotice(null);
    try {
      const res = await api.codeReviewAi(selected.platform, selected.repo, selected.number);
      // A result arriving after the person switched pull requests must not replace the draft on
      // the newly selected one.
      if (selectedKeyRef.current !== targetKey) {
        setAiBusy(false);
        return;
      }
      if (res.ok && res.draft) {
        setAiResult(res);
        setAiRaw(null);
        aiFilledBodyRef.current = res.draft.summary;
        setReviewBody(res.draft.summary);
      } else {
        // Keep the earlier draft (it stays marked stale against a moved snapshot) and only
        // clear body text the AI filled in itself, so a failed retry cannot leave an old
        // AI summary looking like a hand-written body for the current snapshot.
        setAiRaw(res.raw ?? null);
        clearAiFilledBody();
        setAiError(
          res.reason === "no_reviewer" ? t("aiNoReviewer")
            : res.reason === "empty_reply" ? t("aiEmptyReply")
              : res.reason === "unparseable_reply" ? t("aiUnparseableReply")
                : (res.error || t("aiFailed")),
        );
      }
    } catch (error) {
      if (selectedKeyRef.current === targetKey) {
        clearAiFilledBody();
        setAiError(errorText(error));
      }
    } finally {
      setAiBusy(false);
    }
  }, [aiBusy, selected, selectedKey, t]);

  const draftStale = useMemo(() => {
    if (!aiResult?.draft) return false;
    if (aiResult.draft.stale) return true;
    const snap = detail?.snapshot;
    if (!snap) return false;
    return snap.headSha !== aiResult.draft.snapshot.headSha || snap.baseSha !== aiResult.draft.snapshot.baseSha;
  }, [aiResult, detail]);

  const copyDraft = useCallback(async () => {
    if (!aiResult?.draft) return;
    try {
      await navigator.clipboard.writeText(draftToText(aiResult.draft));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setNotice({ tone: "error", text: t("aiFailed") });
    }
  }, [aiResult, t]);

  const runWriteback = useCallback(async (target: Extract<NonNullable<typeof confirm>, { kind: "comment" | "review" | "reply" }>) => {
    if (!selected || busyKind) return;
    const targetKey = selectedKey;
    // Everything sent comes from the frozen confirmation, so an AI reply arriving while the
    // dialog was open cannot change what the person confirmed.
    setBusyKind(target.kind === "review" ? "review" : "comment");
    previewSeqRef.current += 1;
    setPreviewBusy(false);
    setNotice(null);
    try {
      const base = { platform: selected.platform, repo: selected.repo, number: selected.number, confirm: true };
      let res;
      if (target.kind === "reply") {
        res = await api.codeReviewWriteback({
          ...base, kind: "comment", body: target.body, replyTo: target.commentId, replyQuote: target.quote, headSha: target.headSha,
          ...(target.signInToken !== undefined ? { expectedSignInToken: target.signInToken } : {}),
        });
      } else if (target.kind === "comment") {
        res = await api.codeReviewWriteback({
          ...base, kind: "comment", body: target.body, headSha: target.headSha,
          ...(target.signInToken !== undefined ? { expectedSignInToken: target.signInToken } : {}),
        });
      } else {
        res = await api.codeReviewWriteback({
          ...base, kind: "review", event: target.event, body: target.body, draft: target.draft,
          expectedBody: target.previewBody, expectedInlineCount: target.previewInline,
          ...(target.signInToken !== undefined ? { expectedSignInToken: target.signInToken } : {}),
        });
      }
      if (selectedKeyRef.current !== targetKey) { setConfirm(null); return; }
      setConfirm(null);
      if (res.ok) {
        // A partial publish (some actions landed, a later one failed) must not read as a clean
        // success: retrying blindly would repeat what already went out.
        const partial = res.result && typeof res.result === "object" ? res.result.partialFailure : undefined;
        if (target.kind === "reply") {
          setReplyTarget(null);
          setReplyDrafts((current) => {
            const next = { ...current };
            delete next[target.commentId];
            return next;
          });
          setNotice({ tone: "ok", text: t("replyPublished") });
        } else if (partial?.message) {
          setNotice({ tone: "error", text: partial.message });
        } else {
          setNotice({ tone: "ok", text: t("published") });
        }
        if (target.kind === "comment") setCommentBody("");
        setRefreshTick((n) => n + 1);
      } else if (res.reason === "stale" && target.kind === "reply") {
        // The comment changed since it was shown: keep the typed reply, refresh the comment list
        // and close the reply box so the next attempt starts from the updated text.
        setNotice({ tone: "error", text: t("replyStale") });
        setReplyTarget(null);
        setRefreshTick((n) => n + 1);
      } else if (res.reason === "stale") {
        setNotice({ tone: "error", text: t("staleRefused") });
        setRefreshTick((n) => n + 1);
      } else {
        setNotice({
          tone: "error",
          text: t(target.kind === "reply" ? "replyFailed" : "publishFailed", { error: res.message || res.error || res.reason || "error" }),
        });
      }
    } catch (error) {
      if (selectedKeyRef.current === targetKey) {
        setConfirm(null);
        setNotice({
          tone: "error",
          text: t(target.kind === "reply" ? "replyFailed" : "publishFailed", { error: errorText(error) }),
        });
      }
    } finally {
      setBusyKind(null);
    }
  }, [aiResult, busyKind, commentBody, detail, detailForSelected, reviewBody, selected, selectedKey, t]);

  const sendChat = useCallback(async () => {
    if (!selected || chatBusy) return;
    const targetKey = selectedKey;
    const text = chatText.trim();
    if (!text) return;
    setChatBusy(true);
    setChatError(null);
    try {
      const res = await api.codeReviewChat(selected.platform, selected.repo, selected.number, text, chatOptions());
      // Ignore the reply if the person switched to another PR while it was on its way.
      if (selectedKeyRef.current !== targetKey) return;
      if (res.ok && res.sessionId) {
        setChatText("");
        // Stay on the PR page; the bound session shows its conversation here.
        setDetail((current) => (current && pullKey(current.pull) === targetKey ? { ...current, chatSessionId: res.sessionId } : current));
      } else {
        setChatError(t("chatFailed"));
      }
    } catch (error) {
      if (selectedKeyRef.current === targetKey) setChatError(`${t("chatFailed")}: ${errorText(error)}`);
    } finally {
      setChatBusy(false);
    }
  }, [chatBusy, chatOptions, chatText, selected, selectedKey, t]);

  /** Talk about the selected issue in the same bound-conversation way as a pull request. */
  const sendIssueChat = useCallback(async () => {
    if (!selectedIssue || issueChatBusy) return;
    const targetKey = selectedIssueKey;
    const text = issueChatText.trim();
    if (!text) return;
    setIssueChatBusy(true);
    setIssueChatError(null);
    try {
      const res = await api.codeReviewIssueChat(selectedIssue.platform, selectedIssue.repo, selectedIssue.number, text, chatOptions());
      if (selectedIssueKeyRef.current !== targetKey) return;
      if (res.ok && res.sessionId) {
        setIssueChatText("");
        setIssueDetail((current) => (
          current && `${current.issue.platform}:${current.issue.repo}#${current.issue.number}` === targetKey
            ? { ...current, chatSessionId: res.sessionId }
            : current
        ));
      } else {
        setIssueChatError(t("chatFailed"));
      }
    } catch (error) {
      if (selectedIssueKeyRef.current === targetKey) setIssueChatError(`${t("chatFailed")}: ${errorText(error)}`);
    } finally {
      setIssueChatBusy(false);
    }
  }, [chatOptions, issueChatBusy, issueChatText, selectedIssue, selectedIssueKey, t]);

  const events = selected ? reviewEvents(selected.platform) : ["comment", "approve", "request_changes"] as ReviewEvent[];
  const composerPicker = useMemo<ComposerPicker>(() => ({
    providers: providerRows,
    model: chatModel,
    onModel: (value) => {
      setChatModel(value);
      // An effort chosen for another model may not exist on this one; reset so the menu starts clean.
      setChatEffort(null);
    },
    effort: chatEffort ?? "",
    onEffort: setChatEffort,
    ...(chatEfforts !== undefined ? { efforts: chatEfforts } : {}),
    reasoningOff: chatReasoningOff,
    mode: chatMode,
    onMode: setChatMode,
    onConfigure: () => window.dispatchEvent(new CustomEvent("nexon:open-settings", { detail: { page: "models", tab: "providers" } })),
  }), [chatEffort, chatEfforts, chatMode, chatModel, chatReasoningOff, providerRows]);
  const pull = detailForSelected?.pull ?? null;

  return (
    <div
      className="relative flex h-full min-h-0 w-full flex-col gap-4 px-5 py-4 @container/codereview"
      data-testid="code-review-view"
      style={{ "--cr-list-width": `${listWidth}px` } as CSSProperties}
    >
      <header className="flex shrink-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="font-serif text-title">{t("title")}</h2>
          <p className="text-caption text-muted-foreground">{t("lede")}</p>
        </div>
        <Button
          variant={connectionsOpen ? "secondary" : "outline"}
          size="sm"
          data-testid="code-review-connections-toggle"
          onClick={() => setManageOpen(!connectionsOpen)}
          className="shrink-0"
        >
          {t("connections")}
        </Button>
        <TooltipButton label={t("refresh")} variant="ghost" size="icon" data-testid="code-review-refresh" onClick={refreshAll}>
          <RefreshCw className={cn("size-icon-s", pullsLoading && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
        </TooltipButton>
        <TooltipButton label={at("close")} variant="ghost" size="icon" data-testid="code-review-close" onClick={onClose}>
          <X className="size-icon-s" aria-hidden="true" />
        </TooltipButton>
      </header>

      {stateError ? (
        <p role="alert" className="shrink-0 text-caption text-destructive" data-testid="code-review-state-error">{stateError}</p>
      ) : null}

      {!state && !stateError ? (
        <p className="shrink-0 text-caption text-tertiary" data-testid="code-review-state-loading">{t("loading")}</p>
      ) : null}
      {state && connectionsOpen ? (
        <ConnectionsPanel
          state={state}
          connecting={connecting}
          connectStarting={connectStarting}
          platformError={platformError}
          repoOptions={repoOptions}
          repoListBusy={repoListBusy}
          repoListError={repoListError}
          repoListTruncated={repoListTruncated}
          onConnect={(platform) => void startConnect(platform)}
          onCancelConnect={cancelConnect}
          onDisconnect={(platform) => void disconnect(platform)}
          onRefreshRepos={(platform) => void loadRepos(platform)}
          onAddRepo={(platform, repo) => void addRepo(platform, repo)}
          onRemoveRepo={(platform, repo) => void removeRepo(platform, repo)}
          onSaveApp={async (platform, clientId, clientSecret) => {
            await api.codeReviewApp(platform, clientId, clientSecret || undefined);
            await reloadState();
          }}
          onClearApp={async (platform) => {
            await api.codeReviewAppClear(platform);
            await reloadState();
          }}
        />
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col gap-4 @min-[58rem]/codereview:flex-row">
        <aside
          className="relative flex max-h-[40%] min-h-0 w-full shrink-0 flex-col gap-2 overflow-hidden rounded-lg border border-border bg-background @min-[58rem]/codereview:max-h-none @min-[58rem]/codereview:w-[var(--cr-list-width)]"
          data-testid="code-review-list"
        >
          <div className="flex shrink-0 flex-col gap-1.5 border-b border-border px-2.5 py-2">
            <Select
              value={platformFilter}
              onValueChange={(value) => setPlatformFilter(value as "all" | CodeReviewPlatform)}
            >
              <SelectTrigger compact className="w-full whitespace-nowrap" aria-label={t("allPlatforms")} data-testid="code-review-platform-filter">
                <SelectValue className="whitespace-nowrap" />
              </SelectTrigger>
              <SelectContent className="min-w-[10rem]">
                <SelectItem value="all" className="whitespace-nowrap">{t("allPlatforms")}</SelectItem>
                {PLATFORMS.map((platform) => (
                  <SelectItem key={platform} value={platform} className="whitespace-nowrap">{PLATFORM_LABEL[platform]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={repoFilter} onValueChange={setRepoFilter}>
              <SelectTrigger compact className="w-full whitespace-nowrap" aria-label={t("allRepos")} data-testid="code-review-repo-filter">
                <SelectValue className="whitespace-nowrap" />
              </SelectTrigger>
              <SelectContent className="left-0 right-auto w-max min-w-[18rem] max-w-[22rem]">
                <SelectItem value="all" className="whitespace-nowrap">{t("allRepos")}</SelectItem>
                {filterOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value} className="whitespace-nowrap">
                    <span className="min-w-0 truncate">{option.repo}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={pullState} onValueChange={(value) => setPullState(value as "open" | "all" | "closed")}>
              <SelectTrigger compact className="w-full whitespace-nowrap" aria-label={t("stateFilterLabel")} data-testid="code-review-state-filter">
                <SelectValue className="whitespace-nowrap" />
              </SelectTrigger>
              <SelectContent className="min-w-[10rem]">
                <SelectItem value="open" className="whitespace-nowrap">{t("stateFilterOpen")}</SelectItem>
                <SelectItem value="closed" className="whitespace-nowrap">{t("stateFilterClosed")}</SelectItem>
                <SelectItem value="all" className="whitespace-nowrap">{t("stateFilterAll")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex shrink-0 items-center gap-1 border-b border-border px-2.5 py-1.5">
            <MotionInput
              value={search}
              onChange={(next) => {
                setSearch(next);
                setLinkNotice(null);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                const link = parseReviewLink(search);
                if (link) {
                  event.preventDefault();
                  openPastedLink(link);
                }
              }}
              placeholder={t("searchPulls")}
              aria-label={t("searchPulls")}
              data-testid="code-review-search"
              leftIcon={<Search aria-hidden="true" />}
              className="min-w-0 flex-1"
              classNames={{
                field: "h-8 rounded-lg",
                input: "text-caption",
                leftIcon: "left-2 [&_svg]:size-3.5",
              }}
            />
          </div>
          {linkNotice ? (
            <p role="alert" className="shrink-0 border-b border-border px-2.5 py-1.5 text-caption text-destructive" data-testid="code-review-link-notice">
              {linkNotice}
            </p>
          ) : null}
          <div className="flex shrink-0 items-center gap-1 border-b border-border px-2.5" role="tablist" aria-label={t("title")}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "pulls"}
              data-testid="code-review-tab-pulls"
              onClick={() => { invalidatePreviews(); setTab("pulls"); }}
              className={cn(
                "h-8 border-b-2 px-2 text-caption transition-colors",
                tab === "pulls" ? "border-foreground font-medium text-foreground" : "border-transparent text-tertiary hover:text-foreground",
              )}
            >
              {t("tabPulls")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "issues"}
              data-testid="code-review-tab-issues"
              onClick={() => { invalidatePreviews(); setConfirm(null); setTab("issues"); }}
              className={cn(
                "h-8 border-b-2 px-2 text-caption transition-colors",
                tab === "issues" ? "border-foreground font-medium text-foreground" : "border-transparent text-tertiary hover:text-foreground",
              )}
            >
              {t("tabIssues")}
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5 scrollbar-visible" data-testid="code-review-pulls">
            {tab === "issues" ? (
              <>
                {connectedPlatforms === 0 ? (
                  <EmptyNote testId="code-review-no-connections-issues">{t("noConnections")}</EmptyNote>
                ) : issuesLoading && issues.length === 0 ? (
                  <p className="px-2 py-3 text-caption text-tertiary">{t("loading")}</p>
                ) : issuesError ? (
                  <p role="alert" className="px-2 py-3 text-caption text-destructive">{issuesError}</p>
                ) : issues.length === 0 ? (
                  <EmptyNote testId="code-review-issues-empty">{t("noIssues")}</EmptyNote>
                ) : (
                  <ul className="flex flex-col gap-0.5">
                    {issues.map((row) => {
                      const active = selectedIssue?.platform === row.platform && selectedIssue.repo === row.repo && selectedIssue.number === row.number;
                      return (
                        <li key={`${row.platform}:${row.repo}#${row.number}`}>
                          <button
                            type="button"
                            data-testid={`code-review-issue-${row.platform}-${row.number}`}
                            onClick={() => setSelectedIssue({ platform: row.platform, repo: row.repo, number: row.number, title: row.title })}
                            className={cn(
                              "flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-caption outline-none transition-colors focus-visible:bg-muted/70",
                              active ? "bg-sidebar-accent text-foreground" : "hover:bg-hover",
                            )}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <CircleDot className="size-3 shrink-0 text-tertiary" aria-hidden="true" />
                              <span className="min-w-0 flex-1 truncate font-medium text-foreground">{row.title}</span>
                            </span>
                            <span className="flex min-w-0 items-center gap-1.5 text-tertiary">
                              <span className="shrink-0 font-mono">{row.repo}#{row.number}</span>
                              <span className="min-w-0 flex-1 truncate">{row.author}</span>
                              <span className="shrink-0">{shortTime(row.updatedAt)}</span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {issueErrors.length > 0 ? (
                  <p className="px-2 pt-2 text-caption text-destructive" data-testid="code-review-issue-errors">
                    {t("partialFailures", { count: issueErrors.length })}
                    {" "}{issueErrors.map((row) => `${row.repo}: ${row.message}`).join("; ")}
                  </p>
                ) : null}
                {issuesTruncated ? <p className="px-2 pt-2 text-caption text-tertiary">{t("truncated")}</p> : null}
              </>
            ) : (
              <>
                {connectedPlatforms === 0 ? (
                  <EmptyNote testId="code-review-no-connections">{t("noConnections")}</EmptyNote>
                ) : pullsLoading && pulls.length === 0 ? (
                  <p className="px-2 py-3 text-caption text-tertiary">{t("loading")}</p>
                ) : pullsError ? (
                  <p role="alert" className="px-2 py-3 text-caption text-destructive">{pullsError}</p>
                ) : pulls.length === 0 ? (
                  <EmptyNote testId="code-review-pulls-empty">{connectedRepos === 0 ? t("noRepos") : t("noPulls")}</EmptyNote>
                ) : (() => {
                  const related = showOtherPulls
                    ? pulls
                    : pulls.filter((row) => row.isMine === true || row.awaitingMyReview === true);
                  const matching = filterPullRequests(related, search);
                  if (matching.length === 0) {
                    return (
                      <div className="flex flex-col gap-1" data-testid={showOtherPulls ? undefined : "code-review-related-empty"}>
                        <EmptyNote testId={showOtherPulls ? "code-review-pulls-no-match" : "code-review-related-empty"}>
                          {search.trim() ? t("noMatchingPulls") : t("noRelatedPulls")}
                        </EmptyNote>
                        {!showOtherPulls ? (
                          <div className="px-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              data-testid="code-review-scope-others"
                              onClick={() => setShowOtherPulls(true)}
                              className="h-7 px-2 text-caption"
                            >
                              {t("showAllRepoPulls")}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    );
                  }
                  const grouped = groupPullRequests(matching);
                  const sections: Array<{ id: string; label: string; rows: CodeReviewPullSummary[] }> = [
                    { id: "mine", label: t("groupMine"), rows: grouped.mine },
                    { id: "awaiting", label: t("groupAwaiting"), rows: grouped.awaiting },
                    ...(showOtherPulls ? [{ id: "others", label: t("groupOthers"), rows: grouped.others }] : []),
                  ];
                  return (
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center justify-end px-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid="code-review-scope-toggle"
                          onClick={() => setShowOtherPulls((value) => !value)}
                          className="h-6 px-2 text-caption text-tertiary"
                        >
                          {showOtherPulls ? t("scopeRelated") : t("showAllRepoPulls")}
                        </Button>
                      </div>
                      {sections.map((section) => section.rows.length === 0 ? null : (
                        <section key={section.id} data-testid={`code-review-pull-group-${section.id}`}>
                          <h4 className="px-2 pb-1 pt-1 text-caption font-medium text-tertiary">{section.label}</h4>
                          <ul className="flex flex-col gap-0.5">
                            {section.rows.map((row) => {
                              const active = selected?.platform === row.platform && selected.repo === row.repo && selected.number === row.number;
                              return (
                                <li key={pullKey(row)}>
                                  <button
                                    type="button"
                                    data-testid={`code-review-pull-${row.platform}-${row.number}`}
                                    onClick={() => {
                                      setSelected({ platform: row.platform, repo: row.repo, number: row.number, title: row.title });
                                    }}
                                    className={cn(
                                      "flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-caption outline-none transition-colors focus-visible:bg-muted/70",
                                      active ? "bg-sidebar-accent text-foreground" : "hover:bg-hover",
                                    )}
                                  >
                                    <span className="flex min-w-0 items-center gap-1.5">
                                      <GitPullRequest className="size-3 shrink-0 text-tertiary" aria-hidden="true" />
                                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{row.title}</span>
                                    </span>
                                    <span className="flex min-w-0 items-center gap-1.5 text-tertiary">
                                      <span className="shrink-0 font-mono">{row.repo}#{row.number}</span>
                                      <span className="min-w-0 flex-1 truncate">{row.author}</span>
                                      <span className="shrink-0">{shortTime(row.updatedAt)}</span>
                                    </span>
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </section>
                      ))}
                    </div>
                  );
                })()}
                {pullErrors.length > 0 ? (
                  <p className="px-2 pt-2 text-caption text-destructive" data-testid="code-review-pull-errors">
                    {t("partialFailures", { count: pullErrors.length })}
                    {" "}{pullErrors.map((row) => `${row.repo}: ${row.message}`).join("; ")}
                  </p>
                ) : null}
                {pullsTruncated ? <p className="px-2 pt-2 text-caption text-tertiary">{t("truncated")}</p> : null}
              </>
            )}
          </div>
          <ResizeHandle
            side="right"
            className="hidden @min-[58rem]/codereview:block"
            label={t("resizeList")}
            onDragStart={() => { listWidthStart.current = listWidth; }}
            onDrag={(delta) => setListWidth(Math.round(Math.min(560, Math.max(256, listWidthStart.current + delta))))}
            onStep={(delta) => setListWidth((current) => Math.round(Math.min(560, Math.max(256, current + delta))))}
            onDoubleClick={() => setListWidth(24 * 16)}
          />
        </aside>

        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-background" data-testid="code-review-detail">
          {tab === "issues" ? (
            !selectedIssue ? (
              <EmptyNote testId="code-review-issue-select-empty">{t("selectIssue")}</EmptyNote>
            ) : issueDetailLoading && !issueDetailForSelected ? (
              <p className="px-4 py-4 text-caption text-tertiary" data-testid="code-review-issue-loading">{t("loading")}</p>
            ) : issueDetailError ? (
              <p role="alert" className="px-4 py-4 text-caption text-destructive" data-testid="code-review-issue-error">{issueDetailError}</p>
            ) : issueDetailForSelected ? (
              <IssueDetail
                issue={issueDetailForSelected.issue}
                comments={issueDetailForSelected.comments}
                errors={issueDetailForSelected.errors}
                fix={issueDetailForSelected.fix ?? null}
                busy={issueBusy}
                mergeBusy={issueMergeBusy}
                onMergeFix={() => void mergeIssueFix()}
                notice={issueNotice}
                chatText={issueChatText}
                chatBusy={issueChatBusy}
                chatError={issueChatError}
                activeChatSession={issueDetailForSelected.chatSessionId ?? null}
                picker={composerPicker}
                chatFolded={issueChatFolded}
                onToggleChatFolded={() => setIssueChatFolded((value) => !value)}
                commentBody={issueCommentBody}
                writeBusy={issueWriteBusy}
                writeNotice={issueWriteNotice}
                onCommentBody={setIssueCommentBody}
                onAskComment={() => {
                  const body = issueCommentBody.trim();
                  if (!body || !selectedIssue) return;
                  invalidatePreviews();
                  setConfirm(null);
                  setIssueWriteNotice(null);
                  setIssueConfirm({ kind: "comment", platform: selectedIssue.platform, repo: selectedIssue.repo, number: selectedIssue.number, body });
                }}
                onAskState={(state) => {
                  if (!selectedIssue) return;
                  invalidatePreviews();
                  setConfirm(null);
                  setIssueWriteNotice(null);
                  setIssueConfirm({ kind: "state", state, platform: selectedIssue.platform, repo: selectedIssue.repo, number: selectedIssue.number });
                }}
                onQuote={(text) => setIssueChatText((current) => `${current}${text}`)}
                onFix={() => void startIssueFix()}
                onChatText={setIssueChatText}
                onSendChat={() => void sendIssueChat()}
                onOpenSession={(id) => onOpenSession(id)}
              />
            ) : null
          ) : !selected ? (
            <EmptyNote testId="code-review-select-empty">{t("selectPull")}</EmptyNote>
          ) : detailLoading && !detailForSelected ? (
            <p className="px-4 py-4 text-caption text-tertiary" data-testid="code-review-detail-loading">
              {t("detailNotReady", { repo: selected.repo, number: selected.number })}
            </p>
          ) : detailError ? (
            <p role="alert" className="px-4 py-4 text-caption text-destructive" data-testid="code-review-detail-error">{detailError}</p>
          ) : pull && detailForSelected ? (
            <PullDetail
              pull={pull}
              detail={detailForSelected}
              selected={selected}
              detailTab={detailTab}
              aiBusy={aiBusy}
              aiResult={aiResult}
              aiError={aiError}
              aiRaw={aiRaw}
              reviewerModel={state?.review.model ?? ""}
              draftStale={draftStale}
              copied={copied}
              reviewEvent={reviewEvent}
              reviewBody={reviewBody}
              commentBody={commentBody}
              busyKind={busyKind}
              previewBusy={previewBusy}
              showDraftSummaryPlaceholder={aiFilledBodyRef.current !== null && reviewBody === aiFilledBodyRef.current}
              notice={notice}
              events={events}
              chatText={chatText}
              chatBusy={chatBusy}
              chatError={chatError}
              activeChatSession={detailForSelected.chatSessionId ?? null}
              picker={composerPicker}
              fix={detailForSelected.fix ?? null}
              fixBusy={fixBusy}
              mergeBusy={mergeBusy}
              fixNotice={fixNotice}
              chatFolded={chatFolded}
              onToggleChatFolded={() => setChatFolded((value) => !value)}
              pullBusy={pullBusy}
              pullNotice={pullNotice}
              onAskMerge={() => { setPullNotice(null); dismissConfirm(); setConfirm({ kind: "merge", headSha: detailForSelected.pull.headSha }); }}
              onAskClose={() => { setPullNotice(null); dismissConfirm(); setConfirm({ kind: "close" }); }}
              onDetailTab={setDetailTab}
              onCheckoutFix={() => void checkoutFix()}
              onMergeFix={() => void mergeFix()}
              onOpenPlatform={(url) => openExternalUrl(url)}
              onRunAi={() => void runAiReview()}
              onCopyDraft={() => void copyDraft()}
              onEvent={(event) => setReviewEvent(event)}
              onReviewBody={setReviewBody}
              onCommentBody={setCommentBody}
              onAskPublishReview={() => {
                if (aiBusy || busyKind || previewBusy) return;
                const snapshot = detailForSelected.snapshot;
                if (!snapshot || !snapshot.headSha || !snapshot.baseSha) { setNotice({ tone: "error", text: t("staleRefused") }); return; }
                // Track whether the user emptied the AI-filled body (tracked by a sentinel ref) so
                // a failed-retry clear never falls back to the old AI summary.
                const body = reviewBody.trim();
                if (body === "" && !aiResult?.draft?.findings?.length) {
          setNotice({ tone: "error", text: t("publishFailed", { error: t("reviewBodyLabel") }) });
          return;
        }
        // Freeze the exact payload now: an AI reply or an edit arriving while the dialog
        // is open must not change what the person confirmed. The service computes the
        // final body and inline count (unplaced findings are appended to the body), so
        // the preview comes from the same computation the send uses.
        const draft: CodeReviewDraft = aiResult?.draft ? structuredClone(aiResult.draft) : {
          snapshot, findings: [], summary: body, stale: false, createdAt: Date.now(),
        };
        const base = { platform: selected.platform, repo: selected.repo, number: selected.number, confirm: false };
        const seq = previewSeqRef.current + 1;
        previewSeqRef.current = seq;
        setPreviewBusy(true);
        setNotice(null);
        void (async () => {
          try {
            const preview = await api.codeReviewWriteback({ ...base, kind: "review", event: reviewEvent, body, draft, preview: true });
            if (previewSeqRef.current !== seq || selectedKeyRef.current !== selectedKey) return;
            if (!preview.ok || !preview.preview || !preview.preview.signInToken) {
              setPreviewBusy(false);
              setNotice({ tone: "error", text: t("publishFailed", { error: preview.message || preview.error || preview.reason || "error" }) });
              return;
            }
            openConfirm({
              kind: "review",
              event: reviewEvent,
              body,
              draft,
              headSha: snapshot.headSha,
              inlineCount: preview.preview.inlineCount,
              previewBody: preview.preview.body,
              previewInline: preview.preview.inlineCount,
              signInToken: preview.preview.signInToken,
            });
          } catch (error) {
            if (previewSeqRef.current === seq) setPreviewBusy(false);
            if (previewSeqRef.current === seq && selectedKeyRef.current === selectedKey) setNotice({ tone: "error", text: t("publishFailed", { error: errorText(error) }) });
          }
        })();
      }}
      onAskPostComment={() => {
        const headSha = detailForSelected.snapshot?.headSha;
        if (!commentBody.trim() || !headSha || previewBusy || busyKind) return;
        const body = commentBody.trim();
        const base = { platform: selected.platform, repo: selected.repo, number: selected.number, confirm: false };
        const seq = previewSeqRef.current + 1;
        previewSeqRef.current = seq;
        setPreviewBusy(true);
        setNotice(null);
        void (async () => {
          try {
            const preview = await api.codeReviewWriteback({ ...base, kind: "comment", body, headSha, preview: true });
            if (previewSeqRef.current !== seq || selectedKeyRef.current !== selectedKey) return;
            if (!preview.ok || !preview.preview || !preview.preview.signInToken) {
              setPreviewBusy(false);
              setNotice({ tone: "error", text: t("publishFailed", { error: preview.message || preview.error || preview.reason || "error" }) });
              return;
            }
            openConfirm({ kind: "comment", body, headSha, signInToken: preview.preview.signInToken });
          } catch (error) {
            if (previewSeqRef.current === seq) setPreviewBusy(false);
            if (previewSeqRef.current === seq && selectedKeyRef.current === selectedKey) setNotice({ tone: "error", text: t("publishFailed", { error: errorText(error) }) });
          }
        })();
      }}
              onChatText={setChatText}
              onQuote={(text) => setChatText((current) => `${current}${text}`)}
              replyTargetId={replyTarget?.id ?? null}
              replyText={replyText}
              onReplyOpen={(comment) => {
                if (comment.id === "") return;
                invalidatePreviews();
                setConfirm(null);
                setReplyTarget({ id: comment.id, author: comment.author, quote: comment.quote });
                setNotice(null);
              }}
              onReplyText={setReplyText}
              onReplyCancel={() => { invalidatePreviews(); setConfirm(null); setReplyTarget(null); }}
              onAskReply={(commentId, body) => {
                const headSha = detailForSelected.snapshot?.headSha;
                if (!body.trim() || !replyTarget || !headSha || busyKind || previewBusy) return;
                const target = { commentId, author: replyTarget.author, body: body.trim(), quote: replyTarget.quote, headSha };
                const base = { platform: selected.platform, repo: selected.repo, number: selected.number, confirm: false };
                const seq = previewSeqRef.current + 1;
                previewSeqRef.current = seq;
                setPreviewBusy(true);
                setNotice(null);
                // Preview the reply through the service: a quoted fallback appends the quote
                // before the text, so the confirmation must show the exact body that will post.
                void (async () => {
                  try {
                    const preview = await api.codeReviewWriteback({
                      ...base, kind: "comment", body: target.body, replyTo: target.commentId, replyQuote: target.quote, headSha: target.headSha, preview: true,
                    });
                    if (previewSeqRef.current !== seq || selectedKeyRef.current !== selectedKey) return;
                    if (!preview.ok || !preview.preview || !preview.preview.signInToken) {
                      setPreviewBusy(false);
                      setNotice({ tone: "error", text: t("publishFailed", { error: preview.message || preview.error || preview.reason || "error" }) });
                      return;
                    }
                    openConfirm({
                      ...target,
                      kind: "reply",
                      previewBody: preview.preview.replyBody ?? preview.preview.body,
                      previewInline: preview.preview.inlineCount,
                      signInToken: preview.preview.signInToken,
                    });
                  } catch (error) {
                    if (previewSeqRef.current === seq) setPreviewBusy(false);
                    if (previewSeqRef.current === seq && selectedKeyRef.current === selectedKey) setNotice({ tone: "error", text: t("publishFailed", { error: errorText(error) }) });
                  }
                })();
              }}
              onSendChat={() => void sendChat()}
              onOpenSession={(sessionId) => onOpenSession(sessionId)}
              onOpenFixSession={(sessionId) => onOpenSession(sessionId)}
            />
          ) : null}
        </section>
      </div>

      {confirm && selected && (confirm.kind === "comment" || confirm.kind === "review" || confirm.kind === "reply") ? (
        <ConfirmPublish
          platform={PLATFORM_LABEL[selected.platform]}
          repo={selected.repo}
          number={selected.number}
          target={confirm}
          busy={busyKind !== null || previewBusy}
          onCancel={() => { if (!busyKind) dismissConfirm(); }}
          onConfirm={() => void runWriteback(confirm)}
        />
      ) : null}

      {confirm && selected && (confirm.kind === "merge" || confirm.kind === "close") ? (
        <CenterMorphModal
          open
          onOpenChange={(next) => { if (!next && pullBusy === null) setConfirm(null); }}
        >
          <CenterMorphModalContent
            ariaLabel={confirm.kind === "merge" ? t("mergeConfirmTitle") : t("closeConfirmTitle")}
            dismissible={pullBusy === null}
            showCloseButton={pullBusy === null}
            closeButtonLabel={t("cancel")}
            className="w-full max-w-md border border-border bg-card p-5 shadow-elevation-high"
          >
            <div data-testid="code-review-pull-confirm">
              <h3 className="text-body font-semibold text-foreground">
                {confirm.kind === "merge" ? t("mergeConfirmTitle") : t("closeConfirmTitle")}
              </h3>
              <p className="mt-1 text-caption text-muted-foreground">
                {confirm.kind === "merge"
                  ? t("mergeConfirmDetail", { repo: selected.repo, number: selected.number, platform: PLATFORM_LABEL[selected.platform] })
                  : t("closeConfirmDetail", { repo: selected.repo, number: selected.number, platform: PLATFORM_LABEL[selected.platform] })}
              </p>
              {confirm.kind === "merge" && state?.platforms[selected.platform]?.capabilities.mergeHeadGuard === false ? (
                <p className="mt-1 text-caption text-tertiary" data-testid="code-review-merge-head-note">{t("mergeHeadGuardNote")}</p>
              ) : null}
              <div className="mt-3 flex items-center justify-end gap-2">
                <Button variant="ghost" size="sm" data-testid="code-review-pull-confirm-cancel" disabled={pullBusy !== null} onClick={() => setConfirm(null)}>
                  {t("cancel")}
                </Button>
                <Button
                  size="sm"
                  data-testid="code-review-pull-confirm-ok"
                  disabled={pullBusy !== null}
                  onClick={() => void runPullAction(confirm.kind === "merge" ? { kind: "merge", headSha: confirm.headSha } : { kind: "close" })}
                >
                  {pullBusy ? t("publishing") : confirm.kind === "merge" ? t("mergePull") : t("closePull")}
                </Button>
              </div>
            </div>
          </CenterMorphModalContent>
        </CenterMorphModal>
      ) : null}

      {issueConfirm ? (
        <CenterMorphModal
          open
          onOpenChange={(next) => { if (!next && !issueWriteBusy) setIssueConfirm(null); }}
        >
          <CenterMorphModalContent
            ariaLabel={t("issueConfirmTitle", { platform: PLATFORM_LABEL[issueConfirm.platform] })}
            dismissible={!issueWriteBusy}
            showCloseButton={!issueWriteBusy}
            closeButtonLabel={t("cancel")}
            className="w-full max-w-md border border-border bg-card p-5 shadow-elevation-high"
          >
            <div data-testid="code-review-issue-confirm">
              <h3 className="text-body font-semibold text-foreground">
                {t("issueConfirmTitle", { platform: PLATFORM_LABEL[issueConfirm.platform] })}
              </h3>
              <p className="mt-1 text-caption text-muted-foreground">
                {t("issueConfirmDetail", { repo: issueConfirm.repo, number: issueConfirm.number })}
              </p>
              <p className="mt-1 text-caption text-tertiary">
                {issueConfirm.kind === "comment" ? t("postIssueComment") : issueConfirm.state === "closed" ? t("closeIssue") : t("reopenIssue")}
              </p>
              {issueConfirm.kind === "comment" && issueConfirm.body !== "" ? (
                <p
                  className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 px-3 py-2 text-caption text-foreground scrollbar-visible"
                  data-testid="code-review-issue-confirm-body"
                >
                  {issueConfirm.body}
                </p>
              ) : null}
              <div className="mt-3 flex items-center justify-end gap-2">
                <Button variant="ghost" size="sm" data-testid="code-review-issue-confirm-cancel" disabled={issueWriteBusy} onClick={() => setIssueConfirm(null)}>
                  {t("cancel")}
                </Button>
                <Button
                  size="sm"
                  data-testid="code-review-issue-confirm-publish"
                  disabled={issueWriteBusy}
                  onClick={() => {
                    if (issueConfirm.kind === "comment") void runIssueComment(issueConfirm);
                    else void runIssueState(issueConfirm, issueConfirm.state);
                  }}
                >
                  {issueWriteBusy ? t("publishing") : t("confirmPublish")}
                </Button>
              </div>
            </div>
          </CenterMorphModalContent>
        </CenterMorphModal>
      ) : null}
    </div>
  );
}

/** One issue's details, comments and the "fix in a worktree" entry. */
function IssueDetail({
  issue,
  comments,
  errors,
  fix,
  busy,
  mergeBusy,
  onMergeFix,
  notice,
  chatText,
  chatBusy,
  chatError,
  activeChatSession,
  picker,
  chatFolded,
  onToggleChatFolded,
  commentBody,
  writeBusy,
  writeNotice,
  onCommentBody,
  onAskComment,
  onAskState,
  onQuote,
  onFix,
  onChatText,
  onSendChat,
  onOpenSession,
}: {
  issue: CodeReviewIssueDetail;
  comments: CodeReviewIssueResponse["comments"];
  errors: string[];
  fix: CodeReviewFix | null;
  busy: boolean;
  mergeBusy: boolean;
  onMergeFix: () => void;
  notice: { tone: "ok" | "error"; text: string } | null;
  chatText: string;
  chatBusy: boolean;
  chatError: string | null;
  activeChatSession: string | null;
  picker: ComposerPicker;
  chatFolded: boolean;
  onToggleChatFolded: () => void;
  commentBody: string;
  writeBusy: boolean;
  writeNotice: { tone: "ok" | "error"; text: string } | null;
  onCommentBody: (value: string) => void;
  onAskComment: () => void;
  onAskState: (state: "open" | "closed") => void;
  onQuote: (text: string) => void;
  onFix: () => void;
  onChatText: (value: string) => void;
  onSendChat: () => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const t = useMessages("codeReview", codeReviewMessages);
  const lowered = issue.state.toLowerCase();
  const statusLabel = lowered === "open" ? t("statusOpen") : lowered === "closed" ? t("statusClosed") : issue.state;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col @container/issue" data-testid="code-review-issue-detail">
      <header className="flex min-w-0 shrink-0 flex-wrap items-start gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="min-w-0 text-body font-semibold text-foreground" data-testid="code-review-issue-title">{issue.title}</h3>
            <span className="shrink-0 font-mono text-caption text-tertiary">{issue.repo}#{issue.number}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-caption text-tertiary">
            <span>{issue.author}</span>
            <span>{shortTime(issue.updatedAt)}</span>
          </div>
        </div>
        {issue.url ? (
          <Button
            variant="ghost"
            size="sm"
            data-testid="code-review-issue-open-platform"
            onClick={() => openExternalUrl(issue.url)}
            className="h-6 shrink-0 gap-1 px-1.5 text-caption"
          >
            <ExternalLink className="size-3" aria-hidden="true" />
            {t("openOnPlatform", { platform: PLATFORM_LABEL[issue.platform] })}
          </Button>
        ) : null}
      </header>

      <div className="flex min-h-0 flex-1 flex-col @min-[50rem]/issue:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3 scrollbar-visible" data-testid="code-review-issue-scroll">
            {issue.body?.trim() ? (
              <section className="flex min-w-0 flex-col gap-2" data-testid="code-review-issue-body-section">
                <h4 className="text-caption font-semibold text-foreground">{t("descriptionTitle")}</h4>
                <RemoteMarkdown text={issue.body.trim()} testId="code-review-issue-body" />
              </section>
            ) : null}

            {errors.length > 0 ? (
              <ul className="flex flex-col gap-0.5 text-caption text-destructive">
                {errors.map((line, index) => <li key={index}>{line}</li>)}
              </ul>
            ) : null}

            <section className="flex min-w-0 flex-col gap-2" data-testid="code-review-issue-comments">
              <h4 className="text-caption font-semibold text-foreground">{t("issueComments", { count: comments.length })}</h4>
              {comments.length === 0 ? (
                <p className="text-caption text-tertiary">{t("noIssueComments")}</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {comments.map((comment) => (
                    <li key={comment.id} className="flex min-w-0 flex-col gap-0.5 rounded-md border border-border px-2.5 py-2" data-testid={`code-review-issue-comment-${comment.id}`}>
                      <div className="flex flex-wrap items-center gap-1.5 text-caption text-tertiary">
                        <span className="font-medium text-foreground">{comment.author}</span>
                        <span className="ml-auto">{shortTime(comment.createdAt)}</span>
                      </div>
                      <RemoteMarkdown text={comment.body} className="text-caption" />
                      <div className="mt-0.5 flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid={`code-review-issue-comment-quote-${comment.id}`}
                          onClick={() => onQuote(formatQuotedReply(comment.author, comment.body))}
                          className="h-6 gap-1 px-1.5 text-caption"
                        >
                          {t("quoteReply")}
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              <div className="mt-1 flex min-w-0 flex-col gap-1.5" data-testid="code-review-issue-write">
                <Textarea
                  value={commentBody}
                  rows={2}
                  data-testid="code-review-issue-comment-body"
                  onChange={onCommentBody}
                  placeholder={t("issueCommentPlaceholder")}
                  aria-label={t("issueCommentPlaceholder")}
                />
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="code-review-issue-comment-post"
                    disabled={!commentBody.trim() || writeBusy}
                    onClick={onAskComment}
                    className="h-8 self-start"
                  >
                    {writeBusy ? t("publishing") : t("postIssueComment")}
                  </Button>
                  {writeNotice ? (
                    <p
                      role={writeNotice.tone === "error" ? "alert" : "status"}
                      data-testid="code-review-issue-write-notice"
                      className={cn("text-caption", writeNotice.tone === "error" ? "text-destructive" : "text-pen-green")}
                    >
                      {writeNotice.text}
                    </p>
                  ) : null}
                </div>
              </div>
            </section>
          </div>

          <ReviewComposer
            testId="code-review-issue-chat"
            contextLabel={t("issueChatContext", { repo: issue.repo, number: issue.number })}
            promptSuggestion={t("issueChatPrompt")}
            placeholder={t("issueChatPlaceholder")}
            text={chatText}
            busy={chatBusy}
            error={chatError}
            activeChatSession={activeChatSession}
            picker={picker}
            folded={chatFolded}
            onToggleFolded={onToggleChatFolded}
            onText={onChatText}
            onSend={onSendChat}
            onOpenSession={onOpenSession}
          />
        </div>

        <aside className="flex w-full shrink-0 flex-col gap-2.5 border-t border-border px-4 py-3 text-caption @min-[50rem]/issue:w-56 @min-[50rem]/issue:border-l @min-[50rem]/issue:border-t-0" data-testid="code-review-issue-status-panel">
          <section className="flex flex-col gap-1" data-testid="code-review-issue-status">
            <h4 className="font-semibold text-foreground">{t("statusTitle")}</h4>
            <p className="flex items-center gap-1.5 text-muted-foreground" data-testid="code-review-issue-status-value">
              <span className={cn("inline-block size-2 rounded-full", lowered === "open" ? "bg-pen-green" : "bg-muted-foreground")} aria-hidden="true" />
              {statusLabel}
            </p>
            <Button
              variant="ghost"
              size="sm"
              data-testid="code-review-issue-toggle-state"
              disabled={writeBusy}
              onClick={() => onAskState(lowered === "closed" ? "open" : "closed")}
              className="mt-0.5 h-7 w-fit px-2 text-caption"
            >
              {lowered === "closed" ? t("reopenIssue") : t("closeIssue")}
            </Button>
            <div className="mt-1 flex min-w-0 flex-col gap-1.5" data-testid="code-review-issue-fix">
              {fix ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="code-review-issue-fix-open"
                    onClick={() => onOpenSession(fix.sessionId)}
                    className="h-7 w-fit px-2 text-caption"
                  >
                    {t("fixOpenSession")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="code-review-issue-fix-merge"
                    disabled={mergeBusy}
                    onClick={onMergeFix}
                    className="h-7 w-fit px-2 text-caption"
                  >
                    {mergeBusy ? t("fixMerging") : t("fixMerge")}
                  </Button>
                </div>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="code-review-issue-fix-start"
                  disabled={busy}
                  onClick={onFix}
                  className="h-7 w-fit px-2 text-caption"
                >
                  {busy ? t("fixCheckingOut") : t("issueFix")}
                </Button>
              )}
              {fix ? (
                <span className="min-w-0 truncate font-mono text-caption text-tertiary">{t("fixBranch", { branch: fix.branch })}</span>
              ) : (
                <p className="text-caption text-tertiary">{t("issueFixHint")}</p>
              )}
              {notice ? (
                <p
                  role={notice.tone === "error" ? "alert" : "status"}
                  data-testid="code-review-issue-fix-notice"
                  className={cn("text-caption", notice.tone === "error" ? "text-destructive" : "text-pen-green")}
                >
                  {notice.text}
                </p>
              ) : null}
            </div>
          </section>
          <section className="flex flex-col gap-1" data-testid="code-review-issue-meta">
            <h4 className="font-semibold text-foreground">{t("metaAuthor")}</h4>
            <p className="truncate text-muted-foreground">{issue.author}</p>
          </section>
          <section className="flex flex-col gap-1" data-testid="code-review-issue-labels">
            <h4 className="font-semibold text-foreground">{t("labelsTitle")}</h4>
            {issue.labels && issue.labels.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {issue.labels.map((label) => (
                  <span key={label} className="rounded-full bg-muted px-1.5 py-0.5 text-caption text-muted-foreground">{label}</span>
                ))}
              </div>
            ) : (
              <p className="text-tertiary">—</p>
            )}
            <p className="mt-1 text-tertiary">{t("commentsCount", { count: comments.length })}</p>
          </section>
        </aside>
      </div>
    </div>
  );
}

function EmptyNote({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-1 px-4 py-10 text-center" data-testid={testId}>
      <p className="text-caption text-tertiary">{children}</p>
    </div>
  );
}

/**
 * The PR/issue conversation composer docked at the bottom of the detail pane: the context chip,
 * the one-click review prompt, the message box and the model/permission choices that are applied
 * to the bound conversation before the message is sent.
 */
/** What the composer's model/effort/permission controls need, shared by PR and issue pages. */
interface ComposerPicker {
  providers: ProviderRow[];
  /** `providerId::model`, or "" for the conversation's own default. */
  model: string;
  onModel: (value: string) => void;
  effort: string;
  onEffort: (value: string) => void;
  efforts?: string[];
  reasoningOff: boolean;
  mode: "default" | ChatPermissionMode;
  onMode: (value: "default" | ChatPermissionMode) => void;
  onConfigure: () => void;
}

function ReviewComposer({
  testId,
  contextLabel,
  promptSuggestion,
  placeholder,
  text,
  busy,
  error,
  activeChatSession,
  picker,
  folded,
  onToggleFolded,
  onText,
  onSend,
  onOpenSession,
}: {
  testId: string;
  contextLabel: string;
  promptSuggestion: string;
  placeholder: string;
  text: string;
  busy: boolean;
  error: string | null;
  activeChatSession: string | null;
  picker: ComposerPicker;
  folded: boolean;
  onToggleFolded: () => void;
  onText: (value: string) => void;
  onSend: () => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const t = useMessages("codeReview", codeReviewMessages);
  const { t: at } = useI18n();
  const { t: settingsT } = useSettingsStrings();
  const [pickerOpen, setPickerOpen] = useState(false);
  const split = picker.model.indexOf("::");
  const picked = split > 0 ? { providerId: picker.model.slice(0, split), model: picker.model.slice(split + 2) } : null;
  const levels = {
    off: at("reasoningEffortOff"),
    minimal: at("reasoningEffortMinimal"),
    low: at("reasoningEffortLow"),
    medium: at("reasoningEffortMedium"),
    high: at("reasoningEffortHigh"),
    xhigh: at("reasoningEffortXhigh"),
    max: at("reasoningEffortMax"),
  } as Record<string, string>;
  const pickerLabels = {
    menu: at("modelMenu"),
    provider: at("pickerProvider"),
    search: at("pickerSearch"),
    noMatches: at("pickerNoMatches"),
    noModels: at("pickerNoModels"),
    noProviders: at("pickerNoProviders"),
    configureProvider: settingsT("providersAdd"),
    effort: at("reasoningEffort"),
    effortDefault: at("reasoningEffortNone"),
    effortDefaultHint: at("pickerEffortDefaultHint"),
    effortOutside: at("effortOutsideHint"),
    current: at("pickerCurrent"),
    vision: at("pickerVision"),
    levels,
  };
  return (
    <section className="flex min-w-0 shrink-0 flex-col gap-1.5 border-t border-border bg-background px-4 py-2.5" data-testid={testId}>
      <div className="flex min-w-0 items-center gap-1.5 text-caption text-tertiary">
        <span className="min-w-0 truncate font-mono" data-testid={`${testId}-context`}>{contextLabel}</span>
        {!folded ? (
          <button
            type="button"
            data-testid={`${testId}-prompt`}
            className="min-w-0 truncate text-left underline-offset-2 hover:text-foreground hover:underline"
            onClick={() => onText(promptSuggestion)}
          >
            {promptSuggestion}
          </button>
        ) : null}
        <Button
          variant="ghost"
          size="icon"
          data-testid={`${testId}-fold`}
          aria-label={folded ? t("unfoldConversation") : t("foldConversation")}
          aria-expanded={!folded}
          onClick={onToggleFolded}
          className="ml-auto size-6 shrink-0"
        >
          {folded ? <ChevronUp className="size-3" aria-hidden="true" /> : <ChevronDown className="size-3" aria-hidden="true" />}
        </Button>
      </div>
      {!folded && activeChatSession ? (
        <PrChatThread sessionId={activeChatSession} onOpenSession={onOpenSession} />
      ) : null}
      {!folded ? (
        <>
      <div className="flex min-w-0 items-end gap-1.5">
        <Textarea
          value={text}
          rows={2}
          className="min-w-0 flex-1"
          data-testid={`${testId}-input`}
          onChange={onText}
          placeholder={placeholder}
          aria-label={placeholder}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              onSend();
            }
          }}
        />
        <Button
          variant="outline"
          size="sm"
          data-testid={`${testId}-send`}
          disabled={!text.trim() || busy}
          onClick={onSend}
          className="h-8 shrink-0"
        >
          {busy ? t("loading") : t("chatSend")}
        </Button>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid={`${testId}-controls`}>
        <span className="min-w-0 shrink-0" data-testid={`${testId}-model`}>
          <ModelPickerButton
            model={picked ? picked.model : ""}
            placeholder={t("composerDefaultModel")}
            open={pickerOpen}
            label={at("modelMenu")}
            effort={picker.effort ? (levels[picker.effort] ?? "") : undefined}
            onClick={() => setPickerOpen((open) => !open)}
          >
            <ModelPicker
              open={pickerOpen}
              providers={picker.providers}
              defaultProviderId={picker.providers.find((row) => row.pinned)?.id ?? picker.providers[0]?.id ?? ""}
              saved={picked ?? { providerId: "", model: "" }}
              session={picked}
              effort={picker.effort}
              efforts={picker.efforts}
              reasoningOff={picker.reasoningOff}
              onPick={(providerId, model) => {
                setPickerOpen(false);
                picker.onModel(`${providerId}::${model}`);
              }}
              onEffort={(level) => picker.onEffort(level)}
              onConfigure={() => { setPickerOpen(false); picker.onConfigure(); }}
              onClose={() => setPickerOpen(false)}
              labels={pickerLabels}
              align="start"
            />
          </ModelPickerButton>
        </span>
        <Select value={picker.mode} onValueChange={(value) => picker.onMode(value as "default" | ChatPermissionMode)}>
          <SelectTrigger compact className="h-8 w-[8.5rem] shrink-0 whitespace-nowrap text-caption" aria-label={t("composerPermission")} data-testid={`${testId}-mode`}>
            <SelectValue className="whitespace-nowrap" />
          </SelectTrigger>
          <SelectContent className="min-w-[11rem]">
            <SelectItem value="default" className="whitespace-nowrap">{t("composerDefaultPermission")}</SelectItem>
            <SelectItem value="plan" className="whitespace-nowrap">{at("modePlan")}</SelectItem>
            <SelectItem value="confirm" className="whitespace-nowrap">{at("modeConfirm")}</SelectItem>
            <SelectItem value="autonomous" className="whitespace-nowrap">{at("modeAutonomous")}</SelectItem>
            <SelectItem value="full" className="whitespace-nowrap">{at("modeFull")}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {error ? <p role="alert" className="text-caption text-destructive" data-testid={`${testId}-error`}>{error}</p> : null}
        </>
      ) : null}
    </section>
  );
}

/** The loopback callback Gitee's OAuth app must register; it equals the listener the service opens. */
const GITEE_CALLBACK_URL = "http://127.0.0.1:53682/callback";

/** A Gitee-only OAuth app form: GitHub and CNB use public device-flow clients and need no setup. */
function GiteeAppForm({
  busy,
  onSave,
  onCancel,
  onClear,
}: {
  busy: boolean;
  onSave: (clientId: string, clientSecret: string) => Promise<void>;
  onCancel: () => void;
  onClear: () => Promise<void>;
}) {
  const t = useMessages("codeReview", codeReviewMessages);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const callbackCopy = useCopy({ text: GITEE_CALLBACK_URL });
  const save = async () => {
    if (!clientId.trim() || !clientSecret.trim() || busy) return;
    setError(null);
    try {
      await onSave(clientId.trim(), clientSecret.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div
      className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/40 p-2 text-caption"
      data-testid="code-review-app-form-gitee"
    >
      <p className="text-foreground">{t("appFormHintGitee")}</p>
      <button
        type="button"
        data-testid="code-review-app-create-link"
        className="inline-flex w-fit items-center gap-1 text-primary underline-offset-2 outline-none hover:underline"
        onClick={() => openExternalUrl(GITEE_APP_URL)}
      >
        <ExternalLink className="size-3" aria-hidden="true" />
        {t("createGiteeApp")}
      </button>
      <Button
        variant="ghost"
        size="sm"
        data-testid="code-review-app-copy-callback"
        onClick={() => void callbackCopy.copy()}
        className="h-7 w-fit px-2 text-caption"
      >
        <Copy className="size-3" aria-hidden="true" />
        <span className="font-mono" data-testid="code-review-app-callback">{GITEE_CALLBACK_URL}</span>
        <span className="text-tertiary" data-testid="code-review-app-copy-label">
          {callbackCopy.copied ? t("appCallbackCopied") : t("copyCallback")}
        </span>
      </Button>
      <Input
        value={clientId}
        onChange={setClientId}
        placeholder={t("appClientId")}
        aria-label={t("appClientId")}
        data-testid="code-review-app-id-gitee"
        classNames={{ field: "h-7", input: "text-caption font-mono" }}
      />
      <Input
        value={clientSecret}
        onChange={setClientSecret}
        placeholder={t("appClientSecret")}
        aria-label={t("appClientSecret")}
        data-testid="code-review-app-secret-gitee"
        classNames={{ field: "h-7", input: "text-caption font-mono" }}
      />
      {error ? <p role="alert" className="text-destructive">{error}</p> : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          variant="outline"
          size="sm"
          data-testid="code-review-app-save-gitee"
          disabled={!clientId.trim() || !clientSecret.trim() || busy}
          onClick={() => void save()}
          className="h-7 px-2 text-caption"
        >
          {t("appSave")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          data-testid="code-review-app-cancel-gitee"
          onClick={onCancel}
          className="h-7 px-2 text-caption"
        >
          {t("cancel")}
        </Button>
      </div>
      <Button
        variant="ghost"
        size="sm"
        data-testid="code-review-app-clear-gitee"
        onClick={() => { void onClear().catch((err) => setError(err instanceof Error ? err.message : String(err))); }}
        className="h-7 w-fit px-2 text-caption"
      >
        {t("appClear")}
      </Button>
    </div>
  );
}

/** Add a repository by searching the account's own list; an unlisted full name can still be typed. */
function RepositoryPicker({
  platform,
  repos,
  loading,
  error,
  truncated,
  onAdd,
}: {
  platform: CodeReviewPlatform;
  repos: CodeReviewRepository[];
  loading: boolean;
  error: string | undefined;
  truncated: boolean;
  onAdd: (repo: string) => void;
}) {
  const t = useMessages("codeReview", codeReviewMessages);
  const [query, setQuery] = useState("");
  const choices = useMemo(() => repos.map((row) => row.repo), [repos]);
  const custom = query.trim();
  const showCustom = custom.includes("/") && !choices.includes(custom);
  return (
    <div className="mt-1 flex min-w-0 flex-col gap-1" data-testid={`code-review-repo-picker-${platform}`}>
      <Combobox key={platform} value="" query={query} onQueryChange={setQuery} onValueChange={(value) => { if (value) onAdd(value); }}>
        <ComboboxTrigger className="h-7 min-w-0 rounded-lg px-2 text-caption">
          <ComboboxValue placeholder={t("addRepoPlaceholder")} />
        </ComboboxTrigger>
        <ComboboxContent side="bottom" align="start" className="w-72">
          <div className="p-2 pb-0">
            <ComboboxInput
              aria-label={t("repoSearch")}
              placeholder={t("repoSearch")}
              className="h-8 text-caption"
              wrapperClassName="min-w-0 rounded-lg border border-border bg-background px-2"
            />
          </div>
          <ComboboxList ariaLabel={t("repoSearch")}>
            {loading ? (
              <p className="px-3 py-4 text-center text-caption text-tertiary" data-testid={`code-review-repo-loading-${platform}`}>{t("reposLoading")}</p>
            ) : error ? (
              <p role="alert" className="px-3 py-4 text-center text-caption text-destructive" data-testid={`code-review-repo-error-${platform}`}>
                {t("reposLoadFailed", { error })}
              </p>
            ) : (
              <ComboboxGroup>
                {repos.map((row) => (
                  <ComboboxItem key={row.repo} value={row.repo} textValue={row.repo} onSelect={() => setQuery("")}>
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-mono">{row.repo}</span>
                      {row.private ? <span className="shrink-0 text-caption text-tertiary">{t("repoPrivate")}</span> : null}
                    </span>
                  </ComboboxItem>
                ))}
                {showCustom ? (
                  <ComboboxItem value={custom} textValue={custom} onSelect={() => setQuery("")}>
                    <span className="min-w-0 flex-1 truncate font-mono">{custom}</span>
                  </ComboboxItem>
                ) : null}
              </ComboboxGroup>
            )}
          </ComboboxList>
          {!loading && !error ? <ComboboxEmpty>{t("noReposFound")}</ComboboxEmpty> : null}
        </ComboboxContent>
      </Combobox>
      {truncated ? <p className="text-caption text-tertiary">{t("reposTruncated")}</p> : null}
    </div>
  );
}

function ConnectionsPanel({
  state,
  connecting,
  platformError,
  repoOptions,
  repoListBusy,
  repoListError,
  repoListTruncated,
  connectStarting,
  onConnect,
  onCancelConnect,
  onDisconnect,
  onRefreshRepos,
  onAddRepo,
  onRemoveRepo,
  onSaveApp,
  onClearApp,
}: {
  state: CodeReviewState | null;
  connecting: { platform: CodeReviewPlatform; start: CodeReviewConnectStart } | null;
  connectStarting: CodeReviewPlatform | null;
  platformError: Partial<Record<CodeReviewPlatform, string>>;
  repoOptions: Partial<Record<CodeReviewPlatform, CodeReviewRepository[]>>;
  repoListBusy: Partial<Record<CodeReviewPlatform, boolean>>;
  repoListError: Partial<Record<CodeReviewPlatform, string>>;
  repoListTruncated: Partial<Record<CodeReviewPlatform, boolean>>;
  onConnect: (platform: CodeReviewPlatform) => void;
  onCancelConnect: () => void;
  onDisconnect: (platform: CodeReviewPlatform) => void;
  onRefreshRepos: (platform: CodeReviewPlatform) => void;
  onAddRepo: (platform: CodeReviewPlatform, repo: string) => void;
  onRemoveRepo: (platform: CodeReviewPlatform, repo: string) => void;
  /** Saves the Gitee OAuth app credentials so Connect can open the browser. */
  onSaveApp: (platform: CodeReviewPlatform, clientId: string, clientSecret: string) => Promise<void>;
  onClearApp: (platform: CodeReviewPlatform) => Promise<void>;
}) {
  const t = useMessages("codeReview", codeReviewMessages);
  const [appForm, setAppForm] = useState<CodeReviewPlatform | null>(null);
  const [appBusy, setAppBusy] = useState(false);
  const connectedPlatforms = state ? PLATFORMS.filter((platform) => state.platforms[platform].connected).length : 0;
  const deviceCode = connecting && connecting.start.kind === "device" ? connecting.start.userCode : "";
  const deviceCopy = useCopy({ text: deviceCode });
  return (
    <Card title={t("connections")} className="shrink-0">
      <div className="grid gap-3 px-4 py-3 md:grid-cols-3" data-testid="code-review-platforms">
        {PLATFORMS.map((platform) => {
          const row: CodeReviewPlatformState | undefined = state?.platforms[platform];
          const busy = connecting?.platform === platform || connectStarting === platform;
          const error = platformError[platform];
          const needsSecret = platform === "gitee";
          return (
            <section
              key={platform}
              data-testid={`code-review-platform-${platform}`}
              className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-body font-semibold text-foreground">{PLATFORM_LABEL[platform]}</span>
                <div className="ml-auto flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 truncate text-caption text-tertiary" data-testid={`code-review-status-${platform}`}>
                    {row?.connected ? t("connectedAs", { account: row.account || PLATFORM_LABEL[platform] }) : t("notConnected")}
                  </span>
                  {row?.connected ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid={`code-review-disconnect-${platform}`}
                      onClick={() => onDisconnect(platform)}
                      className="h-7 shrink-0 px-2 text-caption"
                    >
                      {t("disconnect")}
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid={`code-review-connect-${platform}`}
                      disabled={busy || row === undefined || (!row.configured && appForm === platform)}
                      onClick={() => (row?.configured ? onConnect(platform) : setAppForm(platform))}
                      className="h-7 shrink-0 px-2 text-caption"
                    >
                      {busy ? t("signInWaiting") : t("connect")}
                    </Button>
                  )}
                </div>
              </div>

              {row?.connected ? (
                <>
                  <div className="flex min-w-0 flex-col gap-1">
                    <p className="text-caption font-medium text-tertiary">{t("repos")}</p>
                    {row.repos.length === 0 ? (
                      <p className="text-caption text-tertiary">{t("noRepos")}</p>
                    ) : (
                      <ul className="flex flex-col gap-0.5">
                        {row.repos.map((repo) => (
                          <li key={repo} className="flex min-w-0 items-center gap-1 text-caption">
                            <span className="min-w-0 flex-1 truncate font-mono text-foreground">{repo}</span>
                            <TooltipButton
                              label={t("removeRepo", { repo })}
                              variant="ghost"
                              size="icon"
                              side="top"
                              data-testid={`code-review-remove-repo-${platform}-${repo.replace(/[^A-Za-z0-9_-]/g, "_")}`}
                              onClick={() => onRemoveRepo(platform, repo)}
                              className="size-6 shrink-0 text-tertiary"
                            >
                              <X className="size-3" aria-hidden="true" />
                            </TooltipButton>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="mt-1 flex min-w-0 items-start gap-1">
                      <div className="min-w-0 flex-1">
                        <RepositoryPicker
                          platform={platform}
                          repos={repoOptions[platform] ?? []}
                          loading={Boolean(repoListBusy[platform])}
                          error={repoListError[platform]}
                          truncated={Boolean(repoListTruncated[platform])}
                          onAdd={(repo) => onAddRepo(platform, repo)}
                        />
                      </div>
                      <TooltipButton
                        label={t("refresh")}
                        variant="ghost"
                        size="icon"
                        side="top"
                        data-testid={`code-review-repo-refresh-${platform}`}
                        onClick={() => onRefreshRepos(platform)}
                        className="mt-1 size-6 shrink-0 text-tertiary"
                      >
                        <RefreshCw className={cn("size-3", repoListBusy[platform] && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
                      </TooltipButton>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  {needsSecret && row && row.configured && appForm !== platform ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid={`code-review-app-open-${platform}`}
                        onClick={() => setAppForm(platform)}
                        className="h-7 px-2 text-caption"
                      >
                        {t("appConfigure")}
                      </Button>
                    </div>
                  ) : null}
                  {needsSecret && row && !row.configured && appForm !== platform ? (
                    <p className="text-caption text-tertiary" data-testid={`code-review-not-configured-${platform}`}>
                      {t("notConfiguredGitee")}
                    </p>
                  ) : null}
                  {needsSecret && appForm === platform ? (
                    <GiteeAppForm
                      busy={appBusy}
                      onSave={async (clientId, clientSecret) => {
                        setAppBusy(true);
                        try {
                          await onSaveApp(platform, clientId, clientSecret);
                          setAppForm(null);
                        } finally {
                          setAppBusy(false);
                        }
                      }}
                      onCancel={() => setAppForm(null)}
                      onClear={async () => {
                        await onClearApp(platform);
                        setAppForm(null);
                      }}
                    />
                  ) : null}
                </>
              )}

              {busy && connecting && connecting.start.kind === "device" ? (
                <div className="flex flex-col gap-1 rounded-md border border-border bg-muted/40 p-2 text-caption" data-testid="code-review-device">
                  <p className="text-foreground">{t("deviceHint", { url: connecting.start.verificationUrl })}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="rounded bg-background px-1.5 py-0.5 font-mono text-body font-semibold text-foreground" data-testid="code-review-device-code">
                      {connecting.start.userCode}
                    </code>
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="code-review-copy-code"
                      onClick={() => void deviceCopy.copy()}
                      className="h-7 px-2 text-caption"
                    >
                      <Copy className="size-3" aria-hidden="true" />
                      {deviceCopy.copied ? t("copiedText") : t("copyCode")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="code-review-open-signin"
                      onClick={() => { if (connecting && connecting.start.kind === "device") openExternalUrl(connecting.start.verificationUrl); }}
                      className="h-7 px-2 text-caption"
                    >
                      <ExternalLink className="size-3" aria-hidden="true" />
                      {t("openSignIn")}
                    </Button>
                    <Button variant="ghost" size="sm" data-testid="code-review-cancel-connect" onClick={onCancelConnect} className="h-7 px-2 text-caption">
                      {t("cancel")}
                    </Button>
                  </div>
                  <p className="text-tertiary">{t("signInWaiting")}</p>
                </div>
              ) : null}
              {busy && connecting && connecting.start.kind === "browser" ? (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 p-2 text-caption" data-testid="code-review-browser">
                  <span className="text-foreground">{t("signInWaiting")}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => { if (connecting && connecting.start.kind === "browser") openExternalUrl(connecting.start.authorizeUrl); }}
                    className="h-7 px-2 text-caption"
                  >
                    <ExternalLink className="size-3" aria-hidden="true" />
                    {t("openSignIn")}
                  </Button>
                  <Button variant="ghost" size="sm" data-testid="code-review-cancel-connect" onClick={onCancelConnect} className="h-7 px-2 text-caption">
                    {t("cancel")}
                  </Button>
                </div>
              ) : null}

              {error ? (
                <p role="alert" className="text-caption text-destructive" data-testid={`code-review-error-${platform}`}>{error}</p>
              ) : null}
            </section>
          );
        })}
      </div>
      {connectedPlatforms === 0 && state ? (
        <p className="px-4 pb-3 text-caption text-tertiary">{t("noConnections")}</p>
      ) : null}
    </Card>
  );
}

function PullDetail({
  pull,
  detail,
  selected,
  detailTab,
  aiBusy,
  aiResult,
  aiError,
  aiRaw,
  reviewerModel,
  draftStale,
  previewBusy,
  showDraftSummaryPlaceholder,
  copied,
  reviewEvent,
  reviewBody,
  commentBody,
  busyKind,
  notice,
  events,
  chatText,
  chatBusy,
  chatError,
  activeChatSession,
  picker,
  fix,
  fixBusy,
  mergeBusy,
  fixNotice,
  chatFolded,
  onToggleChatFolded,
  pullBusy,
  pullNotice,
  onAskMerge,
  onAskClose,
  onDetailTab,
  onCheckoutFix,
  onMergeFix,
  onOpenPlatform,
  onRunAi,
  onCopyDraft,
  onEvent,
  onReviewBody,
  onCommentBody,
  onAskPublishReview,
  onAskPostComment,
  onChatText,
  onQuote,
  replyTargetId,
  replyText,
  onReplyOpen,
  onReplyText,
  onReplyCancel,
  onAskReply,
  onSendChat,
  onOpenSession,
  onOpenFixSession,
}: {
  pull: CodeReviewPullDetail;
  detail: CodeReviewPullResponse;
  selected: Selection;
  detailTab: "overview" | "changes";
  aiBusy: boolean;
  aiResult: CodeReviewAiResult | null;
  aiError: string | null;
  aiRaw: string | null;
  reviewerModel: string;
  draftStale: boolean;
  previewBusy: boolean;
  showDraftSummaryPlaceholder: boolean;
  copied: boolean;
  reviewEvent: ReviewEvent;
  reviewBody: string;
  commentBody: string;
  busyKind: "comment" | "review" | null;
  notice: { tone: "ok" | "error"; text: string } | null;
  events: ReviewEvent[];
  chatText: string;
  chatBusy: boolean;
  chatError: string | null;
  activeChatSession: string | null;
  picker: ComposerPicker;
  fix: CodeReviewFix | null;
  fixBusy: boolean;
  mergeBusy: boolean;
  fixNotice: { tone: "ok" | "error"; text: string } | null;
  chatFolded: boolean;
  onToggleChatFolded: () => void;
  pullBusy: "merge" | "close" | null;
  pullNotice: { tone: "ok" | "error"; text: string } | null;
  onAskMerge: () => void;
  onAskClose: () => void;
  onDetailTab: (tab: "overview" | "changes") => void;
  onCheckoutFix: () => void;
  onMergeFix: () => void;
  onOpenPlatform: (url: string) => void;
  onRunAi: () => void;
  onCopyDraft: () => void;
  onEvent: (event: ReviewEvent) => void;
  onReviewBody: (value: string) => void;
  onCommentBody: (value: string) => void;
  onAskPublishReview: () => void;
  onAskPostComment: () => void;
  onChatText: (value: string) => void;
  onQuote: (text: string) => void;
  replyTargetId: string | null;
  replyText: string;
  onReplyOpen: (comment: { id: string; author: string; kind: string; quote: string }) => void;
  onReplyText: (value: string) => void;
  onReplyCancel: () => void;
  onAskReply: (commentId: string, body: string) => void;
  onSendChat: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenFixSession: (sessionId: string) => void;
}) {
  const t = useMessages("codeReview", codeReviewMessages);
  const [publishTab, setPublishTab] = useState<"review" | "comment">("review");
  const [railWidth, setRailWidth] = useLayoutSize("codeReviewRailWidth", 14 * 16);
  const railWidthStart = useRef(railWidth);
  const snapshot = detail.snapshot;
  const draft = aiResult?.draft ?? null;
  const canPublishReview = Boolean(snapshot && snapshot.headSha && snapshot.baseSha) && !draftStale && !busyKind && !aiBusy;
  const canPublishComment = Boolean(snapshot && snapshot.headSha);
  const fileAdditions = detail.files.reduce((sum, file) => sum + (file.additions || 0), 0);
  const fileDeletions = detail.files.reduce((sum, file) => sum + (file.deletions || 0), 0);
  const changesAdd = pull.additions ?? fileAdditions;
  const changesDel = pull.deletions ?? fileDeletions;
  const statusLabel = pull.state === "merged" || pull.merged
    ? t("statusMerged")
    : pull.state === "closed"
      ? t("statusClosed")
      : pull.draft
        ? t("statusDraft")
        : t("statusOpen");
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col @container/pull"
      data-testid="code-review-pull-detail"
      style={{ "--cr-rail-width": `${railWidth}px` } as CSSProperties}
    >
      <header className="flex min-w-0 shrink-0 flex-wrap items-start gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="min-w-0 text-body font-semibold text-foreground" data-testid="code-review-detail-title">
              {pull.title}
            </h3>
            <span className="shrink-0 font-mono text-caption text-tertiary">{pull.repo}#{pull.number}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-caption text-tertiary">
            <span>{pull.author}</span>
            {pull.headRef || pull.baseRef ? (
              <span className="font-mono">{pull.baseRef ?? "…"} ← {pull.headRef ?? "…"}</span>
            ) : null}
            <span>{shortTime(pull.updatedAt)}</span>
          </div>
        </div>
        <Button
          variant="ghost"
          size="sm"
          data-testid="code-review-open-platform"
          onClick={() => onOpenPlatform(pull.url)}
          className="h-6 shrink-0 gap-1 px-1.5 text-caption"
        >
          <ExternalLink className="size-3" aria-hidden="true" />
          {t("openOnPlatform", { platform: PLATFORM_LABEL[selected.platform] })}
        </Button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col @min-[50rem]/pull:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center gap-1 border-b border-border px-4" role="tablist" aria-label={t("title")}>
            <button
              type="button"
              role="tab"
              aria-selected={detailTab === "overview"}
              data-testid="code-review-detail-tab-overview"
              onClick={() => onDetailTab("overview")}
              className={cn(
                "h-8 border-b-2 px-2 text-caption transition-colors",
                detailTab === "overview" ? "border-foreground font-medium text-foreground" : "border-transparent text-tertiary hover:text-foreground",
              )}
            >
              {t("detailTabOverview")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={detailTab === "changes"}
              data-testid="code-review-detail-tab-changes"
              onClick={() => onDetailTab("changes")}
              className={cn(
                "flex h-8 items-center gap-1.5 border-b-2 px-2 text-caption transition-colors",
                detailTab === "changes" ? "border-foreground font-medium text-foreground" : "border-transparent text-tertiary hover:text-foreground",
              )}
            >
              {t("detailTabChanges")}
              <span className="font-mono text-pen-green" data-testid="code-review-changes-additions">+{changesAdd}</span>
              <span className="font-mono text-pen-pink" data-testid="code-review-changes-deletions">-{changesDel}</span>
            </button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3 scrollbar-visible" data-testid="code-review-detail-scroll">
      {detail.stale || !snapshot ? (
        <p role="alert" className="rounded-md border border-pen-orange/40 bg-pen-orange/10 px-3 py-2 text-caption text-pen-orange" data-testid="code-review-stale">
          {t("stale")}
        </p>
      ) : null}
      {snapshot && !snapshot.complete ? (
        <ul className="flex flex-col gap-0.5 text-caption text-pen-orange" data-testid="code-review-omissions">
          {snapshot.omissions.map((line, index) => (
            <li key={index}>{t("notIncluded", { detail: line })}</li>
          ))}
        </ul>
      ) : null}
      {detail.errors.length > 0 ? (
        <ul className="flex flex-col gap-0.5 text-caption text-destructive">
          {detail.errors.map((line, index) => <li key={index}>{line}</li>)}
        </ul>
      ) : null}

      <section className={cn("flex min-w-0 flex-col gap-2 rounded-md border border-border px-3 py-2", detailTab !== "overview" && "hidden")} data-testid="code-review-fix">
        <h4 className="text-caption font-semibold text-foreground">{t("fixTitle")}</h4>
        <div className="flex flex-wrap items-center gap-2">
          {fix ? (
            <>
              <Button
                variant="outline"
                size="sm"
                data-testid="code-review-fix-open"
                onClick={() => onOpenFixSession(fix.sessionId)}
                className="h-7 px-2 text-caption"
              >
                {t("fixOpenSession")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                data-testid="code-review-fix-merge"
                disabled={mergeBusy}
                onClick={onMergeFix}
                className="h-7 px-2 text-caption"
              >
                {mergeBusy ? t("fixMerging") : t("fixMerge")}
              </Button>
              <span className="min-w-0 truncate font-mono text-caption text-tertiary" data-testid="code-review-fix-branch">
                {t("fixBranch", { branch: fix.branch })}
              </span>
            </>
          ) : (
            <Button
              variant="outline"
              size="sm"
              data-testid="code-review-fix-checkout"
              disabled={fixBusy}
              onClick={onCheckoutFix}
              className="h-7 px-2 text-caption"
            >
              {fixBusy ? t("fixCheckingOut") : t("fixCheckout")}
            </Button>
          )}
        </div>
        {fixNotice ? (
          <p
            role={fixNotice.tone === "error" ? "alert" : "status"}
            data-testid="code-review-fix-notice"
            className={cn("text-caption", fixNotice.tone === "error" ? "text-destructive" : "text-pen-green")}
          >
            {fixNotice.text}
          </p>
        ) : null}
      </section>

      {detailTab === "overview" && pull.body?.trim() ? (
        <section className="flex min-w-0 flex-col gap-2" data-testid="code-review-description">
          <h4 className="text-caption font-semibold text-foreground">{t("descriptionTitle")}</h4>
          <RemoteMarkdown text={pull.body.trim()} testId="code-review-description-body" />
        </section>
      ) : null}

      <section className={cn("flex min-w-0 flex-col gap-2", detailTab !== "changes" && "hidden")} data-testid="code-review-files">
        <h4 className="text-caption font-semibold text-foreground">{t("files", { count: detail.files.length })}</h4>
        {detail.files.length === 0 ? (
          <p className="text-caption text-tertiary">{t("noFiles")}</p>
        ) : (
          <FilesPanel files={detail.files} />
        )}
      </section>

      <section className={cn("flex min-w-0 flex-col gap-2", detailTab !== "overview" && "hidden")} data-testid="code-review-ai">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-caption font-semibold text-foreground">{t("aiTitle")}</h4>
          <Button
            variant="outline"
            size="sm"
            data-testid="code-review-ai-run"
            disabled={aiBusy || !snapshot}
            onClick={onRunAi}
            className="h-7 px-2 text-caption"
          >
            {aiBusy
              ? <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              : <GitPullRequest className="size-3" aria-hidden="true" />}
            {aiBusy ? t("aiRunning") : t("aiRun")}
          </Button>
          {aiResult?.model ? (
            <span className="text-caption text-tertiary" data-testid="code-review-ai-model">{t("aiSentTo", { model: aiResult.model })}</span>
          ) : null}
          {draft ? (
            <Button variant="ghost" size="sm" data-testid="code-review-ai-copy" onClick={onCopyDraft} className="h-7 gap-1 px-2 text-caption">
              {copied ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
              {copied ? t("aiCopied") : t("aiCopy")}
            </Button>
          ) : null}
        </div>
        <p className="text-caption text-tertiary" data-testid="code-review-ai-recipient">
          {reviewerModel ? t("aiBeforeSend", { model: reviewerModel }) : t("aiNoReviewer")}
        </p>
        {aiError ? (
          <p role="alert" className="text-caption text-destructive" data-testid="code-review-ai-error">{aiError}</p>
        ) : null}
        {aiError && aiRaw && aiRaw.trim() !== "" ? (
          <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border bg-muted/30 px-3 py-2" data-testid="code-review-ai-raw">
            <span className="text-caption font-medium text-tertiary">{t("aiRawReply")}</span>
            <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-caption text-muted-foreground scrollbar-visible">{aiRaw}</p>
          </div>
        ) : null}
        {draftStale ? (
          <p role="alert" className="rounded-md border border-pen-orange/40 bg-pen-orange/10 px-3 py-2 text-caption text-pen-orange" data-testid="code-review-ai-stale">
            {t("aiStale")}
          </p>
        ) : null}
        {draft ? (
          <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3" data-testid="code-review-ai-result">
            {draft.findings.length === 0 ? (
              <p className="text-caption text-muted-foreground" data-testid="code-review-ai-no-findings">{t("aiNoFindings")}</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {draft.findings.map((finding, index) => (
                  <li key={index} className="flex min-w-0 flex-col gap-0.5" data-testid={`code-review-ai-finding-${index}`}>
                    <div className="flex min-w-0 flex-wrap items-baseline gap-1.5">
                      <span
                        className={cn(
                          "shrink-0 rounded px-1.5 py-0.5 font-mono text-caption font-semibold",
                          finding.priority === "P0" || finding.priority === "P1"
                            ? "bg-pen-pink/15 text-pen-pink"
                            : "bg-muted text-muted-foreground",
                        )}
                      >
                        {finding.priority}
                      </span>
                      <span className="min-w-0 text-caption font-medium text-foreground">{finding.title}</span>
                      {finding.path ? (
                        <span className="min-w-0 break-all font-mono text-caption text-tertiary">
                          {finding.path}{finding.line ? `:${finding.line}` : ""}
                        </span>
                      ) : null}
                    </div>
                    {finding.body.trim() ? (
                      <p className="whitespace-pre-wrap text-caption text-muted-foreground">{finding.body.trim()}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {draft.summary.trim() ? (
              <p className="whitespace-pre-wrap border-t border-border pt-2 text-caption text-muted-foreground">{draft.summary.trim()}</p>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className={cn("flex min-w-0 flex-col gap-2 rounded-md border border-border px-3 py-2.5", detailTab !== "overview" && "hidden")} data-testid="code-review-publish">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-caption font-semibold text-foreground">{t("publish")}</h4>
          <div className="ml-auto flex items-center gap-0.5 rounded-lg bg-muted/60 p-0.5" role="tablist" aria-label={t("publish")}>
            <button
              type="button"
              role="tab"
              aria-selected={publishTab === "review"}
              data-testid="code-review-publish-tab-review"
              onClick={() => setPublishTab("review")}
              className={cn(
                "rounded-md px-2 py-1 text-caption transition-colors",
                publishTab === "review" ? "bg-background font-medium text-foreground shadow-sm" : "text-tertiary hover:text-foreground",
              )}
            >
              {t("publishReview")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={publishTab === "comment"}
              data-testid="code-review-publish-tab-comment"
              onClick={() => setPublishTab("comment")}
              className={cn(
                "rounded-md px-2 py-1 text-caption transition-colors",
                publishTab === "comment" ? "bg-background font-medium text-foreground shadow-sm" : "text-tertiary hover:text-foreground",
              )}
            >
              {t("postComment")}
            </button>
          </div>
        </div>

        {publishTab === "review" ? (
          <div className="flex min-w-0 flex-col gap-2" data-testid="code-review-publish-review-pane">
            <p className="text-caption text-tertiary">{t("publishReviewHint")}</p>
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-caption text-tertiary">{t("eventLabel")}</span>
              <Select
                value={reviewEvent}
                onValueChange={(value) => onEvent(value as ReviewEvent)}
              >
                <SelectTrigger compact className="w-[11rem]" aria-label={t("eventLabel")} data-testid="code-review-review-event">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {events.map((event) => (
                    <SelectItem key={event} value={event}>
                      {event === "approve" ? t("eventApprove") : event === "request_changes" ? t("eventRequestChanges") : t("eventComment")}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Textarea
              label={t("reviewBodyLabel")}
              value={reviewBody}
              rows={3}
              data-testid="code-review-review-body"
              onChange={onReviewBody}
              placeholder={showDraftSummaryPlaceholder ? draft?.summary || "" : t("commentPlaceholder")}
            />
            <Button
              size="sm"
              data-testid="code-review-publish-review"
              disabled={!canPublishReview || busyKind !== null || previewBusy}
              onClick={onAskPublishReview}
              className="h-8 self-end"
            >
              {busyKind === "review" ? t("publishing") : t("publishReview")}
            </Button>
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-2" data-testid="code-review-publish-comment-pane">
            <p className="text-caption text-tertiary">{t("publishCommentHint")}</p>
            <Textarea
              value={commentBody}
              rows={2}
              data-testid="code-review-comment-body"
              onChange={onCommentBody}
              placeholder={t("commentPlaceholder")}
              aria-label={t("commentPlaceholder")}
            />
            <Button
              variant="outline"
              size="sm"
              data-testid="code-review-post-comment"
              disabled={!commentBody.trim() || busyKind !== null || !canPublishComment || previewBusy}
              onClick={onAskPostComment}
              className="h-8 self-end"
            >
              {busyKind === "comment" ? t("publishing") : t("postComment")}
            </Button>
          </div>
        )}
        {notice ? (
          <p
            role={notice.tone === "error" ? "alert" : "status"}
            data-testid="code-review-notice"
            className={cn("text-caption", notice.tone === "error" ? "text-destructive" : "text-pen-green")}
          >
            {notice.text}
          </p>
        ) : null}
      </section>

      <section className={cn("flex min-w-0 flex-col gap-2", detailTab !== "overview" && "hidden")} data-testid="code-review-discussion">
        <h4 className="text-caption font-semibold text-foreground">{t("comments", { count: detail.comments.length })}</h4>
        {detail.comments.length === 0 ? (
          <p className="text-caption text-tertiary">{t("noComments")}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {orderCommentThreads(detail.comments).map(({ comment, isChild }) => {
              const replying = replyTargetId === `${comment.kind}:${comment.id}`;
              // GitHub threads inline review comments; other comment kinds fall back to a quoted comment.
              const threadSupported = pull.platform === "github" && comment.kind === "review_comment";
              const commentKey = `${comment.kind}:${comment.id}`;
              return (
                <li
                  key={commentKey}
                  data-testid={`code-review-comment-${comment.id}`}
                  className={cn(
                    "flex min-w-0 flex-col gap-0.5 rounded-md border border-border px-2.5 py-2",
                    isChild && "ml-4 border-l-2 border-l-border",
                  )}
                >
                  <div className="flex flex-wrap items-center gap-1.5 text-caption text-tertiary">
                    <span className="font-medium text-foreground">{comment.author}</span>
                    {comment.path ? (
                      <span className="font-mono">{comment.path}{comment.line ? `:${comment.line}` : ""}</span>
                    ) : null}
                    <span className="ml-auto">{shortTime(comment.createdAt)}</span>
                  </div>
                  <RemoteMarkdown text={comment.body} className="text-caption" />
                  <div className="mt-0.5 flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid={`code-review-comment-reply-${comment.id}`}
                      disabled={comment.id === ""}
                      onClick={() => onReplyOpen({
                        id: commentKey,
                        author: comment.author,
                        kind: comment.kind,
                        quote: formatQuotedReply(comment.author, comment.body, { path: comment.path, line: comment.line }),
                      })}
                      className="h-6 gap-1 px-1.5 text-caption"
                    >
                      {t("reply")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid={`code-review-comment-quote-${comment.id}`}
                      onClick={() => onQuote(formatQuotedReply(comment.author, comment.body, { path: comment.path, line: comment.line }))}
                      className="h-6 gap-1 px-1.5 text-caption"
                    >
                      {t("quoteReply")}
                    </Button>
                  </div>
                  {replying ? (
                    <div className="mt-1 flex min-w-0 flex-col gap-1.5" data-testid="code-review-reply-box">
                      <p className="text-caption text-tertiary">{threadSupported ? t("replyThreadHint") : t("replyQuoteHint")}</p>
                      <Textarea
                        value={replyText}
                        rows={2}
                        data-testid="code-review-reply-input"
                        onChange={onReplyText}
                        placeholder={t("replyPlaceholder", { author: comment.author })}
                        aria-label={t("replyPlaceholder", { author: comment.author })}
                      />
                      <div className="flex items-center gap-1.5">
                        <Button
                          size="sm"
                          data-testid="code-review-reply-send"
                          disabled={!replyText.trim() || busyKind !== null || !canPublishComment || previewBusy}
                          onClick={() => onAskReply(commentKey, replyText)}
                          className="h-7 px-2 text-caption"
                        >
                          {busyKind === "comment" ? t("publishing") : t("replySend")}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid="code-review-reply-cancel"
                          disabled={busyKind !== null}
                          onClick={onReplyCancel}
                          className="h-7 px-2 text-caption"
                        >
                          {t("cancel")}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {detail.commentsTruncated ? (
          <p className="text-caption text-tertiary" data-testid="code-review-comments-truncated">{t("commentsTruncated")}</p>
        ) : null}
        {detail.reviews.supported ? (
          <>
            <h4 className="text-caption font-semibold text-foreground">{t("reviews")}</h4>
            {detail.reviews.items.length === 0 ? (
              <p className="text-caption text-tertiary">{t("noReviews")}</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {detail.reviews.items.map((review, index) => (
                  <li key={review.id ?? index} className="flex min-w-0 flex-col gap-0.5 rounded-md border border-border px-2.5 py-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-caption text-tertiary">
                      <span className="font-medium text-foreground">{review.author || ""}</span>
                      <span className="rounded-full bg-muted px-1.5 py-0.5 text-muted-foreground">{review.state || ""}</span>
                      <span className="ml-auto">{shortTime(review.submittedAt)}</span>
                    </div>
                    {review.body?.trim() ? <p className="whitespace-pre-wrap break-words text-caption text-muted-foreground">{review.body.trim()}</p> : null}
                    {review.body?.trim() ? (
                      <div className="mt-0.5 flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid={`code-review-review-quote-${review.id ?? index}`}
                          onClick={() => onQuote(formatQuotedReply(review.author || "", review.body!.trim()))}
                          className="h-6 gap-1 px-1.5 text-caption"
                        >
                          {t("quoteReply")}
                        </Button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {detail.reviews.truncated ? (
              <p className="text-caption text-tertiary" data-testid="code-review-reviews-truncated">{t("reviewsTruncated")}</p>
            ) : null}
          </>
        ) : null}
      </section>
          </div>

          <ReviewComposer
            testId="code-review-chat"
            contextLabel={t("chatContext", { repo: pull.repo, number: pull.number })}
            promptSuggestion={t("chatPrivatePrompt")}
            placeholder={t("chatPlaceholder")}
            text={chatText}
            busy={chatBusy}
            error={chatError}
            activeChatSession={activeChatSession}
            picker={picker}
            folded={chatFolded}
            onToggleFolded={onToggleChatFolded}
            onText={onChatText}
            onSend={onSendChat}
            onOpenSession={onOpenSession}
          />
        </div>

        <aside className="relative flex w-full shrink-0 flex-col gap-2.5 border-t border-border px-4 py-3 text-caption @min-[50rem]/pull:w-[var(--cr-rail-width)] @min-[50rem]/pull:border-l @min-[50rem]/pull:border-t-0" data-testid="code-review-status-panel">
          <ResizeHandle
            side="left"
            className="hidden @min-[50rem]/pull:block"
            label={t("resizeStatusPanel")}
            onDragStart={() => { railWidthStart.current = railWidth; }}
            onDrag={(delta) => setRailWidth(Math.round(Math.min(340, Math.max(160, railWidthStart.current - delta))))}
            onStep={(delta) => setRailWidth((current) => Math.round(Math.min(340, Math.max(160, current - delta))))}
            onDoubleClick={() => setRailWidth(14 * 16)}
          />
          <section className="flex flex-col gap-1" data-testid="code-review-status">
            <h4 className="font-semibold text-foreground">{t("statusTitle")}</h4>
            <p className="flex items-center gap-1.5 text-muted-foreground" data-testid="code-review-status-value">
              <span className={cn("inline-block size-2 rounded-full", statusLabel === t("statusOpen") ? "bg-pen-green" : "bg-muted-foreground")} aria-hidden="true" />
              {statusLabel}
            </p>
            {pull.state === "open" && !pull.merged ? (
              <>
                <div className="mt-1 flex flex-wrap gap-1.5" data-testid="code-review-pull-actions">
                  <Button
                    size="sm"
                    data-testid="code-review-pull-merge"
                    disabled={pullBusy !== null || pull.viewerPermissions?.canMerge !== true}
                    onClick={onAskMerge}
                    className="h-7 px-2 text-caption"
                  >
                    {pullBusy === "merge" ? t("publishing") : t("mergePull")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="code-review-pull-close"
                    disabled={pullBusy !== null || pull.viewerPermissions?.canClose !== true}
                    onClick={onAskClose}
                    className="h-7 px-2 text-caption"
                  >
                    {pullBusy === "close" ? t("publishing") : t("closePull")}
                  </Button>
                </div>
                {pull.viewerPermissions?.canMerge === false ? (
                  <p className="text-caption text-tertiary" data-testid="code-review-pull-permission-hint">
                    {t("noMergePermission")}
                  </p>
                ) : pull.viewerPermissions?.canMerge === null ? (
                  <p className="text-caption text-tertiary" data-testid="code-review-pull-permission-hint">
                    {t("permissionUnknown")}
                  </p>
                ) : pull.viewerPermissions?.canClose === false ? (
                  <p className="text-caption text-tertiary" data-testid="code-review-pull-permission-hint">
                    {t("noClosePermission")}
                  </p>
                ) : null}
              </>
            ) : null}
            {pullNotice ? (
              <p
                role={pullNotice.tone === "error" ? "alert" : "status"}
                data-testid="code-review-pull-notice"
                className={cn("text-caption", pullNotice.tone === "error" ? "text-destructive" : "text-pen-green")}
              >
                {pullNotice.text}
              </p>
            ) : null}
          </section>
          <section className="flex flex-col gap-1" data-testid="code-review-meta">
            <h4 className="font-semibold text-foreground">{t("metaAuthor")}</h4>
            <p className="truncate text-muted-foreground">{pull.author}</p>
            {pull.baseRef || pull.headRef ? (
              <p className="truncate font-mono text-tertiary">{pull.baseRef ?? "…"} ← {pull.headRef ?? "…"}</p>
            ) : null}
          </section>
          <section className="flex flex-col gap-1" data-testid="code-review-reviews-summary">
            <h4 className="font-semibold text-foreground">{t("reviewsSummary")}</h4>
            <p className="text-muted-foreground">{t("reviewsCount", { count: detail.reviews.items.length })}</p>
            {detail.reviews.supported && detail.reviews.items.length > 0 ? (
              <ul className="flex flex-col gap-0.5">
                {detail.reviews.items.slice(0, 5).map((review, index) => (
                  <li key={review.id ?? index} className="flex min-w-0 items-center gap-1.5">
                    <span className="min-w-0 truncate text-muted-foreground">{review.author || "—"}</span>
                    {review.state ? <span className="ml-auto rounded-full bg-muted px-1.5 py-0.5 text-muted-foreground">{review.state}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="text-tertiary">{t("commentsCount", { count: detail.comments.length })}</p>
          </section>
        </aside>
      </div>
    </div>
  );
}

interface FileTreeDir {
  name: string;
  path: string;
  dirs: Map<string, FileTreeDir>;
  files: { file: CodeReviewFile; index: number }[];
}

function buildFileTree(files: readonly CodeReviewFile[]): FileTreeDir {
  const root: FileTreeDir = { name: "", path: "", dirs: new Map(), files: [] };
  files.forEach((file, index) => {
    const parts = file.path.split("/").filter((part) => part !== "");
    let node = root;
    for (let at = 0; at < parts.length - 1; at += 1) {
      const part = parts[at]!;
      const path = node.path ? `${node.path}/${part}` : part;
      let child = node.dirs.get(part);
      if (!child) {
        child = { name: part, path, dirs: new Map(), files: [] };
        node.dirs.set(part, child);
      }
      node = child;
    }
    node.files.push({ file, index });
  });
  return root;
}

function fileStatusBadge(status: string): { letter: string; className: string } {
  const lower = status.toLowerCase();
  if (lower === "added") return { letter: "A", className: "text-pen-green" };
  if (lower === "removed" || lower === "deleted") return { letter: "D", className: "text-pen-pink" };
  if (lower === "renamed") return { letter: "R", className: "text-pen-orange" };
  return { letter: "M", className: "text-tertiary" };
}

/** Changed files as a directory tree beside the selected file's diff. */
function FilesPanel({ files }: { files: readonly CodeReviewFile[] }) {
  const t = useMessages("codeReview", codeReviewMessages);
  const parsed = useMemo(
    () => files.map((file) => (file.patch ? parseFilePatch(file.patch) : null)),
    [files],
  );
  const firstDiff = useMemo(() => {
    const found = files.findIndex((_file, index) => parsed[index] !== null && (parsed[index]?.hunks.length ?? 0) > 0);
    return found >= 0 ? found : 0;
  }, [files, parsed]);
  const [active, setActive] = useState(firstDiff);
  const [closedDirs, setClosedDirs] = useState<Record<string, boolean>>({});
  const tree = useMemo(() => buildFileTree(files), [files]);
  const [treeWidth, setTreeWidth] = useLayoutSize("codeReviewTreeWidth", 12 * 16);
  const treeWidthStart = useRef(treeWidth);

  // A different pull request (its file list changed) starts again at its first readable diff.
  useEffect(() => { setActive(firstDiff); }, [firstDiff]);
  const current = files[active] ?? files[0];
  const currentIndex = current ? (files[active] ? active : 0) : 0;
  const parsedCurrent = current ? parsed[currentIndex] ?? null : null;

  if (!current) {
    return <p className="text-caption text-tertiary">{t("noFiles")}</p>;
  }

  const toggleDir = (path: string) => {
    setClosedDirs((currentDirs) => ({ ...currentDirs, [path]: !currentDirs[path] }));
  };

  const renderDir = (dir: FileTreeDir, depth: number): ReactNode => {
    const open = dir.path === "" || !closedDirs[dir.path];
    return (
      <div key={`dir:${dir.path}`}>
        {dir.path !== "" ? (
          <button
            type="button"
            data-testid={`code-review-dir-${dir.path}`}
            aria-expanded={open}
            onClick={() => toggleDir(dir.path)}
            className="flex w-full min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left text-caption text-muted-foreground hover:bg-hover"
            style={{ paddingLeft: 4 + depth * 12 }}
          >
            {open ? <ChevronDown className="size-3 shrink-0" aria-hidden="true" /> : <ChevronRight className="size-3 shrink-0" aria-hidden="true" />}
            {open ? <FolderOpen className="size-3 shrink-0" aria-hidden="true" /> : <Folder className="size-3 shrink-0" aria-hidden="true" />}
            <span className="min-w-0 flex-1 truncate">{dir.name}</span>
          </button>
        ) : null}
        {open ? (
          <>
            {[...dir.dirs.values()].map((child) => renderDir(child, depth + (dir.path === "" ? 0 : 1)))}
            {dir.files.map(({ file, index }) => {
              const badge = fileStatusBadge(file.status);
              const name = file.path.split("/").filter(Boolean).pop() ?? file.path;
              return (
                <button
                  key={`file:${file.path}:${index}`}
                  type="button"
                  data-testid={`code-review-file-${index}`}
                  aria-current={currentIndex === index ? "true" : undefined}
                  onClick={() => setActive(index)}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-1.5 rounded py-0.5 pr-1 text-left text-caption",
                    currentIndex === index ? "bg-sidebar-accent text-foreground" : "text-foreground hover:bg-hover",
                  )}
                  style={{ paddingLeft: 4 + (dir.path === "" ? depth : depth + 1) * 12 }}
                >
                  <span className={cn("w-3 shrink-0 text-center font-mono text-[10px] font-semibold", badge.className)}>{badge.letter}</span>
                  <span className="min-w-0 flex-1 truncate font-mono">{name}</span>
                  <span className="shrink-0 font-mono text-pen-green">+{file.additions}</span>
                  <span className="shrink-0 font-mono text-pen-pink">−{file.deletions}</span>
                </button>
              );
            })}
          </>
        ) : null}
      </div>
    );
  };

  return (
    <div
      className="flex min-h-[22rem] max-h-[min(72vh,46rem)] min-w-0 overflow-hidden rounded-md border border-border"
      data-testid="code-review-files-panel"
    >
      <div className="relative flex min-h-0 shrink-0" style={{ width: treeWidth }}>
        <nav
          aria-label={t("files", { count: files.length })}
          className="w-full overflow-y-auto border-r border-border p-1 scrollbar-visible"
          data-testid="code-review-file-tree"
        >
          {renderDir(tree, 0)}
        </nav>
        <ResizeHandle
          side="right"
          label={t("resizeFileTree")}
          onDragStart={() => { treeWidthStart.current = treeWidth; }}
          onDrag={(delta) => setTreeWidth(Math.round(Math.min(360, Math.max(144, treeWidthStart.current + delta))))}
          onStep={(delta) => setTreeWidth((current) => Math.round(Math.min(360, Math.max(144, current + delta))))}
          onDoubleClick={() => setTreeWidth(12 * 16)}
        />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-w-0 shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5 text-caption">
          <span className="min-w-0 flex-1 truncate font-mono text-foreground" data-testid="code-review-selected-file">
            {current.path}
          </span>
          {current.previousPath ? (
            <span className="min-w-0 max-w-[30%] truncate font-mono text-tertiary">← {current.previousPath}</span>
          ) : null}
          <span className="shrink-0 text-tertiary">{current.status}</span>
          <span className="shrink-0 font-mono text-pen-green">+{current.additions}</span>
          <span className="shrink-0 font-mono text-pen-pink">−{current.deletions}</span>
        </header>
        <div className="min-h-0 flex-1 overflow-auto scrollbar-visible" data-testid={`code-review-file-diff-${currentIndex}`}>
          {current.binary ? (
            <p className="px-3 py-3 text-caption text-tertiary">{t("binaryFile")}</p>
          ) : parsedCurrent && parsedCurrent.hunks.length > 0 ? (
            <>
              {current.omission ? (
                <p className="px-3 py-2 text-caption text-pen-orange">{current.omission}</p>
              ) : null}
              {parsedCurrent.hunks.map((hunk, hunkIndex) => (
                <div key={hunkIndex} className="min-w-max font-mono text-caption leading-5">
                  <div className="select-none bg-muted/50 px-2 py-0.5 text-tertiary">{hunk.head}</div>
                  {hunk.lines.map((line, lineIndex) => (
                    <DiffRow key={lineIndex} line={line} />
                  ))}
                </div>
              ))}
            </>
          ) : (
            <p className="px-3 py-3 text-caption text-tertiary">
              {current.omission ? `${current.omission} — ${t("patchMissing")}` : current.patch ? t("parseFailed") : t("patchMissing")}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function DiffRow({ line }: { line: PatchLine }) {
  return (
    <div
      data-diff-type={line.type}
      className={cn(
        "flex gap-2 px-2 whitespace-pre",
        line.type === "add" && "bg-pen-green/10 shadow-[inset_2px_0_0_var(--color-pen-green)]",
        line.type === "del" && "bg-pen-pink/10 shadow-[inset_2px_0_0_var(--color-pen-pink)]",
      )}
    >
      <span className="w-8 shrink-0 select-none text-right text-tertiary tabular-nums">{line.oldNo ?? ""}</span>
      <span className="w-8 shrink-0 select-none text-right text-tertiary tabular-nums">{line.newNo ?? ""}</span>
      <span className={cn("w-3 shrink-0 select-none", line.type === "add" ? "text-pen-green" : line.type === "del" ? "text-pen-pink" : "text-tertiary")}>
        {line.type === "add" ? "+" : line.type === "del" ? "−" : " "}
      </span>
      <span className="text-foreground">{line.text}</span>
    </div>
  );
}

/**
 * The pull request side panel shown beside a conversation bound to a pull request: status,
 * description and the file tree/diff, compact enough for a side column. It only reads.
 */
export function CodeReviewSidePanel({
  platform,
  repo,
  number,
  onClose,
}: {
  platform: CodeReviewPlatform;
  repo: string;
  number: number;
  onClose: () => void;
}) {
  const t = useMessages("codeReview", codeReviewMessages);
  const [detail, setDetail] = useState<CodeReviewPullResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"overview" | "changes">("overview");

  useEffect(() => {
    let cancelled = false;
    setDetail(null);
    setLoading(true);
    setError(null);
    setTab("overview");
    api.codeReviewPull(platform, repo, number)
      .then((res) => { if (!cancelled) setDetail(res); })
      .catch((err) => { if (!cancelled) setError(errorText(err)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [platform, repo, number]);

  const pull = detail?.pull ?? null;
  const statusLabel = pull
    ? pull.state === "merged" || pull.merged
      ? t("statusMerged")
      : pull.state === "closed"
        ? t("statusClosed")
        : pull.draft
          ? t("statusDraft")
          : t("statusOpen")
    : "";

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-col" data-testid="code-review-side">
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <h3 className="min-w-0 flex-1 truncate text-body font-semibold text-foreground">
          {pull?.title || t("sideTitle")}
        </h3>
        {pull?.url ? (
          <Button
            variant="ghost"
            size="icon"
            className="size-6 shrink-0"
            aria-label={t("openOnPlatform", { platform: PLATFORM_LABEL[platform] })}
            onClick={() => openExternalUrl(pull.url)}
          >
            <ExternalLink className="size-3" aria-hidden="true" />
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="icon"
          data-testid="code-review-side-close"
          className="size-6 shrink-0"
          aria-label={t("sideHide")}
          onClick={onClose}
        >
          <X className="size-3" aria-hidden="true" />
        </Button>
      </header>
      {loading && !pull ? (
        <p className="px-3 py-3 text-caption text-tertiary" data-testid="code-review-side-loading">{t("sideLoading")}</p>
      ) : error ? (
        <p role="alert" className="px-3 py-3 text-caption text-destructive" data-testid="code-review-side-error">
          {t("sideFailed", { error })}
        </p>
      ) : pull && detail ? (
        <>
          <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-caption text-tertiary">
            <span className="min-w-0 flex-1 truncate font-mono">{repo}#{number}</span>
            <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
              <span
                className={cn("inline-block size-2 rounded-full", statusLabel === t("statusOpen") ? "bg-pen-green" : "bg-muted-foreground")}
                aria-hidden="true"
              />
              {statusLabel}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1 border-b border-border px-3" role="tablist" aria-label={t("title")}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "overview"}
              data-testid="code-review-side-tab-overview"
              onClick={() => setTab("overview")}
              className={cn(
                "h-8 border-b-2 px-2 text-caption transition-colors",
                tab === "overview" ? "border-foreground font-medium text-foreground" : "border-transparent text-tertiary hover:text-foreground",
              )}
            >
              {t("detailTabOverview")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "changes"}
              data-testid="code-review-side-tab-changes"
              onClick={() => setTab("changes")}
              className={cn(
                "h-8 border-b-2 px-2 text-caption transition-colors",
                tab === "changes" ? "border-foreground font-medium text-foreground" : "border-transparent text-tertiary hover:text-foreground",
              )}
            >
              {t("detailTabChanges")}
            </button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-2.5 scrollbar-visible">
            {tab === "overview" ? (
              <>
                <p className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
                  <span>{pull.author}</span>
                  {pull.headRef || pull.baseRef ? (
                    <span className="font-mono text-tertiary">{pull.baseRef ?? "…"} ← {pull.headRef ?? "…"}</span>
                  ) : null}
                </p>
                {pull.body?.trim() ? (
                  <RemoteMarkdown text={pull.body.trim()} className="text-caption" />
                ) : (
                  <p className="text-caption text-tertiary">{t("noDescription")}</p>
                )}
                <p className="text-caption text-tertiary">
                  {t("reviewsCount", { count: detail.reviews.items.length })} · {t("commentsCount", { count: detail.comments.length })}
                </p>
              </>
            ) : detail.files.length === 0 ? (
              <p className="text-caption text-tertiary">{t("noFiles")}</p>
            ) : (
              <FilesPanel files={detail.files} />
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}

/** The slim strip that brings a collapsed pull request side panel back. */
export function CodeReviewSideStrip({ onClick }: { onClick: () => void }) {
  const t = useMessages("codeReview", codeReviewMessages);
  return (
    <button
      type="button"
      data-testid="code-review-side-open"
      aria-label={t("sideShow")}
      onClick={onClick}
      className="flex w-8 shrink-0 items-center justify-center border-l border-border bg-background text-tertiary hover:text-foreground"
    >
      <GitPullRequest className="size-4" aria-hidden="true" />
    </button>
  );
}

function ConfirmPublish({
  platform,
  repo,
  number,
  target,
  busy,
  onCancel,
  onConfirm,
}: {
  platform: string;
  repo: string;
  number: number;
  target:
    | { kind: "comment"; body: string; headSha: string }
    | { kind: "review"; event: ReviewEvent; body: string; draft: CodeReviewDraft; headSha: string; inlineCount: number; previewBody: string; previewInline: number }
    | { kind: "reply"; commentId: string; author: string; body: string; quote: string; headSha: string; previewBody?: string; previewInline?: number };
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useMessages("codeReview", codeReviewMessages);
  const body = target.kind === "reply" ? (target.previewBody ?? target.body) : target.kind === "review" ? target.previewBody : target.body;
  return (
    <CenterMorphModal
      open
      onOpenChange={(next) => { if (!next && !busy) onCancel(); }}
    >
      <CenterMorphModalContent
        ariaLabel={t("confirmTitle", { platform })}
        dismissible={!busy}
        showCloseButton={!busy}
        closeButtonLabel={t("cancel")}
        className="w-full max-w-md border border-border bg-card p-5 shadow-elevation-high"
      >
        <div data-testid="code-review-confirm">
          <h3 className="text-body font-semibold text-foreground">
            {t("confirmTitle", { platform })}
          </h3>
          <p className="mt-1 text-caption text-muted-foreground">
            {t("confirmDetail", { repo, number })}
          </p>
          <p className="mt-1 text-caption text-tertiary">
            {target.kind === "review"
              ? (target.event === "approve" ? t("eventApprove") : target.event === "request_changes" ? t("eventRequestChanges") : t("eventComment"))
              : target.kind === "reply"
                ? t("replyConfirm", { author: target.author || "comment" })
                : t("postComment")}
          </p>
          {body !== "" ? (
            <p
              className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 px-3 py-2 text-caption text-foreground scrollbar-visible"
              data-testid="code-review-confirm-body"
            >
              {body}
            </p>
          ) : null}
          {target.kind === "review" ? (
            <p className="mt-1.5 text-caption text-tertiary" data-testid="code-review-confirm-inline">
              {t("confirmInlineCount", { count: target.previewInline })}
            </p>
          ) : null}
          <div className="mt-4 flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" data-testid="code-review-confirm-cancel" disabled={busy} onClick={onCancel}>
              {t("cancel")}
            </Button>
            <Button size="sm" data-testid="code-review-confirm-publish" disabled={busy} onClick={onConfirm}>
              {busy ? t("publishing") : t("confirmPublish")}
            </Button>
          </div>
        </div>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
