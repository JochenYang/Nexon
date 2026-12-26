"use client";

/**
 * The Git panel: status, and every write the server offers.
 *
 * Two rules shape this file.
 *
 * 1. Destructive writes ask twice. `discard` on one row arms its own button
 *    (`ConfirmIconButton`, three seconds to confirm); the wide ones —
 *    discarding everything, deleting a branch, force pushing, dropping a stash,
 *    removing a worktree — open the beUI approval card (`ConfirmCard`), which
 *    names what is lost. No destructive action runs on a single click.
 * 2. A write answers with the new status, so the list redraws from the
 *    server's own view instead of a guess; a failure shows the server's
 *    (already redacted) error and re-reads the status.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  GitCompare,
  Minus,
  Plus,
  RefreshCw,
  Trash2,
  Undo2,
} from "lucide-react";
import { FileDiff } from "@/components/agents/file-diff";
import { ToolResult, ToolResultOutput } from "@/components/agents/tool-result";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { Loader } from "@/components/motion/loader";
import { Table, type TableColumn } from "@/components/motion/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { patchToLines } from "@/lib/patch";
import { storeWithCacheBudget } from "@/lib/cache-budget";
import { cn } from "@/lib/utils";
import { api, type GitStatus } from "../api";
import { GitCommitGraph } from "./git-commit-graph";
import {
  ConfirmCard,
  ConfirmIconButton,
  IconButton,
  PanelEmpty,
  PanelError,
  PanelLoading,
  SectionTitle,
  errorText,
  useAsync,
  useFilledHeight,
} from "./shared";
import { usePanelStrings } from "./use-panel-strings";

/** The server sends three lists the shared `GitStatus` type does not name. */
type GitView = GitStatus & { worktrees?: string[]; remotes?: string[]; stashes?: string[] };
type GitFile = GitStatus["files"][number];
type GitTab = "changes" | "graph" | "branches" | "stash" | "worktrees" | "pr";

type Confirm =
  | { kind: "discard-all" }
  | { kind: "delete-branch"; name: string }
  | { kind: "force-push" }
  | { kind: "stash-drop"; index: number; name: string }
  | { kind: "worktree-remove"; path: string };

/** How many diff lines the panel draws; a huge patch scrolls instead of mounting. */
const MAX_DIFF_LINES = 2000;
const FILE_ROW_HEIGHT = 32;
const GIT_STATUS_CACHE_LIMIT = 16;

/** The last status read for a folder, so reopening the Git panel shows it at once. */
const gitStatusCache = new Map<string, GitView>();

/** Prime the panel's cache from the app's session prefetch; the panel then opens without a wait. */
export function primeGitStatus(cwd: string, status: GitStatus): void {
  storeWithCacheBudget(gitStatusCache, cwd, status as GitView, { maxEntries: GIT_STATUS_CACHE_LIMIT });
}

/** What each status letter is painted in: a list of one colour says nothing about what changed. */
const STATUS_TONE: Record<string, string> = {
  A: "text-pen-green",
  D: "text-pen-pink",
  M: "text-warning",
  R: "text-pen-blue",
  "!": "text-pen-pink",
};

/** `stash@{2}: …` → 2, or null when the line is not a stash entry. */
function stashIndex(line: string): number | null {
  const match = /^stash@\{(\d+)\}/.exec(line);
  return match ? Number(match[1]) : null;
}

/** `git status --short`'s two columns, each as it is: the index first, then the worktree. */
function statusColumns(file: GitFile): [string, string] {
  return [file.index.trim(), file.worktree.trim()];
}

/** An untracked file: git marks both columns with `?`. */
function isUntracked(file: GitFile): boolean {
  const [index, worktree] = statusColumns(file);
  return index === "?" || worktree === "?";
}

/** Whether the index holds a change for this file: something is staged. */
function isStaged(file: GitFile): boolean {
  const [index] = statusColumns(file);
  return index !== "" && !isUntracked(file);
}

/** Whether the worktree differs from the index: something is not staged, or untracked. */
function isUnstaged(file: GitFile): boolean {
  const [, worktree] = statusColumns(file);
  return worktree !== "";
}

