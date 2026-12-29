"use client";

/**
 * The side question: a hidden branch of the conversation that answers a question without touching
 * the turn that is running.
 *
 * It lives in the right column beside the conversation and streams what the branch produces as it
 * arrives, so the person sees it working. The branch belongs to the conversation: closing the
 * panel keeps it, a question asked again is answered on the same branch, and it goes when the
 * conversation it sits beside is deleted. Nothing in the panel destroys it.
 *
 * The rows are drawn with the conversation's own step components (`StepGroup`, `StepRow`,
 * `ThoughtRow`) so a tool's state and wording, the folding of a stretch of work and the thinking
 * line are the same in both places. The answer uses the conversation's Markdown components, so a
 * table scrolls sideways rather than squeezing its columns.
 *
 * The input offers the slash panel with what a branch can be sent: skills, sub-agents, the
 * person's own commands and the built-ins that only direct a tool. The commands that run a
 * conversation itself are left out: a hidden branch is not the place to start a team, set a goal,
 * compact, scaffold a project or open a worktree.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Send, Square, X } from "lucide-react";
import { api, eventSource, type SessionState, type UiEvent } from "../api";
import { useI18n } from "../i18n";
import { reduceEvent, type Item } from "@/lib/thread-items";
import { stepRuns, threadTurns } from "@/lib/thread-rows";
import { newTrack, place } from "@/lib/conversation/adapter";
import { createMarkdownComponents } from "@/lib/markdown";
import {
  ConversationCwdContext,
  ConversationIdContext,
  ImagePreviewContext,
  OpenReviewContext,
  WidgetSendContext,
} from "@/lib/thread-context";
import {
  ApprovalRow,
  StepGroup,
  isActiveStepRun,
} from "@/components/thread-steps";
import {
  SlashPanel,
  slashMatches,
  type SlashPanelSubagent,
} from "@/components/slash-panel";
import { AskCard, type AskCardAnswer } from "@/components/agents/ask-card";
import { Button } from "@/components/motion/button";
import { Textarea } from "@/components/motion/textarea";
import { TextShimmer } from "@/components/motion/text-shimmer";
import { cn } from "@/lib/utils";

interface CommandRow { name: string; description: string; argumentHint?: string; source?: string }
interface SkillRow { name: string; description: string; source?: string }

type Translate = ReturnType<typeof useI18n>["t"];

interface BranchRowProps {
  row: Item;
  t: Translate;
  /** The branch's own answers to what it asked for: an approval or a question. */
  onApprove: (approvalId: string, allow: boolean | "scope" | "session" | "always") => void;
  onAnswer: (askId: string, answers: AskCardAnswer[], cancelled?: boolean) => void;
}

/** The rows a stretch of work is made of: tools, thoughts and anything the branch stopped on. */
function inWork(row: Item): boolean {
  return row.kind === "tool" || row.kind === "reasoning" || row.kind === "approval";
}

/**
 * One row of the branch: the question, the answer as it streams, and whatever the branch stops
 * for — an approval or a question of its own, which would otherwise leave it working with nothing
 * to show.
 */
