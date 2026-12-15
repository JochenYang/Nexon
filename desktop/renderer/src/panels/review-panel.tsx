"use client";

/**
 * The Review panel: what changed, file by file and block by block.
 *
 * Four sources say what "changed" means — the working folder, the index, the
 * conversation's own turn, and the branch against its base — and the panel
 * reads all four so the source menu can show how many files each one holds.
 *
 * Two rules shape the file.
 *
 * 1. A destructive write asks twice. Restoring a file or a block arms its own
 *    button (`ConfirmIconButton`, three seconds to confirm); the wide one —
 *    restoring everything in the source — does the same on the bulk pill. No
 *    destructive action runs on a single click.
 * 2. A write answers with the new status, so the panel re-reads its sources
 *    instead of guessing what the folder looks like now. The sources a person
 *    cannot write to (a turn's history, a branch difference) say so and keep
 *    their actions disabled.
 *
 * The diff is drawn here rather than with the library's `FileDiff`: the blocks
 * carry their own actions, the lines wrap by themselves and follow the column's
 * width, and a view can be unified or split.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  FileText,
  Inbox,
  Loader2,
  Lock,
  Minus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Rows3,
  Undo2,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import { Button } from "@/components/motion/button";
import { cn } from "@/lib/utils";
import {
  hunkPatch,
  parseFilePatch,
  patchCounts,
  type FilePatch,
  type PatchHunk,
  type PatchLine,
} from "@/lib/review-patch";
import { api, type ReviewSource } from "../api";
import { ConfirmIconButton, IconButton, PanelLoading, errorText, useAsync } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

/** How long a note stays under the toolbar before it goes away. */
const NOTE_MS = 3000;

const SOURCES: ReviewSource[] = ["unstaged", "staged", "turn", "branch"];
const SOURCE_LABEL: Record<ReviewSource, string> = {
  unstaged: "reviewSourceUnstaged",
  staged: "reviewSourceStaged",
  turn: "reviewSourceTurn",
  branch: "reviewSourceBranch",
};
const SOURCE_EMPTY: Record<ReviewSource, [string, string]> = {
  unstaged: ["reviewEmptyUnstaged", "reviewEmptyUnstagedDesc"],
  staged: ["reviewEmptyStaged", "reviewEmptyStagedDesc"],
  turn: ["reviewEmptyTurn", "reviewEmptyTurnDesc"],
  branch: ["reviewEmptyBranch", "reviewEmptyBranchDesc"],
};

type FileView = {
  path: string;
  name: string;
  dir: string;
  patch: FilePatch;
  added: number;
  removed: number;
  binary: boolean;
  untracked: boolean;
};

type Listing = {
  files: FileView[];
  /** "" when the folder is not a repository; only the Git sources know. */
  root: string;
  /** The base a branch was compared with, null when there is none. */
  base: string | null;
  /** The folder holds more changed files than the listing carries. */
  truncated: boolean;
};

function viewOf(filePath: string, patch: FilePatch, counts?: { added: number; removed: number }, untracked = false): FileView {
  const own = patchCounts(patch);
  const slash = filePath.lastIndexOf("/");
  return {
    path: filePath,
    name: slash < 0 ? filePath : filePath.slice(slash + 1),
    dir: slash < 0 ? "" : filePath.slice(0, slash),
    patch,
    added: counts?.added ?? own.added,
    removed: counts?.removed ?? own.removed,
    binary: patch.binary,
    untracked,
  };
}