export function GitPanel({ cwd, refreshKey = 0 }: { cwd: string; refreshKey?: number }) {
  const { t } = usePanelStrings();
  const [status, setStatus] = useState<GitView | null>(() => gitStatusCache.get(cwd) ?? null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [output, setOutput] = useState<{ title: string; text: string } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [tab, setTab] = useState<GitTab>("changes");
  const [diff, setDiff] = useState<{ path: string; staged: boolean } | null>(null);
  const [message, setMessage] = useState("");
  const [messageError, setMessageError] = useState(false);
  const [branchName, setBranchName] = useState("");
  const [worktreePath, setWorktreePath] = useState("");
  const [worktreeBranch, setWorktreeBranch] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prBase, setPrBase] = useState("");

  const load = useAsync<GitView>(() => api.git(cwd) as Promise<GitView>, [cwd]);
  useEffect(() => {
    if (load.data) {
      storeWithCacheBudget(gitStatusCache, cwd, load.data, { maxEntries: GIT_STATUS_CACHE_LIMIT });
      setStatus(load.data);
    }
  }, [cwd, load.data]);
  // Switching folders must not leave the previous repository's rows on screen while the new
  // status is on its way; a cached status for the new folder is shown immediately.
  useEffect(() => {
    setStatus(gitStatusCache.get(cwd) ?? null);
  }, [cwd]);
  const commits = useAsync(
    () => (tab === "graph" ? api.gitCommits(cwd, 100) : Promise.resolve(null)),
    [cwd, tab === "graph"],
  );

  // The folder changes under the panel when a turn writes to it or a shell does; the app bumps the
  // key then. A write of the panel's own answers with the new status, so a read that starts while
  // one is in flight is put off until it ends rather than racing it.
  const seenRefresh = useRef(refreshKey);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const refreshLater = useRef(false);
  useEffect(() => {
    if (seenRefresh.current === refreshKey) return;
    seenRefresh.current = refreshKey;
    if (busyRef.current) refreshLater.current = true;
    else load.reload();
  }, [refreshKey, load]);
  useEffect(() => {
    if (busy !== null || !refreshLater.current) return;
    refreshLater.current = false;
    load.reload();
  }, [busy, load]);

  /** One write: the server's status redraws the list, its error shows as it is. */
  const run = useCallback(async (label: string, action: string, body: Record<string, unknown> = {}) => {
    setBusy(action);
    setFailure(null);
    try {
      const result = await api.gitOp(cwd, action, body);
      if (result.status) setStatus(result.status as GitView);
      if (result.ok === false) {
        setFailure(result.error ?? "");
        return false;
      }
      setOutput(result.output ? { title: label, text: result.output } : null);
      return true;
    } catch (error) {
      setFailure(errorText(error));
      // The failed write may still have changed something; read the status again.
      try {
        setStatus(await api.git(cwd) as GitView);
      } catch {
        // The panel keeps the list it had.
      }
      return false;
    } finally {
      setBusy(null);
    }
  }, [cwd]);

  const commit = useCallback(async () => {
    if (!message.trim()) {
      setMessageError(true);
      return;
    }
    setMessageError(false);
    if (await run(t("gitCommit"), "commit", { message })) setMessage("");
  }, [message, run, t]);

  const applyConfirm = useCallback((next: Confirm) => {
    switch (next.kind) {
      case "discard-all":
        // Only what is not staged: the staged group keeps its changes, so the paths are named.
        void run(t("gitDiscardAll"), "discard", {
          paths: (status?.files ?? []).filter(isUnstaged).map((file) => file.path),
        });
        return;
      case "delete-branch":
        void run(t("gitDeleteBranch"), "delete-branch", { name: next.name, force: false });
        return;
      case "force-push":
        void run(t("gitForcePush"), "push", { force: true });
        return;
      case "stash-drop":
        void run(t("gitStashDrop"), "stash", { mode: "drop", index: next.index });
        return;
      case "worktree-remove":
        void run(t("gitWorktreeRemove"), "worktree-remove", { path: next.path, force: false });
        return;
    }
  }, [run, status, t]);

  const confirmTitle = (next: Confirm): string => {
    switch (next.kind) {
      case "discard-all":
        return t("gitConfirmDiscardMany", {
          count: (status?.files ?? []).filter(isUnstaged).length,
        });
      case "delete-branch":
        return t("gitConfirmDeleteBranch", { name: next.name });
      case "force-push":
        return t("gitConfirmForcePush", { upstream: status?.upstream || t("gitNoUpstream") });
      case "stash-drop":
        return t("gitConfirmStashDrop", { name: next.name });
      case "worktree-remove":
        return t("gitConfirmWorktreeRemove", { path: next.path });
    }
  };

  if (load.loading && !status) return <PanelLoading />;
  if (load.error && !status) return <PanelError message={load.error} onRetry={load.reload} />;
  if (!status) return <PanelEmpty>{t("gitNoRepo")}</PanelEmpty>;
  if (!status.root) return <PanelEmpty>{t("gitNoRepo")}</PanelEmpty>;

  const working = busy !== null;
  const hasRemote = (status.remotes?.length ?? 0) > 0;
  const staged = status.files.filter(isStaged);
  const unstaged = status.files.filter(isUnstaged);

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex shrink-0 items-center gap-2">
        <div className="min-w-0 flex-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <p className="truncate text-body font-medium text-foreground">
                {status.branch || "—"}
              </p>
            </TooltipTrigger>
            <TooltipContent side="top">{status.branch}</TooltipContent>
          </Tooltip>
          <p className="truncate text-caption text-tertiary">
            {status.upstream
              ? `${status.upstream} · ${t("gitAheadBehind", { ahead: status.ahead, behind: status.behind })}`
              : t("gitNoUpstream")}
          </p>
        </div>
        {working ? <Loader variant="dots" size={16} label={t("working")} /> : null}
        <IconButton label={t("refresh")} onClick={load.reload} disabled={working} testId="git-refresh">
          <RefreshCw className="size-icon-s" aria-hidden="true" />
        </IconButton>
      </div>

      {/* Syncing with the remote belongs to the branch, not to one list of files, so it sits under
          the branch and above the tabs: it is reachable from every tab and leaves the lists the
          height that is left. Only what can work is shown: without a remote there is nothing to
          pull from or push to, and without an upstream branch git refuses both. Setting an
          upstream needs the remote and branch named, which the service does not pass yet. */}
      {hasRemote && status.upstream ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1" data-testid="git-sync">
          <Button
            variant="secondary"
            size="sm"
            disabled={working}
            onClick={() => void run(t("gitPull"), "pull")}
          >
            {t("gitPull")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={working}
            onClick={() => void run(t("gitPush"), "push", {})}
          >
            {t("gitPush")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={working}
            onClick={() => setConfirm({ kind: "force-push" })}
            className="text-destructive"
          >
            {t("gitForcePush")}
          </Button>
        </div>
      ) : null}

      {failure ? <PanelError message={failure} /> : null}
      {confirm ? (
        <ConfirmCard
          title={confirmTitle(confirm)}
          confirmLabel={t("confirm")}
          busy={working}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const next = confirm;
            setConfirm(null);
            applyConfirm(next);
          }}
        />
      ) : null}

      <Tabs<GitTab> value={tab} onValueChange={setTab} variant="underline" className="flex min-h-0 flex-1 flex-col">
        <TabsList>
          <TabsTrigger value="changes">{t("gitChanges")}</TabsTrigger>
          <TabsTrigger value="graph">{t("gitGraph")}</TabsTrigger>
          <TabsTrigger value="branches">{t("gitBranches")}</TabsTrigger>
          <TabsTrigger value="stash">{t("gitStash")}</TabsTrigger>
          <TabsTrigger value="worktrees">{t("gitWorktrees")}</TabsTrigger>
          {/* A pull request is opened against a remote: without one there is nothing to open it on. */}
          {hasRemote ? <TabsTrigger value="pr">{t("gitPullRequest")}</TabsTrigger> : null}
        </TabsList>

        <TabsContent value="changes" className="flex min-h-0 flex-1 flex-col gap-4">
          {/* The commit is the reason the lists exist, so it is the first thing on the tab: write
              the message, press the button, then look at what the lists say. */}
          <div className="flex shrink-0 items-end gap-2" data-testid="git-commit">
            <Input
              label={t("gitCommitMessage")}
              value={message}
              onChange={(value) => {
                setMessage(value);
                if (messageError && value.trim()) setMessageError(false);
              }}
              error={messageError ? t("gitCommitRequired") : undefined}
              disabled={working}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                void commit();
              }}
              classNames={{ root: "min-w-0 flex-1", field: "h-8 rounded-md", input: "text-body" }}
            />
            <Button
              size="sm"
              disabled={working}
              onClick={() => void commit()}
              className="h-8 shrink-0"
            >
              {t("gitCommit")}
            </Button>
          </div>

          {status.files.length === 0 ? (
            <PanelEmpty>{t("gitClean")}</PanelEmpty>
          ) : (
            <>
              {/* What is staged and what is not are two lists, each with the actions that apply to
                  it: a file changed in both shows in both, as `git status` reports it. */}
              <FileGroup title={t("gitStaged")} count={staged.length} empty={t("gitStagedEmpty")}
                actions={
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={working || staged.length === 0}
                    onClick={() => void run(t("gitUnstageAll"), "unstage", { paths: [] })}
                  >
                    {t("gitUnstageAll")}
                  </Button>
                }
              >
                <FileTable
                  files={staged}
                  kind="staged"
                  busy={working}
                  onStage={(path) => void run(t("gitStage"), "stage", { paths: [path] })}
                  onUnstage={(path) => void run(t("gitUnstage"), "unstage", { paths: [path] })}
                  onDiscard={(path) => void run(t("gitDiscard"), "discard", { paths: [path] })}
                  onDiff={(path, staged) => setDiff({ path, staged })}
                />
              </FileGroup>
              <FileGroup title={t("gitUnstaged")} count={unstaged.length} empty={t("gitUnstagedEmpty")}
                actions={
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={working || unstaged.length === 0}
                      onClick={() => void run(t("gitStageAll"), "stage", { paths: [] })}
                    >
                      {t("gitStageAll")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={working || unstaged.length === 0}
                      onClick={() => setConfirm({ kind: "discard-all" })}
                      className="text-destructive"
                    >
                      {t("gitDiscardAll")}
                    </Button>
                  </>
                }
              >
                <FileTable
                  files={unstaged}
                  kind="unstaged"
                  busy={working}
                  onStage={(path) => void run(t("gitStage"), "stage", { paths: [path] })}
                  onUnstage={(path) => void run(t("gitUnstage"), "unstage", { paths: [path] })}
                  onDiscard={(path) => void run(t("gitDiscard"), "discard", { paths: [path] })}
                  onDiff={(path, staged) => setDiff({ path, staged })}
                />
              </FileGroup>
            </>
          )}

          {diff ? (
            <DiffView
              cwd={cwd}
              path={diff.path}
              staged={diff.staged}
              onClose={() => setDiff(null)}
            />
          ) : null}
        </TabsContent>

        <TabsContent value="graph" className="flex min-h-0 flex-1 flex-col gap-3">
          {commits.loading ? <PanelLoading /> : null}
          {commits.error ? <PanelError message={errorText(commits.error)} /> : null}
          {commits.data && !commits.data.ok ? <PanelError message={commits.data.error} /> : null}
          {commits.data?.ok && commits.data.commits.length === 0 ? <PanelEmpty>{t("gitGraphEmpty")}</PanelEmpty> : null}
          {commits.data?.ok && commits.data.commits.length > 0 ? <GitCommitGraph commits={commits.data.commits} /> : null}
          {commits.data?.truncated ? <p className="shrink-0 text-caption text-tertiary">{t("gitGraphTruncated")}</p> : null}
        </TabsContent>

        <TabsContent value="branches" className="flex flex-col gap-3">
          <div className="flex flex-col gap-2">
            <Input
              label={t("gitBranchName")}
              value={branchName}
              onChange={setBranchName}
              disabled={working}
              classNames={{ field: "h-8 rounded-md", input: "text-body" }}
            />
            <Button
              size="sm"
              disabled={working || !branchName.trim()}
              onClick={() => {
                const name = branchName.trim();
                if (!name) return;
                void run(t("gitNewBranch"), "branch", { name }).then((ok) => {
                  if (ok) setBranchName("");
                });
              }}
              className="self-start"
            >
              {t("gitCreate")}
            </Button>
          </div>
          <ul className="flex flex-col gap-1">
            {status.branches.map((name) => (
              <li key={name} className="flex items-center gap-1">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="min-w-0 flex-1 truncate font-mono text-caption">{name}</span>
                  </TooltipTrigger>
                  <TooltipContent side="top">{name}</TooltipContent>
                </Tooltip>
                {name === status.branch ? (
                  <span className="shrink-0 text-caption text-tertiary">{t("gitCurrent")}</span>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={working}
                    onClick={() => void run(t("gitCheckout"), "checkout", { ref: name })}
                  >
                    {t("gitCheckout")}
                  </Button>
                )}
                <IconButton
                  label={t("gitDeleteBranch")}
                  disabled={working || name === status.branch}
                  onClick={() => setConfirm({ kind: "delete-branch", name })}
                >
                  <Trash2 className="size-icon-s" aria-hidden="true" />
                </IconButton>
              </li>
            ))}
          </ul>
        </TabsContent>

        <TabsContent value="stash" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-1">
            <Button
              variant="secondary"
              size="sm"
              disabled={working}
              onClick={() => void run(t("gitStashPush"), "stash", { mode: "push" })}
            >
              {t("gitStashPush")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={working || (status.stashes?.length ?? 0) === 0}
              onClick={() => void run(t("gitStashPop"), "stash", { mode: "pop" })}
            >
              {t("gitStashPop")}
            </Button>
          </div>
          {(status.stashes?.length ?? 0) === 0 ? (
            <PanelEmpty>{t("gitNoStash")}</PanelEmpty>
          ) : (
            <ul className="flex flex-col gap-1">
              {(status.stashes ?? []).map((line) => {
                const index = stashIndex(line);
                return (
                  <li key={line} className="flex items-center gap-1">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="min-w-0 flex-1 truncate font-mono text-caption">{line}</span>
                      </TooltipTrigger>
                      <TooltipContent side="top">{line}</TooltipContent>
                    </Tooltip>
                    <IconButton
                      label={t("gitStashDrop")}
                      disabled={working || index === null}
                      onClick={() => index !== null && setConfirm({ kind: "stash-drop", index, name: line })}
                    >
                      <Trash2 className="size-icon-s" aria-hidden="true" />
                    </IconButton>
                  </li>
                );
              })}
            </ul>
          )}
        </TabsContent>

        <TabsContent value="worktrees" className="flex flex-col gap-3">
          <div className="flex flex-col gap-2">
            <Input
              label={t("gitWorktreePath")}
              value={worktreePath}
              onChange={setWorktreePath}
              disabled={working}
              classNames={{ field: "h-8 rounded-md", input: "text-body" }}
            />
            <Input
              label={t("gitWorktreeBranch")}
              value={worktreeBranch}
              onChange={setWorktreeBranch}
              disabled={working}
              classNames={{ field: "h-8 rounded-md", input: "text-body" }}
            />
            <Button
              size="sm"
              disabled={working || !worktreePath.trim() || !worktreeBranch.trim()}
              onClick={() => {
                void run(t("gitWorktreeAdd"), "worktree-add", {
                  path: worktreePath.trim(),
                  branch: worktreeBranch.trim(),
                  create: true,
                }).then((ok) => {
                  if (ok) {
                    setWorktreePath("");
                    setWorktreeBranch("");
                  }
                });
              }}
              className="self-start"
            >
              {t("gitWorktreeAdd")}
            </Button>
          </div>
          {(status.worktrees?.length ?? 0) === 0 ? (
            <PanelEmpty>{t("gitNoWorktrees")}</PanelEmpty>
          ) : (
            <ul className="flex flex-col gap-1">
              {(status.worktrees ?? []).map((path) => (
                <li key={path} className="flex items-center gap-1">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="min-w-0 flex-1 truncate font-mono text-caption">{path}</span>
                    </TooltipTrigger>
                    <TooltipContent side="top">{path}</TooltipContent>
                  </Tooltip>
                  <IconButton
                    label={t("gitWorktreeRemove")}
                    disabled={working}
                    onClick={() => setConfirm({ kind: "worktree-remove", path })}
                  >
                    <Trash2 className="size-icon-s" aria-hidden="true" />
                  </IconButton>
                </li>
              ))}
            </ul>
          )}
        </TabsContent>

        <TabsContent value="pr" className="flex flex-col gap-2">
          <Input
            label={t("gitPrTitle")}
            value={prTitle}
            onChange={setPrTitle}
            disabled={working}
            classNames={{ field: "h-8 rounded-md", input: "text-body" }}
          />
          <Input
            label={t("gitPrBody")}
            value={prBody}
            onChange={setPrBody}
            disabled={working}
            classNames={{ field: "h-8 rounded-md", input: "text-body" }}
          />
          <Input
            label={t("gitPrBase")}
            value={prBase}
            onChange={setPrBase}
            disabled={working}
            classNames={{ field: "h-8 rounded-md", input: "text-body" }}
          />
          <Button
            size="sm"
            disabled={working || !prTitle.trim()}
            onClick={() => {
              void run(t("gitPrCreate"), "pr", {
                title: prTitle.trim(),
                body: prBody.trim() || undefined,
                base: prBase.trim() || undefined,
              }).then((ok) => {
                if (ok) {
                  setPrTitle("");
                  setPrBody("");
                  setPrBase("");
                }
              });
            }}
            className="self-start"
          >
            {t("gitPrCreate")}
          </Button>
        </TabsContent>
      </Tabs>

      {output ? (
        <ToolResult
          tool="git"
          title={output.title}
          status="success"
          defaultOpen
          maxHeight={160}
          copyText={output.text}
        >
          <ToolResultOutput language="bash">{output.text}</ToolResultOutput>
        </ToolResult>
      ) : null}
    </div>
  );
}

