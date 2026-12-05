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

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  GitCompare,
  Minus,
  Plus,
  RefreshCw,
  Trash2,
  Undo2,
} from "lucide-react";
import { FileDiff, type FileDiffLine } from "@/components/agents/file-diff";
import { ToolResult, ToolResultOutput } from "@/components/agents/tool-result";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { Loader } from "@/components/motion/loader";
import { Switch } from "@/components/motion/switch";
import { Table, type TableColumn } from "@/components/motion/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { api, type GitStatus } from "../api";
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
} from "./shared";
import { usePanelStrings } from "./use-panel-strings";

/** The server sends three lists the shared `GitStatus` type does not name. */
type GitView = GitStatus & { worktrees?: string[]; remotes?: string[]; stashes?: string[] };
type GitFile = GitStatus["files"][number];
type GitTab = "changes" | "branches" | "stash" | "worktrees" | "pr";

type Confirm =
  | { kind: "discard-all" }
  | { kind: "delete-branch"; name: string }
  | { kind: "force-push" }
  | { kind: "stash-drop"; index: number; name: string }
  | { kind: "worktree-remove"; path: string };

/** How many diff lines the panel draws; a huge patch scrolls instead of mounting. */
const MAX_DIFF_LINES = 2000;
const FILE_TABLE_HEIGHT = 320;
const FILE_ROW_HEIGHT = 40;

/** `stash@{2}: …` → 2, or null when the line is not a stash entry. */
function stashIndex(line: string): number | null {
  const match = /^stash@\{(\d+)\}/.exec(line);
  return match ? Number(match[1]) : null;
}

/** The one letter a reader needs: what the index says, else what the worktree says. */
function statusCode(file: GitFile): string {
  return file.index.trim() || file.worktree.trim() || "?";
}

/**
 * A unified patch into the lines `FileDiff` draws. Only the hunk bodies are
 * read: headers (`diff --git`, `index`, `---`, `+++`) and the "\ No newline"
 * marker are skipped, and anything that is not a hunk line ends the hunk, so a
 * second file in the same patch starts clean.
 */
function patchToLines(patch: string): FileDiffLine[] {
  const lines: FileDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  patch.split("\n").forEach((raw, at) => {
    if (raw.startsWith("@@")) {
      const header = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (header) {
        oldLine = Number(header[1]);
        newLine = Number(header[2]);
        inHunk = true;
      }
      return;
    }
    if (!inHunk || raw.startsWith("\\")) return;
    if (raw.startsWith("+")) {
      lines.push({ id: `line-${at}`, type: "added", newLine, content: raw.slice(1) });
      newLine += 1;
      return;
    }
    if (raw.startsWith("-")) {
      lines.push({ id: `line-${at}`, type: "removed", oldLine, content: raw.slice(1) });
      oldLine += 1;
      return;
    }
    if (raw.startsWith(" ")) {
      lines.push({ id: `line-${at}`, type: "context", oldLine, newLine, content: raw.slice(1) });
      oldLine += 1;
      newLine += 1;
      return;
    }
    inHunk = false;
  });
  return lines;
}

