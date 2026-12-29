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
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  ExternalLink,
  GitBranch,
  Inbox,
  Loader2,
  Lock,
  Minus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Rows3,
  Undo2,
  X,
} from "lucide-react";
import { FileTypeIcon } from "@/lib/file-badge";
import { openFileWithOpener } from "@/lib/file-opener";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import { Button } from "@/components/motion/button";
import { GitCommitGraph, type GraphCommit } from "./git-commit-graph";
import { Input } from "@/components/motion/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { cn } from "@/lib/utils";
import {
  hunkPatch,
  parseFilePatch,
  patchCounts,
  type FilePatch,
  type PatchHunk,
  type PatchLine,
} from "@/lib/review-patch";
import { api, type GitReviewSource, type ReviewSource, type ReviewTarget } from "../api";
import { enforceCacheBudget, estimateStringBytes, parseTupleKey, registerSessionCachePruner, storeWithCacheBudget } from "@/lib/cache-budget";
import { ConfirmIconButton, IconButton, PanelEmpty, PanelLoading, errorText, useAsync } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

/** How long a note stays under the toolbar before it goes away. */
const NOTE_MS = 3000;
const REVIEW_CACHE_LIMIT = 12;
const REVIEW_LISTING_MAX_BYTES = 4 * 1024 * 1024;
const REVIEW_LISTING_ENTRY_BYTES = 2 * 1024 * 1024;
const REVIEW_EXPANDED_CACHE_LIMIT = 24;
const TURN_PATCH_CACHE_LIMIT = 80;
const TURN_PATCH_CACHE_BYTES = 2 * 1024 * 1024;
const TURN_PATCH_ENTRY_BYTES = 512 * 1024;
const COLD_SPINNER_DELAY_MS = 150;

const reviewListingCache = new Map<string, Listing>();
const reviewExpandedCache = new Map<string, Record<string, boolean>>();
const turnPatchCache = new Map<string, FilePatch>();

function estimatePatchBytes(patch: FilePatch): number {
  let bytes = 64;
  for (const hunk of patch.hunks) {
    bytes += 32;
    for (const line of hunk.lines) bytes += estimateStringBytes(line.text) + 32;
  }
  return bytes;
}

function estimateListingBytes(listing: Listing): number {
  let bytes = 128;
  for (const file of listing.files) bytes += estimateStringBytes(file.path) + estimatePatchBytes(file.patch);
  return bytes;
}

function storeExpandedCache(key: string, value: Record<string, boolean>): void {
  storeWithCacheBudget(reviewExpandedCache, key, value, { maxEntries: REVIEW_EXPANDED_CACHE_LIMIT });
}

registerSessionCachePruner((targetSessionId, keepCwd, mode = "keep") => {
  if (!targetSessionId) return;
  if (mode === "drop") {
    for (const key of [...reviewListingCache.keys()]) {
      const tuple = parseTupleKey(key);
      if (tuple && tuple[1] === targetSessionId) reviewListingCache.delete(key);
    }
    for (const key of [...reviewExpandedCache.keys()]) {
      const tuple = parseTupleKey(key);
      if (tuple && tuple[1] === targetSessionId) reviewExpandedCache.delete(key);
    }
    for (const key of [...turnPatchCache.keys()]) {
      const tuple = parseTupleKey(key);
      if (tuple && tuple[0] === targetSessionId) turnPatchCache.delete(key);
    }
    return;
  }
  for (const key of [...reviewListingCache.keys()]) {
    const tuple = parseTupleKey(key);
    if (!tuple) { reviewListingCache.delete(key); continue; }
    const [keyCwd, keySession, keySource] = tuple;
    const isCwdGit = (keySource === "unstaged" || keySource === "staged" || keySource === "branch") && keepCwd && keyCwd === keepCwd;
    if (keySession !== targetSessionId && !isCwdGit) reviewListingCache.delete(key);
  }
  for (const key of [...reviewExpandedCache.keys()]) {
    const tuple = parseTupleKey(key);
    if (!tuple || tuple[1] !== targetSessionId) reviewExpandedCache.delete(key);
  }
  for (const key of [...turnPatchCache.keys()]) {
    const tuple = parseTupleKey(key);
    if (!tuple || tuple[0] !== targetSessionId) turnPatchCache.delete(key);
  }
});

function reviewTargetKey(target: ReviewTarget | null | undefined): string {
  if (!target) return "latest";
  if (target.from || target.to) return `r:${target.from ?? ""}:${target.to ?? ""}`;
  if (typeof target.message === "number" && target.message > 0) return `m:${target.message}`;
  return "latest";
}

/** Return true only for a closed historical snapshot pair (`from` -> `to`). */
function isImmutableTurnKey(key: string): boolean {
  const match = /^r:([^:]+):([^:]+)$/.exec(key);
  return Boolean(match && match[1] && match[2]);
}

function isImmutablePatchKey(key: string): boolean {
  const tuple = parseTupleKey(key);
  return Boolean(tuple && tuple[1] === "turn" && isImmutableTurnKey(tuple[2] ?? ""));
}

function reviewCacheKey(cwd: string, sessionId: string | null, which: ReviewSource, target?: ReviewTarget | null): string {
  return JSON.stringify([cwd, sessionId ?? "", which, which === "turn" ? reviewTargetKey(target) : ""]);
}

function turnPatchKey(sessionId: string | null, scope: "turn" | "session", target: ReviewTarget | null | undefined, filePath: string): string {
  return JSON.stringify([sessionId ?? "", scope, scope === "turn" ? reviewTargetKey(target) : "all", filePath]);
}

function expandedScopeKey(cwd: string, sessionId: string | null, source: ReviewSource, turnKey: string): string {
  return JSON.stringify([cwd, sessionId ?? "", source === "turn" ? turnKey : source]);
}

function storeTurnPatch(key: string, patch: FilePatch, deferBudget = false): boolean {
  if (estimatePatchBytes(patch) > TURN_PATCH_ENTRY_BYTES) {
    turnPatchCache.delete(key);
    return false;
  }
  turnPatchCache.delete(key);
  turnPatchCache.set(key, patch);
  if (!deferBudget) {
    enforceCacheBudget(turnPatchCache, {
      maxEntries: TURN_PATCH_CACHE_LIMIT,
      maxBytes: TURN_PATCH_CACHE_BYTES,
      measureBytes: estimatePatchBytes,
    });
  }
  return true;
}