/** One list of files with its count and the actions that apply to that list alone. */
function FileGroup({ title, count, empty, actions, children }: {
  title: string;
  count: number;
  empty: string;
  actions: ReactNode;
  children: ReactNode;
}) {
  return (
    // A group with files takes a share of the height the tab has left; an empty one only takes
    // its own line, so the list that has files gets the room.
    <section className={cn("flex flex-col gap-2", count > 0 && "min-h-0 flex-1")}>
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        <SectionTitle className="min-w-0 flex-1">{title} · {count}</SectionTitle>
        {actions}
      </div>
      {count === 0 ? <PanelEmpty>{empty}</PanelEmpty> : children}
    </section>
  );
}

function FileTable({ files, kind, busy, onStage, onUnstage, onDiscard, onDiff }: {
  files: GitFile[];
  /** Which list this is: the row actions are the ones that move a file out of it. */
  kind: "staged" | "unstaged";
  busy: boolean;
  onStage: (path: string) => void;
  onUnstage: (path: string) => void;
  onDiscard: (path: string) => void;
  onDiff: (path: string, staged: boolean) => void;
}) {
  const { t } = usePanelStrings();
  const columns: TableColumn<GitFile>[] = useMemo(() => [
    {
      key: "path",
      header: t("gitFile"),
      cell: (file) => {
        const [index, worktree] = statusColumns(file);
        // The name is what a person scans for; where it lives is quieter, and both are in the tip.
        const slash = file.path.lastIndexOf("/");
        const folder = slash < 0 ? "" : file.path.slice(0, slash + 1);
        const name = slash < 0 ? file.path : file.path.slice(slash + 1);
        return (
          <span className="flex min-w-0 items-center gap-2">
            {/* `git status --short`'s own two columns, in its order: the index, then the worktree.
                A blank column is a space, so the letters line up down the list. */}
            <span className="flex shrink-0 font-mono" data-testid="git-status-code">
              <span className={cn("w-2", STATUS_TONE[index] ?? "text-tertiary")}>{index || " "}</span>
              <span className={cn("w-2", STATUS_TONE[worktree] ?? "text-tertiary")}>{worktree || " "}</span>
            </span>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="flex min-w-0 flex-1 items-baseline gap-1">
                  {/* Folder first, name last: at a narrow width the name is the part that must
                      stay readable, and the folder yields first. The tip carries the full path. */}
                  {folder ? <span className="min-w-0 max-w-[45%] shrink truncate text-tertiary">{folder}</span> : null}
                  <span className="min-w-0 truncate text-foreground">{name}</span>
                </span>
              </TooltipTrigger>
              <TooltipContent side="top">{file.path}</TooltipContent>
            </Tooltip>
          </span>
        );
      },
      sortValue: (file) => file.path,
    },
    {
      key: "actions",
      header: t("gitActions"),
      align: "right",
      cell: (file) => (
        <RowActions
          file={file}
          kind={kind}
          busy={busy}
          onStage={onStage}
          onUnstage={onUnstage}
          onDiscard={onDiscard}
          onDiff={onDiff}
        />
      ),
      width: "112px",
    },
  ], [busy, kind, onDiff, onDiscard, onStage, onUnstage, t]);

  // The table takes the height its group was given, down to a header and three rows.
  const { ref, height } = useFilledHeight(FILE_ROW_HEIGHT * 4);
  return (
    <div ref={ref} className="min-h-0 flex-1">
      <Table
        data={files}
        columns={columns}
        getRowId={(file) => file.path}
        rowHeight={FILE_ROW_HEIGHT}
        height={height}
        className="rounded-md"
      />
    </div>
  );
}

