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
import { Ban, Check, ChevronRight, CircleAlert, CircleCheck, CircleX, LoaderCircle, PenLine, Sparkles } from "lucide-react";
import { useI18n } from "../i18n";
import { api } from "../api";
import type { Item, ReasoningRow, ToolRow, ToolStatus } from "@/lib/thread-items";
import { approvalReasonKey, diffLinesOf } from "@/lib/thread-items";
import type { FileDiffLine } from "@/components/agents/file-diff";
import { FileDiff } from "@/components/agents/file-diff";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { ToolApproval, ToolApprovalCode } from "@/components/agents/tool-approval";
import { ToolResultOutput } from "@/components/agents/tool-result";
import { formatTokenCount } from "@/components/agents/context-meter";
import { languageOf } from "@/lib/patch";
import { openFileWithOpener } from "@/lib/file-opener";
import { SPRING_SWAP } from "@/lib/ease";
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

type Translate = ReturnType<typeof useI18n>["t"];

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
      onClick={() => open(src, alt, path)}
    >
      {/* The page's own policy does not let a reply's picture come from outside the app. Should
          that ever change, the picture is at least asked for without a referrer. */}
      <img src={src} alt={alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" className={className} />
    </button>
  );
}

/** What kind of step a call is, from the tool's name. */
export type StepKind = "read" | "write" | "edit" | "command" | "search" | "fetch" | "web" | "mcp" | "review" | "other";

export function stepKind(name: string): StepKind {
  if (name === "read") return "read";
  if (name === "write") return "write";
  if (name === "edit") return "edit";
  if (name === "bash") return "command";
  if (name === "grep" || name === "find") return "search";
  if (name === "fetch") return "fetch";
  if (name === "websearch") return "web";
  if (name === "review") return "review";
  if (name.startsWith("mcp__")) return "mcp";
  return "other";
}

