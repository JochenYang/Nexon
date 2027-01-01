"use client";

/**
 * How one stretch of work reads: a call as a line that opens into its output, a group of calls as
 * one line that says what the stretch did, and a thought as a line that opens into what was thought.
 *
 * The conversation draws its rows with these, and so does a side branch: one module, so the status
 * of a tool, the icons, the wording and the folding are the same in both places.
 */

import { Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { motion, useReducedMotion } from "motion/react";
import { Ban, Check, ChevronRight, CircleAlert, CircleCheck, CircleX, LoaderCircle, Sparkles } from "lucide-react";
import { useI18n } from "../i18n";
import { api } from "../api";
import type { Item, ReasoningRow, ToolRow, ToolStatus } from "@/lib/thread-items";
import { approvalReasonKey, diffLinesOf, promptPath } from "@/lib/thread-items";
import { FileDiff } from "@/components/agents/file-diff";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { ToolApproval, ToolApprovalCode } from "@/components/agents/tool-approval";
import { ToolResultOutput } from "@/components/agents/tool-result";
import { formatTokenCount } from "@/components/agents/context-meter";
import { languageOf } from "@/lib/patch";
import { openFileWithOpener } from "@/lib/file-opener";
import { SPRING_SWAP } from "@/lib/ease";
import { TEXT_SHIMMER_CLASS_NAME, TEXT_SHIMMER_KEYFRAMES, textShimmerStyle } from "@/lib/text-shimmer";
import { useStatusOpen } from "@/lib/hooks/use-status-open";
import { useNowSeconds } from "@/lib/clock";
import { durationText } from "@/lib/duration";
import { cn } from "@/lib/utils";
import {
  ConversationCwdContext,
  ConversationIdContext,
  ImagePreviewContext,
  OpenReviewContext,
  WidgetSendContext,
} from "@/lib/thread-context";
import { groupSummary, stepKind, stepLine, stepPhrase, stepTarget } from "@/lib/step-text";

export { groupSummary, stepKind, stepLine, stepPhrase, stepTarget };
export type { StepKind } from "@/lib/step-text";

/** A picture in the conversation: a press opens it centred, at its own size. */
export function PreviewImage({ src, alt, path, className }: { src: string; alt: string; path?: string; className?: string }) {
  const { t } = useI18n();
  const open = useContext(ImagePreviewContext);
  if (!src) return null;
  return (
    <button
      type="button"
      data-testid="conversation-image"
      aria-label={t("imagePreviewOpen", { name: alt || t("imagePreview") })}
      className="block cursor-zoom-in rounded-lg outline-none  "
      onClick={() => open(src, alt, path, "lightbox")}
    >
      {/* The page's own policy does not let a reply's picture come from outside the app. Should
          that ever change, the picture is at least asked for without a referrer. */}
      <img src={src} alt={alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" className={className} />
    </button>
  );
}

/** What kind of step a call is, from the tool's name. */

export function StepIcon({ status }: { status: ToolStatus }) {
  if (status === "running") return <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />;
  if (status === "success") return <CircleCheck className="size-3" aria-hidden="true" />;
  if (status === "concerns") return <CircleAlert className="size-3 text-pen-orange" aria-hidden="true" />;
  if (status === "stopped") return <Ban className="size-3" aria-hidden="true" />;
  return <CircleX className="size-3 text-pen-pink" aria-hidden="true" />;
}

/** The triangle of a row that opens downward: it points along the row while it is closed, and down while it is open. */
export function RowTriangle({ open }: { open: boolean }) {
  const reduce = useReducedMotion() ?? false;
  return (
    <motion.span
      aria-hidden="true"
      animate={{ rotate: open ? 90 : 0 }}
      transition={reduce ? { duration: 0 } : SPRING_SWAP}
      className="inline-flex shrink-0 text-muted-foreground/70 group-hover:text-foreground"
    >
      <ChevronRight className="size-3" />
    </motion.span>
  );
}

/** The classes every step's line shares: one row high, quiet until the pointer is on it. */
export const STEP_LINE = "thread-process group flex h-7 min-w-0 w-full items-center gap-1.5 rounded-full px-1 text-left text-muted-foreground outline-none transition-colors hover:text-foreground";

/**
 * A row whose tool read a picture, from before the event carried the bytes (or with an image too
 * large for the event stream). The file is still on disk, so opening the row asks for it and
 * shows it in the same lightbox a conversation picture uses.
 */
function ReadImageFallback({ item }: { item: ToolRow }) {
  const { t } = useI18n();
  const open = useContext(ImagePreviewContext);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const path = item.target ?? "";
  const cwd = useContext(ConversationCwdContext);
  const isImageRead = item.name === "read" && /\.(png|jpe?g|gif|webp)$/i.test(path);
  useEffect(() => {
    if (!isImageRead || !cwd) return;
    let alive = true;
    void api.file(cwd, path)
      .then((file) => { if (alive && file.dataUrl) setSrc(file.dataUrl); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [isImageRead, cwd, path]);
  if (!isImageRead) return null;
  if (failed) return <p className="px-2 pb-1 text-caption text-tertiary">{t("toolImageMissing")}</p>;
  if (!src) return null;
  return (
    <div className="mt-1" data-testid="tool-image">
      <button
        type="button"
        className="block w-full cursor-zoom-in rounded-md"
        aria-label={t("toolImage")}
        onClick={() => open(src, path, path, "lightbox")}
      >
        <img src={src} alt={path} className="max-h-24 w-auto max-w-48 rounded-md border border-border bg-muted object-contain" />
      </button>
    </div>
  );
}

/** Output is arbitrary text: JSON gets colouring, while long command logs stay plain and cheap. */
function outputLanguageFor(_item: ToolRow, output: string): "json" | "text" {
  const trimmed = output.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) return "json";
  return "text";
}

/**
 * One call, as one line: what it did and what it worked on, with its output folded under it. A row
 * with nothing to open is the line alone.
 *
 * A line that does not fit is cut short, and nothing floats over the conversation to say the rest:
 * the row opens instead, and what the line could not carry is the first thing in its panel — the
 * command itself for a command, the whole sentence for anything else.
 */
export const StepRow = memo(function StepRow({ item }: { item: ToolRow }) {
  const { t } = useI18n();
  const sendPrompt = useContext(WidgetSendContext);
  const cwd = useContext(ConversationCwdContext);
  const running = item.status === "running";
  const sessionId = useContext(ConversationIdContext);
  // A stored artifact is read in bounded pieces: the row keeps what was read so far, where the
  // next piece starts and whether one is left, so a huge result never lands in the page at once.
  const [artifactText, setArtifactText] = useState("");
  const [artifactNext, setArtifactNext] = useState(0);
  const [artifactMore, setArtifactMore] = useState(false);
  const [artifactFailed, setArtifactFailed] = useState(false);
  const readArtifact = async (offset: number) => {
    const receipt = item.artifact;
    if (!receipt || !sessionId) return;
    try {
      const piece = await api.artifact(sessionId, receipt.id, offset, 4000);
      setArtifactText((current) => (offset === 0 ? piece.content : current + piece.content));
      setArtifactNext(piece.nextOffset);
      setArtifactMore(piece.more);
      setArtifactFailed(false);
    } catch {
      setArtifactFailed(true);
    }
  };
  const seconds = item.startedAt !== undefined && item.endedAt !== undefined
    ? Math.max(0, Math.round(item.endedAt - item.startedAt))
    : null;
  const line = stepLine(item, t);
  // A review step also says which model answered and what it spent, when the call reported it.
  const review = item.review;
  const diff = item.diff;
  const allDiffs = useMemo(
    () => (item.diffs?.length ? item.diffs : diff ? [diff] : []),
    [item.diffs, diff],
  );
  const diffTotal = useMemo(() => {
    if (allDiffs.length === 0) return null;
    const files = new Set<string>();
    let additions = 0;
    let deletions = 0;
    for (const entry of allDiffs) {
      files.add(entry.path || item.target || "file");
      additions += entry.additions;
      deletions += entry.deletions;
    }
    return { files: files.size, additions, deletions };
  }, [allDiffs, item.target]);
  const openReview = useContext(OpenReviewContext);
  const renderedDiffs = useMemo(() => {
    const byPath = new Map<string, {
      filePath: string;
      additions: number;
      deletions: number;
      truncated: boolean;
      lines: ReturnType<typeof diffLinesOf>;
    }>();
    allDiffs.forEach((entry, idx) => {
      const filePath = entry.path ?? item.target ?? "";
      const key = filePath || "file";
      const lines = diffLinesOf(entry).map((line) => ({ ...line, id: `${idx}:${line.id}` }));
      const existing = byPath.get(key);
      if (existing) {
        existing.additions += entry.additions;
        existing.deletions += entry.deletions;
        existing.truncated = existing.truncated || entry.truncated;
        existing.lines.push(...lines);
      } else {
        byPath.set(key, {
          filePath,
          additions: entry.additions,
          deletions: entry.deletions,
          truncated: entry.truncated,
          lines,
        });
      }
    });
    return [...byPath.values()];
  }, [allDiffs, item.target]);
  const rbwPath = item.readBeforeWrite ? promptPath(item.readBeforeWritePath ?? item.target) : "";
  const subcallList = item.subcallList ?? [];
  const hasSubcalls = subcallList.length > 0;
  const hasReviewTokens = review && ((review.inputTokens ?? 0) > 0 || (review.outputTokens ?? 0) > 0);
  const reviewMeta = hasReviewTokens
    ? t("reviewMeta", {
        cached: formatTokenCount(review.cachedTokens ?? 0),
        input: formatTokenCount(review.inputTokens ?? 0),
        percent: (review.inputTokens ?? 0) > 0 ? Math.round(((review.cachedTokens ?? 0) / (review.inputTokens ?? 0)) * 100) : 0,
        output: formatTokenCount(review.outputTokens ?? 0),
      })
    : null;
  // A call that was over at once says nothing about how long it took: "0s" on every quick step is
  // noise, and the group's own line still carries the time of the whole run.
  const elapsed = seconds !== null && seconds > 0 ? durationText(seconds, t) : null;
  // A denied call carries its own reason ("this folder is not trusted yet", "a hook blocked it");
  // the generic sentence would name the wrong cause.
  const output = item.status === "denied" ? (item.output?.trim() || t("commandBlocked"))
    : item.status === "stopped" ? t("stopped")
      : item.output || (running ? "…" : "");
  const hasOutput = output !== "";
  // Whether the row is too narrow for its line. A cut line with nothing else to open still opens,
  // so that nothing a row says is out of reach.
  const ref = useRef<HTMLButtonElement | null>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current?.querySelector("[data-line]");
    if (!node) return;
    const measure = () => setCut(node.scrollWidth > node.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [line]);
  // The command itself belongs in the panel for every call: the folded line says what the command
  // is for (its description), and opening the row shows the exact command before its output.
  const command = stepKind(item.name ?? "bash") === "command" ? item.command : "";
  const showCommand = command !== "";
  const canOpen = hasOutput || cut || showCommand || renderedDiffs.length > 0 || hasSubcalls;
  const pictures = (() => {
    const list = Array.isArray(item.images) ? item.images.filter((url): url is string => typeof url === "string" && url !== "") : [];
    if (typeof item.image === "string" && item.image && !list.includes(item.image)) return [item.image, ...list];
    return list;
  })();
  const [open, setOpen] = useStatusOpen({
    status: running ? "running" : "done",
    initialStatus: "done",
    defaultOpen: false,
    decide: (previous, next) => (previous === "done" && next === "running" ? true
      : previous === "running" && next === "done" ? false
        : undefined),
  });
  return (
    <div data-testid="step-row" data-state={item.status} className="thread-process w-full min-w-0">
      <button
        ref={ref}
        type="button"
        aria-expanded={canOpen ? open : undefined}
        disabled={!canOpen}
        onClick={() => setOpen(!open)}
        className={cn(STEP_LINE, "text-thread-process hover:text-muted-foreground disabled:cursor-default disabled:hover:text-thread-process")}
      >
        <span className="grid size-3.5 shrink-0 place-items-center"><StepIcon status={item.status} /></span>
        <span data-line className="min-w-0 max-w-[min(34rem,100%)] truncate">{line}</span>
        {item.completed ? (
          <span data-testid="step-completed" className="shrink-0 text-caption text-thread-meta">{t("stepCompleted", { count: item.completed })}</span>
        ) : null}
        {canOpen ? <RowTriangle open={open} /> : null}
        {review?.model ? (
          <span data-testid="review-model" className="min-w-0 shrink truncate text-caption text-thread-meta">{review.model}</span>
        ) : null}
        {!running && review?.verdict ? (
          <span
            data-testid="review-verdict"
            className={cn(
              "shrink-0 rounded-full px-1.5 py-0.5 text-caption font-medium",
              review.verdict === "clear"
                ? "bg-pen-green/10 text-pen-green"
                : review.verdict === "concerns"
                  ? "bg-pen-orange/15 text-pen-orange"
                  : "bg-pen-pink/15 text-pen-pink",
            )}
          >
            {review.verdict === "clear"
              ? t("reviewVerdictClear")
              : review.verdict === "concerns"
                ? t("reviewVerdictConcerns")
                : t("reviewVerdictUnavailable")}
          </span>
        ) : null}
        {item.outputTruncated ? (
          <span
            data-testid="step-output-truncated"
            className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-caption text-tertiary"
          >
            {t("stepCodeOutputTruncated")}
          </span>
        ) : null}
        {diffTotal ? (
          <span data-testid="step-diff-stat" className="shrink-0 text-caption font-medium tabular-nums">
            {diffTotal.files > 1 ? (
              <span className="mr-1 text-thread-meta">{t("stepCodeFiles", { count: diffTotal.files })}</span>
            ) : null}
            <span className="text-pen-green">+{diffTotal.additions}</span>
            {" "}
            <span className="text-pen-pink">-{diffTotal.deletions}</span>
          </span>
        ) : null}
        {/* The triangle and the time both belong to the name: nothing of a step sits at the far end. */}
        {elapsed !== null ? <span className="shrink-0 text-caption tabular-nums text-thread-meta">{elapsed}</span> : null}
      </button>
      {/* A write the harness refused for what had not been read says which of the two it was, and
          offers the one thing that unblocks it: read the file first. */}
      {item.readBeforeWrite ? (
        <p data-testid="step-read-before-write" className="flex flex-wrap items-center gap-2 px-2 pt-0.5 text-caption text-pen-pink">
          <span>{item.readBeforeWrite === "unread"
            ? t("readBeforeWriteUnread")
            : item.readBeforeWrite === "partial"
              ? t("readBeforeWritePartial")
              : t("readBeforeWriteChanged")}</span>
          {rbwPath ? (
            <button
              type="button"
              data-testid="step-read-before-write-action"
              className="underline underline-offset-2 outline-none"
              onClick={() => sendPrompt(t("readBeforeWriteAsk", { path: rbwPath }))}
            >
              {t("readBeforeWriteAction")}
            </button>
          ) : null}
        </p>
      ) : null}
      {/* A result too large for the history was written out as an artifact: the row says so and
          offers the file itself, so what was dropped from the conversation is still reachable. */}
      {item.artifact ? (
        <p data-testid="step-artifact" className="flex flex-wrap items-center gap-2 px-2 pt-0.5 text-caption text-thread-meta">
          <span>{t("artifactStored", { bytes: item.artifact.bytes })}</span>
          {item.artifact.path ? (
            <button
              type="button"
              data-testid="step-artifact-open"
              className="underline underline-offset-2 outline-none"
              onClick={() => { void openFileWithOpener(cwd, item.artifact?.path ?? ""); }}
            >
              {t("artifactOpen")}
            </button>
          ) : null}
          {sessionId && (artifactNext === 0 || artifactMore) ? (
            <button
              type="button"
              data-testid="step-artifact-read"
              className="underline underline-offset-2 outline-none"
              onClick={() => { void readArtifact(artifactNext); }}
            >
              {t("artifactReadMore")}
            </button>
          ) : null}
          {artifactFailed ? (
            <span data-testid="step-artifact-failed" className="text-pen-pink">{t("artifactReadFailed")}</span>
          ) : null}
        </p>
      ) : null}
      {artifactText ? (
        <pre
          data-testid="step-artifact-text"
          className="max-h-60 overflow-auto whitespace-pre-wrap break-words px-2 py-1 text-caption text-tertiary"
        >
          {artifactText}
        </pre>
      ) : null}
      {canOpen ? (
        <AgentDisclosure open={open} className="px-1">
          {/* The diff scrolls inside its own viewport with its own scrollbar; the panel around it
              only scrolls the remaining output, so a wheel over the diff never moves an outer box. */}
          <div className="min-w-0 pb-1">
            {reviewMeta ? (
              <p data-testid="review-meta" className="px-2 pb-1 text-caption tabular-nums text-tertiary">{reviewMeta}</p>
            ) : null}
            {renderedDiffs.length > 0 ? (
              <div data-testid="step-diff" className="space-y-1.5 pb-1">
                {renderedDiffs.map((entry) => {
                  const filePath = entry.filePath;
                  const showFileHeader = renderedDiffs.length > 1 || item.name === "code";
                  return (
                    <div key={filePath || "file"} className="min-w-0">
                      {showFileHeader ? (
                        <div className="flex items-center justify-between gap-2 px-2 pb-0.5 text-caption">
                          <span className="min-w-0 truncate font-mono text-foreground/90">{filePath || "file"}</span>
                          <span className="shrink-0 tabular-nums">
                            <span className="text-pen-green">+{entry.additions}</span>
                            {" "}
                            <span className="text-pen-pink">-{entry.deletions}</span>
                          </span>
                        </div>
                      ) : null}
                      <FileDiff
                        file={filePath}
                        lines={entry.lines}
                        status="complete"
                        open
                        hideHeader
                        visibleScrollbar
                        language={languageOf(filePath)}
                        maxHeight={200}
                      />
                      {entry.truncated ? (
                        <p className="px-2 pb-0.5 text-caption text-tertiary" data-testid="step-diff-truncated">{t("toolDiffTruncated")}</p>
                      ) : null}
                      <button
                        type="button"
                        data-testid="step-diff-review"
                        onClick={(event) => {
                          event.stopPropagation();
                          openReview("turn", filePath || undefined);
                        }}
                        className="mt-0.5 px-2 text-caption text-tertiary underline-offset-2 hover:text-foreground hover:underline"
                      >
                        {t("toolDiffReview")}
                      </button>
                    </div>
                  );
                })}
                {item.diffsTruncated ? (
                  <p className="px-2 pb-0.5 text-caption text-tertiary">{t("toolDiffTruncated")}</p>
                ) : null}
              </div>
            ) : null}
            {hasSubcalls ? (
              <div data-testid="step-subcalls" className="mx-1 mb-1 rounded-lg border border-border/50 bg-background/50 px-2.5 py-1.5">
                <ul className="space-y-0.5 text-caption">
                  {subcallList.map((sub, idx) => (
                    <li key={sub.id ?? `${sub.name}:${idx}`} className="flex min-w-0 items-center gap-1.5">
                      <span className={cn("shrink-0", sub.ok ? "text-pen-green" : "text-pen-pink")}>
                        {sub.ok ? "✓" : "✗"}
                      </span>
                      <span className="shrink-0 font-mono text-foreground/85">{sub.name}</span>
                      {sub.target ? <span className="min-w-0 flex-1 truncate text-tertiary">{sub.target}</span> : null}
                      {!sub.ok && sub.status ? <span className="shrink-0 text-pen-pink">{sub.status}</span> : null}
                    </li>
                  ))}
                </ul>
                {item.subcallListTruncated ? (
                  <p className="pt-1 text-caption text-tertiary">{t("stepCodeSubcallsTruncated")}</p>
                ) : null}
              </div>
            ) : null}
            {showCommand || (cut && !showCommand) || hasOutput || pictures.length > 0 ? (
              <div data-testid="step-output" className="mx-1 mb-1 mt-0.5 overflow-hidden rounded-xl border border-border/60 bg-muted/50">
                <div className="max-h-64 min-w-0 overflow-y-auto overflow-x-hidden scrollbar-visible">
                  {showCommand ? (
                    <div data-testid="step-command" className="border-b border-border/50 bg-background/40 px-3 py-2">
                      <ToolResultOutput language="bash">{`$ ${command}`}</ToolResultOutput>
                    </div>
                  ) : null}
                  {cut && !showCommand ? (
                    <p className="break-all px-3 py-2 text-caption text-tertiary">{line}</p>
                  ) : null}
                  {hasOutput ? (
                    <div data-testid="step-output-body" className="px-3 py-2">
                      <ToolResultOutput language={outputLanguageFor(item, output)}>{output}</ToolResultOutput>
                    </div>
                  ) : null}
                  {/* Pictures the tool came back with — a computer batch's screenshot, a file the
                      read tool opened, or frames inner calls returned through `code` — where the
                      row stands. A press opens the side image panel beside the conversation. */}
                  {pictures.length > 0 ? (
                    <div className={cn("px-3 py-2", pictures.length > 1 && "flex flex-wrap gap-1.5")} data-testid="tool-image">
                      {pictures.map((src, index) => (
                        <PreviewImage
                          key={`${index}:${src.slice(0, 64)}`}
                          src={src}
                          alt={index === 0 ? (item.target || t("imagePreview")) : t("imagePreview")}
                          path={index === 0 ? item.target : undefined}
                          className="max-h-24 w-auto max-w-48 rounded-md border border-border bg-background object-contain"
                        />
                      ))}
                    </div>
                  ) : (
                    // A read of a picture from before the row carried its bytes: the file is still on
                    // disk, so the row asks for it when opened instead of showing only the header.
                    <ReadImageFallback item={item} />
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </AgentDisclosure>
      ) : null}
    </div>
  );
});

/** Whether a run of steps is still the active trailing stretch of an in-progress turn. */
export function isActiveStepRun(items: readonly Item[], run: { at: number; rows: readonly { index: number }[] }, activeTurn: boolean): boolean {
  if (!activeTurn) return false;
  const after = (run.rows[run.rows.length - 1]?.index ?? run.at - 1) + 1;
  for (let i = after; i < items.length; i += 1) {
    // A steered message is a marker inside the running turn, like the totals: it does not end the
    // stretch of work the turn is still doing.
    if (items[i].kind !== "stats" && items[i].kind !== "user") return false;
  }
  return true;
}

/**
 * For a row inside a stretch that is neither a call nor a thought (an approval or a question), so
 * the conversation keeps drawing it with its own card and the branch draws its own.
 */
export type StepRowRenderer = (item: Item, live: boolean) => ReactNode;

/**
 * Calls that ran one after another, as one line that opens into them. While one is running the line
 * says what it is doing and how long the group has taken; when the last one is over it says what
 * the group did, and folds. An approval the person has not answered keeps the group open: folding
 * it away would hide the question the turn is waiting on.
 */
export function StepGroup({ rows, onApprove, showThinking, active = false, renderRow }: {
  rows: { item: Item }[];
  onApprove: (id: string, allow: boolean | "scope" | "session" | "always") => Promise<void>;
  /** A thought inside the stretch is drawn in its panel, and folds with it like every other row. */
  showThinking: boolean;
  /** True while the enclosing turn is still executing this trailing stretch of work. */
  active?: boolean;
  /** Draws a row that is neither a call nor a thought; it is never called for those two. */
  renderRow?: StepRowRenderer;
}) {
  const { t } = useI18n();
  const openReview = useContext(OpenReviewContext);
  const { tools, groupChanges } = useMemo(() => {
    const collected = rows.flatMap(({ item }) => (item.kind === "tool" ? [item] : []));
    const byPath = new Map<string, { path: string; additions: number; deletions: number }>();
    let totalAdditions = 0;
    let totalDeletions = 0;
    for (const tool of collected) {
      const list = tool.diffs?.length ? tool.diffs : tool.diff ? [tool.diff] : [];
      for (const entry of list) {
        const key = entry.path || tool.target || "file";
        const cur = byPath.get(key) ?? { path: key, additions: 0, deletions: 0 };
        cur.additions += entry.additions;
        cur.deletions += entry.deletions;
        totalAdditions += entry.additions;
        totalDeletions += entry.deletions;
        byPath.set(key, cur);
      }
    }
    return { tools: collected, groupChanges: { files: [...byPath.values()], totalAdditions, totalDeletions } };
  }, [rows]);
  const waiting = rows.some(({ item }) => item.kind === "approval" && item.status === "pending");
  const toolRunning = tools.some((tool) => tool.status === "running");
  const thinking = active && rows.some(({ item }) => item.kind === "reasoning" && item.endedAt === undefined);
  const running = waiting || toolRunning;
  const working = running || thinking || active;
  const issueCount = tools.filter((tool) => tool.status === "error" || tool.status === "denied").length;
  const stoppedCount = tools.filter((tool) => tool.status === "stopped").length;
  const allFailed = tools.length > 0 && issueCount === tools.length;
  const current = [...tools].reverse().find((tool) => tool.status === "running");
  // How long the whole stretch took: from the earliest thought or call's start to the latest
  // finished row's end (or the live clock while the stretch is still running).
  let first: number | undefined;
  let last: number | undefined;
  for (const { item } of rows) {
    const start = item.kind === "tool" ? item.startedAt : item.kind === "reasoning" ? item.at : undefined;
    if (start !== undefined && (first === undefined || start < first)) first = start;
    const end = item.kind === "tool" ? item.endedAt : item.kind === "reasoning" ? (item.endedAt ?? item.at) : undefined;
    if (end !== undefined && (last === undefined || end > last)) last = end;
  }
  const now = useNowSeconds(working);
  const seconds = first !== undefined && (last !== undefined || working)
    ? Math.max(0, Math.round((working ? now : (last ?? now)) - first))
    : null;
  // Keep the elapsed duration visible after the stretch finishes so users can judge step cost.
  const elapsed = seconds !== null && seconds > 0 ? durationText(seconds, t) : null;
  // A finished stretch leads with what it did; a running one says what it is doing now.
  // A stretch with nothing to count still says it is done.
  const summary = working ? "" : groupSummary(tools, t);
  const baseLabel = waiting
    ? t("groupWaiting")
    : current
      ? stepPhrase(current, t, true)
      : thinking || active
        ? t("phaseThinking")
        : summary;
  // Keep the group open smoothly across thinking <-> command steps within the same active stretch,
  // folding once when the stretch ends (a reply begins or the turn finishes).
  const [open, setOpen] = useStatusOpen({
    status: working ? "working" : "complete",
    initialStatus: "complete",
    defaultOpen: false,
    decide: (previous, next) => (previous === "complete" && next === "working" ? true
      : previous === "working" && next === "complete" ? false
        : undefined),
  });
  const toggleRef = useRef<HTMLButtonElement>(null);
  const handleToggle = () => {
    const next = !open;
    const button = toggleRef.current;
    const scroller = button?.closest("section");
    const wasStuck = !next && Boolean(
      button && scroller && button.getBoundingClientRect().top <= scroller.getBoundingClientRect().top + 4,
    );
    setOpen(next);
    if (wasStuck && button) {
      requestAnimationFrame(() => button.scrollIntoView({ block: "nearest" }));
    }
  };
  return (
    <div data-testid="step-group" data-open={open ? "true" : "false"} className="thread-process w-full min-w-0">
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={open}
        onClick={handleToggle}
        className={cn(
          "group flex w-full min-w-0 flex-col rounded-lg px-1 text-left text-thread-process outline-none transition-colors hover:text-muted-foreground",
          open && "sticky top-0 z-(--z-raised) border-b border-border/50 bg-background",
        )}
      >
        <span className="flex h-7 min-w-0 w-full items-center gap-1.5">
          {working ? <style>{TEXT_SHIMMER_KEYFRAMES}</style> : null}
          <span className="grid size-3.5 shrink-0 place-items-center">
            {working
              ? <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              : allFailed
                ? <CircleX className="size-3 text-pen-pink" aria-hidden="true" />
                : issueCount > 0
                  ? <CircleAlert className="size-3 text-pen-orange" aria-hidden="true" />
                  : stoppedCount === tools.length && tools.length > 0
                    ? <Ban className="size-3" aria-hidden="true" />
                    : <Check className="size-3 text-thread-meta" aria-hidden="true" />}
          </span>
          <span
            data-line
            data-testid={!working ? "group-summary" : undefined}
            className={cn("min-w-0 max-w-[min(38rem,100%)] truncate font-medium", working && TEXT_SHIMMER_CLASS_NAME)}
            style={working ? textShimmerStyle(2.2) : undefined}
          >
            {baseLabel}
          </span>
          <RowTriangle open={open} />
          {/* The triangle and what follows both belong to the name: nothing of a step sits at the far end. */}
          {elapsed !== null ? (
            <span data-testid="group-elapsed" className="shrink-0 text-caption tabular-nums text-thread-meta">{elapsed}</span>
          ) : null}
          {!working && groupChanges.files.length > 0 ? (
            <span data-testid="group-diff-stat" className="shrink-0 text-caption font-medium tabular-nums">
              {groupChanges.files.length > 1 ? (
                <span className="mr-1 text-thread-meta">{t("stepCodeFiles", { count: groupChanges.files.length })}</span>
              ) : null}
              <span className="text-pen-green">+{groupChanges.totalAdditions}</span>
              {" "}
              <span className="text-pen-pink">-{groupChanges.totalDeletions}</span>
            </span>
          ) : null}
          {!working && issueCount > 0 ? (
            <span data-testid="group-issues" className="shrink-0 text-caption text-pen-orange">{t("groupIssues", { count: issueCount })}</span>
          ) : null}
        </span>
      </button>
      <AgentDisclosure open={open} className="pl-3">
        <div className="grid min-w-0 grid-cols-1 gap-0.5">
          {groupChanges.files.length > 0 ? (
            <div data-testid="group-changed-files" className="mb-1 flex flex-wrap items-center gap-1.5 rounded-lg border border-border/50 bg-muted/40 px-2.5 py-1.5 text-caption">
              <span className="shrink-0 font-medium text-muted-foreground">{t("groupChangedFiles", { count: groupChanges.files.length })}</span>
              {groupChanges.files.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => openReview("turn", file.path)}
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-background px-1.5 py-0.5 font-mono text-caption text-foreground hover:bg-hover"
                >
                  <span className="max-w-56 truncate">{file.path}</span>
                  <span className="shrink-0 tabular-nums text-pen-green">+{file.additions}</span>
                  <span className="shrink-0 tabular-nums text-pen-pink">-{file.deletions}</span>
                </button>
              ))}
            </div>
          ) : null}
          {rows.map(({ item }, rowIndex) => (item.kind === "tool"
            ? <StepRow key={item.id} item={item} />
            : item.kind === "reasoning"
              ? <ThoughtRow key={item.id} item={item} current={active && rowIndex === rows.length - 1} show={showThinking} />
              : <Fragment key={item.id}>{renderRow
                  ? renderRow(item, active && rowIndex === rows.length - 1)
                  : item.kind === "approval"
                    ? <ApprovalRow item={item} onApprove={(id, allow) => { void onApprove(id, allow); }} />
                    : null}</Fragment>))}
        </div>
      </AgentDisclosure>
    </div>
  );
}

/** A line that says what the turn is doing now, with nothing to open. */
export function StatusLine({ text, busy = false }: { text: string; busy?: boolean }) {
  return (
    <div data-testid="thought-status" className="thread-process flex h-7 items-center gap-1.5 px-1 text-thread-process">
      {busy ? <style>{TEXT_SHIMMER_KEYFRAMES}</style> : null}
      {busy
        ? <LoaderCircle className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        : <Sparkles className="size-3 shrink-0" aria-hidden="true" />}
      <span className={cn("truncate", busy && TEXT_SHIMMER_CLASS_NAME)} style={busy ? textShimmerStyle(2.2) : undefined}>{text}</span>
    </div>
  );
}

/**
 * What the model thought before an answer. It is a line while it is the thing the turn is doing —
 * "Thinking for 3 s" — and nothing once the model has moved on, unless the person asked to keep
 * thoughts: then it stays as a line that opens into what was thought.
 */
export function ThoughtRow({ item, current, show }: { item: ReasoningRow; current: boolean; show: boolean }) {
  const { t } = useI18n();
  const thinking = current && item.endedAt === undefined;
  const now = useNowSeconds(thinking);
  const seconds = Math.max(0, Math.round((item.endedAt ?? (thinking ? now : item.at ?? now)) - (item.at ?? now)));
  const [open, setOpen] = useStatusOpen({
    status: thinking ? "working" : "complete",
    initialStatus: "complete",
    defaultOpen: false,
    decide: (previous, next) => (previous === "complete" && next === "working" ? true
      : previous === "working" && next === "complete" ? false
        : undefined),
  });
  const panel = useRef<HTMLParagraphElement>(null);
  /** Whether the panel keeps to the newest text; the reader scrolling up turns it off. */
  const following = useRef(true);
  /** The position we put the panel at ourselves, so our own scroll is not read as the reader's. */
  const placed = useRef<number | null>(null);
  const toNewest = useCallback(() => {
    const node = panel.current;
    if (!node) return;
    placed.current = node.scrollHeight - node.clientHeight;
    node.scrollTop = placed.current;
  }, []);
  // A thought is read from its newest end: opening one shows what the model is thinking now, not
  // what it thought first. The box grows into its height after it opens, so the newest text is
  // placed again on the next frame.
  useLayoutEffect(() => {
    if (!open) return;
    following.current = true;
    toNewest();
    const frame = requestAnimationFrame(toNewest);
    return () => cancelAnimationFrame(frame);
  }, [open, toNewest]);
  // Coalesce streaming thought auto-scrolls per frame so long thoughts avoid forced layout thrashing.
  useEffect(() => {
    if (!open || !following.current) return;
    const frame = requestAnimationFrame(toNewest);
    return () => cancelAnimationFrame(frame);
  }, [item.text, open, toNewest]);
  if (!show) return thinking ? <StatusLine text={t("thinkingFor", { duration: durationText(seconds, t) })} busy /> : null;
  const label = thinking
    ? t("thinkingFor", { duration: durationText(seconds, t) })
    : t("thoughtFor", { duration: durationText(seconds, t) });
  return (
    <div data-testid="thread-reasoning" data-seconds={seconds} data-open={open ? "true" : "false"} className="thread-process w-full">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={cn(STEP_LINE, "text-thread-process hover:text-muted-foreground")}>
        <span className="grid size-3.5 shrink-0 place-items-center"><Sparkles className="size-3" aria-hidden="true" /></span>
        <span data-line className="min-w-0 truncate">{label}</span>
        <RowTriangle open={open} />
      </button>
      <AgentDisclosure open={open} className="px-1">
        <p
          ref={panel}
          data-testid="thought-text"
          onScroll={(event) => {
            const node = event.currentTarget;
            if (placed.current !== null && Math.abs(node.scrollTop - placed.current) < 1) return;
            following.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 4;
          }}
          className="thread-thought max-h-52 overflow-auto whitespace-pre-wrap break-words border-l border-border pl-2 leading-6 text-thread-process"
        >
          {item.text}
        </p>
      </AgentDisclosure>
    </div>
  );
}

type ApprovalTranslate = ReturnType<typeof useI18n>["t"];

function approvalActionLabel(t: ApprovalTranslate, action: string | undefined): string {
  switch (action) {
    case "read": return t("approvalActionRead");
    case "write": return t("approvalActionWrite");
    case "edit": return t("approvalActionEdit");
    case "execute": return t("approvalActionExecute");
    case "network": return t("approvalActionNetwork");
    case "desktop": return t("approvalActionDesktop");
    case "mcp": return t("approvalActionMcp");
    case "schedule": return t("approvalActionSchedule");
    case "team": return t("approvalActionTeam");
    case "settings": return t("approvalActionSettings");
    default: return t("approvalTitle");
  }
}

function approvalCapabilityLabel(t: ApprovalTranslate, capability: string): string | null {
  switch (capability) {
    case "read-only": return t("approvalCapReadOnly");
    case "writes-files": return t("approvalCapWritesFiles");
    case "runs-commands": return t("approvalCapRunsCommands");
    case "network": return t("approvalCapNetwork");
    case "controls-app": return t("approvalCapControlsApp");
    case "changes-team": return t("approvalCapChangesTeam");
    case "writes-schedule": return t("approvalCapWritesSchedule");
    case "changes-settings": return t("approvalCapChangesSettings");
    case "external-tool": return t("approvalCapExternalTool");
    default: return null;
  }
}

/** One approval request as a card, with the same reason wording wherever a row draws it. */
export function ApprovalRow({ item, onApprove }: { item: Extract<Item, { kind: "approval" }>; onApprove: (id: string, allow: boolean | "scope" | "session" | "always") => void }) {
  const { t } = useI18n();
  const capabilities = (item.capabilities ?? [])
    .map((capability) => approvalCapabilityLabel(t, capability))
    .filter((label): label is string => Boolean(label));
  return (
    <ToolApproval
      // A question as short as its command: the card is as wide as what it asks, up to a cap
      // that keeps a long command readable.
      className="w-fit max-w-[min(36rem,100%)]"
      tool={item.command}
      title={item.stale ? t("approvalStaleTitle") : approvalActionLabel(t, item.action)}
      description={
        <div className="grid min-w-0 grid-cols-1 gap-0.5">
          {/* The target names what the call acts on, so the grant is given to an object rather
              than to a tool name alone. */}
          {item.target ? (
            <span data-testid="approval-target" className="break-all text-foreground">
              {t("approvalTarget", { target: item.target.label })}
            </span>
          ) : null}
          {/* A computer batch names the application it will drive, so the grant is given for it. */}
          {item.app ? (
            <span data-testid="approval-app" className="break-all font-mono text-caption text-muted-foreground">
              {t("approvalApp", { name: item.app.name, path: item.app.path })}
            </span>
          ) : null}
          {capabilities.length > 0 ? (
            <span data-testid="approval-impact" className="text-caption text-muted-foreground">
              {t("approvalImpact", { list: capabilities.join(" · ") })}
            </span>
          ) : null}
          {/* A grant the person gave before no longer covers what this command would touch now:
              the card says so instead of asking as if it had never been allowed. */}
          {item.stale ? (
            <span data-testid="approval-stale" className="text-foreground">{t("approvalStale")}</span>
          ) : null}
          <span data-testid={item.terminal ? "approval-terminal" : undefined} className={item.terminal ? "text-pen-pink" : undefined}>
            {t(approvalReasonKey(item))}
          </span>
          {/* The card shows the command with the secrets taken out; what runs is the whole one,
              so the card says how much it left out rather than letting it pass as the command. */}
          {item.redacted ? (
            <span data-testid="approval-redacted" className="text-caption text-muted-foreground">
              {t("approvalRedacted", { count: item.redacted })}
            </span>
          ) : null}
        </div>
      }
      preview={item.preview ? (
        <div className="grid gap-2" data-testid="approval-preview">
          <div className="text-caption font-medium text-foreground">
            {item.preview.kind === "write"
              ? t("approvalPreviewWrite")
              : item.preview.kind === "mail"
                ? t("approvalPreviewMail")
                : t("approvalPreviewEdit")}
          </div>
          {item.preview.blocks.map((block, at) => (
            <div key={at} className="grid gap-1">
              {block.before !== undefined ? (
                <div className="grid gap-1">
                  <span className="text-caption text-muted-foreground">{t("approvalPreviewBefore")}</span>
                  <ToolApprovalCode code={block.before} language="text" />
                </div>
              ) : null}
              <div className="grid gap-1">
                {item.preview?.kind === "mail" ? null : (
                  <span className="text-caption text-muted-foreground">{t("approvalPreviewAfter")}</span>
                )}
                <ToolApprovalCode code={block.after} language="text" />
              </div>
            </div>
          ))}
          {item.preview.truncated ? (
            <div className="text-caption text-muted-foreground">{t("approvalPreviewTruncated")}</div>
          ) : null}
        </div>
      ) : undefined}
      status={item.terminal ? "denied" : item.status === "pending" ? "pending" : item.status === "approved" ? "approved" : "denied"}
      terminal={item.terminal === true}
      labels={{
        allowOnce: t("approvalAllow"),
        allowSession: t("approvalSessionAllow"),
        alwaysAllow: t("approvalAllowAlways"),
        deny: t("approvalDeny"),
      }}
      onApprove={() => onApprove(item.approvalId, true)}
      onAllowSession={item.allowSession || item.sessionScope ? () => onApprove(item.approvalId, "session") : undefined}
      onAlwaysAllow={item.allowAlways ? () => onApprove(item.approvalId, "always") : undefined}
      onDeny={() => onApprove(item.approvalId, false)}
    />
  );
}