function RowActions({ file, kind, busy, onStage, onUnstage, onDiscard, onDiff }: {
  file: GitFile;
  kind: "staged" | "unstaged";
  busy: boolean;
  onStage: (path: string) => void;
  onUnstage: (path: string) => void;
  onDiscard: (path: string) => void;
  onDiff: (path: string, staged: boolean) => void;
}) {
  const { t } = usePanelStrings();
  const staged = kind === "staged";
  return (
    <span className="flex items-center justify-end gap-1">
      <IconButton
        label={staged ? t("gitUnstage") : t("gitStage")}
        disabled={busy}
        onClick={() => (staged ? onUnstage(file.path) : onStage(file.path))}
      >
        {staged ? (
          <Minus className="size-icon-s" aria-hidden="true" />
        ) : (
          <Plus className="size-icon-s" aria-hidden="true" />
        )}
      </IconButton>
      <IconButton label={t("gitDiff")} disabled={busy} onClick={() => onDiff(file.path, staged)}>
        <GitCompare className="size-icon-s" aria-hidden="true" />
      </IconButton>
      {/* Discard belongs to what is not staged; the staged list keeps its changes. Row-level:
          arm once, confirm within three seconds. */}
      {staged ? null : (
        <ConfirmIconButton
          label={t("gitDiscard")}
          confirmLabel={t("gitConfirmArm")}
          disabled={busy}
          onConfirm={() => onDiscard(file.path)}
        >
          <Undo2 className="size-icon-s" aria-hidden="true" />
        </ConfirmIconButton>
      )}
    </span>
  );
}