/** The thing a call worked on, in one line: a path, a pattern, a query, an address or a command. */
export function stepTarget(item: ToolRow): string {
  const name = item.name ?? "bash";
  const kind = stepKind(name);
  if (kind === "command") return item.command.split("\n")[0].trim();
  // A built-in tool's row keeps its arguments as the service wrote them (`read {"path":"…"}`).
  const match = /^\S+\s+(\{[\s\S]*\})$/.exec(item.command.trim());
  let args: Record<string, unknown> | null = null;
  if (match) {
    try {
      args = JSON.parse(match[1]) as Record<string, unknown>;
    } catch {
      // Not arguments after all; the label itself is what is left to show.
    }
  }
  const fromArgs = (keys: string[]): string => {
    for (const key of keys) {
      const value = args?.[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  };
  // What a search looked for is the term, not the folder it looked in: the term comes first, even
  // when the service's own target for the call is the folder.
  if (kind === "search" || kind === "web") {
    const term = fromArgs(["pattern", "query"]);
    if (term) return term;
  }
  if (item.target) return item.target;
  const value = fromArgs(["path", "pattern", "query", "url"]);
  if (value) return value;
  return item.command.split("\n")[0].trim() || name;
}

/** What a call says in one line: the verb for what it did, in the tense of its state, and its object. */
export function stepPhrase(item: ToolRow, t: Translate, running: boolean): string {
  const name = item.name ?? "bash";
  const kind = stepKind(name);
  if (kind === "mcp") {
    const [, server = "", tool = name] = name.split("__");
    return t(running ? "stepMcpRunning" : "stepMcp", { server, tool });
  }
  if (kind === "other") return t(running ? "stepOtherRunning" : "stepOther", { tool: name });
  if (kind === "review") return t(running ? "stepReviewRunning" : "stepReview");
  const suffix = running ? "Running" : "";
  const key = { read: "Read", write: "Write", edit: "Edit", command: "Command", search: "Search", fetch: "Fetch", web: "Web" }[kind];
  return t(`step${key}${suffix}`, { target: stepTarget(item) });
}

/** The line a call's row shows: its phrase, or that phrase said to have failed, been refused or stopped. */
export function stepLine(item: ToolRow, t: Translate): string {
  const phrase = stepPhrase(item, t, item.status === "running");
  if (item.status === "error") return t("stepFailed", { step: phrase });
  if (item.status === "denied") return t("stepDenied", { step: phrase });
  if (item.status === "stopped") return t("stepStopped", { step: phrase });
  return phrase;
}

/** Up to two names, and how many more there are: `a.ts, b.ts +3`. */
function fileList(names: string[], t: Translate): string {
  const unique = [...new Set(names)];
  const shown = unique.slice(0, 2).join(", ");
  const rest = unique.length - 2;
  return rest > 0 ? t("groupFilesMore", { files: shown, count: rest }) : shown;
}

/** What a finished group of calls did, in one line: read these, searched for those, ran that many, edited those. */
export function groupSummary(tools: ToolRow[], t: Translate): string {
  const explored: string[] = [];
  const searched: string[] = [];
  const edited: string[] = [];
  let commands = 0;
  let other = 0;
  for (const tool of tools) {
    const kind = stepKind(tool.name ?? "bash");
    const target = stepTarget(tool);
    // A search names a pattern, not a file: it has a line of its own rather than a place among the
    // files that were read.
    if (kind === "read") { if (!explored.includes(target)) explored.push(target); }
    else if (kind === "search") { if (!searched.includes(target)) searched.push(target); }
    else if (kind === "write" || kind === "edit") { if (!edited.includes(target)) edited.push(target); }
    else if (kind === "command") commands += 1;
    else other += 1;
  }
  const parts: string[] = [];
  // A file is named by its last part: the row above still shows where it is. A large stretch
  // keeps to counts per kind instead of naming every file or falling back to a bare step count.
  const short = (name: string) => name.split(/[\\/]/).pop() || name;
  const large = tools.length > 4;
  if (explored.length > 0) {
    parts.push(large
      ? t("groupReadCount", { count: explored.length })
      : t("groupExplored", { files: fileList(explored.map(short), t) }));
  }
  if (searched.length > 0) {
    parts.push(large
      ? t("groupSearchCount", { count: searched.length })
      : t("groupSearched", { queries: fileList(searched, t) }));
  }
  if (commands > 0) parts.push(commands === 1 ? t("groupRanOne") : t("groupRanMany", { count: commands }));
  if (edited.length > 0) {
    parts.push(large
      ? t("groupEditedCount", { count: edited.length })
      : t("groupEdited", { files: fileList(edited.map(short), t) }));
  }
  if (other > 0) parts.push(t("groupOtherCount", { count: other }));
  if (parts.length === 0) return t("groupDone");
  return parts.join(t("groupJoin"));
}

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
export const STEP_LINE = "group flex h-7 min-w-0 w-full items-center gap-1.5 rounded-full px-1 text-left text-muted-foreground outline-none transition-colors hover:text-foreground  ";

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
        onClick={() => open(src, path, path)}
      >
        <img src={src} alt={path} className="max-h-24 w-auto max-w-48 rounded-md border border-border bg-muted object-contain" />
      </button>
    </div>
  );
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
  const openReview = useContext(OpenReviewContext);
  const diffLines = useMemo<FileDiffLine[]>(() => (diff ? diffLinesOf(diff) : []), [diff]);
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
  // A command is shown whole in the panel when its line is cut or when it has more than one line:
  // the row carries its first line, and the rest would otherwise be unread.
  const command = stepKind(item.name ?? "bash") === "command" ? item.command : "";
  const wholeCommand = command !== "" && (cut || command.includes("\n"));
  const canOpen = hasOutput || cut || wholeCommand || diffLines.length > 0;
  const [open, setOpen] = useStatusOpen({
    status: running ? "running" : "done",
    initialStatus: "done",
    defaultOpen: false,
    decide: (previous, next) => (previous === "done" && next === "running" ? true
      : previous === "running" && next === "done" ? false
        : undefined),
  });
  return (
    <div data-testid="step-row" data-state={item.status} className="w-full min-w-0">
      <button
        ref={ref}
        type="button"
        aria-expanded={canOpen ? open : undefined}
        disabled={!canOpen}
        onClick={() => setOpen(!open)}
        className={cn(STEP_LINE, "disabled:cursor-default disabled:hover:text-muted-foreground")}
      >
        <span className="grid size-3.5 shrink-0 place-items-center"><StepIcon status={item.status} /></span>
        <span data-line className="min-w-0 max-w-[min(34rem,100%)] truncate text-caption">{line}</span>
        {item.completed ? (
          <span data-testid="step-completed" className="shrink-0 text-caption text-tertiary">{t("stepCompleted", { count: item.completed })}</span>
        ) : null}
        {canOpen ? <RowTriangle open={open} /> : null}
        {review?.model ? (
          <span data-testid="review-model" className="min-w-0 shrink truncate text-caption text-tertiary">{review.model}</span>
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
        {diff ? (
          <span data-testid="step-diff-stat" className="shrink-0 text-caption font-medium tabular-nums">
            <span className="text-emerald-600 dark:text-emerald-400">+{diff.additions}</span>
            {" "}
            <span className="text-rose-600 dark:text-rose-400">-{diff.deletions}</span>
          </span>
        ) : null}
        {/* The triangle and the time both belong to the name: nothing of a step sits at the far end. */}
        {elapsed !== null ? <span className="shrink-0 text-caption tabular-nums text-tertiary">{elapsed}</span> : null}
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
          {item.target ? (
            <button
              type="button"
              data-testid="step-read-before-write-action"
              className="underline underline-offset-2 outline-none"
              onClick={() => sendPrompt(t("readBeforeWriteAsk", { path: item.target ?? "" }))}
            >
              {t("readBeforeWriteAction")}
            </button>
          ) : null}
        </p>
      ) : null}
      {/* A result too large for the history was written out as an artifact: the row says so and
          offers the file itself, so what was dropped from the conversation is still reachable. */}
      {item.artifact ? (
        <p data-testid="step-artifact" className="flex flex-wrap items-center gap-2 px-2 pt-0.5 text-caption text-tertiary">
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
            {diff ? (
              <div data-testid="step-diff" className="pb-1">
                <FileDiff
                  file={diff.path ?? item.target ?? ""}
                  lines={diffLines}
                  status="complete"
                  open
                  hideHeader
                  visibleScrollbar
                  language={languageOf(diff.path ?? item.target ?? "")}
                  maxHeight={200}
                />
                {diff.truncated ? (
                  <p className="px-2 pb-1 text-caption text-tertiary" data-testid="step-diff-truncated">{t("toolDiffTruncated")}</p>
                ) : null}
                <button
                  type="button"
                  data-testid="step-diff-review"
                  onClick={(event) => {
                    event.stopPropagation();
                    openReview("turn", diff.path ?? item.target);
                  }}
                  className="mt-0.5 px-2 text-caption text-tertiary underline-offset-2 hover:text-foreground hover:underline"
                >
                  {t("toolDiffReview")}
                </button>
              </div>
            ) : null}
            {wholeCommand || (cut && !wholeCommand) || hasOutput || item.image ? (
              <div className="max-h-56 min-w-0 overflow-y-auto overflow-x-hidden scrollbar-visible">
                {wholeCommand ? <ToolResultOutput language="bash">{command}</ToolResultOutput> : null}
                {cut && !wholeCommand ? (
                  <p className="break-all px-2 pb-1 text-caption text-tertiary">{line}</p>
                ) : null}
                {hasOutput ? (
                  <ToolResultOutput language={(item.name ?? "bash") === "bash" ? "bash" : "text"}>{output}</ToolResultOutput>
                ) : null}
                {/* A picture the tool came back with — a computer batch's screenshot, or a file the
                    read tool opened — where the row stands. A press opens it full size, like a
                    picture in the conversation. */}
                {item.image ? (
                  <div className="mt-1" data-testid="tool-image">
                    <PreviewImage src={item.image} alt={item.target || t("imagePreview")} path={item.target} className="max-h-24 w-auto max-w-48 rounded-md border border-border bg-muted object-contain" />
                  </div>
                ) : (
                  // A read of a picture from before the row carried its bytes: the file is still on
                  // disk, so the row asks for it when opened instead of showing only the header.
                  <ReadImageFallback item={item} />
                )}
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
  onApprove: (id: string, allow: boolean) => Promise<void>;
  /** A thought inside the stretch is drawn in its panel, and folds with it like every other row. */
  showThinking: boolean;
  /** True while the enclosing turn is still executing this trailing stretch of work. */
  active?: boolean;
  /** Draws a row that is neither a call nor a thought; it is never called for those two. */
  renderRow?: StepRowRenderer;
}) {
  const { t } = useI18n();
  const tools = rows.flatMap(({ item }) => (item.kind === "tool" ? [item] : []));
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
  // What the line shows for the time: nothing for a run that was over at once.
  const elapsed = seconds !== null && seconds > 0 ? durationText(seconds, t) : null;
  // A finished stretch leads with how long it worked, then what it did; a running one says what it
  // is doing now. A stretch over at once has no time to lead with and leads with the summary.
  const summary = working ? "" : groupSummary(tools, t);
  const baseLabel = waiting
    ? t("groupWaiting")
    : current
      ? stepPhrase(current, t, true)
      : thinking || active
        ? t("phaseThinking")
        : !working && elapsed !== null
          ? t("groupWorked", { duration: elapsed })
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
    <div data-testid="step-group" data-open={open ? "true" : "false"} className="w-full min-w-0">
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={open}
        onClick={handleToggle}
        className={cn(
          "group flex w-full min-w-0 flex-col rounded-lg px-1 text-left text-muted-foreground outline-none transition-colors hover:text-foreground",
          open && "sticky top-0 z-10 border-b border-border/50 bg-background",
        )}
      >
        <span className="flex h-7 min-w-0 w-full items-center gap-1.5">
          <span className="grid size-3.5 shrink-0 place-items-center">
            {working
              ? <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              : allFailed
                ? <CircleX className="size-3 text-pen-pink" aria-hidden="true" />
                : issueCount > 0
                  ? <CircleAlert className="size-3 text-pen-orange" aria-hidden="true" />
                  : stoppedCount === tools.length && tools.length > 0
                    ? <Ban className="size-3" aria-hidden="true" />
                    : <Check className="size-3" aria-hidden="true" />}
          </span>
          <span data-line className={cn("min-w-0 max-w-[min(38rem,100%)] truncate text-caption", working && "animate-pulse motion-reduce:animate-none")}>{baseLabel}</span>
          <RowTriangle open={open} />
          {/* The triangle and what follows both belong to the name: nothing of a step sits at the far end. */}
          {working && elapsed !== null ? (
            <span className="shrink-0 text-caption tabular-nums text-tertiary">{elapsed}</span>
          ) : null}
          {!working && issueCount > 0 ? (
            <span data-testid="group-issues" className="shrink-0 text-caption text-pen-orange">{t("groupIssues", { count: issueCount })}</span>
          ) : null}
        </span>
        {/* What the finished stretch did sits on its own line under the time, shown once the group
            is opened: folded, the row stays one line and says only how long it worked. */}
        {open && !working && elapsed !== null && summary ? (
          <span className="flex min-w-0 w-full items-center gap-1.5 border-t border-border/60 pb-1 pl-[1.25rem] pt-1 text-caption text-tertiary">
            <PenLine className="size-3 shrink-0" aria-hidden="true" />
            <span data-testid="group-summary" className="min-w-0 truncate">{summary}</span>
          </span>
        ) : null}
      </button>
      <AgentDisclosure open={open} className="pl-3">
        <div className="grid min-w-0 grid-cols-1 gap-0.5">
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
    <div data-testid="thought-status" className="flex h-7 items-center gap-1.5 px-1 text-caption text-muted-foreground">
      {busy
        ? <LoaderCircle className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        : <Sparkles className="size-3 shrink-0" aria-hidden="true" />}
      <span className={cn("truncate", busy && "animate-pulse motion-reduce:animate-none")}>{text}</span>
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
    <div data-testid="thread-reasoning" data-seconds={seconds} data-open={open ? "true" : "false"} className="w-full">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={STEP_LINE}>
        <span className="grid size-3.5 shrink-0 place-items-center"><Sparkles className="size-3" aria-hidden="true" /></span>
        <span data-line className="min-w-0 truncate text-caption">{label}</span>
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
          className="max-h-52 overflow-auto whitespace-pre-wrap break-words border-l border-border pl-2 text-caption text-muted-foreground"
        >
          {item.text}
        </p>
      </AgentDisclosure>
    </div>
  );
}

/** One approval request as a card, with the same reason wording wherever a row draws it. */
export function ApprovalRow({ item, onApprove }: { item: Extract<Item, { kind: "approval" }>; onApprove: (id: string, allow: boolean) => void }) {
  const { t } = useI18n();
  return (
    <ToolApproval
      // A question as short as its command: the card is as wide as what it asks, up to a cap
      // that keeps a long command readable.
      className="w-fit max-w-[min(36rem,100%)]"
      tool={item.command}
      title={item.stale ? t("approvalStaleTitle") : t("approvalTitle")}
      description={
        <div className="grid min-w-0 grid-cols-1 gap-0.5">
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
            <span data-testid="approval-redacted" className="text-[11px] text-muted-foreground">
              {t("approvalRedacted", { count: item.redacted })}
            </span>
          ) : null}
        </div>
      }
      preview={item.preview ? (
        <div className="grid gap-2" data-testid="approval-preview">
          <div className="text-xs font-medium text-foreground">
            {item.preview.kind === "write" ? t("approvalPreviewWrite") : t("approvalPreviewEdit")}
          </div>
          {item.preview.blocks.map((block, at) => (
            <div key={at} className="grid gap-1">
              {block.before !== undefined ? (
                <div className="grid gap-1">
                  <span className="text-[11px] text-muted-foreground">{t("approvalPreviewBefore")}</span>
                  <ToolApprovalCode code={block.before} language="text" />
                </div>
              ) : null}
              <div className="grid gap-1">
                <span className="text-[11px] text-muted-foreground">{t("approvalPreviewAfter")}</span>
                <ToolApprovalCode code={block.after} language="text" />
              </div>
            </div>
          ))}
          {item.preview.truncated ? (
            <div className="text-[11px] text-muted-foreground">{t("approvalPreviewTruncated")}</div>
          ) : null}
        </div>
      ) : undefined}
      status={item.terminal ? "denied" : item.status === "pending" ? "pending" : item.status === "approved" ? "approved" : "denied"}
      terminal={item.terminal === true}
      onApprove={() => onApprove(item.approvalId, true)}
      onDeny={() => onApprove(item.approvalId, false)}
    />
  );
}