export function GitPanel({ cwd }: { cwd: string }) {
  const { t } = usePanelStrings();
  const [status, setStatus] = useState<GitView | null>(null);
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
  const [setUpstream, setSetUpstream] = useState(false);

  const load = useAsync<GitView>(() => api.git(cwd) as Promise<GitView>, [cwd]);
  useEffect(() => { setStatus(load.data); }, [load.data]);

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
        void run(t("gitDiscardAll"), "discard", { paths: [] });
        return;
      case "delete-branch":
        void run(t("gitDeleteBranch"), "delete-branch", { name: next.name, force: false });
        return;
      case "force-push":
        void run(t("gitForcePush"), "push", { force: true, set_upstream: setUpstream });
        return;
      case "stash-drop":
        void run(t("gitStashDrop"), "stash", { mode: "drop", index: next.index });
        return;
      case "worktree-remove":
        void run(t("gitWorktreeRemove"), "worktree-remove", { path: next.path, force: false });
        return;
    }
  }, [run, setUpstream, t]);

  const confirmTitle = (next: Confirm): string => {
    switch (next.kind) {
      case "discard-all":
        return t("gitConfirmDiscardMany", { count: status?.files.length ?? 0 });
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

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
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
        <IconButton label={t("refresh")} onClick={load.reload} disabled={working}>
          <RefreshCw className="size-icon-s" aria-hidden="true" />
        </IconButton>
      </div>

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

      <Tabs<GitTab> value={tab} onValueChange={setTab} variant="underline">
        <TabsList>
          <TabsTrigger value="changes">{t("gitChanges")}</TabsTrigger>
          <TabsTrigger value="branches">{t("gitBranches")}</TabsTrigger>
          <TabsTrigger value="stash">{t("gitStash")}</TabsTrigger>
          <TabsTrigger value="worktrees">{t("gitWorktrees")}</TabsTrigger>
          <TabsTrigger value="pr">{t("gitPullRequest")}</TabsTrigger>
        </TabsList>

        <TabsContent value="changes" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-1">
            <Button
              variant="secondary"
              size="sm"
              disabled={working || status.files.length === 0}
              onClick={() => void run(t("gitStageAll"), "stage", { paths: [] })}
            >
              {t("gitStageAll")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={working || status.files.length === 0}
              onClick={() => void run(t("gitUnstageAll"), "unstage", { paths: [] })}
            >
              {t("gitUnstageAll")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={working || status.files.length === 0}
              onClick={() => setConfirm({ kind: "discard-all" })}
              className="text-destructive"
            >
              {t("gitDiscardAll")}
            </Button>
          </div>

          {status.files.length === 0 ? (
            <PanelEmpty>{t("gitClean")}</PanelEmpty>
          ) : (
            <FileTable
              files={status.files}
              busy={working}
              onStage={(path) => void run(t("gitStage"), "stage", { paths: [path] })}
              onUnstage={(path) => void run(t("gitUnstage"), "unstage", { paths: [path] })}
              onDiscard={(path) => void run(t("gitDiscard"), "discard", { paths: [path] })}
              onDiff={(path, staged) => setDiff({ path, staged })}
            />
          )}

          {diff ? (
            <DiffView
              cwd={cwd}
              path={diff.path}
              staged={diff.staged}
              onClose={() => setDiff(null)}
            />
          ) : null}

          <div className="flex flex-col gap-2">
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
              classNames={{ field: "h-8 rounded-md", input: "text-body" }}
            />
            <Button
              size="sm"
              disabled={working}
              onClick={() => void commit()}
              className="self-start"
            >
              {t("gitCommit")}
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-1">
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
              onClick={() => void run(t("gitPush"), "push", { set_upstream: setUpstream })}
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
          <Switch
            checked={setUpstream}
            onCheckedChange={setSetUpstream}
            disabled={working}
            label={t("gitPushUpstream")}
          />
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

function FileTable({ files, busy, onStage, onUnstage, onDiscard, onDiff }: {
  files: GitFile[];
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
      cell: (file) => (
        <span className="flex min-w-0 items-center gap-2">
          <span className="w-3 shrink-0 font-mono text-warning">{statusCode(file)}</span>
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="min-w-0 truncate">{file.path}</span>
            </TooltipTrigger>
            <TooltipContent side="top">{file.path}</TooltipContent>
          </Tooltip>
        </span>
      ),
      sortValue: (file) => file.path,
    },
    {
      key: "actions",
      header: t("gitActions"),
      align: "right",
      cell: (file) => (
        <RowActions
          file={file}
          busy={busy}
          onStage={onStage}
          onUnstage={onUnstage}
          onDiscard={onDiscard}
          onDiff={onDiff}
        />
      ),
      width: "112px",
    },
  ], [busy, onDiff, onDiscard, onStage, onUnstage, t]);

  return (
    <Table
      data={files}
      columns={columns}
      getRowId={(file) => file.path}
      rowHeight={FILE_ROW_HEIGHT}
      height={FILE_TABLE_HEIGHT}
      className="rounded-md"
    />
  );
}

function RowActions({ file, busy, onStage, onUnstage, onDiscard, onDiff }: {
  file: GitFile;
  busy: boolean;
  onStage: (path: string) => void;
  onUnstage: (path: string) => void;
  onDiscard: (path: string) => void;
  onDiff: (path: string, staged: boolean) => void;
}) {
  const { t } = usePanelStrings();
  const staged = file.index.trim() !== "";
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
      {/* Row-level discard: arm once, confirm within three seconds. */}
      <ConfirmIconButton
        label={t("gitDiscard")}
        confirmLabel={t("gitConfirmArm")}
        disabled={busy}
        onConfirm={() => onDiscard(file.path)}
      >
        <Undo2 className="size-icon-s" aria-hidden="true" />
      </ConfirmIconButton>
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
    <div className="flex flex-col gap-1">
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