function DiffView({ cwd, path, staged, onClose }: {
  cwd: string;
  path: string;
  staged: boolean;
  onClose: () => void;
}) {
  const { t } = usePanelStrings();
  const state = useAsync(() => api.gitDiff(cwd, path, staged), [cwd, path, staged]);
  const lines = useMemo(() => patchToLines(state.data?.patch ?? ""), [state.data]);
  return (
    <div className="flex shrink-0 flex-col gap-1">
      <div className="flex items-center gap-1">
        <SectionTitle className="min-w-0 flex-1 truncate">{path}</SectionTitle>
        <Button variant="ghost" size="sm" onClick={onClose}>{t("cancel")}</Button>
      </div>
      {state.loading ? <PanelLoading /> : null}
      {state.error ? <PanelError message={state.error} onRetry={state.reload} /> : null}
      {!state.loading && !state.error && lines.length === 0 ? (
        <PanelEmpty>{t("gitNoDiff")}</PanelEmpty>
      ) : null}
      {lines.length > 0 ? (
        <>
          <FileDiff
            file={path}
            lines={lines.slice(0, MAX_DIFF_LINES)}
            status="complete"
            language="text"
            maxHeight={240}
          />
          {lines.length > MAX_DIFF_LINES ? (
            <p className="text-caption text-tertiary">{t("gitDiffCut", { count: MAX_DIFF_LINES })}</p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