export function ReviewPanel({ cwd, sessionId, source, onSourceChange, onOpenGit, refreshKey = 0 }: {
  cwd: string;
  sessionId: string | null;
  source: ReviewSource;
  onSourceChange: (next: ReviewSource) => void;
  /** The Git panel, where a commit is written; the review panel only points at it. */
  onOpenGit?: () => void;
  /** Bumped by the app when the folder may have changed under the panel. */
  refreshKey?: number;
}) {
  const { t } = usePanelStrings();
  const [mode, setMode] = useState<"unified" | "split">("unified");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const load = useCallback(async (which: ReviewSource): Promise<Listing> => {
    if (which === "turn") {
      if (!sessionId) return { files: [], root: "", base: null, truncated: false };
      const data = await api.changes(sessionId);
      // The turn's list names the files and their counts but carries no patch for a file the turn
      // added, so each file's diff is asked for on its own — as the thread's change card does.
      const files = await Promise.all(data.files.map(async (file) => {
        let patch = "";
        try {
          patch = (await api.sessionDiff(sessionId, file.path)).patch;
        } catch {
          // A file whose diff cannot be read is still listed, with the counts the service gave.
          patch = "";
        }
        return viewOf(file.path, parseFilePatch(patch), { added: file.added, removed: file.deleted });
      }));
      return { files, root: "", base: null, truncated: false };
    }
    const listing = await api.gitReview(cwd, which);
    return {
      root: listing.root,
      base: listing.base,
      truncated: listing.truncated,
      // The service's path is the row's name and the path a write names: a patch header may spell
      // a non-ASCII name in git's octal escapes, which the service has already decoded.
      files: listing.files.map((file) => viewOf(file.path, parseFilePatch(file.patch), undefined, file.untracked)),
    };
  }, [cwd, sessionId]);

  // Every source is read, so the menu can say how many files each one holds; the one showing is
  // simply the one whose data the list draws.
  const unstaged = useAsync(() => load("unstaged"), [cwd, sessionId]);
  const staged = useAsync(() => load("staged"), [cwd, sessionId]);
  const turn = useAsync(() => load("turn"), [cwd, sessionId]);
  const branch = useAsync(() => load("branch"), [cwd, sessionId]);
  const listings = { unstaged, staged, turn, branch };
  const { reload: reloadUnstaged } = unstaged;
  const { reload: reloadStaged } = staged;
  const { reload: reloadTurn } = turn;
  const { reload: reloadBranch } = branch;
  const reloadAll = useCallback(() => {
    reloadUnstaged();
    reloadStaged();
    reloadTurn();
    reloadBranch();
  }, [reloadUnstaged, reloadStaged, reloadTurn, reloadBranch]);

  // The folder changes under the panel when a turn writes to it or a shell does; the app bumps the
  // key then. A re-read keeps what is on screen, so the list does not collapse while it loads.
  const seenRefresh = useRef(refreshKey);
  useEffect(() => {
    if (seenRefresh.current === refreshKey) return;
    seenRefresh.current = refreshKey;
    reloadAll();
  }, [refreshKey, reloadAll]);

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(null), NOTE_MS);
    return () => window.clearTimeout(timer);
  }, [note]);

  const active = listings[source];
  const files = active.data?.files ?? [];
  const totals = useMemo(
    () => files.reduce((sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }), { added: 0, removed: 0 }),
    [files],
  );

  const readOnly = source === "turn" || source === "branch";
  /**
   * Restoring throws work away, so it is offered only where what is thrown away is what the person
   * sees: the working folder. In the index the change is already staged for a commit, and the Git
   * panel's own answer there is "unstage" — a block-level restore would leave the index and the
   * working folder disagreeing.
   */
  const restorable = source === "unstaged";
  const truncated = active.data?.truncated === true;
  const noRepo = source !== "turn" && active.data !== null && active.data.root === "";
  const noBase = source === "branch" && active.data !== null && active.data.base === null;
  const noSession = source === "turn" && !sessionId;
  const stagedSource = source === "staged";

  /** One write: the sources are read again, the server's own words show on a refusal. */
  const write = useCallback(async (key: string, action: string, body: Record<string, unknown>, done?: string) => {
    setBusy(key);
    setFailure(null);
    try {
      // A refused write answers 400, which `request` turns into a throw with the service's words.
      await api.gitOp(cwd, action, body);
      if (done) setNote(done);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(null);
      reloadAll();
    }
  }, [cwd, reloadAll]);

  const keyOf = (file: FileView) => `${source}:${file.path}`;
  const toggle = (file: FileView) => setExpanded((current) => ({ ...current, [keyOf(file)]: !current[keyOf(file)] }));
  const setAll = (open: boolean) => {
    setExpanded((current) => {
      const next = { ...current };
      for (const file of files) next[keyOf(file)] = open;
      return next;
    });
  };

  const state = noSession ? { title: t("reviewEmptyNoSession"), desc: "" }
    : noRepo ? { title: t("reviewNoRepo"), desc: "" }
    : noBase ? { title: t("reviewNoBase"), desc: "" }
    : files.length === 0 && !active.loading ? { title: t(SOURCE_EMPTY[source][0]), desc: t(SOURCE_EMPTY[source][1]) }
    : null;

  return (
    // The shell's body is padded and scrolls; this panel is its own frame, edge to edge.
    <div className="-m-3 flex h-full min-h-0 flex-col @container/review" data-testid="review-panel" data-source={source}>
      {active.loading && active.data ? (
        <div role="progressbar" aria-label={t("loading")} className="h-0.5 shrink-0 animate-pulse bg-border" />
      ) : null}

      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-3" data-testid="review-toolbar">
        <DropdownMenu>
          <DropdownMenuTrigger>
            <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-caption font-medium" data-testid="review-source">
              <span>{t(SOURCE_LABEL[source])}</span>
              <span className="inline-grid h-[18px] min-w-[18px] place-items-center rounded-full bg-muted px-1 text-caption tabular-nums text-muted-foreground">
                {files.length}
              </span>
              <ArrowUpDown className="size-3 text-tertiary" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={6} className="min-w-44">
            {SOURCES.map((row) => (
              <DropdownMenuItem
                key={row}
                onSelect={() => onSourceChange(row)}
                textValue={t(SOURCE_LABEL[row])}
                data-testid={`review-source-${row}`}
                className="gap-2"
              >
                <span className="min-w-0 flex-1 truncate">{t(SOURCE_LABEL[row])}</span>
                <span className="inline-grid h-[18px] min-w-[18px] place-items-center rounded-full bg-muted px-1 text-caption tabular-nums text-muted-foreground">
                  {listings[row].data ? listings[row].data.files.length : "…"}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <span className="mr-auto flex items-center gap-2 font-mono text-caption tabular-nums" title={t("reviewTotal")}>
          <span className="text-pen-green">+{totals.added}</span>
          <span className="text-pen-pink">−{totals.removed}</span>
        </span>

        <IconButton
          label={t("reviewRefresh")}
          onClick={reloadAll}
          testId="review-refresh"
          className="size-7"
        >
          {busy === "refresh" ? <Loader2 className="size-icon-s animate-spin" aria-hidden="true" /> : <RefreshCw className="size-icon-s" aria-hidden="true" />}
        </IconButton>
        <IconButton label={t("reviewExpandAll")} onClick={() => setAll(true)} className="size-7" testId="review-expand-all">
          <ChevronsUpDown className="size-icon-s" aria-hidden="true" />
        </IconButton>
        <IconButton label={t("reviewCollapseAll")} onClick={() => setAll(false)} className="size-7" testId="review-collapse-all">
          <ChevronsDownUp className="size-icon-s" aria-hidden="true" />
        </IconButton>

        <DropdownMenu>
          <DropdownMenuTrigger>
            <Button variant="ghost" size="icon" aria-label={t("reviewMore")} className="size-7 text-muted-foreground" data-testid="review-more">
              <MoreHorizontal className="size-icon-s" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={6} className="min-w-48">
            <DropdownMenuItem onSelect={() => onOpenGit?.()} disabled={!onOpenGit} data-testid="review-commit">
              {t("reviewCommitStaged")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => void write("push", "push", {})}
              disabled={readOnly || busy !== null}
              data-testid="review-push"
            >
              {t("reviewPush")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {active.loading && active.data ? (
        <p className="shrink-0 px-3 pt-2 text-caption text-tertiary" aria-live="polite">{t("reviewLoading")}</p>
      ) : note ? (
        <p className="shrink-0 px-3 pt-2 text-caption text-tertiary" aria-live="polite">{note}</p>
      ) : null}

      {readOnly ? (
        <p className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/50 px-3 py-2 text-caption text-muted-foreground">
          <Lock className="size-3 shrink-0" aria-hidden="true" />
          <span>{t(source === "turn" ? "reviewReadOnlyTurn" : "reviewReadOnlyBranch")}</span>
        </p>
      ) : null}

      {/* A folder with more changes than the listing carries: the totals below count what is
          listed, and restoring everything is not offered, because it would leave the rest alone. */}
      {truncated ? (
        <p className="shrink-0 border-b border-border bg-muted/50 px-3 py-2 text-caption text-muted-foreground" data-testid="review-truncated">
          {t("reviewTruncated", { count: files.length })}
        </p>
      ) : null}

      {failure ? (
        <div className="shrink-0 px-3">
          <p role="alert" className="py-2 text-caption text-destructive">{failure}</p>
        </div>
      ) : null}

      {active.error ? (
        <ReviewState
          tone="error"
          title={t("reviewError")}
          description={active.error}
          action={<Button variant="secondary" size="sm" onClick={reloadAll}>{t("refresh")}</Button>}
        />
      ) : state ? (
        <ReviewState title={state.title} description={state.desc} />
      ) : active.loading && active.data === null ? (
        // Nothing has been read yet: an empty list here would read as a folder with no changes.
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <PanelLoading />
        </div>
      ) : (
        <>
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3 text-caption text-tertiary">
            <span className="tabular-nums">{t("reviewFiles", { count: files.length })}</span>
            <span className="flex-1" />
            <div role="group" aria-label={t("reviewDiffView")} className="flex rounded-md border border-border p-0.5">
              <Button
                size="sm"
                variant={mode === "unified" ? "secondary" : "ghost"}
                aria-pressed={mode === "unified"}
                onClick={() => setMode("unified")}
                data-testid="review-mode-unified"
                className={cn(
                  "h-6 gap-1 rounded-sm border-0 px-2 text-caption shadow-none",
                  mode === "unified" ? "bg-muted text-foreground" : "text-muted-foreground",
                )}
              >
                <Rows3 className="size-3" aria-hidden="true" />
                {t("reviewUnified")}
              </Button>
              <Button
                size="sm"
                variant={mode === "split" ? "secondary" : "ghost"}
                aria-pressed={mode === "split"}
                onClick={() => setMode("split")}
                data-testid="review-mode-split"
                className={cn(
                  "h-6 gap-1 rounded-sm border-0 px-2 text-caption shadow-none",
                  mode === "split" ? "bg-muted text-foreground" : "text-muted-foreground",
                )}
              >
                <Columns2 className="size-3" aria-hidden="true" />
                {t("reviewSplit")}
              </Button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto pb-16" data-testid="review-list">
            {files.map((file) => (
              <FileBlock
                key={keyOf(file)}
                file={file}
                cwd={cwd}
                open={expanded[keyOf(file)] ?? false}
                mode={mode}
                readOnly={readOnly}
                restorable={restorable}
                busy={busy}
                stagedSource={stagedSource}
                onToggle={() => toggle(file)}
                onStage={() => void write(
                  `stage:${file.path}`,
                  stagedSource ? "unstage" : "stage",
                  { paths: [file.path] },
                )}
                onDiscard={() => void write(`discard:${file.path}`, "discard", { paths: [file.path] })}
                onHunk={(index, action) => void write(
                  `hunk:${file.path}:${index}`,
                  "apply-hunk",
                  { mode: action, patch: hunkPatch(file.patch, index) },
                )}
              />
            ))}

            {/* The wide actions stay within reach of a long list: the pill is stuck to the bottom. */}
            <div
              role="group"
              aria-label={t("reviewBulk")}
              className="sticky bottom-3 mx-auto mt-3 flex w-max max-w-[calc(100%-1rem)] items-center gap-1 rounded-full border border-border bg-background p-1 shadow-sm"
              data-testid="review-bulk"
            >
              <Button
                variant="ghost"
                size="sm"
                disabled={readOnly || busy !== null || files.length === 0}
                onClick={() => void write("all", stagedSource ? "unstage" : "stage", { paths: [] })}
                className="h-7 gap-1 rounded-full px-3 text-caption"
                data-testid="review-stage-all"
              >
                {stagedSource ? <Minus className="size-icon-s" aria-hidden="true" /> : <Plus className="size-icon-s" aria-hidden="true" />}
                <span className="hidden @[26rem]/review:inline">{t(stagedSource ? "reviewUnstageAll" : "reviewStageAll")}</span>
              </Button>
              {restorable && !truncated ? (
                <ConfirmButtonPill
                  label={t("reviewDiscardAll")}
                  confirmLabel={t("reviewDiscardAllArmed")}
                  disabled={busy !== null || files.length === 0}
                  onConfirm={() => void write("all", "discard", { paths: files.map((file) => file.path) })}
                />
              ) : null}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** One file: its row, and the diff under it once it is open. */
function FileBlock({ file, cwd, open, mode, readOnly, restorable, busy, stagedSource, onToggle, onStage, onDiscard, onHunk }: {
  file: FileView;
  cwd: string;
  open: boolean;
  mode: "unified" | "split";
  readOnly: boolean;
  /** Whether this source offers restoring; the index does not, and neither do the read-only ones. */
  restorable: boolean;
  busy: string | null;
  stagedSource: boolean;
  onToggle: () => void;
  onStage: () => void;
  onDiscard: () => void;
  onHunk: (index: number, action: "stage" | "unstage" | "discard") => void;
}) {
  const { t } = usePanelStrings();
  // A block of a file git does not track cannot be staged on its own: only the whole file can.
  const hunkWritable = !readOnly && !file.untracked && !file.binary;
  return (
    <div className="border-b border-border" data-testid="review-file" data-path={file.path}>
      <div className={cn("group flex h-7 items-center gap-2 px-3 transition-colors", open ? "bg-muted/60" : "hover:bg-hover")}>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          title={file.path}
          data-testid="review-file-toggle"
          className="flex h-full min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronRight className={cn("size-3 shrink-0 text-tertiary transition-transform", open && "rotate-90")} aria-hidden="true" />
          <FileText className="size-4 shrink-0 text-tertiary" aria-hidden="true" />
          <span className="truncate text-body text-foreground">{file.name}</span>
          {file.dir ? <span className="truncate text-caption text-tertiary">{file.dir}</span> : null}
          <span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-caption tabular-nums">
            <span className="text-pen-green">+{file.added}</span>
            <span className="text-pen-pink">−{file.removed}</span>
          </span>
        </button>
        {/* The row's own actions appear when the pointer or the keyboard reaches the row; the row
            keeps their room so nothing shifts when they show. */}
        <span className="flex w-14 shrink-0 items-center justify-end gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 hover:opacity-100">
          {restorable ? (
            <ConfirmIconButton
              label={t("reviewDiscard", { name: file.name })}
              confirmLabel={t("reviewDiscardArmed", { name: file.name })}
              disabled={readOnly || busy !== null}
              onConfirm={onDiscard}
              className="size-6"
            >
              {busy === `discard:${file.path}` ? <Loader2 className="size-icon-s animate-spin" aria-hidden="true" /> : <Undo2 className="size-icon-s" aria-hidden="true" />}
            </ConfirmIconButton>
          ) : null}
          <IconButton
            label={t(stagedSource ? "reviewUnstage" : "reviewStage", { name: file.name })}
            disabled={readOnly || busy !== null}
            onClick={onStage}
            className="size-6"
            testId="review-file-stage"
          >
            {busy === `stage:${file.path}` ? (
              <Loader2 className="size-icon-s animate-spin" aria-hidden="true" />
            ) : stagedSource ? (
              <Minus className="size-icon-s" aria-hidden="true" />
            ) : (
              <Plus className="size-icon-s" aria-hidden="true" />
            )}
          </IconButton>
        </span>
      </div>

      {open ? (
        <div className="mx-3 mb-3 overflow-hidden rounded-md border border-border bg-background" data-testid="review-diff">
          {file.binary ? (
            cwd && /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(file.path) ? (
              <div className="flex flex-col gap-2 p-2">
                <div
                  className="flex items-center justify-center overflow-hidden rounded border border-border p-1"
                  style={{ backgroundImage: "repeating-conic-gradient(rgba(127,127,127,0.12) 0% 25%, transparent 0% 50%)", backgroundSize: "16px 16px" }}
                >
                  <img src={api.fileUrl(cwd, file.path)} alt={file.path} className="max-h-64 max-w-full object-contain" />
                </div>
                <p className="px-1 text-caption text-tertiary">{t("reviewBinary")}</p>
              </div>
            ) : (
              <p className="px-3 py-2 text-caption text-tertiary">{t("reviewBinary")}</p>
            )
          ) : file.patch.hunks.length === 0 ? (
            <p className="px-3 py-2 text-caption text-tertiary">{t("reviewNoHunks")}</p>
          ) : (
            <div className="max-h-[420px] overflow-auto">
              {file.patch.hunks.map((hunk, index) => (
                <div key={index} className="border-b border-border last:border-b-0" data-testid="review-hunk">
                  <p className="bg-muted/50 px-3 py-1 font-mono text-caption text-tertiary">{hunk.head}</p>
                  {mode === "split" ? (
                    <SplitHunk
                      hunk={hunk}
                      actions={<HunkActions
                        index={index}
                        file={file}
                        busy={busy}
                        writable={hunkWritable}
                        restorable={restorable}
                        stagedSource={stagedSource}
                        onHunk={onHunk}
                      />}
                    />
                  ) : (
                    <UnifiedHunk
                      hunk={hunk}
                      actions={<HunkActions
                        index={index}
                        file={file}
                        busy={busy}
                        writable={hunkWritable}
                        restorable={restorable}
                        stagedSource={stagedSource}
                        onHunk={onHunk}
                      />}
                    />
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** A block's own actions: restore it, or move it between the working folder and the index. */
function HunkActions({ index, file, busy, writable, restorable, stagedSource, onHunk }: {
  index: number;
  file: FileView;
  busy: string | null;
  writable: boolean;
  /** Whether this source offers restoring a block; the index does not. */
  restorable: boolean;
  stagedSource: boolean;
  onHunk: (index: number, action: "stage" | "unstage" | "discard") => void;
}) {
  const { t } = usePanelStrings();
  const key = `hunk:${file.path}:${index}`;
  if (busy === key) {
    return (
      <span className="ml-2 inline-flex items-center gap-1 align-middle" aria-label={t("reviewHunkActions")}>
        <Loader2 className="size-3 animate-spin text-tertiary" aria-hidden="true" />
      </span>
    );
  }
  return (
    <span
      role="group"
      aria-label={t("reviewHunkActions")}
      className="ml-2 inline-flex items-center gap-1 align-middle opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
    >
      {restorable ? (
        <ConfirmIconButton
          label={t("reviewDiscardHunk")}
          confirmLabel={t("reviewDiscardHunkArmed")}
          disabled={!writable || busy !== null}
          onConfirm={() => onHunk(index, "discard")}
          className="size-6 rounded-full border border-border"
        >
          <Undo2 className="size-3" aria-hidden="true" />
        </ConfirmIconButton>
      ) : null}
      <IconButton
        label={t(stagedSource ? "reviewUnstageHunk" : "reviewStageHunk")}
        disabled={!writable || busy !== null}
        onClick={() => onHunk(index, stagedSource ? "unstage" : "stage")}
        className="size-6 rounded-full border border-border"
        testId="review-hunk-stage"
      >
        {stagedSource ? <Minus className="size-3" aria-hidden="true" /> : <Plus className="size-3" aria-hidden="true" />}
      </IconButton>
    </span>
  );
}

const ROW_TONE: Record<PatchLine["type"], string> = {
  add: "bg-pen-green/10",
  del: "bg-pen-pink/10",
  ctx: "",
};
const SIGN_TONE: Record<PatchLine["type"], string> = {
  add: "text-pen-green",
  del: "text-pen-pink",
  ctx: "text-tertiary",
};
const SIGN: Record<PatchLine["type"], string> = { add: "+", del: "−", ctx: "" };

function lineNumber(line: PatchLine): number | null {
  return line.type === "del" ? line.oldNo : line.newNo;
}

/** One block as a single column of lines; the block's actions sit on its last changed line. */
function UnifiedHunk({ hunk, actions }: { hunk: PatchHunk; actions: ReactNode }) {
  const { t } = usePanelStrings();
  const lastChanged = useMemo(() => {
    let at = -1;
    hunk.lines.forEach((line, index) => { if (line.type !== "ctx") at = index; });
    return at;
  }, [hunk]);
  return (
    <table className="w-full table-fixed border-collapse font-mono text-caption leading-5">
      <tbody>
        {hunk.gapBefore > 0 ? (
          <tr className="bg-muted/50 text-tertiary">
            <td colSpan={3} className="px-3 py-1 text-center">{t("reviewGap", { count: hunk.gapBefore })}</td>
          </tr>
        ) : null}
        {hunk.lines.map((line, at) => (
          <tr key={at} className={cn(ROW_TONE[line.type], at === lastChanged && "group")}>
            <td className="w-14 select-none px-2 text-right tabular-nums text-tertiary">{lineNumber(line) ?? ""}</td>
            <td className={cn("w-5 select-none text-center", SIGN_TONE[line.type])}>{SIGN[line.type]}</td>
            {/* A code line wraps by itself and follows the column's width: there is no switch. */}
            <td className="whitespace-pre-wrap break-words pr-3">{line.text}{at === lastChanged ? actions : null}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A run of removals and a run of additions side by side; the shorter side keeps its place. */
function pairLines(lines: PatchLine[]): { left: (PatchLine | null)[]; right: (PatchLine | null)[] } {
  const left: (PatchLine | null)[] = [];
  const right: (PatchLine | null)[] = [];
  let dels: PatchLine[] = [];
  let adds: PatchLine[] = [];
  const flush = () => {
    const count = Math.max(dels.length, adds.length);
    for (let at = 0; at < count; at += 1) {
      left.push(dels[at] ?? null);
      right.push(adds[at] ?? null);
    }
    dels = [];
    adds = [];
  };
  for (const line of lines) {
    if (line.type === "ctx") {
      flush();
      left.push(line);
      right.push(line);
    } else if (line.type === "del") {
      dels.push(line);
    } else {
      adds.push(line);
    }
  }
  flush();
  return { left, right };
}

function SplitHunk({ hunk, actions }: { hunk: PatchHunk; actions: ReactNode }) {
  const { t } = usePanelStrings();
  const { left, right } = useMemo(() => pairLines(hunk.lines), [hunk]);
  const lastChanged = (side: (PatchLine | null)[]) => {
    let at = -1;
    side.forEach((line, index) => { if (line && line.type !== "ctx") at = index; });
    return at;
  };
  const lastRight = lastChanged(right);
  // The block's actions sit under the side that has the later change; a block of pure removals
  // has none on the right, so they go under the left.
  const target = lastRight >= 0 ? "right" : "left";
  const pane = (side: (PatchLine | null)[], name: "left" | "right", label: string) => (
    <div className="min-w-0 border-r border-border last:border-r-0">
      <p className="bg-muted/50 px-2 py-1 text-caption text-tertiary">{label}</p>
      <table className="w-full table-fixed border-collapse font-mono text-caption leading-5">
        <tbody>
          {side.map((line, at) => (
            <tr key={at} className={cn(line ? ROW_TONE[line.type] : "bg-muted/30")}>
              <td className="w-10 select-none px-1 text-right tabular-nums text-tertiary">
                {line ? (name === "left" ? line.oldNo : line.newNo) ?? "" : ""}
              </td>
              <td className={cn("w-4 select-none text-center", line ? SIGN_TONE[line.type] : "text-tertiary")}>
                {line ? SIGN[line.type] : ""}
              </td>
              <td className="whitespace-pre-wrap break-words pr-2">{line?.text ?? ""}</td>
            </tr>
          ))}
          {target === name ? (
            <tr className="group">
              <td colSpan={3} className="px-2 py-0.5 text-right">{actions}</td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
  return (
    <>
      {hunk.gapBefore > 0 ? (
        <p className="bg-muted/50 px-3 py-1 text-center text-caption text-tertiary">{t("reviewGap", { count: hunk.gapBefore })}</p>
      ) : null}
      <div className="grid grid-cols-2">
        {pane(left, "left", t("reviewSplitBefore"))}
        {pane(right, "right", t("reviewSplitAfter"))}
      </div>
    </>
  );
}

/** The bulk pill's destructive half: the same arm-then-confirm rule as a row. */
function ConfirmButtonPill({ label, confirmLabel, disabled, onConfirm }: {
  label: string;
  confirmLabel: string;
  disabled: boolean;
  onConfirm: () => void;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(timer);
  }, [armed]);
  return (
    <Button
      variant={armed ? "primary" : "ghost"}
      size="sm"
      disabled={disabled}
      aria-label={armed ? confirmLabel : label}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
          return;
        }
        setArmed(true);
      }}
      className="h-7 gap-1 rounded-full px-3 text-caption"
      data-testid="review-discard-all"
    >
      <Undo2 className="size-icon-s" aria-hidden="true" />
      <span className="hidden @[26rem]/review:inline">{armed ? confirmLabel : label}</span>
    </Button>
  );
}

/** One centred message: what is missing, why, and the way out when there is one. */
function ReviewState({ tone = "empty", title, description, action }: {
  tone?: "empty" | "error";
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div
      role={tone === "error" ? "alert" : undefined}
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-6 text-center"
      data-testid={tone === "error" ? "review-error" : "review-empty"}
    >
      <Inbox className={cn("size-6", tone === "error" ? "text-destructive" : "text-tertiary")} aria-hidden="true" />
      <p className={cn("text-body font-medium", tone === "error" ? "text-destructive" : "text-foreground")}>{title}</p>
      {description ? <p className="max-w-[260px] text-caption text-tertiary">{description}</p> : null}
      {action}
    </div>
  );
}