function storeListingCache(key: string, listing: Listing): void {
  storeWithCacheBudget(reviewListingCache, key, listing, {
    maxEntries: REVIEW_CACHE_LIMIT,
    maxBytes: REVIEW_LISTING_MAX_BYTES,
    maxEntryBytes: REVIEW_LISTING_ENTRY_BYTES,
    measureBytes: estimateListingBytes,
  });
}

/** Reads already on their way, so a warm-up asked for twice runs once. */
const reviewPrefetching = new Map<string, Promise<void>>();

/**
 * Read one Git source into the panel's cache before the panel is opened, so Review shows its rows
 * at once instead of a cold loading state (the mounted panel still refreshes them in the
 * background). Best effort: a failed read leaves the panel to load the source itself.
 */
export function prefetchReviewListing(cwd: string, sessionId: string | null, which: GitReviewSource): Promise<void> {
  if (!cwd) return Promise.resolve();
  const key = reviewCacheKey(cwd, sessionId, which, null);
  const running = reviewPrefetching.get(key);
  if (running) return running;
  const task = api.gitReview(cwd, which).then((listing) => {
    const result: Listing = {
      root: listing.root,
      base: listing.base,
      truncated: listing.truncated,
      files: listing.files.map((file) => viewOf(file.path, parseFilePatch(file.patch), undefined, file.untracked, file.patchOmitted)),
    };
    storeListingCache(key, result);
  }, () => undefined).finally(() => {
    reviewPrefetching.delete(key);
  });
  reviewPrefetching.set(key, task);
  return task;
}

const SOURCES: ReviewSource[] = ["unstaged", "staged", "turn", "session", "branch"];
const SOURCE_LABEL: Record<ReviewSource, string> = {
  unstaged: "reviewSourceUnstaged",
  staged: "reviewSourceStaged",
  turn: "reviewSourceTurn",
  session: "reviewSourceSession",
  branch: "reviewSourceBranch",
};
const SOURCE_EMPTY: Record<ReviewSource, [string, string]> = {
  unstaged: ["reviewEmptyUnstaged", "reviewEmptyUnstagedDesc"],
  staged: ["reviewEmptyStaged", "reviewEmptyStagedDesc"],
  turn: ["reviewEmptyTurn", "reviewEmptyTurnDesc"],
  session: ["reviewEmptySession", "reviewEmptySessionDesc"],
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
  /** Set when the listing left the patch out to stay bounded; loaded when the row is opened. */
  patchOmitted?: "too-large" | "limit";
};

type Listing = {
  files: FileView[];
  /** "" when the folder is not a repository; only the Git sources know. */
  root: string;
  /** The base a branch was compared with, null when there is none. */
  base: string | null;
  /** The folder holds more changed files than the listing carries. */
  truncated: boolean;
  /** Snapshot-backed historical turn whose snapshot refs were already pruned. */
  missing?: boolean;
  /** True only when backed by a closed `from -> to` snapshot pair that never drifts. */
  immutable?: boolean;
  /** Bumped on every read of the folder, so a row knows its listing was refreshed. */
  generation?: number;
};

let listingGeneration = 0;

/** Bounded reads of omitted patches: opening many rows at once must not flood the service. */
const PATCH_FETCH_CONCURRENCY = 4;
const patchFetchQueue: Array<() => void> = [];
let patchFetchActive = 0;
function fetchFilePatch(cwd: string, source: GitReviewSource, path: string): Promise<{ ok: true; patch: string } | { ok: false; code: string; error: string }> {
  return new Promise((resolve) => {
    const start = () => {
      patchFetchActive += 1;
      void api.gitFilePatch(cwd, source, path).then(resolve, () => {
        resolve({ ok: false, code: "unavailable", error: "The diff could not be loaded." });
      }).finally(() => {
        patchFetchActive -= 1;
        const next = patchFetchQueue.shift();
        if (next) next();
      });
    };
    if (patchFetchActive < PATCH_FETCH_CONCURRENCY) start();
    else patchFetchQueue.push(start);
  });
}

function viewOf(
  filePath: string,
  patch: FilePatch,
  counts?: { added: number; removed: number },
  untracked = false,
  patchOmitted?: "too-large" | "limit",
): FileView {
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
    ...(patchOmitted ? { patchOmitted } : {}),
  };
}