function BranchRow({ row, t, onApprove, onAnswer }: BranchRowProps) {
  if (row.kind === "user") {
    return (
      <div
        data-testid="side-user"
        className="ml-auto max-w-[90%] whitespace-pre-wrap break-words rounded-2xl bg-muted px-3 py-2 text-body text-foreground"
      >
        {row.text}
      </div>
    );
  }
  if (row.kind === "assistant") {
    return (
      <div data-testid="side-assistant" className="min-w-0 break-words text-body text-foreground">
        <div className="prose prose-sm max-w-none break-words [overflow-wrap:anywhere] dark:prose-invert [&>*+p]:mt-3">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{row.text}</ReactMarkdown>
        </div>
      </div>
    );
  }
  if (row.kind === "approval") {
    return <ApprovalRow item={row} onApprove={onApprove} />;
  }
  if (row.kind === "ask") {
    return (
      <AskCard
        askId={row.askId}
        questions={row.questions}
        status={row.status}
        answers={row.answers}
        labels={{
          title: t("askCardTitle"),
          submit: t("askSubmit"),
          dismiss: t("askDismiss"),
          otherPlaceholder: t("askOtherPlaceholder"),
          answeredLabel: t("askAnswered"),
          dismissedLabel: t("askDismissed"),
          skippedLabel: t("askSkipped"),
          submittingLabel: t("askSubmitting"),
          previousQuestion: t("askPreviousQuestion"),
          nextQuestion: t("askNextQuestion"),
          questionProgress: t("askQuestionProgress"),
        }}
        onSubmit={async (id, answers) => { await onAnswer(id, answers, false); }}
        onDismiss={async (id) => { await onAnswer(id, [], true); }}
      />
    );
  }
  if (row.kind === "note") {
    return <p className="whitespace-pre-wrap break-words text-caption text-tertiary">{row.text}</p>;
  }
  if (row.kind === "receipt") {
    // A turn that ended without a reply says which way it ended; a stop is not a failure.
    return (
      <div
        data-testid="side-receipt"
        data-stopped={row.stopped ? "true" : undefined}
        className={cn("flex flex-col gap-0.5 text-caption", row.stopped ? "text-tertiary" : "text-pen-pink")}
      >
        <span>{row.stopped ? t("turnStopped") : t("turnIncomplete")}</span>
        {row.detail && !row.stopped ? <span className="text-tertiary">{row.detail}</span> : null}
      </div>
    );
  }
  return null;
}

/** The conversation's Markdown rules: code blocks with copy, tables that scroll sideways. */
const markdownComponents = createMarkdownComponents();