export function ReviewPanel({ cwd, sessionId, source, onSourceChange, target = null, onTargetChange, focusFile = null, onOpenGit, refreshKey = 0 }: {
  cwd: string;
  sessionId: string | null;
  source: ReviewSource;
  onSourceChange: (next: ReviewSource) => void;
  /** Optional snapshot anchor pinning `turn` to a specific historical turn. */
  target?: ReviewTarget | null;
  onTargetChange?: (next: ReviewTarget | null) => void;
  /** A file path clicked from the conversation change card: expand and scroll it into view. */
  focusFile?: { path: string; nonce: number } | null;
  /** The Git panel, where a commit is written; the review panel only points at it. */
  onOpenGit?: () => void;
  /** Bumped by the app when the folder may have changed under the panel. */
  refreshKey?: number;
}) {
  const { t } = usePanelStrings();
  const turnKey = reviewTargetKey(target);
  const pinnedTurn = source === "turn" && Boolean(target?.from || target?.to || (typeof target?.message === "number" && target.message > 0));
  const liveEpochRef = useRef(0);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const expandedScope = expandedScopeKey(cwd, sessionId, source, turnKey);
  const [mode, setMode] = useState<"unified" | "split">("unified");
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => reviewExpandedCache.get(expandedScope) ?? {});
  const [scopeKey, setScopeKey] = useState(expandedScope);
  if (scopeKey !== expandedScope) {
    setScopeKey(expandedScope);
    setExpanded(reviewExpandedCache.get(expandedScope) ?? {});
  }
  useEffect(() => {
    storeExpandedCache(expandedScope, expanded);
  }, [expandedScope, expanded]);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  busyRef.current = busy;
  const [note, setNote] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [commitMode, setCommitMode] = useState<"staged" | "all" | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [graphOpen, setGraphOpen] = useState(false);
  const [graphCommits, setGraphCommits] = useState<GraphCommit[] | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);
  const sourceRef = useRef(source);
  sourceRef.current = source;

  const load = useCallback(async (which: ReviewSource): Promise<Listing> => {
    const startEpoch = liveEpochRef.current;
    const startSessionId = sessionId;
    let result: Listing;
    if (which === "turn" || which === "session") {
      if (!startSessionId) {
        result = { files: [], root: "", base: null, truncated: false };
      } else {
        const rangeTarget = which === "turn" ? target : null;
        const data = await api.changes(startSessionId, {
          scope: which,
          from: rangeTarget?.from ?? null,
          to: rangeTarget?.to ?? null,
          message: rangeTarget?.message ?? null,
          includePatches: true,
        });
        const immutable = which === "turn" && Boolean(data.from && data.to);
        const inlinePatches = data.patches ?? {};
        const shouldCache = startSessionId === sessionIdRef.current && (immutable || startEpoch === liveEpochRef.current);
        let storedAnyPatch = false;
        const files = data.files.map((file) => {
          const rawPatch = inlinePatches[file.path];
          const parsed = rawPatch ? parseFilePatch(rawPatch) : parseFilePatch("");
          if (rawPatch && shouldCache) {
            if (storeTurnPatch(turnPatchKey(startSessionId, which, rangeTarget, file.path), parsed, true)) {
              storedAnyPatch = true;
            }
          }
          return viewOf(file.path, parsed, { added: file.added, removed: file.deleted });
        });
        if (storedAnyPatch) {
          enforceCacheBudget(turnPatchCache, {
            maxEntries: TURN_PATCH_CACHE_LIMIT,
            maxBytes: TURN_PATCH_CACHE_BYTES,
            measureBytes: estimatePatchBytes,
          });
        }
        result = {
          files,
          root: "",
          base: null,
          truncated: false,
          ...(data.missing ? { missing: true } : {}),
          ...(immutable ? { immutable: true } : {}),
        };
      }
    } else {
      const listing = await api.gitReview(cwd, which);
      result = {
        root: listing.root,
        base: listing.base,
        truncated: listing.truncated,
        // The service's path is the row's name and the path a write names: a patch header may spell
        // a non-ASCII name in git's octal escapes, which the service has already decoded.
        files: listing.files.map((file) => viewOf(file.path, parseFilePatch(file.patch), undefined, file.untracked, file.patchOmitted)),
      };
    }
    result = { ...result, generation: ++listingGeneration };
    const cacheAllowed = startEpoch === liveEpochRef.current && (which === "unstaged" || which === "staged" || which === "branch" || startSessionId === sessionIdRef.current);
    if (cacheAllowed || (which === "turn" && result.immutable && startSessionId === sessionIdRef.current)) {
      storeListingCache(reviewCacheKey(cwd, startSessionId, which, which === "turn" ? target : null), result);
    }
    return result;
  }, [cwd, sessionId, target]);

  // Keep only loading/error state in React for normal patches (`turnPatchCache` owns them);
  // oversized (>512 KB) diffs that bypass global cache live transiently in `fallbackPatch`.
  const [turnPatchState, setTurnPatchState] = useState<Record<string, { reqId: number; loading?: boolean; error?: string; fallbackPatch?: FilePatch }>>({});
  const turnPatchStateRef = useRef(turnPatchState);
  turnPatchStateRef.current = turnPatchState;
  const diffReqSeqRef = useRef(0);
  useEffect(() => {
    liveEpochRef.current += 1;
    setTurnPatchState({});
  }, [sessionId]);
  useEffect(() => registerSessionCachePruner((targetSessionId, _keepCwd, mode = "keep") => {
    if (mode !== "drop" || !targetSessionId) return;
    liveEpochRef.current += 1;
    setTurnPatchState((prev) => {
      let changed = false;
      const next: typeof prev = {};
      for (const [key, value] of Object.entries(prev)) {
        const tuple = parseTupleKey(key);
        if (tuple && tuple[0] === targetSessionId) changed = true;
        else next[key] = value;
      }
      return changed ? next : prev;
    });
  }), []);
  const loadSnapshotDiff = useCallback(async (scope: "turn" | "session", filePath: string) => {
    if (!sessionId) return;
    const rangeTarget = scope === "turn" ? target : null;
    const key = turnPatchKey(sessionId, scope, rangeTarget, filePath);
    if (turnPatchCache.has(key)) return;
    const existing = turnPatchStateRef.current[key];
    if (existing?.loading || existing?.fallbackPatch !== undefined) return;
    const startEpoch = liveEpochRef.current;
    const startSessionId = sessionId;
    const immutable = scope === "turn" && isImmutablePatchKey(key);
    const reqId = (diffReqSeqRef.current += 1);
    setTurnPatchState((prev) => ({ ...prev, [key]: { reqId, loading: true } }));
    try {
      const { patch } = await api.sessionDiff(startSessionId, filePath, {
        scope,
        from: rangeTarget?.from ?? null,
        to: rangeTarget?.to ?? null,
        message: rangeTarget?.message ?? null,
      });
      if (startSessionId !== sessionIdRef.current || (!immutable && startEpoch !== liveEpochRef.current)) {
        setTurnPatchState((prev) => {
          if (prev[key]?.reqId !== reqId) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
        return;
      }
      const parsed = parseFilePatch(patch);
      const stored = storeTurnPatch(key, parsed);
      setTurnPatchState((prev) => (prev[key]?.reqId === reqId
        ? { ...prev, [key]: { reqId, loading: false, ...(!stored ? { fallbackPatch: parsed } : {}) } }
        : prev));
    } catch (error) {
      if (startSessionId !== sessionIdRef.current || (!immutable && startEpoch !== liveEpochRef.current)) return;
      setTurnPatchState((prev) => (prev[key]?.reqId === reqId
        ? { ...prev, [key]: { reqId, error: errorText(error), loading: false } }
        : prev));
    }
  }, [sessionId, target]);

  // Fast sources read up front so menu counts are ready; `branch` (`git diff base...HEAD`) runs
  // on demand when selected so large repos do not slow down opening the panel.
  const unstaged = useAsync(() => load("unstaged"), [cwd, sessionId]);
  const staged = useAsync(() => load("staged"), [cwd, sessionId]);
  const turn = useAsync(() => load("turn"), [cwd, sessionId, turnKey]);
  const session = useAsync(() => load("session"), [cwd, sessionId]);
  const branch = useAsync(
    () => (source === "branch" ? load("branch") : Promise.resolve<Listing | null>(null)),
    [cwd, sessionId, source === "branch"],
  );
  const listings = { unstaged, staged, turn, session, branch };
  const { reload: reloadUnstaged } = unstaged;
  const { reload: reloadStaged } = staged;
  const { reload: reloadTurn } = turn;
  const { reload: reloadSession } = session;
  const { reload: reloadBranch } = branch;
  const reloadAll = useCallback(() => {
    reloadUnstaged();
    reloadStaged();
    reloadTurn();
    reloadSession();
    reloadBranch();
  }, [reloadUnstaged, reloadStaged, reloadTurn, reloadSession, reloadBranch]);

  // The folder changes under the panel when a turn writes to it or a shell does; the app bumps the
  // key then. A re-read keeps what is on screen, so the list does not collapse while it loads.
  const seenRefresh = useRef(refreshKey);
  const turnImmutable = turn.data?.immutable === true || isImmutableTurnKey(turnKey);
  useEffect(() => {
    if (seenRefresh.current === refreshKey) return;
    seenRefresh.current = refreshKey;
    liveEpochRef.current += 1;
    // Closed `from -> to` turns are immutable snapshots; live session/latest/unbounded turn caches
    // must be dropped so stale diffs cannot stick or race back into the cache.
    if (sessionId) {
      for (const key of [...turnPatchCache.keys()]) {
        const tuple = parseTupleKey(key);
        if (tuple && tuple[0] === sessionId && !isImmutablePatchKey(key)) {
          turnPatchCache.delete(key);
        }
      }
      setTurnPatchState((prev) => {
        const next: typeof prev = {};
        for (const [key, value] of Object.entries(prev)) {
          const tuple = parseTupleKey(key);
          if (!tuple || tuple[0] !== sessionId || isImmutablePatchKey(key)) next[key] = value;
        }
        return next;
      });
    }
    reloadUnstaged();
    reloadStaged();
    reloadSession();
    if (!turnImmutable) reloadTurn();
    if (source === "branch") reloadBranch();
  }, [refreshKey, sessionId, turnImmutable, source, reloadUnstaged, reloadStaged, reloadSession, reloadTurn, reloadBranch]);

  // A model or a terminal can stage or commit without a conversation event, so the panel
  // re-reads the source on screen while it is visible; the reads keep the current list on screen.
  const reloadActive = useCallback(() => {
    if (source === "unstaged") reloadUnstaged();
    else if (source === "staged") reloadStaged();
    else if (source === "turn") { if (!turnImmutable) reloadTurn(); }
    else if (source === "session") reloadSession();
    else reloadBranch();
  }, [source, turnImmutable, reloadUnstaged, reloadStaged, reloadTurn, reloadSession, reloadBranch]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || busyRef.current !== null) return;
      reloadActive();
    }, 8000);
    return () => window.clearInterval(timer);
  }, [reloadActive]);

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(null), NOTE_MS);
    return () => window.clearTimeout(timer);
  }, [note]);

  const active = listings[source];
  const activeData = active.data ?? reviewListingCache.get(reviewCacheKey(cwd, sessionId, source, source === "turn" ? target : null)) ?? null;
  const unstagedData = unstaged.data ?? reviewListingCache.get(reviewCacheKey(cwd, sessionId, "unstaged")) ?? null;
  const stagedData = staged.data ?? reviewListingCache.get(reviewCacheKey(cwd, sessionId, "staged")) ?? null;
  const turnData = turn.data ?? reviewListingCache.get(reviewCacheKey(cwd, sessionId, "turn", target)) ?? null;
  const sessionData = session.data ?? reviewListingCache.get(reviewCacheKey(cwd, sessionId, "session")) ?? null;
  const files = activeData?.files ?? [];
  const totals = useMemo(
    () => files.reduce((sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }), { added: 0, removed: 0 }),
    [files],
  );

  const [showColdLoading, setShowColdLoading] = useState(false);
  useEffect(() => {
    if (!(active.loading && activeData === null)) {
      setShowColdLoading(false);
      return;
    }
    const timer = window.setTimeout(() => setShowColdLoading(true), COLD_SPINNER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [active.loading, activeData]);

  const readOnly = source === "turn" || source === "session" || source === "branch";
  const snapshotSource = source === "turn" || source === "session";
  const gitSource = source === "turn" || source === "session" ? null : source;
  /**
   * Restoring throws work away, so it is offered only where what is thrown away is what the person
   * sees: the working folder. In the index the change is already staged for a commit, and the Git
   * panel's own answer there is "unstage" — a block-level restore would leave the index and the
   * working folder disagreeing.
   */
  const restorable = source === "unstaged";
  const truncated = activeData?.truncated === true;
  const noRepo = !snapshotSource && activeData !== null && activeData.root === "";
  const noBase = source === "branch" && activeData !== null && activeData.base === null;
  const noSession = snapshotSource && !sessionId;
  const missingTurnSnapshot = source === "turn" && activeData?.missing === true;
  const stagedSource = source === "staged";

  const stagedCount = stagedData?.files.length ?? 0;
  const unstagedCount = unstagedData?.files.length ?? 0;
  const hasAnyRepo = Boolean(cwd) && !(unstagedData !== null && unstagedData.root === "");
  const openQuickCommit = useCallback((mode?: "staged" | "all") => {
    setFailure(null);
    const chosen = mode ?? (stagedCount > 0 ? "staged" : "all");
    setCommitMode(chosen);
  }, [stagedCount]);

  const submitCommit = useCallback(async () => {
    const msg = commitMessage.trim();
    if (!msg) {
      setFailure(t("gitCommitRequired"));
      return;
    }
    setBusy("commit");
    setFailure(null);
    try {
      if (commitMode === "all" && unstagedCount > 0) {
        await api.gitOp(cwd, "stage", { paths: [] });
      }
      await api.gitOp(cwd, "commit", { message: msg });
      setCommitMessage("");
      setCommitMode(null);
      setNote(t("reviewCommitted"));
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(null);
      reloadAll();
    }
  }, [commitMessage, commitMode, cwd, reloadAll, t, unstagedCount]);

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
  const listRef = useRef<HTMLDivElement>(null);
  const seenFocus = useRef(0);
  useEffect(() => {
    if (!focusFile || focusFile.nonce === seenFocus.current) return;
    if (!activeData) return;
    if (files.some((file) => file.path === focusFile.path)) {
      seenFocus.current = focusFile.nonce;
      setExpanded((current) => ({ ...current, [`${source}:${focusFile.path}`]: true }));
      const frame = requestAnimationFrame(() => {
        const rows = listRef.current?.querySelectorAll<HTMLElement>('[data-testid="review-file"]');
        const match = rows ? [...rows].find((el) => el.dataset.path === focusFile.path) : undefined;
        match?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
      return () => cancelAnimationFrame(frame);
    }
    const candidateData = { turn: turnData, session: sessionData, unstaged: unstagedData, staged: stagedData };
    const fallback = (["turn", "session", "unstaged", "staged"] as const).find(
      (candidate) => candidate !== source && candidateData[candidate]?.files.some((file) => file.path === focusFile.path),
    );
    if (fallback) {
      onSourceChange(fallback);
      return;
    }
    seenFocus.current = focusFile.nonce;
  }, [focusFile, activeData, files, source, turnData, sessionData, unstagedData, stagedData, onSourceChange]);
  const toggle = (file: FileView) => setExpanded((current) => ({ ...current, [keyOf(file)]: !current[keyOf(file)] }));
  const setAll = (open: boolean) => {
    setExpanded((current) => {
      const next = { ...current };
      for (const file of files) next[keyOf(file)] = open;
      return next;
    });
  };

  const state = noSession ? { title: t("reviewEmptyNoSession"), desc: "" }
    : missingTurnSnapshot ? { title: t("reviewMissingTurn"), desc: t("reviewMissingTurnDesc") }
    : noRepo ? { title: t("reviewNoRepo"), desc: "" }
    : noBase ? { title: t("reviewNoBase"), desc: "" }
    : files.length === 0 && !active.loading ? { title: t(SOURCE_EMPTY[source][0]), desc: t(SOURCE_EMPTY[source][1]) }
    : null;

  return (
    // The shell's body is padded and scrolls; this panel is its own frame, edge to edge.
    <div className="-m-3 flex h-full min-h-0 flex-col @container/review" data-testid="review-panel" data-source={source}>
      {active.loading && activeData ? (
        <div role="progressbar" aria-label={t("loading")} className="h-0.5 shrink-0 animate-pulse bg-border motion-reduce:animate-none" />
      ) : null}

      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-3" data-testid="review-toolbar">
        <DropdownMenu>
          <DropdownMenuTrigger>
            <Button variant="ghost" size="sm" className="h-7 shrink-0 gap-1 whitespace-nowrap px-2 text-caption font-medium" data-testid="review-source">
              <span className="whitespace-nowrap">{t(SOURCE_LABEL[source])}</span>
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
                  {(() => {
                    const cached = listings[row].data ?? reviewListingCache.get(reviewCacheKey(cwd, sessionId, row, row === "turn" ? target : null));
                    return cached ? cached.files.length : "…";
                  })()}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <Tooltip>
          <TooltipTrigger asChild>
            <span className="mr-auto flex min-w-0 items-center gap-1.5 whitespace-nowrap font-mono text-caption tabular-nums">
              <span className="text-pen-green">+{totals.added}</span>
              <span className="text-pen-pink">−{totals.removed}</span>
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom" interactive={false}>{t("reviewTotal")}</TooltipContent>
        </Tooltip>

        <IconButton
          label={t("reviewRefresh")}
          onClick={reloadAll}
          testId="review-refresh"
          className="size-7 shrink-0"
        >
          {busy === "refresh" ? <Loader2 className="size-icon-s animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <RefreshCw className="size-icon-s" aria-hidden="true" />}
        </IconButton>
        {hasAnyRepo ? (
          <IconButton
            label={t("reviewGraph")}
            onClick={() => {
              const next = !graphOpen;
              setGraphOpen(next);
              if (!next) return;
              setGraphCommits(null);
              setGraphLoading(true);
              void api.gitCommits(cwd, 100)
                .then((answer) => setGraphCommits(answer.ok ? answer.commits : []))
                .catch(() => setGraphCommits([]))
                .finally(() => setGraphLoading(false));
            }}
            testId="review-graph"
            className="size-7 shrink-0"
          >
            {graphLoading ? <Loader2 className="size-icon-s animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <GitBranch className="size-icon-s" aria-hidden="true" />}
          </IconButton>
        ) : null}

        {hasAnyRepo ? (
          <div className="ml-1 flex shrink-0 items-center overflow-hidden rounded-full bg-[#2563eb] text-white" data-testid="review-commit-split">
            <button
              type="button"
              disabled={busy !== null || (stagedCount === 0 && unstagedCount === 0)}
              onClick={() => openQuickCommit()}
              data-testid="review-commit-primary"
              className="flex h-7 items-center px-2.5 text-caption font-medium transition-colors hover:bg-[#1d4ed8] disabled:pointer-events-none disabled:opacity-50"
            >
              {t("gitCommit")}
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger>
                <button
                  type="button"
                  aria-label={t("reviewCommitMenu")}
                  disabled={busy !== null}
                  data-testid="review-commit-menu"
                  className="flex h-7 items-center border-l border-white/25 px-1.5 transition-colors hover:bg-[#1d4ed8] disabled:pointer-events-none disabled:opacity-50"
                >
                  <ChevronDown className="size-3" aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" sideOffset={6} className="min-w-52">
                <DropdownMenuItem
                  onSelect={() => openQuickCommit("all")}
                  disabled={busy !== null || (stagedCount === 0 && unstagedCount === 0)}
                  data-testid="review-commit-all"
                >
                  {t("reviewStageAndCommitAll")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => openQuickCommit("staged")}
                  disabled={busy !== null || stagedCount === 0}
                  data-testid="review-commit"
                >
                  {t("reviewCommitStaged")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => void write("push", "push", {})}
                  disabled={busy !== null}
                  data-testid="review-push"
                >
                  {t("reviewPush")}
                </DropdownMenuItem>
                {onOpenGit ? (
                  <DropdownMenuItem onSelect={() => onOpenGit()} data-testid="review-open-git">
                    {t("reviewOpenGit")}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : null}

        <DropdownMenu>
          <DropdownMenuTrigger>
            <Button variant="ghost" size="icon" aria-label={t("reviewMore")} className="size-7 text-muted-foreground" data-testid="review-more">
              <MoreHorizontal className="size-icon-s" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={6} className="min-w-48">
            <DropdownMenuItem onSelect={() => onOpenGit?.()} disabled={!onOpenGit} data-testid="review-more-git">
              {t("reviewOpenGit")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => void write("push", "push", {})}
              disabled={!hasAnyRepo || busy !== null}
              data-testid="review-more-push"
            >
              {t("reviewPush")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {graphOpen ? (
        <div className="flex min-h-48 shrink-0 flex-col border-b border-border bg-muted/25" data-testid="review-git-graph">
          <div className="flex items-center justify-between gap-2 px-3 py-1.5">
            <span className="text-caption font-medium text-foreground">{t("reviewGraph")}</span>
            <IconButton label={t("cancel")} onClick={() => setGraphOpen(false)} testId="review-graph-close" className="size-5">
              <X className="size-3" aria-hidden="true" />
            </IconButton>
          </div>
          {graphLoading ? <PanelLoading /> : null}
          {!graphLoading && (graphCommits?.length ?? 0) === 0 ? <PanelEmpty>{t("gitGraphEmpty")}</PanelEmpty> : null}
          {graphCommits && graphCommits.length > 0 ? <GitCommitGraph commits={graphCommits} /> : null}
        </div>
      ) : null}

      {commitMode ? (
        <form
          onSubmit={(event) => { event.preventDefault(); void submitCommit(); }}
          className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-muted/35 px-3 py-2"
          data-testid="review-commit-bar"
        >
          <div className="flex items-center justify-between gap-2 text-caption text-muted-foreground">
            <span className="truncate font-medium text-foreground">
              {t(commitMode === "all" ? "reviewStageAndCommitAll" : "reviewCommitStaged")}
            </span>
            <button
              type="button"
              aria-label={t("cancel")}
              onClick={() => { setCommitMode(null); setFailure(null); }}
              className="grid size-5 place-items-center rounded text-muted-foreground hover:bg-hover hover:text-foreground"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="min-w-0 flex-1">
              <Input
                value={commitMessage}
                onChange={setCommitMessage}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setCommitMode(null);
                    setFailure(null);
                  }
                }}
                placeholder={t("gitCommitMessage")}
                autoFocus
                disabled={busy !== null}
                classNames={{ field: "h-7 rounded-md", input: "text-caption" }}
                data-testid="review-commit-input"
              />
            </div>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={busy !== null}
              className="h-7 shrink-0 px-2.5 text-caption"
              data-testid="review-commit-submit"
            >
              {busy === "commit" ? <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : t("gitCommit")}
            </Button>
          </div>
        </form>
      ) : null}

      {note ? (
        <p className="shrink-0 px-3 pt-2 text-caption text-tertiary" aria-live="polite">{note}</p>
      ) : null}

      {readOnly ? (
        <p className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/50 px-3 py-2 text-caption text-muted-foreground">
          <Lock className="size-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            {t(source === "turn" ? "reviewReadOnlyTurn" : source === "session" ? "reviewReadOnlySession" : "reviewReadOnlyBranch")}
          </span>
          {pinnedTurn && onTargetChange ? (
            <button
              type="button"
              onClick={() => onTargetChange(null)}
              data-testid="review-back-latest-turn"
              className="shrink-0 rounded-md border border-border bg-background px-2 py-0.5 text-caption font-medium text-foreground transition-colors hover:bg-hover"
            >
              {t("reviewBackToLatestTurn")}
            </button>
          ) : null}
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
      ) : active.loading && activeData === null ? (
        // Nothing has been read yet: wait briefly before showing a spinner so fast local repos appear directly.
        showColdLoading ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6">
            <PanelLoading />
          </div>
        ) : <div className="min-h-0 flex-1" />
      ) : (
        <>
          <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-caption text-tertiary">
            {!readOnly && files.length > 0 ? (
              <div role="group" aria-label={t("reviewBulk")} className="flex items-center gap-1.5" data-testid="review-bulk">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => void write("all", stagedSource ? "unstage" : "stage", { paths: [] })}
                  className="h-6 gap-1 rounded-md border border-border bg-card/70 px-2 text-caption font-medium text-foreground shadow-none hover:bg-hover hover:text-foreground"
                  data-testid="review-stage-all"
                >
                  {stagedSource ? <Minus className="size-3" aria-hidden="true" /> : <Plus className="size-3" aria-hidden="true" />}
                  <span>{t(stagedSource ? "reviewUnstageAll" : "reviewStageAll")}</span>
                </Button>
                {restorable && !truncated ? (
                  <ConfirmButtonPill
                    label={t("reviewDiscardAll")}
                    confirmLabel={t("reviewDiscardAllArmed")}
                    disabled={busy !== null}
                    onConfirm={() => void write("all", "discard", { paths: files.map((file) => file.path) })}
                  />
                ) : null}
              </div>
            ) : (
              <span className="tabular-nums">{t("reviewFiles", { count: files.length })}</span>
            )}
            <div className="ml-auto flex shrink-0 items-center gap-1">
              <IconButton label={t("reviewExpandAll")} onClick={() => setAll(true)} className="size-6" testId="review-expand-all">
                <ChevronsUpDown className="size-icon-s" aria-hidden="true" />
              </IconButton>
              <IconButton label={t("reviewCollapseAll")} onClick={() => setAll(false)} className="size-6" testId="review-collapse-all">
                <ChevronsDownUp className="size-icon-s" aria-hidden="true" />
              </IconButton>
              <div role="group" aria-label={t("reviewDiffView")} className="flex rounded-md border border-border p-0.5">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-pressed={mode === "unified"}
                  onClick={() => setMode("unified")}
                  data-testid="review-mode-unified"
                  className={cn(
                    "h-6 gap-1 rounded-sm border-0 px-2 text-caption shadow-none",
                    mode === "unified" ? "bg-muted text-foreground hover:bg-muted" : "text-muted-foreground hover:bg-hover hover:text-foreground",
                  )}
                >
                  <Rows3 className="size-3" aria-hidden="true" />
                  {t("reviewUnified")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-pressed={mode === "split"}
                  onClick={() => setMode("split")}
                  data-testid="review-mode-split"
                  className={cn(
                    "h-6 gap-1 rounded-sm border-0 px-2 text-caption shadow-none",
                    mode === "split" ? "bg-muted text-foreground hover:bg-muted" : "text-muted-foreground hover:bg-hover hover:text-foreground",
                  )}
                >
                  <Columns2 className="size-3" aria-hidden="true" />
                  {t("reviewSplit")}
                </Button>
              </div>
            </div>
          </div>

          <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto" data-testid="review-list">
            {files.map((file) => {
              const rangeScope = source === "session" ? "session" : "turn";
              const rangeTarget = source === "turn" ? target : null;
              const cacheKey = snapshotSource ? turnPatchKey(sessionId, rangeScope, rangeTarget, file.path) : "";
              const cachedPatch = snapshotSource ? turnPatchCache.get(cacheKey) : undefined;
              const turnState = snapshotSource ? turnPatchState[cacheKey] : undefined;
              const effectivePatch = cachedPatch ?? turnState?.fallbackPatch;
              const resolvedFile = effectivePatch
                ? { ...file, patch: effectivePatch, binary: effectivePatch.binary }
                : file;
              return (
                <FileBlock
                  key={keyOf(file)}
                  file={resolvedFile}
                  cwd={cwd}
                  open={expanded[keyOf(file)] ?? false}
                  mode={mode}
                  readOnly={readOnly}
                  restorable={restorable}
                  busy={busy}
                  stagedSource={stagedSource}
                  diffLoading={!effectivePatch && turnState?.loading === true}
                  diffError={turnState?.error}
                  onNeedDiff={snapshotSource ? (filePath) => { void loadSnapshotDiff(rangeScope, filePath); } : undefined}
                  omittedPatch={file.patchOmitted}
                  refreshKey={refreshKey}
                  listingGeneration={activeData?.generation ?? 0}
                  onNeedPatch={gitSource ? () => fetchFilePatch(cwd, gitSource, file.path) : undefined}
                  onOpenFile={cwd ? () => {
                    void openFileWithOpener(cwd, file.path).catch((error) => {
                      setNote(errorText(error));
                    });
                  } : undefined}
                  onToggle={() => toggle(file)}
                  onStage={() => void write(
                    `stage:${file.path}`,
                    stagedSource ? "unstage" : "stage",
                    { paths: [file.path] },
                  )}
                  onDiscard={() => void write(`discard:${file.path}`, "discard", { paths: [file.path] })}
                  onHunk={(index, action, patchText) => void write(
                    `hunk:${file.path}:${index}`,
                    "apply-hunk",
                    { mode: action, patch: hunkPatch(patchText, index) },
                  )}
                />
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

/** One file: its row, and the diff under it once it is open. */
function FileBlock({ file, cwd, open, mode, readOnly, restorable, busy, stagedSource, diffLoading = false, diffError, onNeedDiff, onNeedPatch, omittedPatch, refreshKey = 0, listingGeneration = 0, onOpenFile, onToggle, onStage, onDiscard, onHunk }: {
  file: FileView;
  cwd: string;
  open: boolean;
  mode: "unified" | "split";
  readOnly: boolean;
  /** Whether this source offers restoring; the index does not, and neither do the read-only ones. */
  restorable: boolean;
  busy: string | null;
  stagedSource: boolean;
  diffLoading?: boolean;
  diffError?: string;
  onNeedDiff?: (filePath: string) => void;
  onNeedPatch?: () => Promise<{ ok: true; patch: string } | { ok: false; code: string; error: string }>;
  /** Set when the listing left this file's patch out; it is fetched on first open. */
  omittedPatch?: "too-large" | "limit";
  /** Changes when the panel re-read the folder: an omitted patch is fetched again for the new listing. */
  refreshKey?: number;
  /** The listing read this row came from: a newer read replaces a patch loaded for an older one. */
  listingGeneration?: number;
  onOpenFile?: () => void;
  onToggle: () => void;
  onStage: () => void;
  onDiscard: () => void;
  onHunk: (index: number, action: "stage" | "unstage" | "discard", patch: FilePatch) => void;
}) {
  const { t } = usePanelStrings();
  const patchKey = `${file.path}\u0000${omittedPatch ?? ""}\u0000${refreshKey}\u0000${listingGeneration}`;
  // The load state belongs to the request key too: a request cancelled by a newer listing or a
  // closed row leaves no loading flag behind for the next render.
  const [extra, setExtra] = useState<{ key: string; patch?: FilePatch; error?: "too-large" | "unavailable" } | null>(null);
  const [loadingKey, setLoadingKey] = useState("");
  const extraLoading = loadingKey === patchKey;
  const extraCurrent = extra && extra.key === patchKey ? extra : null;
  const onNeedPatchRef = useRef(onNeedPatch);
  onNeedPatchRef.current = onNeedPatch;
  useEffect(() => {
    if (open && onNeedDiff) onNeedDiff(file.path);
  }, [open, onNeedDiff, file.path]);
  useEffect(() => {
    if (!open || !omittedPatch || !onNeedPatchRef.current || file.patch.hunks.length > 0) {
      setLoadingKey((current) => (current === patchKey ? "" : current));
      return;
    }
    let cancelled = false;
    setLoadingKey(patchKey);
    setExtra(null);
    void onNeedPatchRef.current().then((result) => {
      if (cancelled) return;
      setLoadingKey("");
      if (result.ok) setExtra({ key: patchKey, patch: parseFilePatch(result.patch) });
      else setExtra({ key: patchKey, error: result.code === "too-large" ? "too-large" : "unavailable" });
    }, () => {
      if (cancelled) return;
      setLoadingKey("");
      setExtra({ key: patchKey, error: "unavailable" });
    });
    return () => { cancelled = true; };
  }, [open, patchKey, omittedPatch, file.patch.hunks.length]);
  const extraPatch = file.patch.hunks.length === 0 ? extraCurrent?.patch ?? null : null;
  const patch = extraPatch ?? file.patch;
  const patchFailure = file.patch.hunks.length === 0 ? extraCurrent?.error ?? null : null;
  const shownFile = patch === file.patch ? file : {
    ...file,
    patch,
    binary: patch.binary,
    added: file.added || patch.hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.type === "add").length, 0),
    removed: file.removed || patch.hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.type === "del").length, 0),
  };
  // A block of a file git does not track cannot be staged on its own: only the whole file can.
  const hunkWritable = !readOnly && !file.untracked && !file.binary;
  return (
    <div className="border-b border-border" data-testid="review-file" data-path={file.path}>
      {/* While this file's diff scrolls under the list's top edge, its own row stays there to name
          the file and to fold it with one press. A solid background keeps the diff from showing
          through the bar, and the row is still the same toggle button. */}
      <div
        className={cn(
          "group sticky top-0 z-10 flex h-8 items-center gap-1.5 px-3 transition-colors",
          open ? "bg-muted" : "bg-background hover:bg-hover",
        )}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={onToggle}
              aria-expanded={open}
              data-testid="review-file-toggle"
              className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
            >
              <ChevronRight className={cn("size-3 shrink-0 text-tertiary transition-transform", open && "rotate-90")} aria-hidden="true" />
              <FileTypeIcon path={file.path} />
              <span className="max-w-[68%] shrink-0 truncate text-caption font-medium text-foreground">{file.name}</span>
              {file.dir ? <span className="min-w-0 flex-1 truncate text-caption text-tertiary">{file.dir}</span> : null}
              <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-caption tabular-nums">
                <span className="text-pen-green">+{file.added}</span>
                <span className="text-pen-pink">−{file.removed}</span>
              </span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" interactive={false}>
            <span className="max-w-sm break-all font-mono">{file.path}</span>
          </TooltipContent>
        </Tooltip>
        {onOpenFile ? (
          <IconButton
            label={t("filesOpenPreferred")}
            onClick={onOpenFile}
            className="size-6 shrink-0 text-tertiary hover:text-foreground"
            testId="review-file-open"
          >
            <ExternalLink className="size-icon-xs" aria-hidden="true" />
          </IconButton>
        ) : null}
        {/* Shown only while hovered or keyboard-focused so the filename keeps full width at rest. */}
        {!readOnly ? (
          <span className="hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex">
            {restorable ? (
              <ConfirmIconButton
                label={t("reviewDiscard", { name: file.name })}
                confirmLabel={t("reviewDiscardArmed", { name: file.name })}
                disabled={busy !== null}
                onConfirm={onDiscard}
                className="size-6"
              >
                {busy === `discard:${file.path}` ? <Loader2 className="size-icon-s animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Undo2 className="size-icon-s" aria-hidden="true" />}
              </ConfirmIconButton>
            ) : null}
            <IconButton
              label={t(stagedSource ? "reviewUnstage" : "reviewStage", { name: file.name })}
              disabled={busy !== null}
              onClick={onStage}
              className="size-6"
              testId="review-file-stage"
            >
              {busy === `stage:${file.path}` ? (
                <Loader2 className="size-icon-s animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : stagedSource ? (
                <Minus className="size-icon-s" aria-hidden="true" />
              ) : (
                <Plus className="size-icon-s" aria-hidden="true" />
              )}
            </IconButton>
          </span>
        ) : null}
      </div>

      {open ? (
        <div className="mx-3 mb-3 overflow-hidden rounded-md border border-border bg-background" data-testid="review-diff">
          {diffLoading || (extraLoading && file.patch.hunks.length === 0) ? (
            <div className="px-3">
              <PanelLoading label={t("reviewLoading")} />
            </div>
          ) : diffError ? (
            <p className="px-3 py-2 text-caption text-destructive">{diffError}</p>
          ) : patchFailure ? (
            <p className="px-3 py-2 text-caption text-tertiary" data-testid="review-patch-note">
              {patchFailure === "too-large" ? t("reviewPatchTooLarge") : t("reviewPatchUnavailable")}
            </p>
          ) : file.binary ? (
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
          ) : patch.hunks.length === 0 ? (
            <p className="px-3 py-2 text-caption text-tertiary">{t("reviewNoHunks")}</p>
          ) : (
            <div>
              {patch.hunks.map((hunk, index) => (
                <div key={index} className="border-b border-border last:border-b-0" data-testid="review-hunk">
                  <p className="bg-muted/50 px-3 py-1 font-mono text-caption text-tertiary">{hunk.head}</p>
                  {mode === "split" ? (
                    <SplitHunk
                      hunk={hunk}
                      actions={<HunkActions
                        index={index}
                        file={shownFile}
                        busy={extraLoading ? "loading" : busy}
                        writable={hunkWritable}
                        restorable={restorable}
                        stagedSource={stagedSource}
                        onHunk={(at, action) => onHunk(at, action, shownFile.patch)}
                      />}
                    />
                  ) : (
                    <UnifiedHunk
                      hunk={hunk}
                      actions={<HunkActions
                        index={index}
                        file={shownFile}
                        busy={extraLoading ? "loading" : busy}
                        writable={hunkWritable}
                        restorable={restorable}
                        stagedSource={stagedSource}
                        onHunk={(at, action) => onHunk(at, action, shownFile.patch)}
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
        <Loader2 className="size-3 animate-spin text-tertiary motion-reduce:animate-none" aria-hidden="true" />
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
  add: "bg-pen-green/10 shadow-[inset_2px_0_0_var(--color-pen-green)]",
  del: "bg-pen-pink/10 shadow-[inset_2px_0_0_var(--color-pen-pink)]",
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
    <div className="font-mono text-caption leading-5">
      {hunk.gapBefore > 0 ? (
        <div className="border-y border-border/50 bg-muted/40 px-3 py-1 text-caption text-tertiary">
          {t("reviewGap", { count: hunk.gapBefore })}
        </div>
      ) : null}
      {hunk.lines.map((line, at) => (
        <div
          key={at}
          className={cn("grid grid-cols-[2.75rem_1rem_minmax(0,1fr)] items-start", ROW_TONE[line.type], at === lastChanged && "group")}
        >
          <span className="select-none pr-2 text-right tabular-nums text-tertiary/75">{lineNumber(line) ?? ""}</span>
          <span className={cn("select-none text-center", SIGN_TONE[line.type])}>{SIGN[line.type]}</span>
          {/* A code line wraps by itself and follows the column's width: there is no switch. */}
          <span className="min-w-0 whitespace-pre-wrap break-words pr-3 text-foreground">{line.text}{at === lastChanged ? actions : null}</span>
        </div>
      ))}
    </div>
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
      <div className="font-mono text-caption leading-5">
        {side.map((line, at) => (
          <div
            key={at}
            className={cn("grid grid-cols-[2.25rem_0.85rem_minmax(0,1fr)] items-start", line ? ROW_TONE[line.type] : "bg-muted/30")}
          >
            <span className="select-none pr-1 text-right tabular-nums text-tertiary/75">
              {line ? (name === "left" ? line.oldNo : line.newNo) ?? "" : ""}
            </span>
            <span className={cn("select-none text-center", line ? SIGN_TONE[line.type] : "text-tertiary")}>
              {line ? SIGN[line.type] : ""}
            </span>
            <span className="min-w-0 whitespace-pre-wrap break-words pr-2 text-foreground">{line?.text ?? ""}</span>
          </div>
        ))}
        {target === name ? (
          <div className="group px-2 py-0.5 text-right">{actions}</div>
        ) : null}
      </div>
    </div>
  );
  return (
    <>
      {hunk.gapBefore > 0 ? (
        <p className="border-y border-border/50 bg-muted/40 px-3 py-1 text-caption text-tertiary">{t("reviewGap", { count: hunk.gapBefore })}</p>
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
      variant="ghost"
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
      className={cn(
        "h-6 gap-1 rounded-md border px-2 text-caption font-medium shadow-none",
        armed
          ? "border-pen-pink/50 bg-pen-pink/15 text-pen-pink hover:bg-pen-pink/20 hover:text-pen-pink"
          : "border-border bg-card/70 text-muted-foreground hover:border-pen-pink/35 hover:bg-pen-pink/10 hover:text-pen-pink",
      )}
      data-testid="review-discard-all"
    >
      <Undo2 className="size-3" aria-hidden="true" />
      <span>{armed ? confirmLabel : label}</span>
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