export function SideQuestionPanel({
  sessionId,
  parentBusy,
  cwd = "",
  showThinking = false,
}: {
  sessionId: string;
  parentBusy: boolean;
  /** The conversation's folder, for a row that has to read a file again (an old image read). */
  cwd?: string;
  /** Whether a finished thought stays as a line that opens, as in the conversation. */
  showThinking?: boolean;
}) {
  const { t } = useI18n();
  const [branchId, setBranchId] = useState<string | null>(null);
  const [rows, setRows] = useState<Item[]>([]);
  const [working, setWorking] = useState(false);
  const [draft, setDraft] = useState("");
  const [caret, setCaret] = useState(0);
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [commands, setCommands] = useState<CommandRow[]>([]);
  const [skills, setSkills] = useState<SkillRow[]>([]);
  const [subagents, setSubagents] = useState<SlashPanelSubagent[]>([]);
  const [slashActive, setSlashActive] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [picture, setPicture] = useState<{ src: string; alt: string } | null>(null);
  const listsLoaded = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef(newTrack());
  /** Whether the thread keeps to its newest end; scrolling up to read turns it off. */
  const followingRef = useRef(true);

  // Which branch this conversation has, if any. A new conversation starts with none.
  useEffect(() => {
    let alive = true;
    setBranchId(null);
    setRows([]);
    setWorking(false);
    followingRef.current = true;
    void api.side(sessionId)
      .then((side) => { if (alive) setBranchId(side.id); })
      .catch(() => { /* no branch to show; the panel stays on its empty state */ });
    return () => { alive = false; };
  }, [sessionId]);

  // The branch's own stream. The stream opens first and what arrives while the record is being
  // read waits for that read, so nothing is applied twice and nothing is lost between the two.
  useEffect(() => {
    if (!branchId) return;
    let alive = true;
    let reading = false;
    let seenHello = false;
    const waiting: UiEvent[] = [];

    function apply(event: UiEvent): void {
      const placed = place(event, trackRef.current);
      trackRef.current = placed.next;
      if (placed.gap) { void reread(); return; }
      if (!placed.keep) return;
      setRows((current) => reduceEvent(current, {
        ...event,
        callId: typeof event.callId === "string" ? event.callId : (placed.toolCall ?? undefined),
      }, placed.turn > 0));
    }

    async function reread(): Promise<void> {
      reading = true;
      try {
        const data = await api.session(branchId!);
        if (!alive) return;
        trackRef.current = {
          sequence: data.seq,
          turn: data.history.filter((event) => event.type === "user").length,
          tool: null,
          calls: 0,
        };
        setRows(data.history.reduce((items, event) => reduceEvent(items, event, false), [] as Item[]));
        setWorking(Boolean(data.state?.busy));
      } catch {
        // The branch cannot be read right now; the stream's next hello reads it again.
      } finally {
        reading = false;
        const queued = waiting.splice(0, waiting.length);
        for (const event of queued) apply(event);
      }
    }

    const close = eventSource(branchId, (event) => {
      if (!alive) return;
      if (event.type === "hello" || event.type === "idle") {
        const state = event.state as SessionState | undefined;
        if (state) setWorking(Boolean(state.busy));
        if (event.type === "hello") {
          // The first hello only says the stream is open. A later one means it was away while
          // events were sent to nobody, so the record is read again.
          if (seenHello) void reread();
          seenHello = true;
        }
        return;
      }
      if (event.type === "reset") { void reread(); return; }
      if (reading) { waiting.push(event); return; }
      apply(event);
    }, () => undefined);

    void reread();
    return () => { alive = false; close(); };
  }, [branchId]);

  // Opening the panel, switching branch or sending a question puts the thread at its newest end;
  // after that it follows what arrives while the reader is at the end, and stays where it is when
  // they have scrolled up.
  useLayoutEffect(() => {
    followingRef.current = true;
  }, [branchId]);
  useLayoutEffect(() => {
    const node = threadRef.current;
    if (!node || !followingRef.current) return;
    node.scrollTop = node.scrollHeight;
  }, [rows, working]);

  const ask = useCallback(async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setNote(null);
    try {
      const made = await api.sideAsk(sessionId, text);
      setDraft("");
      setCaret(0);
      setWorking(true);
      setBranchId(made.id);
    } catch (failure: unknown) {
      setNote(t("queuedActionFailed", { error: failure instanceof Error ? failure.message : String(failure) }));
    } finally {
      setSending(false);
    }
  }, [draft, sending, sessionId, t]);

  const stop = useCallback(async () => {
    if (!branchId) return;
    try { await api.interrupt(branchId); } catch { /* the turn had already ended */ }
  }, [branchId]);

  // What the branch stops for is answered on the branch itself, never on the conversation it was
  // asked beside.
  const approve = useCallback(async (approvalId: string, allow: boolean | "scope" | "session" | "always") => {
    if (!branchId) return;
    try { await api.approve(branchId, approvalId, allow); } catch { /* the card keeps what it shows; the stream settles it */ }
  }, [branchId]);

  const answer = useCallback(async (askId: string, answers: AskCardAnswer[], cancelled = false) => {
    if (!branchId) return;
    try { await api.ask(branchId, askId, answers, cancelled); } catch { /* the card keeps what it shows; the stream settles it */ }
  }, [branchId]);

  // The slash panel: what was typed after `/`, up to the caret.
  const slashMatch = useMemo(() => {
    const before = draft.slice(0, caret);
    const found = /(?:^|\s)\/([\w.-]*)$/.exec(before);
    if (!found) return null;
    return { query: found[1] ?? "", start: found.index + found[0].indexOf("/"), end: caret };
  }, [draft, caret]);
  const slashOpen = slashMatch !== null && !slashDismissed;
  useEffect(() => { setSlashActive(0); }, [slashMatch?.query]);
  useEffect(() => { setSlashDismissed(false); }, [slashMatch?.start]);

  // The lists are read the first time the panel opens, and again for another conversation.
  useEffect(() => {
    listsLoaded.current = false;
  }, [sessionId]);
  useEffect(() => {
    if (!slashOpen || listsLoaded.current) return;
    listsLoaded.current = true;
    // The side-branch view of the shared catalog: the same metadata the main slash panel uses,
    // already narrowed to the commands a branch may offer (read/search/inspect only).
    void api.commandCatalog({ session: sessionId, mode: "side" })
      .then((data) => setCommands(data.catalog.commands.map((row) => ({
        name: row.name, description: row.description || row.argumentHint || "",
        ...(row.argumentHint ? { argumentHint: row.argumentHint } : {}), source: row.source,
      }))))
      .catch(() => setCommands([]));
    void api.skills(sessionId)
      .then((data) => setSkills(data.skills
        .filter((row) => !row.error && /^[A-Za-z0-9._-]+$/.test(row.name))
        .map((row) => ({ name: row.name, description: row.description, source: row.source }))))
      .catch(() => setSkills([]));
    void api.subagentChoices()
      .then((data) => setSubagents(data.subagents.filter((row) => /^[A-Za-z0-9-]+$/.test(row.name))))
      .catch(() => setSubagents([]));
  }, [slashOpen, sessionId]);

  const slashCommands = useMemo(
    () => commands.filter((row) => slashMatches(slashMatch?.query ?? "", row.name, row.description)),
    [commands, slashMatch?.query],
  );
  const slashSkills = useMemo(
    () => skills.filter((row) => slashMatches(slashMatch?.query ?? "", row.name, row.description)),
    [skills, slashMatch?.query],
  );
  const slashSubagents = useMemo(
    () => subagents.filter((row) => slashMatches(slashMatch?.query ?? "", row.name, row.description)),
    [subagents, slashMatch?.query],
  );
  const slashTotal = slashCommands.length + slashSkills.length + slashSubagents.length;

  const insertToken = useCallback((token: string) => {
    if (!slashMatch) return;
    const next = draft.slice(0, slashMatch.start) + token + draft.slice(slashMatch.end);
    const at = slashMatch.start + token.length;
    setDraft(next);
    setCaret(at);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(at, at);
    });
  }, [draft, slashMatch]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashOpen && slashTotal > 0 && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)) {
      event.preventDefault();
      if (event.key === "ArrowDown") setSlashActive((at) => (at + 1) % slashTotal);
      else if (event.key === "ArrowUp") setSlashActive((at) => (at - 1 + slashTotal) % slashTotal);
      else if (slashActive < slashCommands.length) insertToken(`/${slashCommands[slashActive].name} `);
      else if (slashActive < slashCommands.length + slashSkills.length) {
        insertToken(`$${slashSkills[slashActive - slashCommands.length].name} `);
      } else {
        insertToken(`@agent:${slashSubagents[slashActive - slashCommands.length - slashSkills.length].name} `);
      }
      return;
    }
    if (event.key === "Escape" && slashOpen) {
      event.preventDefault();
      setSlashDismissed(true);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void ask();
    }
  };

  // The caret after every edit: the field reports only its text, so where the caret sits is read
  // from the field itself once the new text is in it. A caret moved without an edit (arrows, a
  // click) is picked up by the field's own events.
  useEffect(() => { setCaret(inputRef.current?.selectionStart ?? draft.length); }, [draft]);

  const syncCaret = () => setCaret(inputRef.current?.selectionStart ?? 0);

  // The branch's turns: what was asked, then the agent's rows in answer. A run of tools, thoughts
  // and approvals is one StepGroup; the rest are rows of their own.
  const turns = useMemo(() => threadTurns(rows), [rows]);
  const lastTurn = turns.length - 1;
  const onApprove = useCallback(async (id: string, allow: boolean | "scope" | "session" | "always") => { await approve(id, allow); }, [approve]);

  const branchContext = useMemo(() => ({
    picture: (src: string, alt: string) => setPicture({ src, alt }),
  }), []);

  return (
    <ConversationIdContext.Provider value={branchId ?? ""}>
      <ConversationCwdContext.Provider value={cwd}>
        <ImagePreviewContext.Provider value={branchContext.picture}>
          <OpenReviewContext.Provider value={() => undefined}>
            <WidgetSendContext.Provider value={() => undefined}>
              <div data-testid="side-question" className="flex h-full min-h-0 flex-col gap-2">
                <div className="flex shrink-0 items-center gap-2">
                  <span data-testid="side-parent-status" className="min-w-0 flex-1 truncate text-caption text-tertiary">
                    {t(parentBusy ? "sideAskParentRunning" : "sideAskParentIdle")}
                  </span>
                </div>

                <div
                  ref={threadRef}
                  data-testid="side-thread"
                  onScroll={(event) => {
                    const node = event.currentTarget;
                    followingRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
                  }}
                  className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5"
                >
                  {rows.length === 0 ? (
                    <p className="text-caption text-tertiary">{t("sideAskEmpty")}</p>
                  ) : (
                    turns.map((turn, turnIndex) => {
                      const runs = stepRuns(turn.rows);
                      const activeTurn = working && turnIndex === lastTurn;
                      return (
                        <div key={turn.user?.id ?? `turn-${turnIndex}`} className="flex min-w-0 flex-col gap-2">
                          {turn.user ? (
                            <BranchRow
                              row={turn.user}
                              t={t}
                              onApprove={(id, allow) => { void approve(id, allow); }}
                              onAnswer={(id, answers, cancelled) => { void answer(id, answers, cancelled); }}
                            />
                          ) : null}
                          {turn.rows.map((row, rowIndex) => {
                            const run = runs.find((candidate) => candidate.at === rowIndex);
                            if (run) {
                              // The turn's trailing run while the branch works is the active one.
                              const active = activeTurn && isActiveStepRun(turn.rows, run, true);
                              return (
                                <StepGroup
                                  key={`run-${row.id}`}
                                  rows={run.rows}
                                  onApprove={onApprove}
                                  showThinking={showThinking}
                                  active={active}
                                />
                              );
                            }
                            if (inWork(row)) return null;
                            return (
                              <BranchRow
                                key={row.id}
                                row={row}
                                t={t}
                                onApprove={(id, allow) => { void approve(id, allow); }}
                                onAnswer={(id, answers, cancelled) => { void answer(id, answers, cancelled); }}
                              />
                            );
                          })}
                        </div>
                      );
                    })
                  )}
                  {working ? (
                    <TextShimmer className="text-caption">{t("sideAskWorking")}</TextShimmer>
                  ) : null}
                </div>

                <div className="relative shrink-0">
                  {slashOpen ? (
                    <div className="absolute bottom-full left-0 right-0 z-20 mb-1">
                      <SlashPanel
                        query={slashMatch?.query ?? ""}
                        commands={slashCommands}
                        skills={slashSkills}
                        subagents={slashSubagents}
                        active={slashActive}
                        labels={{
                          commands: t("slashCommands"),
                          skills: t("slashSkills"),
                          subagents: t("slashSubagents"),
                          noMatches: t("slashNoMatches"),
                          hint: t("slashHint"),
                          builtin: t("slashBuiltin"),
                          user: t("slashUser"),
                          project: t("slashProject"),
                          plugin: t("slashPlugin"),
                        }}
                        onPickCommand={(name) => insertToken(`/${name} `)}
                        onPickSkill={(name) => insertToken(`$${name} `)}
                        onPickSubagent={(name) => insertToken(`@agent:${name} `)}
                      />
                    </div>
                  ) : null}
                  <Textarea
                    ref={inputRef}
                    value={draft}
                    onChange={setDraft}
                    onKeyDown={onKeyDown}
                    onKeyUp={syncCaret}
                    onClick={syncCaret}
                    onSelect={syncCaret}
                    rows={2}
                    placeholder={t("sideAskPlaceholder")}
                    aria-label={t("sideAskTitle")}
                    data-testid="side-question-input"
                    className="[&_textarea]:min-h-14 [&_textarea]:rounded-xl [&_textarea]:px-3 [&_textarea]:py-2 [&_textarea]:text-body"
                  />
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate text-caption text-pen-pink">{note ?? ""}</span>
                    {working ? (
                      <Button
                        size="sm"
                        variant="outline"
                        data-testid="side-question-stop"
                        className="h-7 shrink-0 gap-1 rounded-lg px-2.5 text-caption"
                        onClick={() => { void stop(); }}
                      >
                        <Square className="size-3" aria-hidden />
                        {t("sideAskStop")}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      disabled={sending || draft.trim() === ""}
                      data-testid="side-question-send"
                      className="h-7 shrink-0 gap-1 rounded-lg px-3 text-caption"
                      onClick={() => { void ask(); }}
                    >
                      <Send className="size-3" aria-hidden />
                      {t("sideAskSend")}
                    </Button>
                  </div>
                </div>

                {picture ? (
                  <div
                    role="dialog"
                    aria-label={t("imagePreview")}
                    data-testid="side-image-preview"
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6 backdrop-blur-xs"
                    onClick={() => setPicture(null)}
                  >
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t("closePanel")}
                      className="absolute right-4 top-4 size-7 rounded-full bg-black/50 p-1.5 text-white hover:bg-black/60 hover:text-white"
                      onClick={() => setPicture(null)}
                    >
                      <X className="size-4" aria-hidden />
                    </Button>
                    <img src={picture.src} alt={picture.alt} className="max-h-full max-w-full rounded-lg object-contain" />
                  </div>
                ) : null}
              </div>
            </WidgetSendContext.Provider>
          </OpenReviewContext.Provider>
        </ImagePreviewContext.Provider>
      </ConversationCwdContext.Provider>
    </ConversationIdContext.Provider>
  );
}
