import { createContext, lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { MotionConfig, motion, useReducedMotion } from "motion/react";
import { codeFontFamily, customFontFamily, resolveTerminalFont } from "./lib/fonts";
import {
  Archive,
  Ban,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleX,
  ClipboardList,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileSearch,
  FolderGit2,
  GitBranch,
  LoaderCircle,
  MoreHorizontal,
  Origami,
  PanelLeftClose,
  Paperclip,
  PenLine,
  Pin,
  Plus,
  RotateCcw,
  Server,
  Settings as SettingsIcon,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Undo2,
  Unlock,
  UsersRound,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { clearAgentCodeCache } from "@/components/agents/agent-code";
import { Citations, type CitationItem } from "@/components/agents/citations";
import { ContextMeter, formatTokenCount, type ContextSegment } from "@/components/agents/context-meter";
import { FileDiff, type FileDiffLine } from "@/components/agents/file-diff";
import { languageOf } from "@/lib/patch";
import { AgentProgress } from "@/components/agents/loading-states/agent-progress";
import { ResponseAction, StreamingResponse } from "@/components/agents/streaming-response";
import { Message, MessageBubble, MessageBubbleContent, MessageContent } from "@/components/agents/message";
import { MessageScroller } from "@/components/agents/message-scroller";
import { PromptInput } from "@/components/agents/prompt-input";
import { QueuedInputs } from "@/components/agents/queued-inputs";
const QuickWindow = lazy(() => import("@/views/quick-window").then((m) => ({ default: m.QuickWindow })));
import { TodoList, type TodoItem as TodoRow } from "@/components/agents/todo-list";
import { GoalBar } from "@/components/agents/goal-bar";
import { SshPicker } from "@/components/agents/ssh-picker";
import { ToolApproval, ToolApprovalCode } from "@/components/agents/tool-approval";
import { AskCard, type AskCardAnswer, type AskCardQuestion } from "@/components/agents/ask-card";
import { WidgetFrame } from "@/components/agents/widget-frame";
import { PlanCard } from "@/components/agents/plan-card";
import { ToolResultOutput } from "@/components/agents/tool-result";
import { RetractDialog, type RetractAsk } from "@/components/retract-dialog";
import { AnimatedSidebarProvider } from "@/components/motion/animated-sidebar";
import { Alert, AlertAction, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { escapeClaimed } from "@/lib/layers";
import { collectTurnSources, sourceDomain, sourcesOf } from "@/lib/turn-sources";
import { useLayoutSize } from "@/lib/layout";
import { onExtensionsChanged } from "@/lib/extensions-changed";
import { useCopy } from "@/lib/hooks/use-copy";
import { FileTypeIcon, isImageFilePath, splitFilePath } from "@/lib/file-badge";
import { openFileWithOpener } from "@/lib/file-opener";
import { createMarkdownComponents } from "@/lib/markdown";
import { stepRuns, threadTurns, type ThreadTurn } from "@/lib/thread-rows";
import {
  SubagentsContext,
  foldSubagentStart,
  subagentEnded,
  subagentStatusKey,
  useSubagents,
  type SubagentRow,
  type SubagentsApi,
} from "@/lib/subagents";
import { SubagentMark, SubagentStatusChip } from "@/components/subagents";
import { BackgroundTasksStatusChip } from "@/components/background-tasks";
import { compactDurationText, durationText } from "@/lib/duration";
import { useNowSeconds } from "@/lib/clock";
import { generationRate, tokensPerSecond } from "@/lib/rate";
import { nextReveal, startReveal } from "@/lib/reveal";
import { endsThought, liveAssistantIndex, newTrack, openReasoningIndex, place, settleLiveAssistant, type Track } from "@/lib/conversation/adapter";
import { toolRowIndex } from "@/lib/conversation/tool-rows";
import { Button } from "@/components/motion/button";
import { MorphPopover, MorphPopoverContent, MorphPopoverTrigger } from "@/components/motion/popover-morph";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { Input } from "@/components/motion/input";
import { Loader } from "@/components/motion/loader";
import { CommandPalette, type CommandItem } from "@/components/motion/command-palette";
import { AnimatedToastStack, useAnimatedToastStack } from "@/components/motion/animated-toast-stack";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import { SPRING_SWAP } from "@/lib/ease";
import { useStatusOpen } from "@/lib/hooks/use-status-open";
import { cn } from "@/lib/utils";
import { api, eventSource, globalEvents, type Attachment, type Overview, type ProviderRow, type ReviewSource, type SavedTeamView, type SessionRow, type SessionState, type TeamsPayload, type UiEvent } from "./api";
import { I18nProvider, resolveLocale, useI18n, type Locale } from "./i18n";
import { BrandMark, Splash } from "./Brand";
import { TitleBar, bridge } from "./TitleBar";
import { PANELS, PersistentBrowserPanel, SidePanel, panelIndexForKey, usePanels, type PanelId } from "./panels";
import { PanelTabs } from "./panels/column-tabs";
import { PanelLauncher } from "./panels/launcher";
import { RightColumn } from "./panels/right-column";
import { Sidebar } from "./sidebar";
const TerminalDock = lazy(() => import("./panels/terminal-dock").then((m) => ({ default: m.TerminalDock })));
const SettingsWindow = lazy(() => import("./settings").then((m) => ({ default: m.SettingsWindow })));
const SchedulesView = lazy(() => import("./views/schedules").then((m) => ({ default: m.SchedulesView })));
const AutomationsView = lazy(() => import("./views/automations").then((m) => ({ default: m.AutomationsView })));
import { AboutModal } from "./components/about-modal";
import { CloseConfirmModal } from "./components/close-confirm-modal";
import { ConfirmModal } from "./components/confirm-modal";
import { AddContextPanel, type AddContextSkill } from "./components/add-context-panel";
import { ModelPicker, ModelPickerButton } from "./components/model-picker";
import { SlashKindIcon, SlashPanel, slashMatches, type SlashPanelSubagent } from "./components/slash-panel";
import { MentionPanel } from "./components/mention-panel";
import { deriveMentionFolders, findMentionMatch, insertMentionToken } from "./lib/mentions";
import { HelpModal } from "./components/help-modal";
import { normalizeBase } from "@/lib/utils";
import { Tooltip } from "@/components/motion/tooltip";
import { TooltipButton } from "./components/tooltip-button";
import { TeamControlButton } from "./components/teams/team-control";
import { TeamTemplatePanel } from "./components/teams/team-template-panel";
import { roleLabel, selectableTemplates } from "./lib/team-ui";
import { useSettingsStrings } from "./settings/use-settings-strings";

type PermissionMode = "plan" | "confirm" | "autonomous" | "full";
const MODES: PermissionMode[] = ["plan", "confirm", "autonomous", "full"];
/** What one message may carry: the count and the size the attachment picker enforces. */
const MAX_ATTACHMENTS = 8;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** What each mode looks like in the composer: an icon, its name and the one line that says what it does. */
const MODE_ICONS: Record<PermissionMode, LucideIcon> = {
  plan: ClipboardList, confirm: ShieldCheck, autonomous: Zap, full: Unlock,
};
const MODE_NAMES = {
  plan: "modePlan", confirm: "modeConfirm", autonomous: "modeAutonomous", full: "modeFull",
} as const;
const MODE_HINTS = {
  plan: "modePlanHint", confirm: "modeConfirmHint", autonomous: "modeAutonomousHint", full: "modeFullHint",
} as const;

type ToolStatus = "running" | "success" | "concerns" | "error" | "denied" | "stopped";

type Item =
  | { id: string; kind: "user"; text: string; at?: number; fresh?: boolean;
      /** The number the service gave this message: what taking it back is asked by. */
      n?: number;
      /** The names of the files that went with the message, as the service kept them. */
      attachments?: string[];
      /** Drawn the moment it was sent, before the service echoed it back. */
      optimistic?: boolean;
      /** Sent while a turn was running, to be read on the model's next call. */
      steer?: boolean;
      /** Said by the service once that call has it; until then the row says it is waiting. */
      steerPending?: boolean;
      /** Team messages come from a Lead or Worker, not the person: drawn as an attributed note. */
      from?: "lead" | "worker";
      sender?: { workerId?: string; sessionId?: string; role?: string; label?: string } }
  // `streamStart` / `streamEnd` are when the first and the last piece of this block arrived.
  | { id: string; kind: "assistant"; text: string; live?: boolean; at?: number; fresh?: boolean;
      streamStart?: number; streamEnd?: number }
  // What the model thought before an answer: as it arrived (`at` is when it began) or as the
  // journal kept it whole. `endedAt` is when the model moved on.
  | { id: string; kind: "reasoning"; text: string; at?: number; endedAt?: number;
      streamStart?: number; streamEnd?: number }
  | { id: string; kind: "tool"; command: string; description?: string; output: string;
      status: ToolStatus;
      /** Sources this call read (web links or local files), for the turn's source list. */
      sources?: { title: string; url?: string; path?: string }[];
      /** Which tool ran, from the event; a built-in file tool is not a shell command. */
      name?: string;
      /** What it worked on (a path, a pattern, a query), for rows whose tool takes no `command`. */
      target?: string;
      /** Which call this row is, from the event adapter; a call keeps one identity from start to end. */
      callId?: string;
      /** A screenshot a computer batch came back with, as a data URL. */
      image?: string;
      /** A review step's own facts: the model that answered, its tokens and verdict. */
      review?: {
        model?: string; provider?: string; durationMs?: number;
        inputTokens?: number; cachedTokens?: number; outputTokens?: number;
        verdict?: string;
      };
      /** A write/edit step's bounded diff: the hunks and line counts shown inside its panel. */
      diff?: {
        path?: string; additions: number; deletions: number; truncated: boolean;
        hunks: Array<{ oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }>;
      };
      /** When the command began and ended, for how long it took. */
      startedAt?: number;
      endedAt?: number;
      /** A write refused because the file was never read here, or changed since it was. */
      readBeforeWrite?: "unread" | "changed" }
  // `source` says where the list came from: a snapshot when the folder has no Git, and then each
  // file's diff is this conversation's to give.
  | { id: string; kind: "changes"; files: { path: string; added: number; deleted: number }[]; source?: "snapshot" }
  // What one turn's model calls used and how long they took, for the line under its reply. It is
  // the turn's own total: every call since the person's last message belongs to it. `modelMs` is
  // what the calls took altogether; `streamMs` is the part of that in which the model was writing
  // its answer, which is what a speed is measured against.
  | { id: string; kind: "stats"; outputTokens: number; inputTokens: number; cachedTokens: number;
      modelMs: number; streamMs: number; /** The answer's tokens in the calls that have a writing window. */
      rateTokens: number; calls: number; /** Calls whose request no longer started with the previous one's prefix. */
      diverged: number; /** Some of the speed came from whole-call throughput, not a writing window. */
      rateApprox?: boolean; endedAt?: number }
  // A line the page adds between the messages, saying what happened around them. Which kind it is
  // decides its words: the page translates them, so they are not the service's own English.
  | { id: string; kind: "note"; text: string; note?: "stall-warning" | "stall-stop" | "compacting" | "compacted" | "auto-compacted" | "context-edited" | "compact-failed" | "retracted" | "retract-failed" | "retract-no-files" | "retract-kept-files" | "subagent-finished" | "goal-continuation-limit" | "goal-continuation-held" | "loop-detected"; tokens?: number; summary?: string; usage?: number; window?: number }
  // A line the harness adds when a turn ends some way other than with a reply. `stopped` marks the
  // ones the person ended; `detail` is the harness's own reason, for anyone who wants it.
  | { id: string; kind: "receipt"; text: string; error?: boolean; stopped?: boolean; detail?: string }
  | { id: string; kind: "approval"; approvalId: string; command: string; description?: string;
      reason?: string; status: "pending" | "approved" | "denied"; preview?: ApprovalPreview;
      /** How many values the service hid from this card; the command it runs is the whole one. */
      redacted?: number;
      /** The person had allowed this operation before, but what it covered has changed since. */
      stale?: true;
      /** A category that is refused in every mode: the card offers no way to allow it for good. */
      terminal?: true }
  | { id: string; kind: "ask"; askId: string; questions: AskCardQuestion[];
      status: "pending" | "answered" | "dismissed"; answers?: AskCardAnswer[] }
  | { id: string; kind: "widget"; title: string; html: string; height?: number }
  | { id: string; kind: "plan"; planId: string; title: string; summary?: string; body: string; steps?: string[]; requestApproval: boolean }
  // What a scheduled task left in the assistant's conversation when it ran: the prompt it was
  // given, and the reply it came back with. Nothing here was said by the person in this turn.
  | { id: string; kind: "scheduled"; scheduleId: string; prompt: string; reply: string;
      ok: boolean; error?: string; at?: number }
  // A sub-agent the turn started, kept as one row that says how it stands from the event that
  // started it to the event that says how it ended.
  | SubagentRow;

/** What a `write` or an `edit` is about to change: shown on the approval card, never stored. */
interface ApprovalPreview {
  kind: "write" | "edit";
  path: string;
  blocks: { before?: string; after: string }[];
  truncated: boolean;
}

/** The service's preview, taken only when it has the shape the card knows how to draw. */
function approvalPreview(value: unknown): ApprovalPreview | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (row.kind !== "write" && row.kind !== "edit") return undefined;
  const blocks = Array.isArray(row.blocks)
    ? row.blocks.flatMap((block) => {
      if (!block || typeof block !== "object") return [];
      const item = block as Record<string, unknown>;
      if (typeof item.after !== "string") return [];
      return [{ ...(typeof item.before === "string" ? { before: item.before } : {}), after: item.after }];
    })
    : [];
  if (!blocks.length) return undefined;
  return {
    kind: row.kind, path: typeof row.path === "string" ? row.path : "", blocks, truncated: row.truncated === true,
  };
}

let counter = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${counter++}`;

/** The events that only add text to the block that is open; a run of them is folded into one. */
const APPENDS: ReadonlySet<string> = new Set(["text", "reasoning_delta", "tool_output"]);

/** Closes the thought being streamed, if the turn still has one open, at `at`. */
function endThought(items: Item[], at: number): Item[] {
  // A steered message can sit after the thought while its call is still streaming; the open
  // thought behind those rows is still the one to close.
  const atIndex = openReasoningIndex(items);
  if (atIndex < 0) return items;
  const last = items[atIndex];
  if (last.kind !== "reasoning") return items;
  // A wait the model never filled with a thought leaves nothing to read, so it leaves no block.
  if (!last.text.trim()) return [...items.slice(0, atIndex), ...items.slice(atIndex + 1)];
  const copy = items.slice();
  copy[atIndex] = { ...last, endedAt: at };
  return copy;
}

/** Seconds since the epoch, the unit the event stream stamps its events with. */
const nowSeconds = () => Date.now() / 1000;

/** What a search looked for, or what address a fetch read: the built-in tools name it in their arguments. */
function toolTarget(args: { query?: string; url?: string; path?: string; pattern?: string }): string | undefined {
  const pick = (value: string | undefined) => (typeof value === "string" && value.trim() ? value.trim() : "");
  const path = pick(args.path);
  const pattern = pick(args.pattern);
  // A search names both what it looks for and where; showing one of them loses half the row.
  if (path && pattern) return `${pattern} · ${path}`;
  const named = path || pattern || pick(args.query) || pick(args.url);
  return named || undefined;
}

function askQuestionsOf(raw: unknown): AskCardQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: AskCardQuestion[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const question = typeof row.question === "string" ? row.question.trim() : "";
    const optionsRaw = Array.isArray(row.options) ? row.options : [];
    const options = optionsRaw.flatMap((opt) => {
      if (!opt || typeof opt !== "object" || Array.isArray(opt)) return [];
      const o = opt as Record<string, unknown>;
      const label = typeof o.label === "string" ? o.label.trim() : "";
      if (!label) return [];
      const description = typeof o.description === "string" && o.description.trim() ? o.description.trim() : undefined;
      return [{ label, ...(description ? { description } : {}) }];
    });
    if (!question || options.length === 0) continue;
    const id = typeof row.id === "string" && row.id.trim() ? row.id.trim() : undefined;
    out.push({
      ...(id ? { id } : {}),
      question,
      options,
      ...(typeof row.multiSelect === "boolean" ? { multiSelect: row.multiSelect } : {}),
      ...(typeof row.allowOther === "boolean" ? { allowOther: row.allowOther } : {}),
    });
  }
  return out;
}

function askAnswersOf(raw: unknown): AskCardAnswer[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const row = entry as Record<string, unknown>;
    const question = typeof row.question === "string" ? row.question : "";
    const selected = Array.isArray(row.selected)
      ? row.selected.filter((item): item is string => typeof item === "string")
      : [];
    const other = typeof row.other === "string" && row.other.trim() ? row.other.trim() : undefined;
    const id = typeof row.id === "string" && row.id.trim() ? row.id.trim() : undefined;
    return [{ ...(id ? { id } : {}), question, selected, ...(other ? { other } : {}) }];
  });
}

function widgetOf(raw: unknown): { title: string; html: string; height?: number } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const title = typeof row.title === "string" ? row.title.trim() : "";
  const html = typeof row.html === "string" ? row.html.trim() : "";
  if (!title || !html) return null;
  const height = typeof row.height === "number" && Number.isFinite(row.height) ? row.height : undefined;
  return { title, html, ...(height !== undefined ? { height } : {}) };
}

function planOf(raw: unknown): { planId: string; title: string; summary?: string; body: string; steps?: string[]; requestApproval: boolean } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const title = typeof row.title === "string" ? row.title.trim() : "";
  const body = typeof row.body === "string" ? row.body.trim() : "";
  if (!title || !body) return null;
  const planId = typeof row.id === "string" && row.id.trim() ? row.id.trim() : nextId("p");
  const summary = typeof row.summary === "string" && row.summary.trim() ? row.summary.trim() : undefined;
  const steps = Array.isArray(row.steps)
    ? row.steps.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim())
    : undefined;
  const requestApproval = row.requestApproval !== false;
  return {
    planId,
    title,
    ...(summary ? { summary } : {}),
    body,
    ...(steps && steps.length > 0 ? { steps } : {}),
    requestApproval,
  };
}

/**
 * The line of the message that opened the current turn, or -1. A message steered into a running
 * turn is a row inside it, so it does not move the turn's start.
 */
function lastTurnStart(items: Item[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "user" && item.steer !== true) return index;
  }
  return -1;
}

/** Marks the turn's totals as finished; the line under its reply shows only once the turn is over. */
function closeStats(items: Item[], endedAt: number): Item[] {
  const since = lastTurnStart(items);
  // The turn is over, so nothing it wrote is still arriving. A reply that came after the last
  // model call was recorded would otherwise stay marked as streaming for good, and what only
  // shows once a reply has ended — the tail of a plan fence the model left open — would stay
  // hidden until the conversation was opened again.
  let settled = false;
  const list = items.map((item, position) => {
    if (position <= since || item.kind !== "assistant" || item.live !== true) return item;
    settled = true;
    return { ...item, live: false };
  });
  const source = settled ? list : items;
  const index = source.findIndex((item, position) => item.kind === "stats" && position > since);
  const stats = index < 0 ? null : source[index];
  if (!stats || stats.kind !== "stats" || stats.endedAt !== undefined) return source;
  return [...source.slice(0, index), { ...stats, endedAt }, ...source.slice(index + 1)];
}

/**
 * What the thread looks like once message `n` has been taken back: that message and everything
 * after it are gone. The lines that say what happened are added when the service has answered.
 */
function cutAt(items: Item[], n: number): Item[] {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "user" && item.n === n) return items.slice(0, index);
  }
  return items;
}

/**
 * Folds one event into the thread. `live` marks the rows it creates as new arrivals, which is what
 * plays the entrance: history replayed on open passes `false`, so opening a conversation does not
 * animate every row it already has.
 */
function reduceEvent(items: Item[], ev: UiEvent, live = true): Item[] {
  const at = typeof ev.at === "number" ? ev.at : nowSeconds();
  // What the model or the turn does next ends the thought being streamed: its time is kept for its
  // title. A message queued or a setting changed meanwhile does not.
  if (endsThought(ev.type, ev.steer === true)) items = endThought(items, at);
  switch (ev.type) {
    case "user": {
      const names = Array.isArray(ev.attachments) ? ev.attachments.map((name) => String(name)) : undefined;
      const text = String(ev.text ?? "");
      const from = ev.source === "lead" || ev.source === "worker" ? ev.source : undefined;
      const rawSender = ev.sender && typeof ev.sender === "object" && !Array.isArray(ev.sender)
        ? ev.sender as Record<string, unknown>
        : null;
      const sender = rawSender ? {
        ...(typeof rawSender.workerId === "string" ? { workerId: rawSender.workerId } : {}),
        ...(typeof rawSender.sessionId === "string" ? { sessionId: rawSender.sessionId } : {}),
        ...(typeof rawSender.role === "string" ? { role: rawSender.role } : {}),
        ...(typeof rawSender.label === "string" ? { label: rawSender.label } : {}),
      } : undefined;
      if (from) {
        return [...items, {
          id: nextId("tm"), kind: "user", text, at: ev.at, fresh: live, from,
          ...(sender ? { sender } : {}),
        }];
      }
      // A message steered into a turn that ended without reading it comes back as the message that
      // starts the next turn. Its earlier row goes, and the message is drawn where that turn is:
      // the turn may not be the next one — messages queued before it ran first.
      const kept = typeof ev.replaces === "number"
        ? items.filter((item) => !(item.kind === "user" && item.n === ev.replaces))
        : items;
      // The message the person just sent is on screen from the moment it was sent; the event says
      // the same thing, so it takes that row's place instead of drawing it a second time.
      let waiting = -1;
      let waitingRow: Extract<Item, { kind: "user" }> | null = null;
      for (let index = kept.length - 1; index >= 0; index -= 1) {
        const item = kept[index];
        if (item.kind === "user" && item.optimistic && item.text === text) {
          waiting = index;
          waitingRow = item;
          break;
        }
      }
      if (waiting >= 0 && waitingRow) {
        const copy = kept.slice();
        copy[waiting] = {
          ...waitingRow,
          text,
          at: typeof ev.at === "number" ? ev.at : waitingRow.at,
          optimistic: false,
          // The pop has already played on the row that was there.
          fresh: false,
          ...(typeof ev.n === "number" ? { n: ev.n } : {}),
          ...(names && names.length ? { attachments: names } : {}),
          // What the service says it is, not what the page guessed when the message was sent.
          steer: ev.steer === true,
          steerPending: ev.steer === true,
          ...(from ? { from, ...(sender ? { sender } : {}) } : {}),
        };
        return copy;
      }
      return [...kept, {
        id: nextId("u"), kind: "user", text, at: ev.at, fresh: live,
        ...(typeof ev.n === "number" ? { n: ev.n } : {}),
        ...(names && names.length ? { attachments: names } : {}),
        ...(ev.steer === true ? { steer: true, steerPending: true } : {}),
      }];
    }
    case "unqueued":
    case "steer_withdrawn": {
      // A queued message that had been steered into a turn is taken back: the row drawn for that
      // steer goes with it. `steer_withdrawn` is the same thing said in the record, for a
      // conversation opened again.
      const n = typeof ev.n === "number" ? ev.n : null;
      if (n === null) return items;
      const rest = items.filter((item) => !(item.kind === "user" && item.n === n));
      return rest.length === items.length ? items : rest;
    }
    case "steer_read": {
      // The service put a steered message into the conversation for the next call: its row stops
      // saying that it is waiting.
      const n = typeof ev.n === "number" ? ev.n : null;
      if (n === null) return items;
      for (let index = items.length - 1; index >= 0; index -= 1) {
        const item = items[index];
        if (item.kind !== "user" || item.n !== n) continue;
        if (item.steerPending !== true) return items;
        const copy = items.slice();
        copy[index] = { ...item, steerPending: false };
        return copy;
      }
      return items;
    }
    case "assistant":
      return [...items, { id: nextId("a"), kind: "assistant", text: String(ev.text ?? ""), at: ev.at, fresh: live }];
    case "thinking": {
      // The model has been asked and has not said anything yet. The wait is shown where the answer
      // will be, so the conversation says what the status line says; what the model thinks then
      // streams into this block. A thought from the call before is over once the model is asked
      // again, so it ends here and a new one starts.
      const open = openReasoningIndex(items);
      if (open >= 0) {
        const row = items[open];
        if (row.kind !== "reasoning" || !row.text) return items;
        const copy = items.slice();
        copy[open] = { ...row, endedAt: at };
        copy.push({ id: nextId("th"), kind: "reasoning", text: "", at, streamStart: at, streamEnd: at });
        return copy;
      }
      return [...items, { id: nextId("th"), kind: "reasoning", text: "", at, streamStart: at, streamEnd: at }];
    }
    case "reasoning_delta": {
      // The thought arrives in pieces; they make one block where the thought happened. A steered
      // message drawn after the block does not take its pieces: the call in flight finishes first.
      const delta = String(ev.delta ?? "");
      const open = openReasoningIndex(items);
      if (open >= 0) {
        const row = items[open];
        if (row.kind === "reasoning") {
          const copy = items.slice();
          copy[open] = { ...row, text: row.text + delta, streamEnd: at };
          return copy;
        }
      }
      return [...items, { id: nextId("th"), kind: "reasoning", text: delta, at, streamStart: at, streamEnd: at }];
    }
    case "reasoning":
      // A reload brings the thought whole, before the reply it preceded; the journal says when it
      // began and ended, so the block can still say how long it took.
      return [...items, { id: nextId("th"), kind: "reasoning", text: String(ev.text ?? ""), at: typeof ev.startedAt === "number" ? ev.startedAt : ev.at, endedAt: ev.at }];
    case "text": {
      const delta = String(ev.delta ?? "");
      const open = liveAssistantIndex(items);
      if (open >= 0) {
        const row = items[open];
        if (row.kind === "assistant") {
          const copy = items.slice();
          copy[open] = { ...row, text: row.text + delta, streamEnd: at };
          return copy;
        }
      }
      // A new block of prose is one more thing the turn did, in the place it happened.
      return [...items, { id: nextId("a"), kind: "assistant", text: delta, live: true, fresh: live, streamStart: at, streamEnd: at }];
    }
    case "model_call": {
      const settled = settleLiveAssistant(items);
      // What the call used belongs to the turn the person's last message started.
      const usage = (ev.usage ?? {}) as { promptTokens?: unknown; completionTokens?: unknown; cachedPromptTokens?: unknown };
      const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
      // The reference client's figure: all output tokens over first-content-to-end. An old journal
      // has no `firstContentMs`; the first answer piece stands in for it.
      const rate = generationRate(
        count(usage.completionTokens),
        count(ev.durationMs),
        count(ev.firstContentMs) || count(ev.answerStartMs),
      );
      const added = {
        outputTokens: count(usage.completionTokens),
        inputTokens: count(usage.promptTokens),
        cachedTokens: count(usage.cachedPromptTokens),
        modelMs: count(ev.durationMs),
        streamMs: rate?.ms ?? 0,
        rateTokens: rate?.tokens ?? 0,
        // The figure is the reference client's own definition, not a fallback: no caveat marker.
        rateApprox: false,
        calls: 1,
        // A call whose prefix changed cannot read what the previous one wrote into the cache.
        diverged: ev.prefix === "diverged" ? 1 : 0,
      };
      const since = lastTurnStart(settled);
      const index = settled.findIndex((item, position) => item.kind === "stats" && position > since);
      const stats = index < 0 ? null : settled[index];
      if (!stats || stats.kind !== "stats") return [...settled, { id: nextId("s"), kind: "stats", ...added }];
      return [...settled.slice(0, index), {
        ...stats,
        outputTokens: stats.outputTokens + added.outputTokens,
        inputTokens: stats.inputTokens + added.inputTokens,
        cachedTokens: stats.cachedTokens + added.cachedTokens,
        modelMs: stats.modelMs + added.modelMs,
        streamMs: stats.streamMs + added.streamMs,
        rateTokens: stats.rateTokens + added.rateTokens,
        rateApprox: (stats.rateApprox ?? false) || added.rateApprox,
        calls: stats.calls + 1,
        diverged: stats.diverged + added.diverged,
      }, ...settled.slice(index + 1)];
    }
    case "tool_start": {
      // The sub-agent tool is the card the conversation draws for the run itself; a row for the
      // call as well would say the same thing twice.
      if (ev.name === "agent") return items;
      const args = (ev.args ?? {}) as { command?: string; description?: string; query?: string; url?: string; path?: string; pattern?: string };
      const command = String(args.command ?? "");
      return [...items, {
        id: nextId("t"), kind: "tool", command, callId: ev.callId as string | undefined, startedAt: at,
        name: String(ev.name ?? "bash"), target: toolTarget(args),
        description: args.description, output: "", status: "running",
      }];
    }
    case "tool_output": {
      const row = toolRowIndex(items, ev);
      const last = row < 0 ? undefined : items[row];
      if (last && last.kind === "tool") {
        return [...items.slice(0, row), { ...last, output: last.output + String(ev.delta ?? "") }, ...items.slice(row + 1)];
      }
      return items;
    }
    case "tool_end": {
      if (ev.name === "agent") return items;
      const args = (ev.args ?? {}) as { command?: string; description?: string; query?: string; url?: string; path?: string; pattern?: string };
      const command = String(args.command ?? "");
      const row = toolRowIndex(items, ev);
      const last = row < 0 ? undefined : items[row];
      const review = reviewMetaOf(ev.review);
      const diff = diffMetaOf(ev.diff);
      const widget = String(ev.name ?? "") === "render_widget" ? widgetOf(ev.widget) : null;
      const plan = String(ev.name ?? "") === "present_plan" ? planOf(ev.plan) : null;
      const callSources = sourcesOf(ev.sources);
      const readBeforeWrite = readBeforeWriteOf(ev);
      const status: ToolStatus = ev.status === "denied" ? "denied"
        : ev.status === "stopped" ? "stopped"
          : ev.ok === false ? "error"
            : (ev.status === "concerns" || review?.verdict === "concerns") ? "concerns" : "success";
      let nextItems: Item[];
      if (last && last.kind === "tool") {
        nextItems = [...items.slice(0, row), {
          ...last,
          name: last.name ?? String(ev.name ?? "bash"),
          target: last.target ?? toolTarget(args),
          output: String(ev.output ?? last.output),
          status,
          ...(callSources ? { sources: callSources } : {}),
          ...(typeof ev.image === "string" ? { image: ev.image } : {}),
          ...(review ? { review } : {}),
          ...(diff ? { diff } : {}),
          ...(readBeforeWrite ? { readBeforeWrite } : {}),
          endedAt: at,
        }, ...items.slice(row + 1)];
      } else {
        nextItems = [...items, {
          id: nextId("t"), kind: "tool", command,
          name: String(ev.name ?? "bash"), target: toolTarget(args),
          output: String(ev.output ?? ""), status, callId: ev.callId as string | undefined, endedAt: at,
          ...(callSources ? { sources: callSources } : {}),
          ...(review ? { review } : {}),
          ...(diff ? { diff } : {}),
          ...(readBeforeWrite ? { readBeforeWrite } : {}),
        }];
      }
      if (widget) return [...nextItems, { id: nextId("w"), kind: "widget", ...widget }];
      if (plan) return [...nextItems, { id: nextId("pl"), kind: "plan", ...plan }];
      return nextItems;
    }
    case "tool": {
      if (ev.name === "agent") return items;
      const args = (ev.args ?? {}) as { command?: string; description?: string; query?: string; url?: string; path?: string; pattern?: string };
      const command = String(args.command ?? "");
      const review = reviewMetaOf(ev.review);
      const diff = diffMetaOf(ev.diff);
      const widget = String(ev.name ?? "") === "render_widget" ? widgetOf(ev.widget) : null;
      const plan = String(ev.name ?? "") === "present_plan" ? planOf(ev.plan) : null;
      const callSources = sourcesOf(ev.sources);
      const readBeforeWrite = readBeforeWriteOf(ev);
      const status: ToolStatus = ev.status === "denied" ? "denied"
        : ev.status === "stopped" ? "stopped"
          : ev.ok === false ? "error"
            : (ev.status === "concerns" || review?.verdict === "concerns") ? "concerns" : "success";
      const nextItems: Item[] = [...items, {
        id: nextId("t"), kind: "tool",
        command,
        name: String(ev.name ?? "bash"),
        target: toolTarget(args),
        description: args.description,
        output: String(ev.output ?? ""),
        status,
        ...(typeof ev.callId === "string" ? { callId: ev.callId } : {}),
        ...(callSources ? { sources: callSources } : {}),
        ...(review ? { review } : {}),
        ...(diff ? { diff } : {}),
        ...(readBeforeWrite ? { readBeforeWrite } : {}),
        // The journal keeps when the call began and ended, so a row read back from it can still
        // say how long it took.
        ...(typeof ev.startedAt === "number" ? { startedAt: ev.startedAt } : {}),
        ...(typeof ev.at === "number" ? { endedAt: ev.at } : {}),
      }];
      if (widget) return [...nextItems, { id: nextId("w"), kind: "widget", ...widget }];
      if (plan) return [...nextItems, { id: nextId("pl"), kind: "plan", ...plan }];
      return nextItems;
    }
    case "changes":
      return [...items, {
        id: nextId("c"), kind: "changes",
        files: (ev.files as { path: string; added: number; deleted: number }[]) ?? [],
        ...(ev.label === "snapshot" ? { source: "snapshot" as const } : {}),
      }];
    case "context_edit":
      return [...items, { id: nextId("n"), kind: "note", text: "", note: "context-edited", tokens: Number(ev.tokens ?? 0) }];
    case "stall_warning":
    case "stall_stop":
      // The harness stepped in because the model was repeating itself. The person watching could
      // not otherwise tell: the turn looked like it repeated itself and then ended.
      return [...items, {
        id: nextId("n"), kind: "note", text: "", note: ev.type === "stall_warning" ? "stall-warning" : "stall-stop",
      }];
    case "loop_detected":
      // The reply itself was going round in circles, so the stream was cut. The note says so, with
      // the units that repeated, rather than leaving a reply that simply stops making sense.
      return [...items, {
        id: nextId("n"), kind: "note", text: Array.isArray(ev.sample) ? ev.sample.map(String).join(" / ") : "", note: "loop-detected",
      }];
    case "compaction_start":
      // The fold is running: the model may be writing the summary, which takes a while.
      return [...items, { id: nextId("n"), kind: "note", text: "", note: "compacting" }];
    case "compaction_skipped":
      // Nothing was old enough to fold; the pending line goes without leaving a trace.
      return items.filter((item) => !(item.kind === "note" && item.note === "compacting"));
    case "compaction_failed":
      return [...items.filter((item) => !(item.kind === "note" && item.note === "compacting")), {
        id: nextId("n"), kind: "note", note: "compact-failed", text: String(ev.error ?? ""),
      }];
    case "compaction":
      return [...items.filter((item) => !(item.kind === "note" && item.note === "compacting")), {
        id: nextId("n"), kind: "note", text: "",
        // The kernel folds the conversation for two reasons: the provider said the context was too
        // large, or the usage reached the limit it compacts at beforehand. The line says which.
        note: ev.automatic === true ? "auto-compacted" : "compacted",
        summary: String(ev.summary ?? ""),
        // An automatic fold only happens when the window is known, so these two are always there.
        ...(ev.automatic === true ? { usage: Number(ev.usage ?? 0), window: Number(ev.window ?? 0) } : {}),
      }];
    case "retract": {
      // The service has already cut the conversation and the page reads what is left, so these
      // lines are drawn only when the record is replayed: after a reload, or after the re-read a
      // live retraction triggers. A retraction that changed nothing leaves nothing to say.
      if (live || ev.ok === false) return items;
      const rows: Item[] = [...items, { id: nextId("n"), kind: "note", text: "", note: "retracted" }];
      // The conversation went back, but the files did not: say so where the messages are. A turn
      // that never reached for the folder has no files to put back, so there is nothing to say.
      if (ev.files !== "restored" && ev.wrote !== false) rows.push({ id: nextId("n"), kind: "note", text: "", note: "retract-no-files" });
      // The folder was kept on purpose: what the message changed is still there.
      if (ev.keptFiles === true) rows.push({ id: nextId("n"), kind: "note", text: "", note: "retract-kept-files" });
      return rows;
    }
    case "turn_end": {
      const status = String(ev.status ?? "");
      // A question that was never answered cannot be answered now that the turn is over, so it does
      // not stay on the screen either (or settles as dismissed for interactive ask cards).
      const settledPending = items
        .filter((item) => !(item.kind === "approval" && item.status === "pending"))
        .map((item) => (item.kind === "ask" && item.status === "pending" ? { ...item, status: "dismissed" as const } : item));
      const closed = closeStats(settledPending, at);
      if (status === "interrupted") {
        return [...closed, { id: nextId("r"), kind: "receipt", text: "", stopped: true }];
      }
      if (status === "done" || status === "replied") return closed;
      // The harness words its reasons for the model, which reads them as part of its status line, so
      // they start with a marker it recognises. That marker means nothing to a person and is taken
      // off here; the reason itself is kept as the detail.
      const detail = String(ev.summary ?? status).replace(/^\[nexon[^\]]*\]\s*/, "");
      return [...closed, {
        id: nextId("r"), kind: "receipt", text: "", error: true, detail: detail || status,
      }];
    }
    case "idle":
      return items;
    case "approval_request":
      return [...items, {
        id: nextId("p"), kind: "approval", approvalId: String(ev.id ?? ""),
        command: String(ev.command ?? ""), description: String(ev.description ?? ""),
        reason: String(ev.reason ?? "confirm"), status: "pending", preview: approvalPreview(ev.preview),
        ...(typeof ev.redacted === "number" && ev.redacted > 0 ? { redacted: ev.redacted } : {}),
        ...(ev.stale === true ? { stale: true as const } : {}),
        ...(ev.terminal === true ? { terminal: true as const } : {}),
      }];
    case "scheduled_run":
      // A task that ran on its own: it is drawn where it happened, with the prompt it was given
      // and whatever came back, so the assistant's conversation reads as the record of what it did.
      return [...items, {
        id: nextId("sc"), kind: "scheduled", scheduleId: String(ev.scheduleId ?? ""),
        prompt: String(ev.prompt ?? ""), reply: String(ev.reply ?? ""), ok: ev.ok !== false,
        ...(typeof ev.error === "string" && ev.error ? { error: ev.error } : {}), at,
      }];
    case "subagent_start":
      // The card stands where the sub-agent began; a resumed run (`send_message`) reopens that same
      // row in place rather than appending a second card for the same agentId.
      return foldSubagentStart(items, nextId("sa"), ev, at);
    case "subagent_end":
      return subagentEnded(items, ev, at);
    case "subagent_notice":
      // A background sub-agent finished and its report is being carried into the conversation as
      // a turn of the model's own: a line says so where the turn it belongs to begins.
      return [...items, { id: nextId("n"), kind: "note", text: "", note: "subagent-finished" }];
    case "goal_continuation_limit":
      // The goal is still active but its chain reached its length: the person's next message
      // picks it up again. Saying so keeps the stop from looking like a stall.
      return [...items, { id: nextId("n"), kind: "note", text: "", note: "goal-continuation-limit" }];
    case "goal_continuation_held":
      return [...items, { id: nextId("n"), kind: "note", text: "", note: "goal-continuation-held" }];
    case "approval_result": {
      const id = String(ev.id ?? "");
      // The answer ends the question. What the command then did is the tool row's own story, so
      // the card does not stay in the conversation for good — except a terminal category, whose
      // card is never answered by the person: it stays as the record of why it was refused.
      return items.flatMap((item) => {
        if (item.kind !== "approval" || item.approvalId !== id) return [item];
        return item.terminal ? [{ ...item, status: "denied" as const }] : [];
      });
    }
    case "ask_request": {
      const askId = String(ev.id ?? "");
      const questions = askQuestionsOf(ev.questions);
      if (!askId || questions.length === 0) return items;
      return [...items, {
        id: nextId("q"), kind: "ask", askId, questions, status: "pending",
      }];
    }
    case "ask_result": {
      const id = String(ev.id ?? "");
      const cancelled = ev.cancelled === true;
      const answers = askAnswersOf(ev.answers);
      return items.map((item) => (
        item.kind === "ask" && item.askId === id
          ? { ...item, status: cancelled ? "dismissed" : "answered", answers }
          : item
      ));
    }
    default:
      return items;
  }
}

type Translate = ReturnType<typeof useI18n>["t"];

/**
 * The plan the model keeps, from a session state or a `todo` event. `null` means the field is not
 * there at all, which is not the same as an empty plan.
 */
function readTodos(state: unknown): TodoRow[] | null {
  const rows = (state as { todos?: unknown } | null | undefined)?.todos;
  if (!Array.isArray(rows)) return null;
  return rows.map((row, index) => {
    const entry = (row ?? {}) as { id?: unknown; title?: unknown; status?: unknown };
    const status = entry.status;
    return {
      id: String(entry.id ?? index),
      title: String(entry.title ?? ""),
      status: status === "in-progress" || status === "completed" || status === "cancelled" ? status : "pending",
    };
  });
}

/**
 * Why a message could not be taken back, in the page's own words. The service says which refusal
 * it was; anything it does not name is shown as the service wrote it.
 */
function retractReason(failure: unknown, t: Translate): string {
  const code = (failure as { code?: string } | null | undefined)?.code;
  const text = failure instanceof Error ? failure.message : String(failure);
  switch (code) {
    case "retract-invalid": return t("retractFailedInvalid");
    case "retract-busy": return t("retractFailedBusy");
    case "retract-no-record": return t("retractFailedNoRecord");
    case "retract-not-found": return t("retractFailedNotFound");
    case "retract-steer": return t("retractFailedSteer");
    case "retract-ambiguous": return t("retractFailedAmbiguous");
    case "retract-not-in-context": return t("retractFailedNotInContext");
    case "retract-folded": return t("retractFailedFolded");
    case "retract-overlap": return t("retractFailedOverlap");
    case "retract-files": return t("retractFailedFiles", { error: text });
    case "retract-files-partial": return t("retractFailedFilesPartial", { error: text });
    case "retract-record": return t("retractFailedRecord", { error: text });
    case "retract-changed": return t("retractFailedChanged");
    default: return text;
  }
}

/** The transcript's own role names, as the context meter's segments show them. */
function contextKindLabel(kind: string, t: Translate): string {
  switch (kind) {
    case "user": return t("contextKindUser");
    case "assistant": return t("contextKindAssistant");
    case "call": return t("contextKindCall");
    case "result": return t("contextKindResult");
    case "system": return t("contextKindSystem");
    default: return t("contextKindNote");
  }
}

/** A `path:line` reference in an answer, e.g. `src/agent.ts:226`. */
const REFERENCE = /(?:[\w.@+-]+\/)*[\w.@+-]+\.[A-Za-z][\w]{0,9}:\d{1,7}/g;
const MAX_REFERENCES = 12;

/**
 * The files an answer points at, as citations. Fenced code is a sample rather than a reference to
 * this project's files, and a URL is not a path, so neither becomes a source.
 */
/**
 * The prose of a reply without the plan fence the model wrote: `TodoList` draws that plan from the
 * session state, so the message must not show the same JSON a second time. A `todo` fence inside
 * another fenced block is quoted text, not a plan, and stays. A plan fence still being streamed has
 * no closing mark yet, so it goes too — it is the tail of the text. Once the reply is over, a plan
 * fence that never closed is text the model wrote: it stays, so that a reply whose fence was left
 * open does not lose everything after it.
 */
function withoutPlanFence(text: string, streaming: boolean): string {
  const kept: string[] = [];
  let pending: string[] | null = null;
  let open: { marker: string; plan: boolean } | null = null;
  for (const line of text.split("\n")) {
    if (open) {
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
      const closes = Boolean(close) && close![1][0] === open.marker[0] && close![1].length >= open.marker.length;
      if (open.plan) {
        pending?.push(line);
        if (closes) { pending = null; open = null; }
        continue;
      }
      kept.push(line);
      if (closes) open = null;
      continue;
    }
    const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const plan = /^\s*todo\s*$/.test(fence[2]);
      open = { marker: fence[1], plan };
      if (plan) pending = [line];
      else kept.push(line);
      continue;
    }
    kept.push(line);
  }
  if (pending && !streaming) kept.push(...pending);
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function answerCitations(text: string): CitationItem[] {
  const body = text.replace(/```[\s\S]*?```/g, " ").replace(/https?:\/\/\S+/g, " ");
  const found = new Map<string, CitationItem>();
  for (const match of body.matchAll(REFERENCE)) {
    const reference = match[0];
    if (!found.has(reference)) {
      found.set(reference, {
        id: reference,
        title: reference,
        icon: <FileCode2 className="size-3.5" />,
      });
    }
    if (found.size >= MAX_REFERENCES) break;
  }
  return [...found.values()];
}

/** What a running turn is doing, read from what it has produced so far — never assumed. */
type TurnPhase = "thinking" | "executing" | "approval" | "writing";

/**
 * The turn's phase from its rows, for the line that says what the agent is doing: a command waiting
 * for the person comes first, then a command running, then a reply being written; with none of
 * these the model is thinking.
 */
function turnPhase(rows: Item[]): TurnPhase {
  if (rows.some((row) => (row.kind === "approval" || row.kind === "ask") && row.status === "pending")) return "approval";
  if (rows.some((row) => row.kind === "tool" && row.status === "running")) return "executing";
  if (rows.some((row) => row.kind === "assistant" && row.live === true)) return "writing";
  return "thinking";
}

/**
 * When the phase the status line names began, so that it counts from the same moment as the row it
 * is about: a thought counts from the moment the model was asked, a command from the moment it
 * started, an answer from its first word. Undefined when nothing says yet.
 */
function phaseStart(rows: Item[], phase: TurnPhase): number | undefined {
  const last = <T,>(pick: (row: Item) => T | undefined): T | undefined => {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const value = pick(rows[index]);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  if (phase === "executing") {
    return last((row) => (row.kind === "tool" && row.status === "running" ? row.startedAt : undefined));
  }
  if (phase === "writing") {
    return last((row) => (row.kind === "assistant" && row.live === true ? row.streamStart ?? row.at : undefined));
  }
  if (phase === "approval") {
    return last((row) => (row.kind === "reasoning" ? row.endedAt ?? row.at : undefined));
  }
  // Thinking: the moment the model was asked, which is what the thought block counts from too.
  return last((row) => (row.kind === "reasoning" ? row.at : undefined))
    ?? last((row) => (row.kind === "user" ? row.at : undefined));
}

const PHASE_LABEL = {
  thinking: "phaseThinking",
  executing: "phaseExecuting",
  approval: "phaseApproval",
  writing: "phaseWriting",
} as const;

/**
 * The status line under a running turn: which of its states it is in — thinking, running a
 * command, waiting for an answer, writing the reply — and how long it has been doing it. The count
 * starts where the row it is about starts, and is worded by the same function as every other length
 * of time in the conversation, so the two can never disagree.
 *
 * It keeps the clock to itself on purpose: only this line changes four times a second, and the
 * whole workbench around it has no reason to repaint with it.
 */
function TurnProgress({ items, activeStep }: { items: Item[]; activeStep?: string }) {
  const { t } = useI18n();
  const phase = turnPhase(items);
  const from = phaseStart(items, phase);
  const now = useNowSeconds(true);
  const seconds = from === undefined ? 0 : Math.max(0, Math.round(now - from));
  // A question that waits for the person is its own status: the card says what is asked, and a
  // line under it repeating that the turn is waiting adds nothing.
  if (phase === "approval") return null;
  const label = activeStep ? `${t(PHASE_LABEL[phase])} · ${activeStep}` : t(PHASE_LABEL[phase]);
  return (
    <div className="flex h-7 items-center text-muted-foreground">
      <AgentProgress label={label} elapsedText={durationText(seconds, t)} running={false} />
    </div>
  );
}

function useTheme(theme: string | undefined) {  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark = theme === "dark" || ((theme === undefined || theme === "system") && media.matches);
      document.documentElement.classList.toggle("dark", dark);
      document.documentElement.style.colorScheme = dark ? "dark" : "light";
    };
    apply();
    if (theme === undefined || theme === "system") {
      media.addEventListener("change", apply);
      return () => media.removeEventListener("change", apply);
    }
  }, [theme]);
}

/**
 * The text scale setting: one step smaller or larger than the design's own scale. It only sets an
 * attribute; the five size tokens follow it in `index.css`, so spacing and motion stay as they are.
 */
function useFontScale(scale: string | undefined) {
  useEffect(() => {
    const value = scale === "small" || scale === "large" ? scale : "default";
    if (value === "default") delete document.documentElement.dataset.fontScale;
    else document.documentElement.dataset.fontScale = value;
  }, [scale]);
}

/**
 * The Appearance page's other choices: palette preset, conversation measure and line spacing,
 * code face and size, motion preference and interface density. Each is one `data-*` attribute on
 * <html>; the CSS tokens keyed on them do the rest. A default value removes its attribute.
 */
function useAppearance(settings: Record<string, unknown>) {
  useEffect(() => {
    const root = document.documentElement;
    const apply = (name: string, value: unknown, choices: readonly string[], fallback: string) => {
      if (typeof value === "string" && value !== fallback && choices.includes(value)) root.dataset[name] = value;
      else delete root.dataset[name];
    };
    apply("theme", settings.theme_preset, ["frost", "moss", "dusk"], "warm");
    apply("messageWidth", settings.message_width, ["narrow", "wide"], "standard");
    apply("messageLineHeight", settings.message_line_height, ["compact", "relaxed"], "default");
    apply("codeFont", settings.code_font, ["cascadia", "jetbrains"], "system");
    if (customFontFamily(settings.code_font)) root.style.setProperty("--font-code", codeFontFamily(settings.code_font));
    else root.style.removeProperty("--font-code");
    apply("codeFontSize", settings.code_font_size, ["small", "large"], "default");
    apply("reduceMotion", settings.reduce_motion, ["always"], "system");
    apply("density", settings.density, ["compact", "spacious"], "comfortable");
  }, [
    settings.theme_preset,
    settings.message_width,
    settings.message_line_height,
    settings.code_font,
    settings.code_font_size,
    settings.reduce_motion,
    settings.density,
  ]);
}

/** What `/api/boot.js` applied before the first frame: the theme when it named one of the three, and the language. */
function initialBoot(): { theme?: string; language?: string; preset?: string } {
  const boot = (window as unknown as { __nexonBoot?: { theme?: unknown; language?: unknown; preset?: unknown } }).__nexonBoot;
  return {
    ...(boot?.theme === "light" || boot?.theme === "dark" || boot?.theme === "system" ? { theme: boot.theme } : {}),
    ...(boot?.preset === "frost" || boot?.preset === "moss" || boot?.preset === "dusk" ? { preset: boot.preset } : {}),
    ...(typeof boot?.language === "string" && boot.language !== "system" ? { language: boot.language } : {}),
  };
}

export default function App() {
  // The first render uses the theme and the language the page already has, so the startup screen
  // never shows the system's or the browser's while the saved ones are on their way.
  const [settings, setSettings] = useState<Record<string, unknown>>(() => {
    const { theme, preset } = initialBoot();
    return {
      ...(theme === undefined ? {} : { web_theme: theme }),
      ...(preset === undefined ? {} : { theme_preset: preset }),
    };
  });
  const [locale, setLocale] = useState<Locale>(() => resolveLocale(initialBoot().language));
  const [splashed, setSplashed] = useState(() => sessionStorage.getItem("nexon.splashed") === "1");

  useEffect(() => {
    api.settings().then((data) => {
      setSettings({ ...data, ...data.values });
      setLocale(resolveLocale(data.values.language as string | undefined));
    }).catch(() => setLocale(resolveLocale()));
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useTheme(settings.web_theme as string | undefined);
  useFontScale(settings.font_scale as string | undefined);
  useAppearance(settings);
  const motionPreference = settings.reduce_motion === "always" ? "always" : "user";

  const changeSetting = useCallback(async (key: string, value: unknown): Promise<string | null> => {
    setSettings((current) => ({ ...current, [key]: value }));
    if (key === "language") setLocale(resolveLocale(value as string | undefined));
    try {
      const data = await api.saveSetting(key, value);
      setSettings({ ...data, ...data.values });
      return null;
    } catch (failure) {
      // A refused save must not look like a saved one: the control goes back to what the service
      // holds, and the caller is given the reason to show. When the service cannot be read either,
      // the choice this window made stays as it was made.
      try {
        const data = await api.settings();
        setSettings({ ...data, ...data.values });
        setLocale(resolveLocale(data.values.language as string | undefined));
      } catch {
        // Nothing more can be done here; the reason below is what the person is told.
      }
      return failure instanceof Error ? failure.message : String(failure);
    }
  }, []);

  // A window that is not the workspace says so in its address: the shell opens this same page
  // with `?window=quick`, and that view takes the workspace's place. An approval is never a window.
  const windowKind = new URLSearchParams(window.location.search).get("window");
  return (
    <MotionConfig reducedMotion={motionPreference}>
      <I18nProvider locale={locale}>
      {windowKind === "quick" ? (
        <Suspense fallback={null}>
          <QuickWindow />
        </Suspense>
      ) : (
        <>
          {!splashed && <SplashGate onDone={() => {
            sessionStorage.setItem("nexon.splashed", "1");
            setSplashed(true);
          }} />}
          <Workbench settings={settings} changeSetting={changeSetting} />
        </>
      )}
      </I18nProvider>
    </MotionConfig>
  );
}

function Workbench({ settings, changeSetting }: {
  settings: Record<string, unknown>;
  /** Saves one setting; the reason the service refused it, or null when it was saved. */
  changeSetting: (key: string, value: unknown) => Promise<string | null>;
}) {
  const { t, locale } = useI18n();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<{ sessionId: string; title: string; snippet: string; kind: string }[]>([]);
  const [sideOpen, setSideOpen] = useState(true);
  // The three sizes a pointer sets by dragging an edge; each is kept for the next start.
  const [sidebarWidth, setSidebarWidth] = useLayoutSize("sidebarWidth");
  const [sessionId, setSessionId] = useState<string | null>(() => location.hash.slice(1) || null);
  /** The session the composer shows right now; an answer for another one is dropped. */
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const applyResetStateRef = useRef<(state: SessionState | null) => void>(() => {});
  const [session, setSession] = useState<SessionState | null>(null);
  /**
   * The assistant's own conversation: it belongs to no project, keeps what it did across every
   * other conversation, and is never put away. The service makes it the first time it is asked
   * for, so the sidebar's entry is there from the start; `null` while that answer is on its way.
   */
  const [assistantId, setAssistantId] = useState<string | null>(null);
  /**
   * Whether the open conversation is the assistant's. The id from `/api/assistant` is the usual
   * answer; before it arrives the overview already says which row is the assistant's, so a page
   * reloaded straight into the assistant does not draw its rename and delete actions meanwhile.
   */
  const assistantOpen = sessionId !== null && (
    sessionId === assistantId
    || (overview?.sessions ?? []).some((row) => row.id === sessionId && row.kind === "assistant")
    || (overview?.no_project.sessions ?? []).some((row) => row.id === sessionId && row.kind === "assistant")
    || (overview?.projects ?? []).some((project) => project.sessions.some((row) => row.id === sessionId && row.kind === "assistant"))
  );
  useEffect(() => {
    let alive = true;
    void api.assistant().then(
      (made) => { if (alive) setAssistantId(made.id); },
      // The entry stays; pressing it asks again, and the failure is then said where it happened.
      () => undefined,
    );
    return () => { alive = false; };
  }, []);
  // Why the open conversation could not be read, while it cannot: it is said in the conversation.
  const [sessionFailure, setSessionFailure] = useState<string | null>(null);
  // What kind of failure it was, when the service named one: `provider-gone` is the state a person
  // can act on (pick a model again), and the conversation offers that right there.
  const [sessionFailureCode, setSessionFailureCode] = useState<string | null>(null);
  const [repairOpen, setRepairOpen] = useState(false);
  const [items, setItems] = useState<Item[]>([]);
  /** What the thread holds, for an action that has to put it back. */
  const itemsRef = useRef<Item[]>([]);
  useEffect(() => { itemsRef.current = items; }, [items]);
  const [draft, setDraft] = useState("");
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // Where the caret is in the draft (in the text the prompt draws) and a one-shot request to
  // place it after a menu pick; the `/` panel reads the token before the caret.
  const [draftCaret, setDraftCaret] = useState(0);
  const [worktreeMode, setWorktreeMode] = useState(false);
  const [selectionRequest, setSelectionRequest] = useState<{ start: number; end: number; nonce: number } | null>(null);
  const selectionNonce = useRef(0);
  // A plugin's default prompt reaches the composer through this event, with settings closed.
  useEffect(() => {
    const fill = (event: Event) => {
      const prompt = (event as CustomEvent<{ prompt?: unknown }>).detail?.prompt;
      if (typeof prompt !== "string" || !prompt.trim()) return;
      setDraft(prompt);
      setSettingsOpen(false);
    };
    window.addEventListener("nexon:composer-fill", fill);
    return () => window.removeEventListener("nexon:composer-fill", fill);
  }, []);
  const [mode, setMode] = useState<PermissionMode>("confirm");
  /**
   * The right-hand column: the panels open as tabs, the one showing, and whether the launcher is.
   * Opening the column lands on the launcher, which lists everything that can go in it.
   */
  const [openPanels, setOpenPanels] = useState<PanelId[]>([]);
  const [activePanel, setActivePanel] = useState<PanelId | null>(null);
  const [launcher, setLauncher] = useState(true);
  /** Whether the right-hand column is showing; the title bar's control toggles it. */
  const [rightOpen, setRightOpen] = useState(false);
  /** Bumped when the folder may have changed under the right-hand panels: a turn, a change card. */
  const [folderRefresh, setFolderRefresh] = useState(0);
  /**
   * The folder the service runs in, which the shell knows and the overview does not say: a
   * conversation started from the empty page begins there, so the side panels read it there too.
   */
  const [appFolder, setAppFolder] = useState<string | null>(null);
  useEffect(() => {
    const read = bridge()?.lastFolder;
    if (!read) return;
    void read().then(
      (folder) => setAppFolder(typeof folder === "string" && folder ? folder : null),
      () => undefined,
    );
  }, []);
  /** Full access is asked for before it is turned on: it is the one mode that stops asking. */
  const [askFullAccess, setAskFullAccess] = useState(false);
  /** The picture opened from the conversation, shown centred over the page (the fallback when
   * there is no conversation folder to read it again from). */
  const [picture, setPicture] = useState<{ src: string; alt: string } | null>(null);
  /** The picture the right column shows, when one was opened beside the conversation. */
  const [panelImage, setPanelImage] = useState<{ src?: string; path?: string; alt: string } | null>(null);
  /** The retraction being asked about: which message, and what the service says it would change. */
  const [retractAsk, setRetractAsk] = useState<RetractAsk | null>(null);
  type PendingConfirm =
    | { kind: "clear-assistant"; id: string }
    | { kind: "delete-session"; id: string }
    | { kind: "remove-project"; path: string; name: string }
    | { kind: "clear-goal"; id: string };
  const [confirmAction, setConfirmAction] = useState<PendingConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  // The question is about the conversation that was open when it was asked: opening another one
  // withdraws it, so a confirmation cannot land on a conversation the person did not choose it for.
  useEffect(() => { setAskFullAccess(false); }, [sessionId]);
  // The same for taking a message back: the confirmation names the conversation it was opened for,
  // and a conversation the person has left is not one they are confirming anything about.
  useEffect(() => { setRetractAsk(null); }, [sessionId]);
  useEffect(() => {
    setConfirmAction((current) => (current && current.kind !== "remove-project" && current.id !== sessionId ? null : current));
  }, [sessionId]);
  const applyMode = useCallback((next: PermissionMode) => {
    setMode(next);
    if (sessionId) void api.config(sessionId, "mode", next);
  }, [sessionId]);
  /**
   * Closing keeps the column's content while it animates shut, then drops it: a panel left mounted
   * behind a closed column would keep loading for every session the person visits.
   */
  const [columnClosing, setColumnClosing] = useState(false);
  const closeColumn = useCallback(() => {
    browserAutoOpened.current = false;
    setRightOpen(false);
    setColumnClosing(true);
  }, []);
  useEffect(() => {
    if (!columnClosing) return;
    // The column reports when its spring has settled; this is only for a frame loop that never gets
    // there, so a closed column never keeps a panel mounted.
    const timer = window.setTimeout(() => setColumnClosing(false), 1500);
    return () => window.clearTimeout(timer);
  }, [columnClosing]);
  const columnMounted = rightOpen || columnClosing;
  /** Open a panel as a tab and show it; the launcher steps aside. */
  const openPanel = useCallback((id: PanelId) => {
    setOpenPanels((current) => (current.includes(id) ? current : [...current, id]));
    setActivePanel(id);
    setLauncher(false);
    setRightOpen(true);
  }, []);
  /**
   * A picture opens in the right column, beside the conversation, so the thread keeps its place —
   * the way the reference app shows one. With no conversation folder there is nowhere to read it
   * again from, so the centred view is the fallback.
   */
  const openPicture = useCallback((src: string, alt: string, path?: string) => {
    if (src || session?.cwd) {
      setPanelImage({ ...(src ? { src } : {}), ...(path ? { path } : {}), alt });
      openPanel("image");
      return;
    }
    setPicture({ src, alt });
  }, [session?.cwd, openPanel]);
  /** Which changes the review panel shows; the thread's change card opens it on this turn's. */
  const [reviewSource, setReviewSource] = useState<ReviewSource>("unstaged");
  const [reviewFocus, setReviewFocus] = useState<{ path: string; nonce: number } | null>(null);
  const openReview = useCallback((source: ReviewSource, focusPath?: string) => {
    setReviewSource(source);
    if (focusPath) {
      setReviewFocus((prev) => ({ path: focusPath, nonce: (prev?.nonce ?? 0) + 1 }));
    }
    openPanel("review");
  }, [openPanel]);
  /**
   * What the three places that show sub-agents read: the thread's own rows, so the conversation's
   * card, the capsule above the composer and the side panel cannot disagree.
   */
  const [subagentSelected, setSubagentSelected] = useState<string | null>(null);
  // The choice belongs to the conversation it was made in.
  useEffect(() => { setSubagentSelected(null); }, [sessionId]);
  // The thread changes with every piece of a reply; the sub-agents' rows change only when one of
  // them does, and the places that read them are drawn again only then.
  const subagentRowsNext = useMemo(() => items.flatMap((row) => (row.kind === "subagent" ? [row] : [])), [items]);
  const subagentRowsRef = useRef(subagentRowsNext);
  if (subagentRowsRef.current.length !== subagentRowsNext.length
    || subagentRowsRef.current.some((row, index) => row !== subagentRowsNext[index])) {
    subagentRowsRef.current = subagentRowsNext;
  }
  const subagentRows = subagentRowsRef.current;
  const openSubagent = useCallback((agentId: string) => {
    setSubagentSelected(agentId);
    openPanel("subagents");
  }, [openPanel]);
  const stopSubagent = useCallback(async (agentId: string): Promise<string | null> => {
    if (!sessionId) return "No conversation is open.";
    try {
      await api.stopSubagent(sessionId, agentId);
      return null;
    } catch (failure) {
      return failure instanceof Error ? failure.message : String(failure);
    }
  }, [sessionId]);
  const subagentTrace = useCallback(
    (agentId: string) => <SubagentTrace key={agentId} sessionId={sessionId} agentId={agentId} />,
    [sessionId],
  );
  const subagentsApi = useMemo<SubagentsApi>(() => ({
    rows: subagentRows,
    selected: subagentSelected,
    open: openSubagent,
    stop: stopSubagent,
    trace: subagentTrace,
  }), [subagentRows, subagentSelected, openSubagent, stopSubagent, subagentTrace]);
  /** Close one tab: its neighbour takes over, and the column folds once the last one is gone. */
  const closeTab = useCallback((id: PanelId) => {
    if (id === "browser") {
      browserAutoOpened.current = false;
      browserManual.current = false;
    } else {
      browserAutoOpened.current = false;
      if (openPanelsRef.current.includes("browser")) browserManual.current = true;
    }
    const index = openPanels.indexOf(id);
    if (index < 0) return;
    const next = openPanels.filter((row) => row !== id);
    setOpenPanels(next);
    if (activePanel === id) setActivePanel(next[index] ?? next[index - 1] ?? null);
    if (next.length === 0) {
      setLauncher(true);
      closeColumn();
    }
  }, [activePanel, closeColumn, openPanels]);
  /** The newest closeTab, for the stream's turn_end handler which must not reopen the stream. */
  const closeTabRef = useRef(closeTab);
  closeTabRef.current = closeTab;
  /** What the column showed for each conversation, so switching away and back keeps its tabs. */
  const columnMemory = useRef(new Map<string, { tabs: PanelId[]; active: PanelId | null }>());
  const columnKey = sessionId ?? "";
  const columnKeyRef = useRef(columnKey);
  useEffect(() => {
    if (columnKeyRef.current === columnKey) return;
    browserAutoOpened.current = false;
    browserManual.current = false;
    columnMemory.current.set(columnKeyRef.current, { tabs: openPanels, active: activePanel });
    const saved = columnMemory.current.get(columnKey);
    setOpenPanels(saved?.tabs ?? []);
    setActivePanel(saved?.active ?? null);
    // A conversation opens on the launcher: the panel that was left is not what was asked for.
    setLauncher(true);
    columnKeyRef.current = columnKey;
  }, [columnKey, openPanels, activePanel]);
  /** The terminal dock: open or closed, and mounted from its first opening so its shells survive. */
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTarget, setSettingsTarget] = useState<{ page: "updates"; nonce: number } | null>(null);
  // The main area shows the thread, or the scheduled tasks the sidebar opens over it.
  const [view, setView] = useState<"chat" | "schedules" | "automations">("chat");
  const [aboutOpen, setAboutOpen] = useState(false);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState("");
  // The conversation's id, for pasting into another conversation so that one can be read there.
  const { copied: idCopied, copy: copySessionId } = useCopy({
    onCopy: () => bridge()?.clipboardWriteText?.(sessionId ?? "") ?? Promise.reject(new Error("no clipboard")),
  });
  const [commands, setCommands] = useState<SlashCommand[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  // The predicted next prompt, drawn as ghost text in the composer while the draft is empty or a
  // prefix of it. Cleared on send, on switching conversations and when the feature is turned off.
  const [prediction, setPrediction] = useState("");
  // Bumped when a message is sent, so the transcript returns to its end even after scrolling up.
  const [followTick, setFollowTick] = useState(0);
  // Bumped when a turn ends, which asks for a fresh prediction.
  const [predictionTurn, setPredictionTurn] = useState(0);
  const predictionSeq = useRef(0);
  const predictionKeyRef = useRef("");
  // The files waiting to go out with the next message; the service owns that list and this mirrors it.
  const [pendingItems, setPendingItems] = useState<Attachment[]>([]);
  /** Every attachment of the conversation, so that a message that carried one can show it. */
  const [attachmentItems, setAttachmentItems] = useState<Attachment[]>([]);
  /**
   * Whether the conversation has been put at its end. Until it has, following is done at once:
   * a smooth scroll from the top of a long conversation is its whole history flying past.
   */
  const [placed, setPlaced] = useState(false);
  /**
   * Bumped when a conversation's rows have just been put on screen for the first time. The
   * transcript is placed at its end in that same commit, whatever the reader was doing in the
   * conversation before: following belongs to the conversation that was left, not to this one.
   */
  const [placement, setPlacement] = useState(0);
  /** The conversation whose rows were placed last; a read of another one places again. */
  const placedFor = useRef<string | null>(null);
  /** The version whose update-ready toast is already on screen; a repeated event must not stack one. */
  const updateNotifiedRef = useRef("");
  /**
   * The browser panel was opened by the model's tool, not by the person. It closes when the turn
   * that opened it ends; any manual panel action takes it over and leaves it open.
   */
  const browserAutoOpened = useRef(false);
  /** The browser tab was opened or taken over by the person: the tool's turn end leaves it open. */
  const browserManual = useRef(false);
  /** The tabs as they are after the latest render, for handlers that must not reopen effects. */
  const openPanelsRef = useRef<PanelId[]>([]);
  openPanelsRef.current = openPanels;
  /** The hidden input the plus panel's file row opens: a click shows the system picker at once. */
  const fileInput = useRef<HTMLInputElement>(null);
  // The panel the composer's plus opens: what this prompt can be given, beyond the text.
  const [addOpen, setAddOpen] = useState(false);
  /** The model menu above the input, and the provider profiles it lists. */
  const [pickerOpen, setPickerOpen] = useState(false);
  /** The SSH host picker's panel above the composer, and the hosts it offers. */
  const [sshOpen, setSshOpen] = useState(false);
  const sshPickerRef = useRef<HTMLDivElement | null>(null);
  // The picker panel closes on a press anywhere outside it (or Escape), like every other menu
  // in the composer: a panel that only its own button can close traps the conversation.
  useEffect(() => {
    if (!sshOpen) return;
    const onDown = (event: MouseEvent) => {
      if (sshPickerRef.current && !sshPickerRef.current.contains(event.target as Node)) setSshOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setSshOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [sshOpen]);
  const [sshConnections, setSshConnections] = useState<Awaited<ReturnType<typeof api.sshConnections>>["connections"]>([]);
  /** Bumped by "try again" on a conversation that could not be read: it is opened again from its first request. */
  const [reconnect, setReconnect] = useState(0);
  const [providerRows, setProviderRows] = useState<ProviderRow[]>([]);
  const { t: settingsT } = useSettingsStrings();
  const [teamsPayload, setTeamsPayload] = useState<TeamsPayload | null>(null);
  const [skills, setSkills] = useState<AddContextSkill[]>([]);
  const [subagents, setSubagents] = useState<SlashPanelSubagent[]>([]);
  /** Whether this conversation's skills were asked for, so the `/` panel does not ask twice. */
  const skillsLoaded = useRef(false);
  /** Whether available sub-agents have been fetched since the last settings or extension change. */
  const subagentsLoaded = useRef(false);
  /** Which skills request the panel's list still answers for. */
  const skillsTicket = useRef(0);
  const subagentsTicket = useRef(0);
  /** Where the event stream is: the last number applied and the turn and tool call it is on. */
  const trackRef = useRef<Track>(newTrack());
  /** The message this page took back itself, so its own event does not send the thread through a full read. */
  const selfRetract = useRef<number | null>(null);
  const { toasts, showToast, dismissToast } = useAnimatedToastStack();
  /**
   * Saving a setting, with the refusal said: a save that did not happen must not pass in silence.
   * A form that shows the reason itself, beside the button that was pressed, passes `quiet` and
   * reads the returned reason; everyone else gets the toast and ignores the result.
   */
  const change = useCallback(async (key: string, value: unknown, quiet = false) => {
    const reason = await changeSetting(key, value);
    if (!reason && key === "token_budget") {
      const next = typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
      setSession((current) => (current ? { ...current, token_budget: next } : current));
    }
    if (!reason && key === "language") {
      void bridge()?.syncTray?.();
    }
    if (reason && !quiet) showToast({ title: t("settingNotSaved"), description: reason, status: "error" });
    return reason;
  }, [changeSetting, showToast, t]);
  const notifyRef = useRef<unknown>(settings.notify);
  const notifyTasksRef = useRef<unknown>(settings.notify_tasks);
  const notifySoundRef = useRef<unknown>(settings.notify_sound);
  const sessionTitleRef = useRef("");
  useEffect(() => { sessionTitleRef.current = session?.title ?? ""; }, [session?.title]);
  // The plan the model keeps; `null` until a session state or a `todo` event carries one.
  const [todos, setTodos] = useState<TodoRow[] | null>(null);
  // What the transcript is made of, for the context meter's segments.
  const [breakdown, setBreakdown] = useState<Awaited<ReturnType<typeof api.context>> | null>(null);
  // The context meter's Compact button is running: the model is writing the summary and shortening
  // its own context. The turn's end clears it.
  const [compacting, setCompacting] = useState(false);
  useEffect(() => { notifyRef.current = settings.notify; }, [settings.notify]);
  useEffect(() => { notifyTasksRef.current = settings.notify_tasks; }, [settings.notify_tasks]);
  useEffect(() => { notifySoundRef.current = settings.notify_sound; }, [settings.notify_sound]);
  /** What an event's handler reads at the moment the event arrives; the stream is not reopened when these change. */
  const streamRef = useRef({ nextQuestion: settings.next_question, promptPrediction: settings.prompt_prediction, locale, t });
  streamRef.current = { nextQuestion: settings.next_question, promptPrediction: settings.prompt_prediction, locale, t };

  const clearPrediction = useCallback(() => {
    predictionSeq.current += 1;
    setPrediction("");
  }, []);

  /** Ask for the next-prompt prediction once per conversation/turn key; stale answers are dropped. */
  const requestPrediction = useCallback((id: string, key: string) => {
    if (predictionKeyRef.current === key) return;
    predictionKeyRef.current = key;
    const seq = ++predictionSeq.current;
    setPrediction("");
    void api.prediction(id)
      .then((data) => {
        if (seq !== predictionSeq.current || id !== sessionIdRef.current) return;
        if (draftRef.current.trim() !== "") return;
        setPrediction(typeof data.prediction === "string" ? data.prediction : "");
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    predictionKeyRef.current = "";
    clearPrediction();
  }, [sessionId, clearPrediction]);

  // Predict after a turn ends, and on opening an idle conversation when the feature is on. While
  // the person has typed something the prediction is not requested; the composer hides it anyway.
  useEffect(() => {
    if (settings.prompt_prediction !== true) {
      clearPrediction();
      predictionKeyRef.current = "";
      return;
    }
    if (!sessionId || session?.busy || items.length === 0) return;
    if (draft.trim() !== "") return;
    requestPrediction(sessionId, `${sessionId}:${placement}:${predictionTurn}`);
  }, [clearPrediction, draft, items.length, placement, predictionTurn, requestPrediction, session?.busy, sessionId, settings.prompt_prediction]);

  const loadOverview = useCallback(async () => {
    try {
      setOverview(await api.overview());
    } catch {
      // The sidebar keeps its last list.
    }
  }, []);

  const loadTeams = useCallback(async () => {
    try {
      setTeamsPayload(await api.teams());
    } catch {
      // The team panel keeps its last roster; a later refresh reads it again.
    }
  }, []);
  /** A team change also adds, archives, or renames sessions, so the sidebar list is read again. */
  const refreshTeams = useCallback(async () => {
    await Promise.all([loadTeams(), loadOverview()]);
  }, [loadTeams, loadOverview]);
  useEffect(() => { void loadTeams(); }, [loadTeams, sessionId]);
  useEffect(() => {
    // SSE `team_changed` refreshes on every real change; this is only a slow fallback for a
    // dropped stream or a change made in another window, so idle/hidden pages do not poll often.
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadTeams();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [loadTeams]);

  // The data page can bring a conversation back or delete one: the list behind the settings is
  // read again on the way out, whichever way it is closed.
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsTarget(null);
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => { void loadOverview(); }, [loadOverview]);
  useEffect(() => {
    if (overview) (window as unknown as { __nexonReady?: boolean }).__nexonReady = true;
  }, [overview]);
  const hasActiveBackground = useMemo(() => {
    if (!overview) return false;
    const active = (row: SessionRow) => row.busy || row.status === "approval" || (row.pending_approvals ?? 0) > 0;
    return overview.no_project.sessions.some(active)
      || overview.projects.some((project) => project.sessions.some(active));
  }, [overview]);

  useEffect(() => {
    if (!session?.busy && !hasActiveBackground) return;
    const poll = () => { if (!document.hidden) void loadOverview(); };
    const timer = setInterval(poll, 8_000);
    const onVisible = () => { if (!document.hidden) void loadOverview(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [session?.busy, hasActiveBackground, loadOverview]);

  useEffect(() => {
    const onFocus = () => void loadOverview();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadOverview]);

  const loadSession = useCallback(async (id: string) => {
    try {
      const data = await api.session(id);
      // A read that was on its way when the person opened another conversation must not put that
      // conversation's rows on the screen.
      if (id !== sessionIdRef.current) return data;
      setSession(data.state);
      setTodos(readTodos(data.state));
      setItems(data.history.reduce((rows, event) => reduceEvent(rows, event, false), [] as Item[]));
      // The first read of a conversation is what puts its rows on screen.
      if (placedFor.current !== id) {
        placedFor.current = id;
        setPlacement((count) => count + 1);
      }
      const saved = data.state.mode as PermissionMode | undefined;
      if (saved && MODES.includes(saved)) setMode(saved);
      setSessionFailure(null);
      setSessionFailureCode(null);
      return data;
    } catch (error) {
      // Why a conversation could not be opened is the service's to say: a folder that is gone, a
      // file it refuses to read, a conversation deleted elsewhere. It is kept where the
      // conversation would be, and stays until it can be read.
      if (id === sessionIdRef.current) {
        setSessionFailure(error instanceof Error ? error.message : String(error));
        // The kind of refusal, when the service named one. `typeof` matters here: comparing the
        // code itself with a string would never be true.
        const code = (error as { code?: unknown } | null)?.code;
        setSessionFailureCode(typeof code === "string" ? code : null);
      }
      throw error;
    }
  }, []);

  /** What the service holds for the next message; the list is its answer, not a local guess. */
  const refreshAttachments = useCallback(async (id: string) => {
    try {
      const data = await api.attachments(id);
      // An answer for a session the composer has since left must not land in the new one.
      if (id !== sessionIdRef.current) return;
      const waiting = new Set(data.pending);
      setPendingItems(data.items.filter((row) => waiting.has(row.id)));
      // Every attachment of the conversation, sent or not: a message that carried one shows it as
      // a picture, and the store keeps what it carried.
      setAttachmentItems(data.items);
    } catch {
      if (id !== sessionIdRef.current) return;
      setPendingItems([]);
      setAttachmentItems([]);
    }
  }, []);

  useEffect(() => {
    // Drop cached syntax-highlighted token trees when switching sessions so V8 heap stays bounded.
    clearAgentCodeCache();
    // The plan belongs to one conversation: a blank page or another conversation must never show
    // the rows of the one that was left while its own state is on the way.
    setTodos(null);
    if (!sessionId) {
      setSession(null);
      setItems([]);
      setCommands([]);
      setSuggestions([]);
      setPendingItems([]);
      setAttachmentItems([]);
      setSessionFailure(null);
      return;
    }
    setSessionFailure(null);
    setPlaced(false);
    let alive = true;
    let close: (() => void) | null = null;
    // The events that arrived since the last frame, in the order they arrived.
    const pending: UiEvent[] = [];
    let frame = 0;
    let timer = 0;
    // How many reads of the conversation are on their way. What arrives while one is waiting for
    // the read: the read answers for everything up to the number it carries, so an event applied
    // before it lands would be overwritten by it and never come again.
    let reading = 0;
    let chain: Promise<void> = Promise.resolve();
    const flush = () => {
      if (frame) cancelAnimationFrame(frame);
      if (timer) window.clearTimeout(timer);
      frame = 0;
      timer = 0;
      if (reading > 0) return;
      const batch = pending.splice(0, pending.length);
      if (!batch.length) return;
      const applied: { event: UiEvent; callId?: string; live: boolean }[] = [];
      let missed = false;
      for (const event of batch) {
        // A retraction rewrote the record, so what is on screen is no longer what the service
        // holds: the conversation is read again rather than patched, whoever took the message back.
        // One that changed nothing needs no read.
        if (event.type === "retract" && event.ok !== false) {
          // This page took that message back itself: the thread was cut when it was confirmed, and
          // the events after it are counted from there. Any other retraction — another window — is
          // a record this page does not hold, so it is read again.
          if (selfRetract.current !== null && Number(event.n) === selfRetract.current) {
            selfRetract.current = null;
            continue;
          }
          missed = true;
          break;
        }
        const placed = place(event, trackRef.current);
        trackRef.current = placed.next;
        if (placed.gap) { missed = true; break; }
        if (!placed.keep) continue;
        applied.push({ event, callId: placed.toolCall ?? undefined, live: placed.turn > 0 });
      }
      if (applied.length) {
        // A burst of pieces of the same block is one update: each piece on its own would copy the
        // whole conversation again, and a long conversation is copied once per piece that way.
        const merged: typeof applied = [];
        for (const row of applied) {
          const last = merged[merged.length - 1];
          if (last && last.event.type === row.event.type && APPENDS.has(row.event.type)) {
            last.event = { ...last.event, delta: String(last.event.delta ?? "") + String(row.event.delta ?? "") };
            continue;
          }
          merged.push({ ...row });
        }
        setItems((current) => merged.reduce(
          (rows, row) => reduceEvent(rows, {
            ...row.event,
            callId: typeof row.event.callId === "string" ? row.event.callId : row.callId,
          }, row.live), current,
        ));
      }
      // A missed event leaves the conversation out of step: it is read again, and what came after
      // the gap is dropped rather than guessed at.
      if (missed) void read();
    };
    const schedule = () => {
      if (reading > 0 || frame || timer) return;
      frame = requestAnimationFrame(flush);
      // A window that is not in front runs no frames; the conversation still has to move on.
      timer = window.setTimeout(flush, 100);
    };
    /**
     * Read the conversation from the record and go on from where the record ends. The record holds
     * what a running turn has produced so far, and the number of the last event it covers, so
     * what arrived while the read was on its way is applied on top of it: nothing is lost and
     * nothing is applied twice. Reads are taken one after another.
     */
    const read = () => {
      reading += 1;
      chain = chain.then(async () => {
        try {
          const data = await loadSession(sessionId);
          if (!alive) return;
          trackRef.current = {
            sequence: data.seq,
            turn: data.history.filter((event) => event.type === "user").length,
            tool: null,
            calls: 0,
          };
        } catch {
          // Why the conversation could not be read is shown where it would be.
        } finally {
          reading -= 1;
          schedule();
        }
      }).catch(() => {
        // One read that went wrong must not stop the ones that follow it.
      });
      return chain;
    };
    const open = () => eventSource(
      sessionId,
      (event) => {
        if (event.type === "hello") {
          // The stream is open, or has come back after a break during which events were sent to
          // nobody. Either way the conversation is read from the record, which holds what a running
          // turn has produced so far; what arrives while that read is on its way waits for it.
          void read();
          setSession((event.state as SessionState) ?? null);
          setTodos(readTodos(event.state));
          return;
        }
        if (event.type === "reset") {
          // Drop any pre-reset events waiting for the next frame so they cannot replay onto the
          // freshly cleared thread, and align every open window to seq 0.
          pending.length = 0;
          if (frame) { cancelAnimationFrame(frame); frame = 0; }
          if (timer) { window.clearTimeout(timer); timer = 0; }
          applyResetStateRef.current((event.state as SessionState) ?? null);
          void loadOverview();
          return;
        }
        if (event.type === "idle" || event.type === "hello") {
          setSession((event.state as SessionState) ?? null);
          setTodos(readTodos(event.state));
        }
        // A message that starts a turn carries the state as the turn begins, so the page shows the
        // turn as running from its first moment, whichever window or schedule started it.
        if (event.type === "user" && event.state) {
          setSession(event.state as SessionState);
          setTodos(readTodos(event.state));
        }
        // The queue changed: a message was queued, taken back, or started its turn.
        if ((event.type === "queue_changed" || event.type === "unqueued") && event.state) {
          setSession(event.state as SessionState);
        }
        // A question is always the card in the conversation. It used to also get a window of its
        // own while this window was not focused, and that window stayed up after the person came
        // back — a second copy of a question already on screen (the user's mark, 2026-12-13).
        if (event.type === "todo") {
          setTodos(readTodos(event));
        }
        if (event.type === "goal") {
          const nextGoal = (event.goal ?? null) as SessionState["goal"];
          setSession((current) => (current ? { ...current, goal: nextGoal } : current));
        }
        if (event.type === "attachments_changed") {
          void refreshAttachments(sessionId);
        }
        if (event.type === "team_changed") {
          void loadTeams();
        }
        if (event.type === "title") {
          // The title follows the task: the header and the list show it as soon as it changes.
          const title = String(event.title ?? "");
          setSession((current) => (current ? { ...current, title } : current));
          void loadOverview();
        }
        if (
          event.type === "changes"
          || event.type === "snapshot"
          || (event.type === "rewind" && event.ok !== false)
          || (event.type === "retract" && event.ok !== false)
        ) {
          // What the turn or a checkpoint changed is on disk: the right-hand panels read again.
          setFolderRefresh((value) => value + 1);
          if ((event.type === "rewind" || event.type === "retract") && event.ok !== false) {
            void api.context(sessionId).then(setBreakdown, () => undefined);
          }
        }
        if (event.type === "model_call") {
          const usage = (event.usage ?? {}) as { promptTokens?: unknown; completionTokens?: unknown; cachedPromptTokens?: unknown };
          const input = typeof usage.promptTokens === "number" && Number.isFinite(usage.promptTokens) ? usage.promptTokens : 0;
          const output = typeof usage.completionTokens === "number" && Number.isFinite(usage.completionTokens) ? usage.completionTokens : 0;
          const cached = typeof usage.cachedPromptTokens === "number" && Number.isFinite(usage.cachedPromptTokens) ? usage.cachedPromptTokens : 0;
          const nextContextTokens = typeof event.context_tokens === "number" && Number.isFinite(event.context_tokens)
            ? event.context_tokens
            : (input > 0 ? input + output : null);
          const nextContextWindow = typeof event.context_window === "number" && Number.isFinite(event.context_window)
            ? event.context_window
            : null;
          // The session-wide totals the call reports, after it was counted: the meter's cache-hit
          // rate is this whole conversation's average, not this request's.
          const sessionInput = typeof event.session_input_tokens === "number" && Number.isFinite(event.session_input_tokens)
            ? event.session_input_tokens
            : null;
          const sessionCached = typeof event.session_cached_tokens === "number" && Number.isFinite(event.session_cached_tokens)
            ? event.session_cached_tokens
            : null;
          setSession((current) => {
            if (!current) return current;
            const nextCache = input > 0
              ? { cached: Math.max(0, Math.min(input, cached)), input }
              : current.context_cache;
            return {
              ...current,
              ...(event.goal !== undefined ? { goal: (event.goal ?? null) as SessionState["goal"] } : {}),
              ...(nextCache !== undefined ? { context_cache: nextCache } : {}),
              ...(sessionInput !== null ? { input_tokens: sessionInput } : {}),
              ...(sessionCached !== null ? { cached_tokens: sessionCached } : {}),
              ...(nextContextTokens !== null ? { context_tokens: nextContextTokens } : {}),
              ...(nextContextWindow !== null ? { context_window: nextContextWindow } : {}),
              ...(nextContextWindow && nextContextTokens !== null
                ? { context_share: Math.min(1, nextContextTokens / nextContextWindow) }
                : {}),
            };
          });
        }
        if (event.type === "compaction" || event.type === "context_edit") {
          const nextContextTokens = typeof event.context_tokens === "number" && Number.isFinite(event.context_tokens)
            ? event.context_tokens
            : null;
          const nextContextWindow = typeof event.context_window === "number" && Number.isFinite(event.context_window)
            ? event.context_window
            : null;
          if (nextContextTokens !== null || nextContextWindow !== null) {
            setSession((current) => {
              if (!current) return current;
              const tokens = nextContextTokens ?? current.context_tokens;
              const windowSize = nextContextWindow ?? current.context_window;
              return {
                ...current,
                context_tokens: tokens,
                context_window: windowSize,
                ...(windowSize > 0 ? { context_share: Math.min(1, tokens / windowSize) } : {}),
              };
            });
          }
        }
        if (event.type === "turn_end") {
          // A turn may have written to the folder in ways no change card names.
          setFolderRefresh((value) => value + 1);
          void loadOverview();
          void loadTeams();
          // The browser panel the tool opened belongs to the turn that used it: it folds away with
          // the turn. A panel the person opened (or took over by switching to) stays where it is.
          if (browserAutoOpened.current) {
            browserAutoOpened.current = false;
            closeTabRef.current("browser");
          }
          // What the page was set to when the event arrived, not when the stream was opened.
          // Prediction and next-question both ask the model what comes next, so only one runs:
          // prediction wins when both were saved on.
          const { t, locale, nextQuestion, promptPrediction } = streamRef.current;
          if (event.status === "done" && promptPrediction === true) {
            setSuggestions([]);
            setPredictionTurn((count) => count + 1);
          } else if (event.status === "done" && nextQuestion === true) {
            void api.suggestions(sessionId)
              .then((data) => setSuggestions(data.suggestions.map((row) => row.text)))
              .catch(() => setSuggestions([]));
          }
          const taskNotice = event.notice === true;
          if (document.hidden && notifyRef.current !== "off" && (!taskNotice || notifyTasksRef.current !== false)) {
            bridge()?.notify?.(
              // The completed conversation's own name is the card's title; the generic placeholder is
              // only a fallback for a conversation that has not been named yet.
              sessionTitleRef.current || t("newConversation"), String(event.summary || ""), sessionId,
              {
                ok: event.status === "done",
                dark: document.documentElement.classList.contains("dark"),
                lang: locale,
                kind: taskNotice ? "task" : "reply",
                sound: notifySoundRef.current !== false,
              },
            );
            bridge()?.attention?.();
          }
        }
        // Each event is placed before it changes the conversation: a replayed one is dropped, a
        // missed one means the conversation is read again, and a tool event carries its call. The
        // events wait here for the next frame, so a reply that arrives in pieces redraws the
        // conversation once a frame instead of once a piece.
        pending.push(event);
        schedule();
      },
      () => {},
    );
    // The stream is opened once the conversation could be read: one that cannot be read must not
    // have a stream retrying beside it. The read it starts is answered again by the stream's own
    // hello, which is what covers the moment between this read and the stream.
    void read().then(() => {
      if (!alive) return;
      void refreshAttachments(sessionId);
      void api.commands(sessionId)
        .then((data) => setCommands(commandItems(data.commands)))
        .catch(() => setCommands([]));
      close = open();
    });
    return () => {
      alive = false;
      close?.();
      if (frame) cancelAnimationFrame(frame);
      if (timer) window.clearTimeout(timer);
    };
  }, [sessionId, reconnect, loadSession, loadOverview, refreshAttachments]);

  // Following becomes smooth once frames have actually run since the rows were placed at the end.
  // A window that is not in front runs none: a wall-clock timer would have turned following
  // smooth while the conversation was still unplaced, and the first frame after the window
  // appears would have scrolled the whole history past.
  useEffect(() => {
    if (placement === 0) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setPlaced(true));
    });
    return () => {
      cancelAnimationFrame(first);
      if (second) cancelAnimationFrame(second);
    };
  }, [placement]);

  // The transcript's own per-item token counts, refetched when a turn changes it.
  useEffect(() => {
    // Asked for only once the conversation itself has been read: a conversation that is not there
    // must not be asked about in six different ways.
    if (!sessionId || session?.id !== sessionId) {
      setBreakdown(null);
      return;
    }
    let alive = true;
    void api.context(sessionId).then(
      (data) => { if (alive) setBreakdown(data); },
      () => { if (alive) setBreakdown(null); },
    );
    return () => { alive = false; };
  }, [sessionId, reconnect, session?.id, session?.context_tokens, session?.context_window]);

  // Full-text search across sessions, next to the title filter.
  useEffect(() => {
    const needle = search.trim();
    if (needle.length < 2) {
      setHits([]);
      return;
    }
    const timer = setTimeout(() => {
      void api.search(needle).then((data) => setHits(data.hits.slice(0, 20).map((hit) => (
        // The assistant's record carries the name it is given where no language is in play; a hit
        // in its conversation is shown under the name the person reads.
        hit.sessionId === assistantId ? { ...hit, title: t("assistantTitle") } : hit
      )))).catch(() => setHits([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [search, assistantId, t]);

  /**
   * The folder a task belongs to when it starts from the blank page: the project the picker chose
   * (`string`), nothing at all when the person chose to work without one (`null`), or nothing
   * chosen yet (`undefined`), which continues where the last conversation was. Kept while the blank
   * page is shown, and used once, when the first words are sent.
   */
  const [nextCwd, setNextCwd] = useState<string | null | undefined>(undefined);
  /** The folder of the conversation last opened or started: what an unchosen task continues in. */
  const [lastCwd, setLastCwd] = useState("");
  /** Whether the sidebar's project picker is open; the shortcut and the menu open it too. */
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  useEffect(() => {
    if (session?.id === sessionId && session.cwd) setLastCwd(session.cwd);
  }, [session, sessionId]);

  const create = useCallback(async (opts?: { worktree?: boolean }): Promise<string | null> => {
    setView("chat");
    // A task started while a conversation is open belongs to that conversation's folder. One started
    // from the blank page belongs to the folder chosen for it; with nothing chosen it continues in
    // the folder the last conversation was in, or the folder the app was opened on. `null` is the
    // choice to work without a project: the service then makes an isolated workspace.
    const here = session?.id === sessionId
      ? session.cwd
      : nextCwd === undefined
        ? (lastCwd || appFolder || overview?.cwd || null)
        : nextCwd;
    const useWorktree = opts?.worktree ?? worktreeMode;
    try {
      const made = await api.createSession(here, useWorktree ? { worktree: true } : undefined);
      location.hash = made.id;
      setSessionId(made.id);
      setNextCwd(undefined);
      setWorktreeMode(false);
      await loadOverview();
      return made.id;
    } catch (failure) {
      // The service refuses a folder that overlaps its own home. Saying nothing would read as a
      // dead button, so the reason is shown and no conversation is opened.
      showToast({
        title: t("newTask"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
      return null;
    }
  }, [overview?.cwd, appFolder, session, sessionId, nextCwd, lastCwd, worktreeMode, loadOverview, showToast, t]);

  /**
   * A new task starts on the blank page with the logo, as the app does when it opens, in the folder
   * that was chosen for it. The conversation is made when the first words are sent, so nothing
   * empty is left behind when the person changes their mind.
   */
  const newTask = useCallback((cwd?: string | null) => {
    setNextCwd(cwd === undefined ? undefined : cwd);
    setWorktreeMode(false);
    setNewTaskOpen(false);
    setView("chat");
    location.hash = "";
    setSessionId(null);
  }, []);

  /** The shortcut and the native menu's entry ask where the task runs, like the sidebar's button. */
  const askNewTask = useCallback(() => {
    setSideOpen(true);
    setNewTaskOpen(true);
  }, []);

  /** What Enter does while a turn is running; the General settings page chooses it. Ctrl+Enter does the other. */
  const runningMode: "steer" | "queue" = settings.send_while_running === "queue" ? "queue" : "steer";
  const send = useCallback(async (text: string, sendMode?: "steer" | "queue") => {
    const clean = text.trim();
    if (!clean) return;
    clearPrediction();
    const worktreeMatch = /^\/worktree(?:\s+([\s\S]*))?$/i.exec(clean);
    const chosen = sendMode ?? runningMode;
    const open = worktreeMatch ? null : sessionId;
    const outbound = worktreeMatch ? (worktreeMatch[1] ?? "").trim() : clean;
    let id = open;
    // The words leave the composer once, when they are sent, and only if they are still what was
    // sent: nothing that comes back later may clear what the person has typed since.
    const clearSent = () => setDraft((current) => (current.trim() === clean ? "" : current));
    if (!id) {
      id = await create(worktreeMatch ? { worktree: true } : undefined);
      if (!id) return;
      // A conversation made by this message: its words leave the composer once it exists.
      clearSent();
      setSuggestions([]);
      if (!outbound) return;
    }
    // The person's own message is on screen from the moment it is sent. Waiting for the service to
    // echo it back would show the working state before the message that started it.
    if (open) {
      // A message queued for after the running turn is not in the conversation yet: it waits above
      // the composer until that turn is over.
      if (!(session?.busy && chosen === "queue")) {
        const names = pendingItems.map((row) => row.name);
        // A message steered into the running turn is known from the moment it is sent to belong
        // to that turn: without the flag the row would open a turn of its own for a moment and
        // then jump back into the running one when the service echoed it.
        const steering = session?.busy === true && chosen === "steer";
        setItems((current) => [...current, {
          id: nextId("u"), kind: "user", text: clean, at: nowSeconds(), fresh: true, optimistic: true,
          ...(names.length ? { attachments: names } : {}),
          ...(steering ? { steer: true, steerPending: true } : {}),
        }]);
        // Sending is the person asking to see the new message: return to the end and follow again.
        setFollowTick((count) => count + 1);
      }
      clearSent();
      setSuggestions([]);
    }
    try {
      await api.config(id, "mode", mode);
      const answer = await api.message(id, outbound, chosen);
      // The page thought nothing was running and drew the message at once; the service had a turn
      // running and queued it. It waits above the composer, so its row comes off the conversation
      // until the turn that follows says it. What the service answers settles it, not what the
      // page's own state said when the message was sent.
      if (answer.result === "queued") {
        setItems((current) => current.filter((item) => !(item.kind === "user" && item.optimistic && item.text === clean)));
      }
    } catch (failure) {
      // It never reached the service: take it off the screen and give the words back, unless the
      // person has typed something since.
      setItems((current) => current.filter((item) => !(item.kind === "user" && item.optimistic && item.text === clean)));
      setDraft((current) => (current.trim() === "" ? clean : current));
      showToast({
        title: t("sendFailed"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
      return;
    }
    // The turn is running from here. The session's own state arrives with the service's next event
    // that carries one, which for a slow model is the first streamed words: until then the composer
    // would still offer nothing to stop the turn with. Marking it busy now shows the stop button at
    // once. Only that one field is set, on whatever the state is by now: an event that arrived
    // while the request was on its way — a message queued, a title — must not be overwritten by
    // the state this call started with.
    setSession((current) => (current ? { ...current, busy: true } : current));
  }, [sessionId, session, create, mode, pendingItems, runningMode, showToast, t, clearPrediction]);

  /** The plus panel's file row, and a picture pasted into the prompt: what comes back goes to the service. */
  const uploadAttachments = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    // A picture pasted before any conversation exists starts one: an attachment belongs to a
    // conversation, and the person has already said what they want to send.
    const id = sessionId ?? await create();
    if (!id) return;
    const room = Math.max(0, MAX_ATTACHMENTS - pendingItems.length);
    const chosen = files.slice(0, room);
    if (chosen.length < files.length) {
      showToast({
        title: t("attachmentsTitle"),
        description: t("attachmentsTooMany", { max: MAX_ATTACHMENTS }),
        status: "error",
      });
    }
    for (const file of chosen) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        showToast({ title: file.name, description: t("attachmentsTooLarge"), status: "error" });
        continue;
      }
      try {
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () => reject(new Error("read failed"));
          reader.onload = () => resolve(String(reader.result ?? ""));
          reader.readAsDataURL(file);
        });
        await api.addAttachment(id, file.name, data, file.type || undefined);
      } catch (failure) {
        showToast({
          title: file.name,
          description: failure instanceof Error ? failure.message : String(failure),
          status: "error",
        });
      }
    }
    await refreshAttachments(id);
  }, [sessionId, create, pendingItems.length, refreshAttachments, showToast, t]);

  /** Dropping a file from the list drops it in the service too; the list is the service's answer. */
  const removeAttachment = useCallback(async (attachmentId: string) => {
    if (!sessionId) return;
    try {
      await api.removeAttachment(sessionId, attachmentId);
    } finally {
      await refreshAttachments(sessionId);
    }
  }, [sessionId, refreshAttachments]);

  /** Skills belong to a conversation (or the current folder before one is started). */
  const loadSkills = useCallback(async (id: string | null) => {
    const ticket = ++skillsTicket.current;
    try {
      const data = id ? await api.skills(id) : await api.skillsWithoutSession();
      // A session opened while the list was loading owns the panel now.
      if (ticket !== skillsTicket.current) return;
      // A skill the service could not read, or one whose name the prompt cannot carry, would be
      // written into the prompt and sent as plain text: it is not offered.
      setSkills(data.skills
        .filter((row) => !row.error && /^[A-Za-z0-9._-]+$/.test(row.name))
        .map((row) => ({ name: row.name, description: row.description, source: row.source })));
    } catch {
      // The panel stays open with the attachment row; it just has no skills to offer.
      if (ticket === skillsTicket.current) setSkills([]);
    }
  }, []);

  /** Configured sub-agents (user-defined, plugin, and built-in) for direct `/` invocation. */
  const loadSubagents = useCallback(async () => {
    const ticket = ++subagentsTicket.current;
    try {
      const data = await api.subagentChoices();
      if (ticket !== subagentsTicket.current) return;
      setSubagents(data.subagents.filter((row) => /^[A-Za-z0-9-]+$/.test(row.name)));
    } catch {
      if (ticket === subagentsTicket.current) setSubagents([]);
    }
  }, []);

  /**
   * The plus: a panel above the input that lists what this prompt can be given. Skills belong to a
   * conversation, so one is started first when there is none — the same thing sending does.
   */
  const toggleAddContext = useCallback(async () => {
    if (addOpen) {
      setAddOpen(false);
      return;
    }
    setPickerOpen(false);
    setAddOpen(true);
    // A conversation that could not be read has no skills to list: the panel opens with its
    // attachment row alone, and nothing more is asked of a conversation that is not there.
    if (sessionFailure !== null) return;
    let id = sessionId;
    if (!id) id = await create();
    if (!id) return;
    await loadSkills(id);
  }, [addOpen, sessionId, sessionFailure, create, loadSkills]);

  /**
   * The model menu: opening it closes the add-context panel, so one thing at a time sits above the
   * input, and reads the provider profiles the service has stored.
   */
  const openPicker = useCallback(async () => {
    if (pickerOpen) {
      setPickerOpen(false);
      return;
    }
    setAddOpen(false);
    setPickerOpen(true);
    try {
      const [data, catalogue] = await Promise.all([
        api.providers(),
        api.providerTemplates().catch(() => ({ templates: [] })),
      ]);
      // A profile made from a preset keeps the preset's mark; one made by hand has none.
      const marks = new Map(catalogue.templates.map((row) => [`${normalizeBase(row.apiBase)}\u0000${row.protocol}`, row.logoKey]));
      setProviderRows(data.providers.filter((row) => row.enabled !== false).map((row) => ({
        ...row,
        logoKey: marks.get(`${normalizeBase(row.apiBase)}\u0000${row.protocol}`),
      })));
    } catch {
      // The menu opens without a list; the page's error toast already says why.
    }
  }, [pickerOpen]);

  const savedProviderId = String(settings.provider ?? "");
  const savedModel = String(settings.model ?? "");
  /** The open conversation's own state; a session that is still loading shows none of it. */
  const liveSession = session?.id === sessionId ? session : null;
  const pickerEffort = liveSession ? String(liveSession.reasoning_effort ?? "") : String(settings.reasoning_effort ?? "");
  // The track offers the levels of the model the effort is for: the open conversation's, else the
  // one saved for new conversations. A model nothing was said about offers every level.
  const effortProfile = providerRows.find((row) => row.id === (liveSession?.provider_id || savedProviderId));
  const pickerEfforts = effortProfile?.models?.find((model) => model.id === (liveSession?.model || savedModel))?.efforts;
  const effortLevels = {
    minimal: t("reasoningEffortMinimal"),
    low: t("reasoningEffortLow"),
    medium: t("reasoningEffortMedium"),
    high: t("reasoningEffortHigh"),
    xhigh: t("reasoningEffortXhigh"),
    max: t("reasoningEffortMax"),
  };
  // What the button says after the model's name: the level the request really carries. A model said
  // to have no levels carries none, and a saved level it does not have is left out of the request,
  // so neither is shown as the current one; nothing chosen is the model's own default.
  const effortKnown = Object.prototype.hasOwnProperty.call(effortLevels, pickerEffort);
  const effortLabel = (pickerEfforts !== undefined && (pickerEfforts.length === 0 || (effortKnown && !pickerEfforts.includes(pickerEffort))))
    ? undefined
    : effortKnown ? effortLevels[pickerEffort as keyof typeof effortLevels] : t("reasoningEffortNone");
  /** The words of the model menu: the composer's button and the repair button both open it. */
  const pickerLabels = {
    menu: t("modelMenu"),
    provider: t("pickerProvider"),
    search: t("pickerSearch"),
    noMatches: t("pickerNoMatches"),
    noModels: t("pickerNoModels"),
    noProviders: t("pickerNoProviders"),
    effort: t("reasoningEffort"),
    effortDefault: t("reasoningEffortNone"),
    effortDefaultHint: t("pickerEffortDefaultHint"),
    effortOutside: t("effortOutsideHint"),
    current: t("pickerCurrent"),
    vision: t("pickerVision"),
    levels: effortLevels,
  };

  /**
   * A model chosen in the menu is what new conversations start with, and the open conversation
   * follows at once: the service switches its provider and its model together, so the composer
   * never shows one model while the conversation sends to another.
   */
  const pickModel = useCallback(async (providerId: string, model: string) => {
    setPickerOpen(false);
    // The choice is the profile's own default first, so what the service answers for the saved
    // settings already names the new model: the button, the menu's mark and the track then read
    // one value. The service does the read and the write in one step, so a save the settings page
    // makes in between is not rolled back.
    try {
      await api.setDefaultModel(providerId, model);
    } catch (failure) {
      showToast({
        title: t("pickerDefaultFailed", { error: failure instanceof Error ? failure.message : String(failure) }),
        status: "error",
      });
    }
    await Promise.all([change("provider", providerId), change("model", model)]);
    void loadOverview();
    if (!sessionId) return;
    try {
      const data = await api.config(sessionId, "model", { providerId, model });
      // Only the fields the pick decides are taken from the answer, so a turn event that arrives
      // in between is not overwritten by a state that was a moment older.
      setSession((current) => (current?.id === sessionId
        ? {
            ...current,
            model: data.state.model,
            provider_id: data.state.provider_id,
            context_window: data.state.context_window,
            context_share: data.state.context_share,
          }
        : current));
    } catch (failure) {
      // The service refused the pick, so the conversation still sends to what it had. The page
      // says why and reads the conversation back, rather than showing a model it does not use.
      showToast({
        title: t("pickerSwitchFailed", { error: failure instanceof Error ? failure.message : String(failure) }),
        status: "error",
      });
      void api.session(sessionId)
        .then((data) => setSession((current) => (current?.id === sessionId ? data.state : current)))
        .catch(() => undefined);
    }
  }, [change, loadOverview, sessionId, showToast, t]);

  /**
   * A conversation whose own provider was deleted cannot be opened at all. Picking a model again is
   * the way back: the service applies the pick to the conversation's record, and the conversation is
   * then read again. The saved default is left alone — this repairs one conversation.
   */
  const repairModel = useCallback(async (providerId: string, model: string) => {
    if (!sessionId) return;
    setRepairOpen(false);
    try {
      await api.config(sessionId, "model", { providerId, model });
      setReconnect((at) => at + 1);
    } catch (failure) {
      showToast({
        title: t("pickerSwitchFailed", { error: failure instanceof Error ? failure.message : String(failure) }),
        status: "error",
      });
    }
  }, [sessionId, showToast, t]);

  /**
   * The reasoning effort is a default for new conversations, and the open one takes it at once.
   * What the open conversation now has is read from its answer: the page shows that value, and
   * would otherwise keep showing the old one until the next event of the conversation.
   */
  const changeEffort = useCallback((level: string) => {
    void change("reasoning_effort", level || null);
    if (!sessionId) return;
    // The track already shows the choice, so the session's own state follows it at once; when the
    // service refuses, the state is read back, so nothing is left showing a level that was not saved.
    setSession((current) => (current?.id === sessionId ? { ...current, reasoning_effort: level } : current));
    void api.config(sessionId, "reasoning_effort", level)
      .then((data) => setSession((current) => (current?.id === sessionId ? { ...current, reasoning_effort: data.state.reasoning_effort } : current)))
      .catch(() => void api.session(sessionId)
        .then((data) => setSession((current) => (current?.id === sessionId ? data.state : current)))
        .catch(() => undefined));
  }, [change, sessionId]);

  /**
   * The `/` panel is open while the token before the caret is a slash and the start of one word:
   * the slash may follow any text as long as it stands at a word start (start of the draft or
   * after whitespace), so a URL or a path segment does not open it. What follows the slash
   * narrows both groups; the arrow keys and Enter work from the prompt, which keeps the focus.
   */
  const fullDraftCaret = useMemo(() => {
    // The caret is reported in the displayed text, which leaves out a leading chip's prefix. The
    // head is a chip only when it names a known skill, sub-agent or command (same test as below).
    let chipPrefixLength = 0;
    const skill = /^\$([A-Za-z0-9._-]+) /.exec(draft);
    if (skill && skills.some((entry) => entry.name === skill[1])) chipPrefixLength = skill[0].length;
    const subagent = /^@agent:([A-Za-z0-9-]+) /.exec(draft);
    if (!chipPrefixLength && subagent && subagents.some((entry) => entry.name === subagent[1])) chipPrefixLength = subagent[0].length;
    const command = /^\/([A-Za-z0-9._-]+) /.exec(draft);
    if (!chipPrefixLength && command && (command[1] === "worktree" || commands.some((entry) => entry.value === command[1]))) chipPrefixLength = command[0].length;
    return Math.max(0, Math.min(draft.length, draftCaret + chipPrefixLength));
  }, [draft, draftCaret, skills, subagents, commands]);
  const slashMatch = useMemo(() => {
    const before = draft.slice(0, fullDraftCaret);
    const found = /(?:^|\s)\/([\w.-]*)$/.exec(before);
    if (!found) return null;
    return { query: found[1] ?? "", start: found.index + found[0].indexOf("/"), end: fullDraftCaret };
  }, [draft, fullDraftCaret]);
  const slashQuery = slashMatch ? slashMatch.query : null;
  const slashOpen = slashMatch !== null;
  // `@` mentions never open alongside the `/` panel so only one autocomplete owns the keyboard.
  const mentionMatch = useMemo(
    () => (slashMatch ? null : findMentionMatch(draft, fullDraftCaret)),
    [draft, fullDraftCaret, slashMatch],
  );
  // Keyed by where the token starts, not by what has been typed since: Escape has to keep the panel
  // closed for the rest of this token, and one more character is still the same token.
  const mentionKey = mentionMatch ? String(mentionMatch.start) : null;
  const [mentionDismissed, setMentionDismissed] = useState<string | null>(null);
  useEffect(() => {
    if (mentionKey === null || (mentionDismissed !== null && mentionDismissed !== mentionKey)) {
      setMentionDismissed(null);
    }
  }, [mentionKey, mentionDismissed]);
  const mentionQuery = mentionMatch ? mentionMatch.query : null;
  const mentionOpen = mentionMatch !== null && mentionKey !== mentionDismissed;
  const mentionCwd = session?.cwd || nextCwd || lastCwd || overview?.cwd || appFolder || "";
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionError, setMentionError] = useState<string | null>(null);
  const [mentionNote, setMentionNote] = useState<string | null>(null);
  const [mentionActive, setMentionActive] = useState(0);
  useEffect(() => { setMentionFiles([]); setMentionNote(null); setMentionError(null); }, [mentionCwd]);
  useEffect(() => { setMentionActive(0); }, [mentionQuery, mentionOpen]);
  const mentionFolders = useMemo(
    () => deriveMentionFolders(mentionFiles, mentionQuery ?? "", 8),
    [mentionFiles, mentionQuery],
  );
  const mentionSubagents = useMemo(() => {
    const raw = (mentionQuery ?? "").trim();
    const needle = raw.startsWith("agent:") ? raw.slice("agent:".length) : raw;
    return subagents.filter((row) => slashMatches(needle, row.name, row.description));
  }, [subagents, mentionQuery]);
  const localizedCommands = useMemo(() => {
    const base = commands.map((row) => ({
      ...row,
      description: row.source === "builtin" && BUILTIN_COMMAND_DESC[row.value]
        ? t(BUILTIN_COMMAND_DESC[row.value])
        : (row.description ?? ""),
    }));
    if (!base.some((row) => row.value === "worktree")) {
      base.push({
        value: "worktree",
        label: t("composerWorktree"),
        description: t("composerWorktreeHint"),
        source: "builtin",
      });
    }
    return base;
  }, [commands, t]);
  const slashCommands = useMemo(
    () => localizedCommands.filter((row) => slashMatches(slashQuery ?? "", row.value, row.description ?? "")),
    [localizedCommands, slashQuery],
  );
  const slashSkills = useMemo(
    () => skills.filter((row) => slashMatches(slashQuery ?? "", row.name, row.description)),
    [skills, slashQuery],
  );
  const slashSubagents = useMemo(
    () => subagents.filter((row) => slashMatches(slashQuery ?? "", row.name, row.description)),
    [subagents, slashQuery],
  );
  const [slashActive, setSlashActive] = useState(0);
  useEffect(() => { setSlashActive(0); }, [slashQuery]);
  // `/team ` opens the template picker: its first row lets the Lead assemble a team, followed by
  // the person's own templates and the enabled built-in presets. Typing a task closes it.
  const [teamPickerActive, setTeamPickerActive] = useState(0);
  const [teamPickerDismissed, setTeamPickerDismissed] = useState(false);
  const teamPickerOpen = draft === "/team " && !teamPickerDismissed;
  const teamPickerUserTemplates = teamsPayload?.templates ?? [];
  const teamPickerBuiltinTemplates = (teamsPayload?.builtin_templates ?? []).filter((row) => row.enabled === true);
  const teamPickerTemplates: Array<SavedTeamView | null> = [
    null,
    ...teamPickerUserTemplates,
    ...teamPickerBuiltinTemplates,
  ];
  useEffect(() => { if (draft !== "/team ") setTeamPickerDismissed(false); }, [draft]);
  useEffect(() => { setTeamPickerActive(0); }, [teamPickerOpen, teamPickerUserTemplates.length, teamPickerBuiltinTemplates.length]);
  const pickTeamTemplate = (template: SavedTeamView | null) => {
    if (template?.command) setDraft(`/team ${template.command} `);
    else if (template) setDraft(`/team "${template.name}" `);
    else setDraft("/team ");
    setTeamPickerDismissed(true);
  };
  // A retry, conversation switch, or trust change reads the available skills afresh.
  useEffect(() => {
    skillsLoaded.current = false;
    setSkills([]);
  }, [sessionId, reconnect, session?.trusted]);
  // Custom sub-agents live in user settings; reload when they change.
  useEffect(() => {
    subagentsLoaded.current = false;
    void loadSubagents();
  }, [settings.subagents, reconnect, loadSubagents]);
  // A plugin that was installed, switched, updated or removed changes what `/` offers. The lists
  // were read once for this conversation; they are read again, so the change is offered here
  // without the conversation being reopened.
  useEffect(() => onExtensionsChanged(() => {
    skillsLoaded.current = false;
    subagentsLoaded.current = false;
    void loadSubagents();
    if (sessionId === null) {
      // No conversation: the panel asks for the folder's commands and skills again when it next opens.
      setCommands([]);
      setSkills([]);
      return;
    }
    void loadSkills(sessionId);
    void api.commands(sessionId)
      .then((data) => setCommands(commandItems(data.commands)))
      .catch(() => undefined);
  }), [sessionId, loadSkills, loadSubagents]);
  useEffect(() => {
    if (!slashOpen) return;
    // One panel at a time above the input.
    setAddOpen(false);
    setPickerOpen(false);
    if (!subagentsLoaded.current) {
      subagentsLoaded.current = true;
      void loadSubagents();
    }
    // A conversation that could not be read has no skills to list: nothing more is asked of it.
    if (sessionFailure !== null) return;
    if (!skillsLoaded.current) {
      skillsLoaded.current = true;
      void loadSkills(sessionId);
    }
    if (!sessionId && commands.length === 0) {
      void api.folderCommands()
        .then((data) => setCommands(commandItems(data.commands)))
        .catch(() => undefined);
    }
  }, [slashOpen, sessionId, sessionFailure, commands.length, loadSkills, loadSubagents]);
  useEffect(() => {
    if (!mentionOpen) {
      setMentionLoading(false);
      setMentionError(null);
      setMentionNote(null);
      return;
    }
    setAddOpen(false);
    setPickerOpen(false);
    if (!subagentsLoaded.current) {
      subagentsLoaded.current = true;
      void loadSubagents();
    }
    if (!mentionCwd) {
      setMentionFiles([]);
      setMentionLoading(false);
      setMentionError(null);
      setMentionNote(null);
      return;
    }
    let alive = true;
    // The rows have to belong to the query in the header: while the answer for a new query is still
    // on its way, the previous rows would be the ones Enter picks, so they are dropped, not shown.
    setMentionFiles([]);
    setMentionNote(null);
    setMentionLoading(true);
    setMentionError(null);
    const timer = window.setTimeout(() => {
      void api.mentionFiles(mentionCwd, mentionQuery ?? "", 50).then(
        (listing) => {
          if (!alive) return;
          setMentionFiles(listing.files);
          setMentionNote(listing.note);
          setMentionLoading(false);
        },
        (failure: unknown) => {
          if (!alive) return;
          setMentionFiles([]);
          setMentionNote(null);
          setMentionError(failure instanceof Error ? failure.message : String(failure));
          setMentionLoading(false);
        },
      );
    }, 100);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [mentionOpen, mentionCwd, mentionQuery, loadSubagents]);
  /**
   * The picked command or skill at the head of the draft, drawn as a chip in the prompt like the
   * reference composer does: `/name` and `$name` stay the text the service reads, the chip only
   * shows what they mean. A draft still being typed (no trailing space yet) gets no chip.
   */
  const leadingChip = useMemo((): { chip: ReactNode; prefix: string } | undefined => {
    const skill = /^\$([A-Za-z0-9._-]+) /.exec(draft);
    if (skill) {
      const row = skills.find((entry) => entry.name === skill[1]);
      if (!row) return undefined;
      return {
        prefix: skill[0],
        chip: (
          <span data-testid="draft-chip-skill" className="inline-flex h-6 items-center gap-1.5 rounded-md bg-muted px-2 text-xs font-medium text-foreground">
            <SlashKindIcon name={row.name} skill />
            {row.name}
          </span>
        ),
      };
    }
    const subagent = /^@agent:([A-Za-z0-9-]+) /.exec(draft);
    if (subagent) {
      const row = subagents.find((entry) => entry.name === subagent[1]);
      if (!row) return undefined;
      return {
        prefix: subagent[0],
        chip: (
          <span data-testid="draft-chip-subagent" className="inline-flex h-6 items-center gap-1.5 rounded-md bg-muted px-2 text-xs font-medium text-foreground">
            <SlashKindIcon name={row.name} subagent />
            {row.name}
          </span>
        ),
      };
    }
    const command = /^\/([A-Za-z0-9._-]+) /.exec(draft);
    if (command) {
      const row = localizedCommands.find((entry) => entry.value === command[1]);
      if (!row) return undefined;
      return {
        prefix: command[0],
        chip: (
          <span data-testid="draft-chip-command" className="inline-flex h-6 items-center gap-1.5 rounded-md bg-muted px-2 text-xs font-medium text-foreground">
            <SlashKindIcon name={row.value} />
            {row.label.charAt(0).toUpperCase() + row.label.slice(1)}
          </span>
        ),
      };
    }
    return undefined;
  }, [draft, localizedCommands, skills, subagents]);

  /** Replaces the draft and places the caret, counting in the full draft. */
  const placeDraft = (next: string, caret: number) => {
    setDraft(next);
    setDraftCaret(caret);
    selectionNonce.current += 1;
    setSelectionRequest({ start: caret, end: caret, nonce: selectionNonce.current });
  };

  /**
   * A picked slash token replaces the token being typed wherever it sits. A token picked after
   * other text moves to the head of the draft, because the service expands `/name`, `$skill`
   * and `@agent:name` only at the head; the text already written follows it as its arguments.
   */
  const insertSlashToken = (token: string) => {
    if (!slashMatch) return;
    const before = draft.slice(0, slashMatch.start);
    const after = draft.slice(slashMatch.end);
    const rest = `${before}${after}`.trim();
    const next = rest ? `${token}${rest}` : token;
    placeDraft(next, next.length);
  };

  const pickSlash = (index: number) => {
    const command = slashCommands[index];
    if (command) {
      insertSlashToken(`/${command.value} `);
      return;
    }
    const skill = slashSkills[index - slashCommands.length];
    if (skill) {
      insertSlashToken(`$${skill.name} `);
      return;
    }
    const subagent = slashSubagents[index - slashCommands.length - slashSkills.length];
    if (subagent) insertSlashToken(`@agent:${subagent.name} `);
  };

  const applyMentionToken = (token: string, moveToHead = false) => {
    if (!mentionMatch) return;
    const next = insertMentionToken(draft, mentionMatch, token, moveToHead);
    setMentionDismissed(null);
    placeDraft(next.text, next.caret);
  };

  const pickMention = (index: number) => {
    const file = mentionFiles[index];
    if (file) {
      applyMentionToken(`@${file}`);
      return;
    }
    const folder = mentionFolders[index - mentionFiles.length];
    if (folder) {
      applyMentionToken(`@${folder}`);
      return;
    }
    const subagent = mentionSubagents[index - mentionFiles.length - mentionFolders.length];
    if (subagent) applyMentionToken(`@agent:${subagent.name}`, true);
  };

  /**
   * A skill picked from the panel goes into the prompt as a leading `$name`, which the service
   * expands; whatever was already written follows it as the skill's arguments.
   */
  const pickSkill = useCallback((name: string) => {
    setDraft((current) => {
      const rest = current.trim();
      return rest ? `$${name} ${rest} ` : `$${name} `;
    });
    setAddOpen(false);
  }, []);

  const openSession = useCallback(async (id: string) => {
    setView("chat");
    location.hash = id;
    setSessionId(id);
  }, []);

  // Settings asks for a freshly created conversation (for example a worktree session) to open.
  useEffect(() => {
    const open = (event: Event) => {
      const id = (event as CustomEvent<{ id?: unknown }>).detail?.id;
      if (typeof id !== "string" || !id) return;
      setSettingsOpen(false);
      void openSession(id);
    };
    window.addEventListener("nexon:open-session", open);
    return () => window.removeEventListener("nexon:open-session", open);
  }, [openSession]);

  /**
   * Opens the assistant's conversation. The service is asked for it again here, so a press works
   * even when the answer the page started with never came; a refusal is said where it happened.
   */
  const openAssistant = useCallback(async () => {
    try {
      const made = await api.assistant();
      setAssistantId(made.id);
      await openSession(made.id);
    } catch (failure) {
      showToast({
        title: t("assistantTitle"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
    }
  }, [openSession, showToast, t]);

  /**
   * A new conversation that starts from this one: everything before the `n`-th message the person
   * sent, or the whole conversation when no message is named. The reason a fork is refused comes
   * back as text, so the row that asked for it can show it where the press was made.
   */
  const forkSession = useCallback(async (n?: number): Promise<string | null> => {
    if (!sessionId) return null;
    try {
      const made = await api.fork(sessionId, n);
      await loadOverview();
      await openSession(made.id);
      return null;
    } catch (failure) {
      return failure instanceof Error ? failure.message : String(failure);
    }
  }, [sessionId, loadOverview, openSession]);
  /** Why a fork asked for from the conversation's menu was refused; shown in the conversation. */
  const [forkNote, setForkNote] = useState<string | null>(null);
  useEffect(() => { setForkNote(null); }, [sessionId]);

  /** A conversation's own flags, from the sidebar as well as from the thread's menu. */
  const flagSession = useCallback(async (id: string, name: "pinned" | "archived", on: boolean) => {
    try {
      await api.flag(id, name, on);
      if (name === "archived" && on && id === sessionId) {
        location.hash = "";
        setSessionId(null);
      }
      await loadOverview();
    } catch (failure) {
      showToast({
        title: name === "archived" ? t("archive") : t(on ? "pin" : "unpin"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
    }
  }, [sessionId, loadOverview, showToast, t]);

  const deleteSession = useCallback(async (id: string) => {
    try {
      await api.remove(id);
      if (id === sessionId) {
        location.hash = "";
        setSessionId(null);
      }
      await loadOverview();
    } catch (failure) {
      showToast({
        title: t("delete"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
    }
  }, [sessionId, loadOverview, showToast, t]);

  /** A conversation inside a project, started from that project's row; `null` is the default folder. */
  const createIn = useCallback(async (cwd: string | null): Promise<boolean> => {
    // A project the person just opened is where they want to work: it joins the list, and the new
    // task starts there on the blank page.
    try {
      await api.addProject(cwd ?? "");
    } catch (failure) {
      // The service refuses a folder it cannot use; the reason is the way forward.
      showToast({
        title: t("projects"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
      return false;
    }
    newTask(cwd);
    await loadOverview();
    return true;
  }, [newTask, loadOverview, showToast, t]);

  /** A conversation renamed from the sidebar's tree; the tree puts the old name back if this fails. */
  const renameFromTree = useCallback(async (id: string, name: string) => {
    const data = await api.title(id, name);
    if (id === sessionId) setSession(data.state);
    await loadOverview();
  }, [sessionId, loadOverview]);

  const togglePin = useCallback(async () => {
    if (!sessionId || !session) return;
    try {
      const data = await api.flag(sessionId, "pinned", !session.pinned);
      setSession(data.state);
      await loadOverview();
    } catch (failure) {
      showToast({
        title: t(session.pinned ? "unpin" : "pin"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
    }
  }, [sessionId, session, loadOverview, showToast, t]);

  const commitRename = useCallback(async () => {
    if (!sessionId) return;
    setRenaming(false);
    const name = renameText.trim();
    if (!name || name === (session?.title ?? "")) return;
    try {
      const data = await api.title(sessionId, name);
      setSession(data.state);
      await loadOverview();
    } catch (failure) {
      setRenameText(session?.title ?? "");
      showToast({
        title: t("rename"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
    }
  }, [sessionId, renameText, session?.title, loadOverview, showToast, t]);

  const archive = useCallback(async () => {
    if (!sessionId) return;
    try {
      await api.flag(sessionId, "archived", true);
      location.hash = "";
      setSessionId(null);
      await loadOverview();
    } catch (failure) {
      showToast({
        title: t("archive"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
    }
  }, [sessionId, loadOverview, showToast, t]);

  const exportMarkdown = useCallback(() => {
    if (sessionId) location.href = `/api/sessions/${sessionId}/export?format=md`;
  }, [sessionId]);

  const addProject = useCallback(async () => {
    const shell = bridge();
    const picked = shell?.pickFolder ? await shell.pickFolder() : window.prompt(t("projects")) ?? null;
    if (!picked) return;
    // A folder the person just opened is where they want to work, so the new task starts there. A
    // folder the service refuses is not kept in the list either: nothing could ever start in it.
    await createIn(picked);
  }, [t, createIn]);

  const trust = useCallback(async () => {
    if (!sessionId) return;
    const data = await api.trust(sessionId);
    setSession(data.state);
    // The dialog closes by itself once the folder is trusted; a toast would only repeat it.
  }, [sessionId]);
  /**
   * Whether the trust dialog has been put off for this conversation. It is a decision the page
   * asks about in a dialog, not a banner: putting it off leaves a quiet chip in the header that
   * brings the dialog back.
   */
  const [trustLater, setTrustLater] = useState(false);
  useEffect(() => { setTrustLater(false); }, [sessionId]);

  /** One entry point for the native menu, the page's own menu bar and the keyboard shortcuts. */
  const runCommand = useCallback(async (name: string, value?: unknown) => {
    switch (name) {
      case "new":
        askNewTask();
        return;
      case "settings":
        if (value === "updates") {
          setSettingsTarget((cur) => ({ page: "updates", nonce: (cur?.nonce ?? 0) + 1 }));
        } else {
          setSettingsTarget(null);
        }
        setSettingsOpen(true);
        return;
      case "about":
        setAboutOpen(true);
        return;
      case "help":
        setHelpOpen(true);
        return;
      case "sidebar":
        setSideOpen((open) => !open);
        return;
      case "open-folder":
        await addProject();
        return;
      case "folder": {
        const picked = String(value ?? "");
        if (!picked) return;
        // The native menu's entry behaves like the page's own: a folder the person opened is where
        // they want to work, so the new task starts there, and a refused folder is not kept.
        await createIn(picked);
        return;
      }
      case "find":
        setSideOpen(true);
        requestAnimationFrame(() => document.getElementById("session-search")?.focus());
        return;
      case "session":
        if (typeof value === "string" && value) await openSession(value);
        return;
      case "workbench": {
        const key = String(value ?? "") as PanelId;
        if (!PANELS.some((row) => row.id === key)) return;
        // The person chose this panel; the browser is theirs to keep from here on.
        browserAutoOpened.current = false;
        if (openPanelsRef.current.includes("browser")) browserManual.current = true;
        if (key === "terminal") {
          // The terminal is a dock at the bottom of the session page, not a column panel; its
          // shortcut opens it, and the dock's own close button or the title bar's toggle hides it.
          // Without a conversation to put it under, a refused folder leaves the dock closed.
          if (!sessionId && !(await create())) return;
          setTerminalMounted(true);
          setTerminalOpen(true);
          return;
        }
        // Pressing the shortcut of the panel already showing closes the column.
        if (rightOpen && !launcher && activePanel === key) {
          closeColumn();
          return;
        }
        // The column works without a conversation: the panels that are about one say so.
        openPanel(key);
        return;
      }
      case "panel": {
        if (rightOpen) { closeColumn(); return; }
        // The column opens on its launcher, which lists what can go in it.
        setLauncher(true);
        setRightOpen(true);
        return;
      }
      case "browser-show": {
        // The browser tool needs the panel to exist; this is not the column's toggle, which would
        // close a column that was already showing the browser. A panel the person opened is theirs
        // and stays; one opened here (or already the tool's) closes when the turn ends.
        const hasTab = openPanelsRef.current.includes("browser");
        if (!hasTab) browserManual.current = false;
        if (!hasTab || !browserManual.current) browserAutoOpened.current = true;
        openPanel("browser");
        return;
      }
      case "terminal":
        // The dock's shells belong to a conversation's folder, so the empty page starts one; the
        // state read here is the one before that, so the dock is opened outright rather than toggled.
        if (!sessionId) {
          if (!(await create())) return;
          setTerminalMounted(true);
          setTerminalOpen(true);
          return;
        }
        setTerminalMounted(true);
        setTerminalOpen((open) => !open);
        return;
      case "schedules":
        setView("schedules");
        return;
      case "automations":
        setView("automations");
        return;
      case "confirm-close":
        setCloseConfirmOpen(true);
        return;
      case "update-ready": {
        const version = String(value ?? "");
        // One toast per version: the shell already dedupes, and the page keeps its own guard for a
        // replayed event.
        if (version && updateNotifiedRef.current === version) return;
        if (version) updateNotifiedRef.current = version;
        const detail = version ? t("updateReadyDetail", { version }) : t("updateReady");
        if (document.hidden && notifyRef.current !== "off") {
          bridge()?.notify?.(t("updateReady"), detail, "__updates__", {
            ok: true,
            dark: document.documentElement.classList.contains("dark"),
            lang: locale,
            kind: "task",
            sound: notifySoundRef.current !== false,
          });
        }
        showToast({
          title: t("updateReady"),
          description: detail,
          status: "info",
          duration: 0,
          action: { label: t("updateInstall"), onClick: () => void bridge()?.installUpdate?.() },
        });
        return;
      }
      default:
        return;
    }
  }, [create, newTask, addProject, createIn, openSession, sessionId, showToast, t, launcher, activePanel, rightOpen, closeColumn, openPanel, loadOverview]);

  // The shell's menu and the page's own menu bar both end here; the listener is registered once and
  // reads the newest handler, so a changing session never stacks duplicate listeners.
  const commandRef = useRef(runCommand);
  useEffect(() => { commandRef.current = runCommand; }, [runCommand]);
  useEffect(() => {
    bridge()?.onCommand?.((name, value) => { void commandRef.current(name, value); });
  }, []);

  // Global SSE notifications for scheduled tasks & automations finishing in the background.
  const showToastRef = useRef(showToast);
  useEffect(() => { showToastRef.current = showToast; }, [showToast]);
  useEffect(() => {
    return globalEvents((event) => {
      const { locale, t } = streamRef.current;
      const zh = locale.startsWith("zh");
      const kindLabel = event.kind === "automation" ? t("automations") : t("scheduledTasks");
      const statusText = event.ok
        ? (zh ? "已完成" : "Completed")
        : event.outcome === "stopped"
          ? (zh ? "已停止" : "Stopped")
          : event.outcome === "skipped"
            ? (zh ? "已跳过" : "Skipped")
            : (zh ? "执行失败" : "Failed");
      const title = `${event.title} · ${statusText}`;
      const body = event.summary || kindLabel;
      if (document.hidden) {
        if (notifyRef.current !== "off" && notifyTasksRef.current !== false) {
          bridge()?.notify?.(
            title,
            body,
            event.kind === "automation" ? "__automations__" : "__schedules__",
            {
              ok: event.ok,
              dark: document.documentElement.classList.contains("dark"),
              lang: locale,
              kind: "task",
              sound: notifySoundRef.current !== false,
            },
          );
        }
        return;
      }
      showToastRef.current({
        title,
        description: body,
        status: event.ok ? "success" : event.outcome === "skipped" ? "info" : "error",
        action: {
          label: kindLabel,
          onClick: () => setView(event.kind === "automation" ? "automations" : "schedules"),
        },
      });
    });
  }, []);

  const savedKeybindings = useMemo(() => {
    const raw = settings.keybindings;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {} as Record<string, string>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string" && v) out[k] = v;
    }
    return out;
  }, [settings.keybindings]);

  useEffect(() => {
    const matchesAccelerator = (event: KeyboardEvent, action: string, fallback: string): boolean => {
      const spec = savedKeybindings[action] || fallback;
      const parts = spec.split("+").map((p) => p.trim().toLowerCase());
      const keyPart = parts.pop();
      if (!keyPart) return false;
      const needMod = parts.some((p) => p === "cmdorctrl" || p === "commandorcontrol" || p === "ctrl" || p === "control" || p === "command" || p === "cmd");
      const needAlt = parts.some((p) => p === "alt" || p === "option");
      const needShift = parts.some((p) => p === "shift");
      if ((event.metaKey || event.ctrlKey) !== needMod) return false;
      if (event.altKey !== needAlt) return false;
      if (event.shiftKey !== needShift) return false;
      const actual = event.key === " " ? "space" : event.key.toLowerCase();
      return actual === keyPart;
    };
    const onKey = (event: KeyboardEvent) => {
      if (matchesAccelerator(event, "new", "CmdOrCtrl+N")) {
        event.preventDefault();
        askNewTask();
        return;
      }
      if (matchesAccelerator(event, "settings", "CmdOrCtrl+,")) {
        event.preventDefault();
        setSettingsOpen((open) => !open);
        return;
      }
      if (matchesAccelerator(event, "folder", "CmdOrCtrl+O")) {
        event.preventDefault();
        void addProject();
        return;
      }
      if (matchesAccelerator(event, "panel", "CmdOrCtrl+Shift+B")) {
        event.preventDefault();
        void runCommand("panel");
        return;
      }
      if (matchesAccelerator(event, "sidebar", "CmdOrCtrl+B")) {
        event.preventDefault();
        void runCommand("sidebar");
        return;
      }
      // Escape leaves the settings page, unless something is open on top of it (a select or a menu
      // closes itself first: the layer registry says whose key this is).
      if (event.key === "Escape" && settingsOpen && !event.defaultPrevented && !escapeClaimed(event)) {
        event.preventDefault();
        closeSettings();
        return;
      }
      // Alt+1..9 open the workbench panels, in the order the switcher shows them, and Alt+0 the
      // tenth.
      const position = event.altKey ? panelIndexForKey(event.key.toLowerCase()) : null;
      if (position !== null) {
        const next = PANELS[position]?.id;
        if (next) {
          event.preventDefault();
          void runCommand("workbench", next);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [askNewTask, addProject, runCommand, settingsOpen, closeSettings, savedKeybindings]);

  // Everything the command palette lists: every project's conversations, and the ones that belong
  // to no project — the default working directory. The assistant is an action of its own, as it is
  // in the sidebar, rather than one conversation among the others.
  const allSessions = useMemo<SessionRow[]>(() => [
    ...(overview?.no_project.sessions ?? []),
    ...(overview?.projects ?? []).flatMap((project) => project.sessions),
  ].filter((row) => row.kind !== "assistant"), [overview]);

  const panels = usePanels();
  /** The open panels as launcher rows, in the order they were opened, and the strip that shows them. */
  const openPanelRows = panels.filter((row) => openPanels.includes(row.id));
  const tabs = openPanelRows.length > 0 ? (
    <PanelTabs
      panels={openPanelRows}
      active={activePanel}
      launcher={launcher}
      onSelect={(id) => {
        // The person picked this tab: the column is theirs from here on, the browser included.
        browserAutoOpened.current = false;
        if (openPanelsRef.current.includes("browser")) browserManual.current = true;
        setActivePanel(id);
        setLauncher(false);
        setRightOpen(true);
      }}
      onCloseTab={closeTab}
      onShowLauncher={() => setLauncher(true)}
    />
  ) : undefined;
  /** The folder the column's panels read: the open conversation's, or the app's when none is open. */
  const columnCwd =
    session?.id === sessionId
      ? session.cwd
      : nextCwd === null
        ? ""
        : nextCwd || lastCwd || overview?.cwd || appFolder || "";

  const paletteItems = useMemo<CommandItem[]>(() => {
    const actions: CommandItem[] = [
      { id: "new", label: t("newTask"), group: t("menuFile"), hint: "Ctrl+N", icon: Plus, onSelect: () => void runCommand("new") },
      { id: "assistant", label: t("assistantTitle"), group: t("menuFile"), icon: Origami, onSelect: () => void openAssistant() },
      { id: "settings", label: t("settingsTitle"), group: t("menuFile"), hint: "Ctrl+,", icon: SettingsIcon, onSelect: () => setSettingsOpen(true) },
      { id: "folder", label: t("openFolder"), group: t("menuFile"), hint: "Ctrl+O", icon: FolderGit2, onSelect: () => void runCommand("open-folder") },
      { id: "sidebar", label: t("toggleSidebar"), group: t("menuView"), hint: "Ctrl+B", icon: PanelLeftClose, onSelect: () => setSideOpen((open) => !open) },
      ...panels.map((row) => ({
        id: `panel-${row.id}`, label: row.label, group: t("menuView"), icon: row.icon,
        onSelect: () => void runCommand("workbench", row.id),
      })),
    ];
    const sessions: CommandItem[] = allSessions.slice(0, 30).map((row) => ({
      id: `session-${row.id}`, label: row.title || t("newConversation"), group: t("conversations"),
      keywords: [row.project], badge: row.busy ? "…" : undefined,
      onSelect: () => void openSession(row.id),
    }));
    const projects: CommandItem[] = (overview?.projects ?? []).map((project) => ({
      id: `project-${project.path ?? ""}`, label: project.name, group: t("projects"),
      keywords: [project.path ?? ""], icon: FolderGit2,
      onSelect: () => { if (project.path) newTask(project.path); },
    }));
    return [...actions, ...sessions, ...projects];
  }, [t, overview, panels, runCommand, openSession, openAssistant, allSessions, newTask]);

  // What the thread shows while a turn runs.
  const busy = Boolean(session?.busy);
  // A finished turn ends whatever the Compact button started.
  useEffect(() => { if (!busy) setCompacting(false); }, [busy]);
  // The conversation as it is drawn: one turn after each message of the person's. A turn whose rows
  // did not change is the same object as before, so the turn that is still being written does not
  // redraw the whole conversation above it on every frame.
  const previousTurns = useRef<ThreadTurn<Item>[]>([]);
  const turns = useMemo(() => {
    const next = threadTurns(items, previousTurns.current);
    previousTurns.current = next;
    return next;
  }, [items]);
  const THREAD_WINDOW_THRESHOLD = 30;
  const INITIAL_VISIBLE_TURNS = 24;
  const EARLIER_TURNS_STEP = 20;
  const threadViewportRef = useRef<HTMLElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const prependAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);
  const [shownTurnsCount, setShownTurnsCount] = useState(INITIAL_VISIBLE_TURNS);
  useEffect(() => {
    setShownTurnsCount(INITIAL_VISIBLE_TURNS);
    prependAnchorRef.current = null;
  }, [sessionId]);
  const hiddenTurns = turns.length > THREAD_WINDOW_THRESHOLD
    ? Math.max(0, turns.length - shownTurnsCount)
    : 0;
  const visibleTurns = useMemo(
    () => (hiddenTurns > 0 ? turns.slice(hiddenTurns) : turns),
    [hiddenTurns, turns],
  );
  const loadEarlierTurns = useCallback((count: number) => {
    const viewport = threadViewportRef.current;
    if (viewport) {
      prependAnchorRef.current = {
        prevScrollHeight: viewport.scrollHeight,
        prevScrollTop: viewport.scrollTop,
      };
    }
    setShownTurnsCount((current) => current + count);
  }, []);
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const viewport = threadViewportRef.current;
    if (!anchor || !viewport) return;
    prependAnchorRef.current = null;
    const delta = viewport.scrollHeight - anchor.prevScrollHeight;
    if (delta > 0) {
      viewport.scrollTop = anchor.prevScrollTop + delta;
    }
  }, [visibleTurns.length]);
  useEffect(() => {
    const sentinel = topSentinelRef.current;
    const viewport = threadViewportRef.current;
    if (!sentinel || !viewport || !placed || hiddenTurns <= 0) return;
    if (typeof IntersectionObserver === "undefined") return;
    let armed = false;
    // Wait one frame after placement so bottom scroll settles before watching top intersection.
    const armFrame = requestAnimationFrame(() => { armed = true; });
    const observer = new IntersectionObserver(
      (entries) => {
        if (!armed) return;
        const entry = entries[0];
        if (!entry?.isIntersecting) return;
        // Never prepend while still anchored at the bottom before user scrolls upward.
        if (viewport.scrollHeight > viewport.clientHeight + 40 && viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 20) {
          return;
        }
        loadEarlierTurns(EARLIER_TURNS_STEP);
      },
      { root: viewport, rootMargin: "320px 0px 0px 0px", threshold: 0 },
    );
    observer.observe(sentinel);
    return () => {
      cancelAnimationFrame(armFrame);
      observer.disconnect();
    };
  }, [placed, hiddenTurns, loadEarlierTurns]);
  /** The number of the last message the person sent: what a fork from the end of a turn leaves out. */
  const lastUserMessage = useMemo(
    () => turns.reduce((last, turn) => (turn.user?.kind === "user" && typeof turn.user.n === "number" && turn.user.n > last ? turn.user.n : last), 0),
    [turns],
  );
  // The rows of a turn keep their own identity, so a row that did not change is not drawn again
  // when the turn's reply grows: this has to be one function for every row to see.
  const approve = useCallback(async (id: string, allow: boolean) => {
    if (!sessionId) return;
    await api.approve(sessionId, id, allow);
  }, [sessionId]);
  const answerAsk = useCallback(async (askId: string, answers: AskCardAnswer[], cancelled = false) => {
    if (!sessionId) return;
    await api.ask(sessionId, askId, answers, cancelled);
  }, [sessionId]);
  const sendWidgetPrompt = useCallback((text: string) => {
    setDraft(text);
  }, []);

  /**
   * Fills the open confirmation with what the service says a retraction would write back and
   * delete. The confirmation is on screen from the moment the action is pressed; this is what puts
   * the list in it, so a folder that takes a while to look at does not hold the dialog back.
   */
  const fillRetract = useCallback(async (id: string, n: number, changed = false) => {
    try {
      const preview = await api.retractPreview(id, n);
      setRetractAsk((current) => (current && current.id === id && current.n === n
        ? { id, n, phase: "ready", changes: preview.changes ?? [], files: preview.files, changed }
        : current));
    } catch (failure) {
      setRetractAsk((current) => (current && current.id === id && current.n === n ? null : current));
      setItems((current) => {
        const reason = retractReason(failure, t);
        const last = current[current.length - 1];
        // The same refusal, asked again, is the same line: it is not stacked.
        if (last?.kind === "note" && last.note === "retract-failed" && last.text === reason) return current;
        return [...current, { id: nextId("n"), kind: "note", note: "retract-failed", text: reason }];
      });
    }
  }, [t]);

  /**
   * Takes back one of the person's own messages: the conversation goes back to before it, and so do
   * the files it led to. The thread is cut here the moment it is confirmed, so the page answers at
   * once; what the service says happened is drawn from its answer, and a refusal puts the thread
   * back exactly as it was. A refusal is about this conversation, so it is shown in it.
   *
   * `id` is the conversation the confirmation was opened for, not whichever one is open now.
   */
  const retract = useCallback(async (
    id: string,
    n: number,
    expect?: { restored: string[]; removed: string[] },
    keepFiles = false,
  ): Promise<"done" | "changed" | "failed"> => {
    // What is on screen, and how the events were being counted: a refusal puts both back.
    const before = itemsRef.current;
    const track = trackRef.current;
    // The words that are about to leave the conversation go back into the composer, so taking a
    // message back is a way to rewrite it rather than a way to retype it.
    const retracted = before.find((item) => item.kind === "user" && item.n === n);
    const retractedText = retracted?.kind === "user" ? retracted.text : "";
    const cut = cutAt(before, n);
    selfRetract.current = n;
    setItems(cut);
    // The record was rewritten, so its numbers start again from here: the next event is taken as
    // the first of the new record rather than compared with numbers that no longer exist.
    trackRef.current = { sequence: null, turn: cut.filter((item) => item.kind === "user").length, tool: null, calls: 0 };
    try {
      const answer = await api.retract(id, n, expect, keepFiles);
      // The lines that say what happened belong to the record the service rewrote; they are drawn
      // from its answer instead of reading the whole conversation back for two lines.
      const rows: Item[] = [{ id: nextId("n"), kind: "note", text: "", note: "retracted" }];
      // The conversation went back, but the files did not: say so where the messages are. A turn
      // that never reached for the folder has no files to put back, so there is nothing to say.
      if (answer.files !== "restored" && answer.wrote !== false) {
        rows.push({ id: nextId("n"), kind: "note", text: "", note: "retract-no-files" });
      }
      // The folder was kept on purpose: what the message changed is still there.
      if (answer.keptFiles === true) {
        rows.push({ id: nextId("n"), kind: "note", text: "", note: "retract-kept-files" });
      }
      setItems((current) => [...current, ...rows]);
      // The message is back in the composer: what the person wrote is theirs to edit and send
      // again. A draft already there keeps its place, with the restored words after it.
      if (retractedText.trim()) {
        setDraft((current) => (current.trim() ? `${current.replace(/\s+$/, "")}\n${retractedText}` : retractedText));
      }
      // Everything after the message is gone, and the line that says so is what the person was
      // looking at: the thread is put at its end again. The meter follows the context that is left.
      setPlacement((count) => count + 1);
      setFolderRefresh((value) => value + 1);
      void api.context(id).then(setBreakdown, () => undefined);
      // The plan and the session's own state follow the record the service rewrote. The rows are
      // already what it holds, so only the state is read back — not the whole conversation again.
      void api.session(id).then((data) => {
        if (id !== sessionIdRef.current) return;
        setSession(data.state);
        setTodos(readTodos(data.state));
      }, () => undefined);
      return "done";
    } catch (failure) {
      setItems(before);
      trackRef.current = track;
      selfRetract.current = null;
      // The folder changed after the list was shown: the list is made again, and nothing is done
      // until the new one has been seen.
      if ((failure as { code?: string } | null)?.code === "retract-changed") {
        setRetractAsk({ id, n, phase: "loading", changes: [], files: "none", changed: true });
        void fillRetract(id, n, true);
        return "changed";
      }
      setItems((current) => {
        const reason = retractReason(failure, t);
        const last = current[current.length - 1];
        if (last?.kind === "note" && last.note === "retract-failed" && last.text === reason) return current;
        return [...current, { id: nextId("n"), kind: "note", note: "retract-failed", text: reason }];
      });
      return "failed";
    }
  }, [fillRetract, t]);

  /**
   * Taking a message back changes the folder, so it is asked about first: what the service says a
   * retraction would write back and delete is shown, and nothing happens until it is confirmed.
   */
  const askRetract = useCallback((n: number) => {
    const id = sessionIdRef.current;
    if (!id) return;
    setRetractAsk({ id, n, phase: "loading", changes: [], files: "none" });
    void fillRetract(id, n);
  }, [fillRetract]);

  // The meter's own numbers: the transcript's per-item token counts when the session has any, and the
  // session's totals when it does not (a brand new session, or a request that failed).
  const contextLimit = breakdown?.window || session?.context_window || 0;
  const usedTokens = session?.context_tokens && session.context_tokens > 0
    ? session.context_tokens
    : Math.round((session?.context_share ?? 0) * contextLimit);
  const contextSegments = useMemo<ContextSegment[]>(() => {
    const rows = breakdown?.items ?? [];
    if (rows.length === 0) return [{ key: "used", label: t("contextUsed"), tokens: usedTokens }];
    const totals = new Map<string, number>();
    for (const row of rows) totals.set(row.kind, (totals.get(row.kind) ?? 0) + Math.max(0, row.tokens));
    // Each row is an estimate of what its kind weighs; the number shown is the size of the whole
    // request, calibrated by what the last call really weighed. They are scaled to it, so the
    // breakdown adds up to the figure in the header instead of telling a different story.
    const sum = [...totals.values()].reduce((all, tokens) => all + tokens, 0);
    const scale = sum > 0 ? usedTokens / sum : 1;
    const scaled = [...totals.entries()].map(([kind, tokens]) => ({
      key: kind,
      label: contextKindLabel(kind, t),
      tokens: Math.round(tokens * scale),
    }));
    // Rounding each row on its own can leave the rows a token or two short of the whole; the
    // largest row takes the difference, so the rows sum to exactly what the header shows.
    const largest = scaled.reduce((at, row, index) => (row.tokens > scaled[at].tokens ? index : at), 0);
    const shown = scaled.reduce((all, row) => all + row.tokens, 0);
    if (scaled.length > 0) scaled[largest] = { ...scaled[largest], tokens: Math.max(0, scaled[largest].tokens + usedTokens - shown) };
    return scaled;
  }, [breakdown, usedTokens, t]);

  const todoItems = todos ?? [];
  /** What the goal bar's last action could not do; cleared by the next one. */
  const [goalNote, setGoalNote] = useState<string | null>(null);
  const sessionGoal = session?.goal ?? null;
  const goalUsage = sessionGoal ? [
    ...(sessionGoal.limits.requests !== undefined
      ? [`${sessionGoal.usage.requests}/${sessionGoal.limits.requests} ${t("goalUnitRequests")}`] : []),
    ...(sessionGoal.limits.tokens !== undefined
      ? [`${sessionGoal.usage.tokens}/${sessionGoal.limits.tokens} ${t("goalUnitTokens")}`] : []),
    ...(sessionGoal.limits.seconds !== undefined
      ? [`${durationText(sessionGoal.usage.seconds, t)} / ${durationText(sessionGoal.limits.seconds, t)}`] : []),
  ] : [];
  /** The messages waiting for the running turn to end; the service's own list, not a guess. */
  const queued = session?.queued_messages ?? [];
  /** What the last action on the queue could not do; it goes when the queue itself changes. */
  const [queuedNote, setQueuedNote] = useState<string | null>(null);
  const applyResetState = useCallback((state: SessionState | null) => {
    // Reset local thread state directly because calling `openSession` with the same
    // `sessionId` is a React no-op and left stale messages visible until restart.
    clearAgentCodeCache();
    setSession(state);
    setItems([]);
    setTodos(null);
    setSuggestions([]);
    setPendingItems([]);
    setAttachmentItems([]);
    setGoalNote(null);
    setQueuedNote(null);
    setSessionFailure(null);
    setForkNote(null);
    setBreakdown(null);
    setFolderRefresh((value) => value + 1);
    trackRef.current = newTrack();
  }, []);
  applyResetStateRef.current = applyResetState;
  const queuedKey = queued.map((entry) => entry.id).join("\u0000");
  /**
   * The queue order the note on screen explains. A refused order is followed by a re-read of the
   * queue, and that re-read is the very change the note is about: it must not clear the note that
   * was written for it.
   */
  const noteKey = useRef<string | null>(null);
  useEffect(() => {
    if (noteKey.current === queuedKey) return;
    noteKey.current = null;
    setQueuedNote(null);
  }, [queuedKey]);
  /** Show a note about the queue in the order `key`; it stays until the queue is in another order. */
  const showQueuedNote = (note: string, key: string) => {
    noteKey.current = key;
    setQueuedNote(note);
  };
  /** Why a queue action was refused, in the page's words; the service's own text is the fallback. */
  const queueRefusal = (failure: unknown): string => {
    const code = (failure as { code?: string } | null)?.code;
    if (code === "queue-attachments") return t("queuedNowAttachments");
    if (code === "queue-idle") return t("queuedNowIdle");
    if (code === "queue-mismatch") return t("queuedReorderRefused");
    return t("queuedActionFailed", { error: failure instanceof Error ? failure.message : String(failure) });
  };
  /**
   * The keys under the composer. While a turn runs, Enter and Ctrl+Enter are the two ways to send.
   * With nothing running both keys send at once, so only one of them is named.
   */
  const composerShortcuts = session?.busy
    ? [
        { keys: "Enter", label: runningMode === "queue" ? "hintQueue" : "hintSteer" },
        { keys: "Shift+Enter", label: "hintNewLine" },
        { keys: "Ctrl+Enter", label: runningMode === "queue" ? "hintSteer" : "hintQueue" },
      ]
    : SHORTCUTS.filter((shortcut) => shortcut.keys !== "Ctrl+Enter");

  const invocationCatalog = useMemo(() => ({
    commands: new Set(["init", "compact", "goal", "computer", "browser", "team", ...commands.map((row) => row.value)]),
    skills: new Set(skills.map((row) => row.name)),
    subagents: new Set(subagents.map((row) => row.name)),
  }), [commands, skills, subagents]);

  return (
    // Text can be selected where there is something to copy from — the conversation and the
    // terminal — and nowhere else: a sidebar, a settings page or a title bar is not a document,
    // and a selection there is always an accident.
    <InvocationCatalogContext.Provider value={invocationCatalog}>
    <ImagePreviewContext.Provider value={openPicture}>
    <ConversationCwdContext.Provider value={session?.cwd ?? ""}>
    <OpenReviewContext.Provider value={openReview}>
    <OpenFileContext.Provider value={(filePath) => {
      const cwd = session?.cwd ?? "";
      if (!cwd) return;
      void openFileWithOpener(cwd, filePath).catch((failure: unknown) => {
        showToast({
          title: t("openFileLocally"),
          description: failure instanceof Error ? failure.message : String(failure),
          status: "error",
        });
      });
    }}>
    <AskAnswerContext.Provider value={answerAsk}>
    <WidgetSendContext.Provider value={sendWidgetPrompt}>
    <SubagentsContext.Provider value={subagentsApi}>
    <div className="flex h-dvh select-none flex-col overflow-hidden bg-background text-foreground">
      <TitleBar onCommand={(name, value) => void runCommand(name, value)}
        sidebarOpen={sideOpen} panelOpen={rightOpen} terminalOpen={terminalOpen} keybindings={savedKeybindings} />
      <CommandPalette items={paletteItems} shortcut="k" labels={{
        placeholder: t("searchSessions"), empty: t("searchNoResults"),
      }} />
      {/* Settings is a page in its own right: it takes the workspace's place under the title bar. The
          workspace stays mounted behind `inert` while it shows, so a terminal's shells keep running
          and nothing it covers can be reached by pointer or by Tab. Only the workspace is inert: the
          settings page lies over it in the same frame, and would otherwise be inert along with it.
          Both frames refuse to grow past the window: a flex item is otherwise as wide as its
          content, and a side panel opening would push the page's right edge off screen. */}
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden" inert={settingsOpen ? true : undefined}>
      <AnimatedSidebarProvider
        open={sideOpen}
        onOpenChange={setSideOpen}
        openMobile={sideOpen}
        onOpenMobileChange={setSideOpen}
        keyboardShortcut={false}
        // The width the sidebar was last dragged to, handed to beUI's sidebar the way it takes one.
        style={{ "--sidebar-width": `${sidebarWidth}px` }}
        className="min-h-0 flex-1 overflow-hidden"
      >
        <Sidebar
          overview={overview}
          sessionId={sessionId}
          schedulesOpen={view === "schedules"}
          automationsOpen={view === "automations"}
          assistantOpen={assistantOpen}
          onAssistant={() => void openAssistant()}
          search={search}
          onSearch={setSearch}
          hits={hits}
          width={sidebarWidth}
          onWidth={setSidebarWidth}
          onNew={newTask}
          newTaskOpen={newTaskOpen}
          onNewTaskOpen={setNewTaskOpen}
          currentCwd={
            session?.id === sessionId
              ? session.cwd
              : nextCwd === null
                ? ""
                : nextCwd || lastCwd || appFolder || ""
          }
          onSchedules={() => setView("schedules")}
          onAutomations={() => setView("automations")}
          onAddProject={() => void addProject()}
          onOpen={(id) => void openSession(id)}
          onCreateIn={(cwd) => newTask(cwd)}
          onFlag={(id, name, on) => void flagSession(id, name, on)}
          onDelete={(id) => void deleteSession(id)}
          onExport={(id) => { location.href = `/api/sessions/${id}/export?format=md`; }}
          onRemoveProject={(projectPath) => {
            const name = projectPath.split(/[\\/]/).filter(Boolean).pop() || projectPath;
            setConfirmAction({ kind: "remove-project", path: projectPath, name });
          }}
          onRename={renameFromTree}
          onSettings={() => setSettingsOpen(true)}
        />

        <main className="relative isolate flex min-w-0 flex-1 flex-col">
          {view === "schedules" && (
            <div className="absolute inset-0 z-40 overflow-y-auto bg-background">
              <Suspense fallback={null}>
                <SchedulesView projects={overview?.projects ?? []} onClose={() => setView("chat")} />
              </Suspense>
            </div>
          )}
          {view === "automations" && (
            <div className="absolute inset-0 z-40 overflow-y-auto bg-background">
              <Suspense fallback={null}>
                <AutomationsView projects={overview?.projects ?? []} onClose={() => setView("chat")} />
              </Suspense>
            </div>
          )}
          <header data-testid="thread-header" className="flex items-center gap-3 border-b border-border px-5 py-2">
            <div className="min-w-0 flex-1">
              {renaming ? (
                <Input
                  value={renameText}
                  onChange={setRenameText}
                  autoFocus
                  aria-label={t("rename")}
                  // The title it replaces is one line of body text; the field takes that line's size.
                  classNames={{ field: "h-7", input: "text-body" }}
                  onBlur={() => void commitRename()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void commitRename();
                    if (event.key === "Escape") setRenaming(false);
                  }}
                />
              ) : (
                <div className="flex min-w-0 items-center gap-2">
                  <h1 className="truncate font-serif text-body">
                    {assistantOpen ? t("assistantTitle") : session?.title || t("newConversation")}
                  </h1>
                  {session?.team?.role === "worker" ? (
                    <span
                      data-testid="worker-badge"
                      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-caption text-muted-foreground"
                    >
                      <UsersRound className="size-3" aria-hidden="true" />
                      {t("workerBadge")} · {roleLabel(session.team.role_name ?? "", settingsT)}{session.team.label ? ` · ${session.team.label}` : ""}
                    </span>
                  ) : null}
                  {!sessionId && !assistantOpen ? (
                    <Tooltip content={nextCwd === null ? t("workWithoutProject") : columnCwd || t("workWithoutProject")} side="bottom">
                      <span
                        data-testid="new-task-scope-badge"
                        className="inline-flex shrink-0 items-center rounded-md border border-border bg-muted/60 px-2 py-0.5 text-caption text-ink-soft"
                      >
                        {nextCwd === null
                          ? t("workWithoutProject")
                          : columnCwd
                            ? columnCwd.split(/[\\/]/).filter(Boolean).pop() || columnCwd
                            : t("workWithoutProject")}
                      </span>
                    </Tooltip>
                  ) : null}
                </div>
              )}
            </div>
            {/* The way back to the trust dialog once it has been put off: a quiet chip, not a banner.
                A folder that overlaps Nexon's own home can never be trusted, so its chip only says
                that something is wrong and opens the explanation. */}
            {session && session.trusted === false && trustLater ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setTrustLater(false)}
                data-testid="trust-chip"
                className="h-7 gap-1.5 px-2 text-caption text-pen-orange"
              >
                <ShieldAlert className="size-icon-xs" aria-hidden="true" />
                {session.overlap ? t("trustOverlapTitle") : t("trustAction")}
              </Button>
            ) : null}
            {session?.worktree ? (
              <Tooltip content={session.worktree_branch || t("composerWorktree")} side="bottom">
                <span
                  data-testid="session-worktree-badge"
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-border/70 bg-muted/60 px-2 text-caption text-secondary-foreground"
                >
                  <GitBranch className="size-icon-xs" aria-hidden="true" />
                  <span className="max-w-36 truncate">{session.worktree_branch || t("composerWorktree")}</span>
                </span>
              </Tooltip>
            ) : null}
            {session?.team?.role === "worker" && session.team.lead_session_id ? (
              <Button
                size="sm"
                variant="ghost"
                data-testid="worker-back-lead"
                className="h-7 shrink-0 gap-1.5 px-2 text-caption text-muted-foreground"
                onClick={() => void openSession(session.team!.lead_session_id!)}
              >
                {t("backToLead")}
              </Button>
            ) : null}
            {session && (
              <div className="flex items-center gap-1">
                {/* The session's own actions stay out of the way until asked for. */}
                <DropdownMenu>
                  <DropdownMenuTrigger>
                    <TooltipButton label={t("moreActions")} variant="ghost" size="icon" data-testid="session-actions">
                      <MoreHorizontal className="size-icon-s" />
                    </TooltipButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-52">
                    {/* The assistant's conversation is kept as it is: it is not renamed, pinned,
                        put away, branched from or deleted. What it did can still be exported. */}
                    {assistantOpen ? null : (
                      <>
                        <DropdownMenuItem className="gap-2" onSelect={() => {
                          setRenameText(session.title ?? "");
                          setRenaming(true);
                        }}>
                          <PenLine className="size-icon-s" />
                          {t("rename")}
                        </DropdownMenuItem>
                        <DropdownMenuItem className="gap-2" onSelect={() => void togglePin()}>
                          <Pin className="size-icon-s" />
                          {session.pinned ? t("unpin") : t("pin")}
                        </DropdownMenuItem>
                        <DropdownMenuItem className="gap-2" onSelect={() => void archive()}>
                          <Archive className="size-icon-s" />
                          {t("archive")}
                        </DropdownMenuItem>
                      </>
                    )}
                    <DropdownMenuItem className="gap-2" onSelect={exportMarkdown}>
                      <Download className="size-icon-s" />
                      {t("exportMarkdown")}
                    </DropdownMenuItem>
                    {/* Kept open on purpose: the label says whether the id is on the clipboard.
                        With no conversation open there is no id: copying "" and saying "copied"
                        would be a lie. */}
                    <DropdownMenuItem className="gap-2" data-testid="session-copy-id" closeOnSelect={false} disabled={!sessionId} onSelect={() => void copySessionId()}>
                      {idCopied ? <Check className="size-icon-s" /> : <Copy className="size-icon-s" />}
                      {idCopied ? t("copiedMessage") : t("copySessionId")}
                    </DropdownMenuItem>
                    {assistantOpen ? (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          className="gap-2"
                          data-testid="assistant-clear"
                          disabled={busy || !sessionId}
                          onSelect={() => {
                            if (!sessionId || busy) return;
                            setConfirmAction({ kind: "clear-assistant", id: sessionId });
                          }}
                        >
                          <RotateCcw className="size-icon-s" />
                          {t("clearConversation")}
                        </DropdownMenuItem>
                      </>
                    ) : (
                      <>
                        <DropdownMenuItem className="gap-2" data-testid="session-fork" onSelect={() => {
                          void forkSession().then((reason) => setForkNote(reason ? t("forkFailed", { error: reason }) : null));
                        }}>
                          <GitBranch className="size-icon-s" />
                          {t("forkConversation")}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          className="gap-2"
                          tone="destructive"
                          data-testid="session-delete"
                          disabled={!sessionId}
                          onSelect={() => {
                            if (!sessionId) return;
                            setConfirmAction({ kind: "delete-session", id: sessionId });
                          }}
                        >
                          <Trash2 className="size-icon-s" />
                          {t("delete")}
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
          </header>

          {/* Why a fork asked for from the conversation's own menu was refused: it is about this
              conversation, so it is said here and not in a toast. */}
          {forkNote ? (
            <div className="flex items-center gap-2 border-b border-border px-5 py-2" data-testid="fork-failed">
              <span className="min-w-0 flex-1 text-caption text-pen-pink">{forkNote}</span>
              <Button size="sm" variant="ghost" className="text-caption" onClick={() => setForkNote(null)}>{t("close")}</Button>
            </div>
          ) : null}

          <MessageScroller
            data-testid="thread"
            className="min-h-0 flex-1"
            viewportRef={threadViewportRef}
            viewportClassName="scrollbar-visible px-5"
            contentClassName="mx-auto flex min-h-full w-full max-w-[var(--conversation-width)] select-text flex-col gap-3 py-6"
            followOutput
            // While a turn runs the content grows on every frame, so a smooth scroll is started
            // again before the last one has finished and the scrollbar moves back and forth. The
            // end is followed at once while it works; a jump made by hand stays smooth. A
            // conversation whose rows have just been put on screen is placed at its end at once
            // too, and following stays instant until frames have run since then.
            smooth={!busy && placed}
            placementKey={placement}
            followKey={followTick}
            busy={busy}
            jumpButton
            // The navigation rail sits on the left edge clear of the right scrollbar, with a preview card on hover.
            navigation="rail"
            navigationSide="left"
            railMessages="user"
            navigationLabel={t("messageNavigation")}
            // Inset 12 px from the left edge while `pl-10` on the viewport keeps messages clear of it.
            railClassName="left-3"
          >
            {!sessionId && (
              <div data-testid="empty-state" className="mx-auto flex w-full max-w-2xl flex-1 flex-col items-center justify-center gap-8 text-center">
                <div className="flex flex-col items-center gap-4">
                  <BrandMarkLarge />
                  <p className="text-body text-muted-foreground">{t("welcomeTagline")}</p>
                </div>
                {/* What makes this agent different, in three lines a person can read before typing:
                    the model is given a shell and left to decide. Stated as what it does for them,
                    with no borders or shading: the blank space separates the lines here, as the
                    design asks of an empty page. */}
                <dl data-testid="empty-principles" className="grid w-full gap-5 sm:grid-cols-3 sm:gap-6">
                  {PRINCIPLES.map((principle) => (
                    <div key={principle.title} className="flex flex-col gap-1">
                      <dt className="text-body font-medium text-foreground">{t(principle.title)}</dt>
                      <dd className="text-caption leading-relaxed text-tertiary">{t(principle.body)}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
            {/* A conversation that cannot be read says so here, where it would be, with the reason
                and the two ways on: reading it again, or starting another. */}
            {sessionFailure !== null && sessionId && (
              <Alert data-testid="thread-failure" data-failure-code={sessionFailureCode ?? ""} variant="destructive" className="mx-auto w-full max-w-2xl">
                <AlertIcon />
                <AlertContent>
                  <AlertTitle>{t("sessionMissing")}</AlertTitle>
                  {sessionFailure && !/no such session/i.test(sessionFailure) && (
                    <AlertDescription>{sessionFailure}</AlertDescription>
                  )}
                  <AlertAction>
                    {/* The provider this conversation was switched to no longer exists: the service
                        repairs the conversation when a model is picked again, so the way forward is
                        offered right here rather than only described. */}
                    {sessionFailureCode === "provider-gone" && (
                      <div className="relative">
                        <Button
                          size="sm"
                          variant="secondary"
                          data-testid="thread-failure-pick"
                          aria-expanded={repairOpen}
                          onClick={() => setRepairOpen((open) => !open)}
                        >
                          {t("pickerPickAgain")}
                        </Button>
                        <ModelPicker
                          open={repairOpen}
                          providers={providerRows}
                          defaultProviderId={providerRows.find((row) => row.pinned)?.id ?? providerRows[0]?.id ?? ""}
                          saved={{ providerId: savedProviderId, model: savedModel }}
                          session={null}
                          effort={pickerEffort}
                          efforts={pickerEfforts}
                          onPick={(providerId, model) => void repairModel(providerId, model)}
                          onEffort={changeEffort}
                          onClose={() => setRepairOpen(false)}
                          labels={pickerLabels}
                        />
                      </div>
                    )}
                    <Button
                      size="sm"
                      variant="secondary"
                      data-testid="thread-failure-retry"
                      onClick={() => setReconnect((at) => at + 1)}
                    >
                      {t("tryAgain")}
                    </Button>
                    <Button size="sm" variant="outline" data-testid="thread-failure-new" onClick={() => { location.hash = ""; setSessionId(null); }}>
                      {t("newTask")}
                    </Button>
                  </AlertAction>
                </AlertContent>
              </Alert>
            )}
            {hiddenTurns > 0 ? (
              <div
                ref={topSentinelRef}
                data-testid="thread-earlier-banner"
                className="flex flex-wrap items-center justify-center gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-1.5 text-caption text-muted-foreground"
              >
                <span>{t("earlierTurnsNotice", { count: hiddenTurns })}</span>
                <button
                  type="button"
                  onClick={() => loadEarlierTurns(Math.min(EARLIER_TURNS_STEP, hiddenTurns))}
                  data-testid="thread-load-earlier"
                  className="rounded px-1.5 py-0.5 font-medium text-foreground hover:bg-hover"
                >
                  {t("loadEarlierTurns", { count: Math.min(EARLIER_TURNS_STEP, hiddenTurns) })}
                </button>
                {hiddenTurns > EARLIER_TURNS_STEP ? (
                  <button
                    type="button"
                    onClick={() => loadEarlierTurns(hiddenTurns)}
                    data-testid="thread-load-all"
                    className="rounded px-1.5 py-0.5 text-muted-foreground hover:bg-hover hover:text-foreground"
                  >
                    {t("loadAllTurns")}
                  </button>
                ) : null}
              </div>
            ) : null}
            {visibleTurns.map((turn, at) => {
              const turnIndex = hiddenTurns + at;
              return (
                <TurnBlock
                  key={turn.user?.id ?? `turn-${turnIndex}`}
                  turn={turn}
                  sessionId={sessionId}
                  busy={busy}
                  current={turnIndex === turns.length - 1}
                  attachments={attachmentItems}
                  onApprove={approve}
                  // The callback itself, not a wrapper made here: a new function on every render would
                  // redraw every turn of the conversation on every keystroke in the composer.
                  onRetract={askRetract}
                  onFork={forkSession}
                  lastUserMessage={lastUserMessage}
                  showThinking={settings.show_thinking === true}
                />
              );
            })}
            {/* What the agent is doing while the turn runs: one line that stays for the whole turn
                and says which of its states it is in — thinking, running a command, waiting for an
                answer, writing the reply. */}
            {busy && (
              <TurnProgress
                items={items}
                activeStep={(() => {
                  const title = todoItems.find((row) => row.status === "in-progress")?.title;
                  return typeof title === "string" ? title : undefined;
                })()}
              />
            )}
          </MessageScroller>

          <div className="border-t border-border px-5 py-3">
            {/* The panels above the input and the input itself share this element, so Escape reaches
                it from a panel's own search box as well as from the prompt. The composer is wider
                than the thread above it: a prompt is read and written here, and the room matters
                more than the measure of the replies. */}
            <div className="relative mx-auto max-w-[var(--conversation-width)]" onKeyDownCapture={(event) => {
              if (event.key === "Escape" && (addOpen || pickerOpen || slashOpen || mentionOpen)) {
                event.preventDefault();
                event.stopPropagation();
                setAddOpen(false);
                setPickerOpen(false);
                // The `/` panel follows the prompt: it closes when the slash is taken back out.
                if (slashOpen && slashMatch) {
                  const next = draft.slice(0, slashMatch.start) + draft.slice(slashMatch.end);
                  placeDraft(next, slashMatch.start);
                } else if (mentionOpen && mentionKey !== null) {
                  // Dismiss without deleting `@...` so literal mentions can stay in the prompt.
                  setMentionDismissed(mentionKey);
                }
              }
            }}>
              {suggestions.length > 0 && !session?.busy && settings.prompt_prediction !== true && (
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <span className="flex items-center gap-1 text-caption text-tertiary">
                    <Sparkles className="size-icon-xs" /> {t("suggestionsTitle")}
                  </span>
                  {suggestions.map((text) => (
                    <Button key={text} variant="outline" size="sm" onClick={() => setDraft(text)}>{text}</Button>
                  ))}
                </div>
              )}
              {pendingItems.length > 0 && (
                <ul data-testid="pending-attachments" className="mb-2 flex flex-wrap items-center gap-1.5">
                  {pendingItems.map((row) => (
                    <li key={row.id} className="flex items-center gap-1 rounded-full border border-border bg-card px-2 py-1 text-caption">
                      {row.kind === "image" && sessionId ? (
                        <img
                          src={`/api/sessions/${sessionId}/attachments/${encodeURIComponent(row.id)}`}
                          alt=""
                          className="size-5 rounded-full object-cover"
                        />
                      ) : (
                        <Paperclip className="size-icon-xs text-muted-foreground" aria-hidden="true" />
                      )}
                      <span className="max-w-40 truncate">{row.name}</span>
                      <TooltipButton label={t("attachmentsRemove")} variant="ghost" size="icon"
                        onClick={() => void removeAttachment(row.id)} className="size-5 rounded-full">
                        <X className="size-icon-xs" />
                      </TooltipButton>
                    </li>
                  ))}
                </ul>
              )}
              {/* No dropzone: the plus panel's file row opens the system picker at once. */}
              <input
                ref={fileInput}
                type="file"
                multiple
                tabIndex={-1}
                aria-hidden="true"
                data-testid="attachment-input"
                className="sr-only"
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  void uploadAttachments(files);
                }}
              />
            {/* The panels that open from the composer float above it, over the conversation, the way
                a menu opens from its control: the conversation keeps its height while one is open.
                The wrapper takes no clicks itself where a panel is closed. It is no taller than the
                room above the composer, and scrolls when a panel is longer than that. Its padding
                is the room a panel's shadow needs: without it the scroll box would cut the shadow
                off at the panel's own edge. */}
            <div className="pointer-events-none absolute -inset-x-10 bottom-[calc(100%-2.5rem)] z-20 max-h-[calc(100dvh-10rem)] overflow-y-auto px-10 pb-10 pt-10 [&>*]:pointer-events-auto">
              {/* The plan the model keeps opens over the conversation from the composer's top edge,
                  like the other panels here: it belongs to the whole conversation, not to the box
                  the person types into, and the conversation keeps its height while it is shown. */}
              {sessionGoal ? (
                <div className="mb-2 w-full">
                  <GoalBar
                    goal={{ objective: sessionGoal.objective, status: sessionGoal.status, rubric: sessionGoal.rubric, usage: goalUsage }}
                    title={t("goalTitle")}
                    criteriaLabel={t("goalCriteria")}
                    statusLabel={t(sessionGoal.status === "active" ? "goalStatusActive"
                      : sessionGoal.status === "paused" ? "goalStatusPaused"
                        : sessionGoal.status === "complete" ? "goalStatusComplete" : "goalStatusBlocked")}
                    pauseLabel={t("goalPause")}
                    resumeLabel={t("goalResume")}
                    clearLabel={t("goalClear")}
                    onAction={(action) => {
                      if (!sessionId) return;
                      if (action === "clear") {
                        setConfirmAction({ kind: "clear-goal", id: sessionId });
                        return;
                      }
                      setGoalNote(null);
                      void api.goalAction(sessionId, action).then((data) => setSession(data.state), (failure: unknown) => {
                        setGoalNote(t("queuedActionFailed", { error: failure instanceof Error ? failure.message : String(failure) }));
                      });
                    }}
                  />
                  {goalNote ? <p className="mt-1 text-xs text-muted-foreground">{goalNote}</p> : null}
                </div>
              ) : null}
              {todoItems.length > 0 ? (
                <div className="mb-2 w-full" data-testid="todo-strip">
                  <TodoList items={todoItems} direction="up" />
                </div>
              ) : null}
              {queued.length > 0 ? (
                <div className="mb-2 w-full">
                  <QueuedInputs
                    items={queued}
                    title={t("queuedTitle", { count: queued.length })}
                    removeLabel={t("queuedRemove")}
                    sendNowLabel={t("queuedSendNow")}
                    dragLabel={t("queuedDrag")}
                    note={queuedNote}
                    onRemove={(id) => {
                      if (!sessionId) return;
                      void api.unqueue(sessionId, id).then((data) => setSession(data.state), () => undefined);
                    }}
                    onReorder={(ids) => {
                      if (!sessionId) return;
                      // The rows move at once, the way the model list does, so a dropped row does
                      // not jump back to its old place while the service is asked. A list that is
                      // not the queue is left for the service to refuse, and the rows stay put.
                      setSession((current) => {
                        if (!current) return current;
                        const byId = new Map(current.queued_messages.map((entry) => [entry.id, entry]));
                        const next = ids
                          .map((id) => byId.get(id))
                          .filter((entry): entry is SessionState["queued_messages"][number] => entry !== undefined);
                        if (next.length !== current.queued_messages.length) return current;
                        return { ...current, queued_messages: next };
                      });
                      void api.reorderQueue(sessionId, ids).then(
                        (data) => setSession(data.state),
                        (failure) => {
                          const note = queueRefusal(failure);
                          // What the queue really is after a refused order: the service's own list.
                          // The note belongs to that list, so the re-read does not take it away.
                          void api.session(sessionId).then(
                            (data) => {
                              setSession(data.state);
                              showQueuedNote(note, data.state.queued_messages.map((entry) => entry.id).join("\u0000"));
                            },
                            () => showQueuedNote(note, queuedKey),
                          );
                        },
                      );
                    }}
                    onPromote={(id) => {
                      if (!sessionId) return;
                      void api.promoteQueue(sessionId, id).then(
                        (data) => setSession(data.state),
                        (failure) => showQueuedNote(queueRefusal(failure), queuedKey),
                      );
                    }}
                  />
                </div>
              ) : null}
              <AddContextPanel
                open={addOpen}
                skills={skills}
                labels={{
                  title: t("addContextTitle"),
                  search: t("addContextSearch"),
                  attachments: t("addContextAttachments"),
                  skills: t("addContextSkills"),
                  noSkills: t("addContextNoSkills"),
                  noMatches: t("addContextNoMatches"),
                  pick: t("addContextPick"),
                  slash: t("addContextSlash"),
                }}
                sourceLabels={{
                  builtin: t("slashBuiltin"),
                  user: t("slashUser"),
                  project: t("slashProject"),
                  plugin: t("slashPlugin"),
                }}
                onClose={() => setAddOpen(false)}
                onAttach={() => {
                  setAddOpen(false);
                  fileInput.current?.click();
                }}
                onPickSkill={pickSkill}
              />
              {slashOpen ? (
                <SlashPanel
                  query={slashQuery ?? ""}
                  commands={slashCommands.map((row) => ({ name: row.value, description: row.description ?? "", source: row.source }))}
                  skills={slashSkills.map((row) => ({ name: row.name, description: row.description, source: row.source }))}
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
                  onPickCommand={(name) => insertSlashToken(`/${name} `)}
                  onPickSkill={(name) => insertSlashToken(`$${name} `)}
                  onPickSubagent={(name) => insertSlashToken(`@agent:${name} `)}
                />
              ) : null}
              {mentionOpen ? (
                <MentionPanel
                  query={mentionQuery ?? ""}
                  files={mentionFiles}
                  folders={mentionFolders}
                  subagents={mentionSubagents}
                  active={mentionActive}
                  loading={mentionLoading}
                  hasWorkspace={Boolean(mentionCwd)}
                  error={mentionError}
                  note={mentionNote}
                  labels={{
                    files: t("mentionFiles"),
                    folders: t("mentionFolders"),
                    subagents: t("mentionSubagents"),
                    noMatches: t("mentionNoMatches"),
                    loading: t("mentionLoading"),
                    noWorkspace: t("mentionNoWorkspace"),
                    hint: t("mentionHint"),
                    builtin: t("slashBuiltin"),
                    user: t("slashUser"),
                    project: t("slashProject"),
                    plugin: t("slashPlugin"),
                  }}
                  onPickFile={(file) => applyMentionToken(`@${file}`)}
                  onPickFolder={(folder) => applyMentionToken(`@${folder}`)}
                  onPickSubagent={(name) => applyMentionToken(`@agent:${name}`, true)}
                />
              ) : null}
              {teamPickerOpen ? (
                <TeamTemplatePanel
                  userTemplates={teamPickerUserTemplates}
                  builtinTemplates={teamPickerBuiltinTemplates}
                  active={teamPickerActive}
                  onPick={pickTeamTemplate}
                />
              ) : null}
            </div>
              <div className="@container" onKeyDownCapture={(event) => {
                // While the `/` panel is open its rows take the arrow keys, Enter and Tab; the
                // prompt keeps the focus and shows what was picked.
                const rows = slashCommands.length + slashSkills.length + slashSubagents.length;
                if (teamPickerOpen && ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(event.key)) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.key === "Escape") { setTeamPickerDismissed(true); return; }
                  const count = teamPickerTemplates.length;
                  if (event.key === "ArrowDown") setTeamPickerActive((at) => (at + 1) % count);
                  else if (event.key === "ArrowUp") setTeamPickerActive((at) => (at - 1 + count) % count);
                  else pickTeamTemplate(teamPickerTemplates[Math.min(count - 1, teamPickerActive)] ?? null);
                  return;
                }
                if (slashOpen && rows > 0 && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.key === "ArrowDown") setSlashActive((at) => (at + 1) % rows);
                  else if (event.key === "ArrowUp") setSlashActive((at) => (at - 1 + rows) % rows);
                  else pickSlash(Math.min(rows - 1, slashActive));
                  return;
                }
                const mentionRows = mentionFiles.length + mentionFolders.length + mentionSubagents.length;
                if (mentionOpen && mentionRows > 0 && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.key === "ArrowDown") setMentionActive((at) => (at + 1) % mentionRows);
                  else if (event.key === "ArrowUp") setMentionActive((at) => (at - 1 + mentionRows) % mentionRows);
                  else pickMention(Math.min(mentionRows - 1, mentionActive));
                  return;
                }
                if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && draft.trim()) {
                  event.preventDefault();
                  event.stopPropagation();
                  void send(draft, runningMode === "queue" ? "steer" : "queue");
                }
              }}
              onPaste={(event) => {
                // A picture on the clipboard is something to send with the message, not something
                // to paste as text: it goes to the conversation as an attachment, the way a file
                // from the plus panel does. Anything else on the clipboard is left to the prompt.
                const clip = event.clipboardData;
                if (!clip) return;
                const fromItems = [...clip.items]
                  .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
                  .map((item) => item.getAsFile())
                  .filter((file): file is File => file !== null);
                const files = fromItems.length > 0
                  ? fromItems
                  : [...clip.files].filter((file) => file.type.startsWith("image/"));
                if (files.length === 0) return;
                event.preventDefault();
                void uploadAttachments(files);
              }}>
                <PromptInput
                  value={draft}
                  onValueChange={setDraft}
                  onCaretChange={setDraftCaret}
                  selectionRequest={selectionRequest}
                  prediction={prediction}
                  onPredictionAccept={clearPrediction}
                  leadingChip={leadingChip?.chip}
                  leadingChipPrefix={leadingChip?.prefix}
                  // While a turn runs the composer still sends: Enter steers it, Ctrl+Enter queues
                  // the message for after it. The button is the stop button until something is typed.
                  running={Boolean(session?.busy)}
                  working={busy || subagentRows.some((row) => row.status === "running")}
                  placeholder={session?.busy ? t(runningMode === "queue" ? "queuePlaceholder" : "steerPlaceholder") : undefined}
                  onStop={() => sessionId && void api.interrupt(sessionId)}
                  onSubmit={(value) => send(value)}
                  // The `/` panel above the input replaces the composer's own command list: it
                  // groups commands and skills, and narrows both by what was typed.
                  commands={[]}
                  leadingAction={
                    // The row under the input: what can be added to the prompt, then the mode, on the
                    // left; the context meter is pushed to the right, where beUI's own model menu
                    // follows it and the send button closes.
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                      <TooltipButton
                        label={pendingItems.length > 0 ? `${t("addContext")} (${pendingItems.length})` : t("addContext")}
                        variant="ghost" size="icon" data-testid="add-context"
                        onClick={() => void toggleAddContext()} aria-expanded={addOpen}>
                        <Plus className="size-icon-s" />
                        {pendingItems.length > 0 && <span className="text-caption">{pendingItems.length}</span>}
                      </TooltipButton>
                      <ModeSelect value={mode} onChange={(next) => {
                        // Turning full access on is a deliberate step; turning it off or moving
                        // between the other modes is not.
                        if (next === "full" && mode !== "full") setAskFullAccess(true);
                        else applyMode(next);
                      }} />
                      <TeamControlButton
                        sessionId={sessionId}
                        sessionTeam={session?.id === sessionId ? session.team : null}
                        teams={teamsPayload?.teams ?? []}
                        templates={selectableTemplates(teamsPayload)}
                        providers={providerRows}
                        onOpenSession={(id) => void openSession(id)}
                        onOpenPanel={() => openPanel("team")}
                        onTeamChanged={refreshTeams}
                      />
                      {!sessionId ? (
                        <Tooltip content={t("composerWorktreeHint")} side="top">
                          <Button
                            type="button"
                            size="sm"
                            variant={worktreeMode ? "secondary" : "ghost"}
                            data-testid="composer-worktree"
                            aria-pressed={worktreeMode}
                            onClick={() => setWorktreeMode((prev) => !prev)}
                            className={cn(
                              "h-7 gap-1 px-2 text-caption",
                              worktreeMode ? "border border-border text-foreground" : "text-muted-foreground",
                            )}
                          >
                            <GitBranch className="size-icon-xs" aria-hidden="true" />
                            <span>{t("composerWorktree")}</span>
                          </Button>
                        </Tooltip>
                      ) : null}
                      {/* The context meter and the model menu are one group pushed to the right, so the
                          model sits next to the send button in every state: with a conversation, and
                          on the empty page where there is no context to meter yet. */}
                      <div className="ml-auto flex min-w-0 items-center gap-1">
                        {/* A model whose window size is not known still has a context to compact, so
                            the meter is drawn for what has been used even without a limit. */}
                        {(contextLimit > 0 || usedTokens > 0) && (
                          <ContextMeter
                            segments={contextSegments}
                            limit={contextLimit}
                            cacheHit={session && (session.input_tokens ?? 0) > 0
                              ? {
                                  cached: Math.min(session.input_tokens ?? 0, Math.max(0, session.cached_tokens ?? 0)),
                                  input: session.input_tokens ?? 0,
                                }
                              : undefined}
                            labels={{ cacheHit: t("contextCacheHit") }}
                            side="top"
                            align="end"
                            // The service folds the older messages into a summary on its own: no model
                            // call, no tools, no approval, and nothing is sent as a message of the
                            // person's. The note that says what was folded arrives with the event.
                            onCompact={sessionId ? () => {
                              setCompacting(true);
                              void api.compact(sessionId)
                                .then((result) => {
                                  setSession((current) => {
                                    if (!current || typeof result.tokens !== "number" || !Number.isFinite(result.tokens)) {
                                      return current;
                                    }
                                    return {
                                      ...current,
                                      context_tokens: result.tokens,
                                      ...(current.context_window > 0
                                        ? { context_share: Math.min(1, result.tokens / current.context_window) }
                                        : {}),
                                    };
                                  });
                                  return api.context(sessionId).then(setBreakdown, () => undefined);
                                })
                                .catch((failure: unknown) => {
                                  // The refusal is about this conversation, so it is shown in it.
                                  setItems((current) => [...current, {
                                    id: nextId("n"), kind: "note", note: "compact-failed",
                                    text: failure instanceof Error ? failure.message : String(failure),
                                  }]);
                                })
                                .finally(() => setCompacting(false));
                            } : undefined}
                            compacting={compacting}
                            compactDisabled={busy && !compacting}
                            className="shrink-0 @max-[420px]:hidden"
                          />
                        )}
                        {session && typeof session.token_budget === "number" && session.token_budget > 0 ? (
                          <Tooltip content={t("tokenBudget")} side="top">
                            <span
                              data-testid="token-budget-usage"
                              className="shrink-0 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-caption text-tertiary tabular-nums"
                            >
                              {formatTokenCount(session.tokens_used ?? ((session.input_tokens ?? 0) + (session.output_tokens ?? 0)))} / {formatTokenCount(session.token_budget)}
                            </span>
                          </Tooltip>
                        ) : null}
                        <div className="relative" ref={sshPickerRef}>
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid="ssh-picker-button"
                            aria-expanded={sshOpen}
                            aria-label={`${t("sshHost")}: ${liveSession?.ssh_connection?.name ?? liveSession?.ssh_connection?.alias ?? t("sshThisComputer")}`}
                            onClick={() => {
                              const opening = !sshOpen;
                              setSshOpen(opening);
                              if (opening) void api.sshConnections().then((data) => setSshConnections(data.connections), () => undefined);
                            }}
                            className="h-8 gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground"
                          >
                            <Server className="size-3.5 shrink-0" aria-hidden />
                            <span className="max-w-[10rem] truncate">{liveSession?.ssh_connection?.name ?? liveSession?.ssh_connection?.alias ?? t("sshThisComputer")}</span>
                          </Button>
                          {sshOpen ? (
                            <div className="absolute bottom-full right-0 z-30 mb-2 w-80 rounded-xl border border-border bg-card p-3 shadow-lg">
                              <SshPicker
                                connections={sshConnections}
                                currentId={liveSession?.ssh_connection?.id ?? null}
                                labels={{
                                  host: t("sshHost"),
                                  thisComputer: t("sshThisComputer"),
                                  unverified: t("sshUnverified"),
                                  probeFailed: (error) => t("sshProbeFailed", { error }),
                                }}
                                onLocal={() => {
                                  if (!sessionId) return;
                                  void api.sshSet(sessionId, "", "").then((data) => { setSession(data.state); setSshOpen(false); }, () => undefined);
                                }}
                                onPick={async (connection) => {
                                  if (!sessionId) return "no session";
                                  try {
                                    // Selecting is not gated on a probe: the first real command
                                    // asks to confirm the connection (once, in the gate), and a
                                    // probe here without the stored password would refuse every
                                    // password connection outright.
                                    const saved = await api.sshSetConnection(sessionId, connection.id);
                                    setSession(saved.state);
                                    setSshOpen(false);
                                    return null;
                                  } catch (failure) {
                                    return failure instanceof Error ? failure.message : String(failure);
                                  }
                                }}
                              />
                            </div>
                          ) : null}
                        </div>
                        <ModelPickerButton
                          model={liveSession?.model || overview?.model || savedModel}
                          placeholder={t("modelNotConfigured")}
                          open={pickerOpen}
                          label={t("modelMenu")}
                          effort={effortLabel}
                          onClick={() => void openPicker()}
                        >
                          <ModelPicker
                            open={pickerOpen}
                            providers={providerRows}
                            defaultProviderId={providerRows.find((row) => row.pinned)?.id ?? providerRows[0]?.id ?? ""}
                            saved={{ providerId: savedProviderId, model: savedModel }}
                            session={liveSession?.provider_id ? { providerId: liveSession.provider_id, model: liveSession.model } : null}
                            effort={pickerEffort}
                            efforts={pickerEfforts}
                            onPick={(providerId, model) => void pickModel(providerId, model)}
                            onEffort={changeEffort}
                            onClose={() => setPickerOpen(false)}
                            labels={pickerLabels}
                          />
                        </ModelPickerButton>
                      </div>
                    </div>
                  }
                  labels={{
                    placeholder: t("composerPlaceholder"),
                    send: t("send"),
                    stop: t("stop"),
                  }}
                />
              </div>
              <ul data-testid="composer-hint" className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-caption text-tertiary">
                {/* Each key with what it does, as its own item: a narrow composer wraps between
                    items instead of breaking a sentence in the middle. */}
                {composerShortcuts.map((shortcut) => (
                  <li key={shortcut.keys} className="flex items-center gap-1">
                    <kbd className="rounded border border-border bg-muted px-1 py-px font-mono text-caption text-muted-foreground">{shortcut.keys}</kbd>
                    <span>{t(shortcut.label)}</span>
                  </li>
                ))}
                {/* The sub-agents still running, after the hints: an item of this row, so it takes
                    its place in it and covers nothing. */}
                <SubagentStatusChip />
                <BackgroundTasksStatusChip sessionId={sessionId} onOpen={() => openPanel("tasks")} />
              </ul>
            </div>
          </div>

          {/* The terminal docks at the bottom of the session page; it mounts on its first opening, so
              a session that never opens one starts no shell. */}
          {terminalMounted && sessionId ? (
            <Suspense fallback={null}>
              <TerminalDock
                open={terminalOpen}
                sessionId={sessionId}
                // The session state is still the previous one until the new one loads; an empty folder
                // starts no shell, so a switch never opens one in the folder that was left.
                cwd={session?.id === sessionId ? session.cwd : ""}
                font={resolveTerminalFont(settings.terminal_font, settings.code_font)}
                onClose={() => setTerminalOpen(false)}
              />
            </Suspense>
          ) : null}
        </main>

        {/* The column stays mounted while it is closed, so a panel keeps what it loaded and the
            closing animation has something to show. */}
        {columnMounted && (launcher || activePanel) ? (
          <RightColumn open={rightOpen} onClosed={() => {
            setColumnClosing(false);
            // The column opens again on its launcher, which lists every panel: the panel that was
            // showing is not what the person asked for when they pressed the sidebar's button again.
            setLauncher(true);
          }}>
            {openPanels.includes("browser") ? (
              <PersistentBrowserPanel
                hidden={launcher || activePanel !== "browser"}
                onClose={closeColumn}
                tabs={tabs}
              />
            ) : null}
            {launcher ? (
              <PanelLauncher
                title={t("panels")}
                panels={panels}
                active={activePanel}
                tabs={tabs}
                onOpen={(id) => {
                  // Chosen by the person from the launcher, not opened for a tool call.
                  browserAutoOpened.current = false;
                  if (openPanelsRef.current.includes("browser") || id === "browser") browserManual.current = true;
                  if (id === "terminal") {
                    // The terminal is the dock at the bottom, not a column panel: it opens there,
                    // and the column folds away.
                    setTerminalMounted(true);
                    setTerminalOpen(true);
                    setLauncher(true);
                    closeColumn();
                    return;
                  }
                  openPanel(id);
                }}
                onClose={closeColumn}
              />
            ) : activePanel && activePanel !== "browser" ? (
              <SidePanel
                panel={activePanel}
                sessionId={sessionId}
                cwd={columnCwd}
                session={session}
                overview={overview}
                onOpenSession={(id) => void openSession(id)}
                onClose={closeColumn}
                tabs={tabs}
                refreshKey={folderRefresh}
                reviewSource={reviewSource}
                onReviewSourceChange={setReviewSource}
                reviewFocus={reviewFocus}
                onOpenPanel={openPanel}
                imageSource={panelImage}
                teams={teamsPayload?.teams ?? []}
                teamProviders={providerRows}
                teamTemplates={selectableTemplates(teamsPayload)}
                onTeamChanged={refreshTeams}
              />
            ) : null}
          </RightColumn>
        ) : null}
      </AnimatedSidebarProvider>
      </div>
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsWindow
            settings={settings}
            change={change}
            session={session}
            overview={overview}
            initialPage={settingsTarget?.page}
            initialPageNonce={settingsTarget?.nonce}
            onClose={closeSettings}
            onSessionPatch={(patch) => setSession((current) => (current ? { ...current, ...patch } : current))}
            onOpenSession={(id) => {
              closeSettings();
              void openSession(id);
            }}
          />
        </Suspense>
      )}
      </div>
      <AboutModal open={aboutOpen} onOpenChange={setAboutOpen} version={overview?.version} />
      <CloseConfirmModal
        open={closeConfirmOpen}
        onOpenChange={setCloseConfirmOpen}
        onChoose={(action, remember) => {
          setCloseConfirmOpen(false);
          void (async () => {
            if (remember) await change("close_action", action);
            await bridge()?.windowCloseAction?.(action);
          })();
        }}
      />
      <TrustDialog
        session={session}
        open={Boolean(session) && session?.trusted === false && !trustLater}
        onLater={() => setTrustLater(true)}
        onTrust={() => void trust()}
      />
      <FullAccessDialog open={askFullAccess} onOpenChange={setAskFullAccess} onConfirm={() => {
        setAskFullAccess(false);
        applyMode("full");
      }} />
      <ConfirmModal
        open={confirmAction !== null}
        onOpenChange={(next) => { if (!next && !confirmBusy) setConfirmAction(null); }}
        title={confirmAction?.kind === "clear-assistant"
          ? t("clearConversationConfirmTitle")
          : confirmAction?.kind === "delete-session"
            ? t("deleteSessionConfirmTitle")
            : confirmAction?.kind === "remove-project"
              ? t("removeProjectConfirmTitle")
              : t("clearGoalConfirmTitle")}
        description={confirmAction?.kind === "clear-assistant"
          ? t("clearConversationConfirmBody")
          : confirmAction?.kind === "delete-session"
            ? t("deleteSessionConfirmBody")
            : confirmAction?.kind === "remove-project"
              ? t("removeProjectConfirmBody", { name: confirmAction.name })
              : t("clearGoalConfirmBody")}
        confirmLabel={confirmAction?.kind === "clear-assistant"
          ? t("clearConversationConfirmAction")
          : confirmAction?.kind === "delete-session"
            ? t("deleteSessionConfirmAction")
            : confirmAction?.kind === "remove-project"
              ? t("removeProjectConfirmAction")
              : t("clearGoalConfirmAction")}
        cancelLabel={t("closeConfirmCancel")}
        closeLabel={t("close")}
        destructive={confirmAction?.kind !== "remove-project"}
        busy={confirmBusy}
        testId={confirmAction ? `confirm-${confirmAction.kind}` : "confirm-modal"}
        onConfirm={() => {
          const action = confirmAction;
          if (!action || confirmBusy) return;
          setConfirmBusy(true);
          void (async () => {
            try {
              if (action.kind === "clear-assistant") {
                const data = await api.resetSession(action.id);
                if (action.id === sessionIdRef.current) {
                  applyResetState(data.state);
                }
                await loadOverview();
              } else if (action.kind === "delete-session") {
                await api.remove(action.id);
                if (action.id === sessionIdRef.current) {
                  location.hash = "";
                  setSessionId(null);
                }
                await loadOverview();
              } else if (action.kind === "remove-project") {
                await api.removeProject(action.path);
                await loadOverview();
              } else if (action.kind === "clear-goal") {
                setGoalNote(null);
                const data = await api.goalAction(action.id, "clear");
                if (action.id === sessionIdRef.current) setSession(data.state);
              }
              setConfirmAction(null);
            } catch (failure) {
              const title = action.kind === "clear-assistant"
                ? t("clearConversation")
                : action.kind === "delete-session"
                  ? t("delete")
                  : action.kind === "remove-project"
                    ? t("removeProject")
                    : t("goalClear");
              showToast({
                title,
                description: failure instanceof Error ? failure.message : String(failure),
                status: "error",
              });
            } finally {
              setConfirmBusy(false);
            }
          })();
        }}
      />
      <RetractDialog
        ask={retractAsk}
        onCancel={() => setRetractAsk(null)}
        onConfirm={(files) => {
          const ask = retractAsk;
          if (!ask || ask.phase !== "ready") return;
          // The confirmation stays up while the service works: a refusal that opens a new list
          // needs it, and any other outcome closes it here.
          setRetractAsk((current) => (current && current.id === ask.id && current.n === ask.n
            ? { ...current, phase: "working" } : current));
          // The list the person was shown, as the two lists of names the service checks the folder
          // against. A retraction that keeps the files has nothing to check.
          const expect = files && ask.files === "restored"
            ? {
              restored: ask.changes.filter((row) => row.action !== "delete").map((row) => row.path),
              removed: ask.changes.filter((row) => row.action === "delete").map((row) => row.path),
            }
            : undefined;
          void retract(ask.id, ask.n, expect, !files).then((outcome) => {
            if (outcome === "changed") return;
            setRetractAsk((current) => (current && current.id === ask.id && current.n === ask.n ? null : current));
          });
        }}
      />
      <HelpModal open={helpOpen} onOpenChange={setHelpOpen} />
      <ImageLightbox picture={picture} onClose={() => setPicture(null)} />
      <AnimatedToastStack toasts={toasts} onDismiss={dismissToast} position="top-center" fixed />
    </div>
    </SubagentsContext.Provider>
    </WidgetSendContext.Provider>
    </AskAnswerContext.Provider>
    </OpenFileContext.Provider>
    </OpenReviewContext.Provider>
    </ConversationCwdContext.Provider>
    </ImagePreviewContext.Provider>
    </InvocationCatalogContext.Provider>
  );
}

/** The opening lockup, with its tagline in the app's language; it sits inside the provider, which owns the language. */
function SplashGate({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  return <Splash tagline={t("welcomeTagline")} onDone={onDone} />;
}

/**
 * What the empty page says about how this agent works: the model is given a shell and decides for
 * itself how to go about the task, and the person keeps a say over what runs. Three lines, each
 * a claim and what it means in practice.
 */
const PRINCIPLES = [
  { title: "principleMinimal", body: "principleMinimalBody" },
  { title: "principleResults", body: "principleResultsBody" },
  { title: "principleControl", body: "principleControlBody" },
] as const;

/** The keys shown under the composer, each with what it does. The keys are the same in every language. */
const SHORTCUTS = [
  { keys: "Enter", label: "hintSend" },
  { keys: "Shift+Enter", label: "hintNewLine" },
  { keys: "Ctrl+Enter", label: "hintQueue" },
] as const;

function BrandMarkLarge() {
  return (
    <div className="mb-2 flex items-center gap-3">
      <BrandMark className="h-14 w-14 text-ink dark:text-paper" />
      <span className="font-sans text-4xl font-[650] tracking-[-0.047em] text-ink dark:text-paper">Nexon</span>
    </div>
  );
}

/**
 * The permission mode as a menu: an icon, the name and the one line that says what it does, with the
 * check on the chosen row. The rows are wide enough that no mode name has to wrap.
 */
function ModeSelect({ value, onChange }: { value: PermissionMode; onChange: (mode: PermissionMode) => void }) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  // The menu opens above the chip, and its triangle turns up while it is open, as every other
  // disclosure in the composer does.
  const [open, setOpen] = useState(false);
  const rows = MODES.map((mode) => ({
    mode,
    icon: MODE_ICONS[mode],
    name: t(MODE_NAMES[mode]),
    hint: t(MODE_HINTS[mode]),
  }));
  const current = rows.find((row) => row.mode === value) ?? rows[0];
  // Full access is the one mode that stops asking, so it is the one shown in the warning colour.
  const full = value === "full";
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger>
        <Button variant="ghost" size="sm" data-testid="mode-select" data-mode={value} aria-label={`${t("mode")}: ${current.name}`}
          // The colour is set inline: the ghost style's own text colour is merged with, not
          // replaced by, a colour class the merge does not know, and which one wins is up to the
          // stylesheet's order.
          style={full ? { color: "var(--color-pen-orange)" } : undefined}
          className={cn("h-8 min-w-0 gap-1.5 rounded-full px-2.5 text-xs", full ? "hover:text-pen-orange" : "text-muted-foreground hover:text-foreground")}>
          <current.icon className="size-icon-s shrink-0" />
          <span className="min-w-0 truncate">{current.name}</span>
          <motion.span
            aria-hidden="true"
            initial={{ rotate: 0 }}
            animate={{ rotate: open ? 180 : 0 }}
            transition={reduce ? { duration: 0 } : SPRING_SWAP}
            className="flex shrink-0"
          >
            <ChevronDown className="size-icon-s text-tertiary" />
          </motion.span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-80">
        <DropdownMenuRadioGroup value={value} onValueChange={(next) => onChange(next as PermissionMode)}>
          {rows.map((row) => (
            <DropdownMenuRadioItem key={row.mode} value={row.mode} closeOnSelect className="items-start gap-2.5">
              <span aria-hidden="true" className={cn("mt-0.5 flex size-4 shrink-0 items-center justify-center",
                row.mode === "full" ? "text-pen-orange" : "text-muted-foreground")}>
                <row.icon className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className={cn("block whitespace-nowrap text-sm", row.mode === "full" ? "text-pen-orange" : "text-foreground")}>{row.name}</span>
                <span className="block text-xs leading-4 text-muted-foreground">{row.hint}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Trusting the folder a conversation runs in. It is a decision the page asks about in a dialog:
 * nothing runs until it is answered, so it is not a strip under the header that a person can read
 * past. A folder that was isolated after an unattended run found its `.nexon/` changed says so
 * here too, because trusting it again lifts that isolation. A folder that overlaps Nexon's own
 * home is never trusted, so it offers no button at all — only the way out.
 */
function TrustDialog({ session, open, onLater, onTrust }: {
  session: SessionState | null;
  open: boolean;
  onLater: () => void;
  onTrust: () => void;
}) {
  const { t } = useI18n();
  if (!session) return null;
  const title = session.overlap ? t("trustOverlapTitle") : session.quarantined ? t("trustQuarantinedTitle") : t("trustTitle");
  const body = session.overlap ? t("trustOverlapBody") : session.quarantined ? t("trustQuarantinedBody") : t("trustBody");
  return (
    <CenterMorphModal open={open} onOpenChange={(next) => { if (!next) onLater(); }}>
      <CenterMorphModalContent
        ariaLabel={title}
        showCloseButton={false}
        className="w-full max-w-md border border-border bg-card p-6 shadow-elevation-high"
      >
        <div
          data-testid="trust-dialog"
          data-quarantined={session.quarantined === true ? "true" : undefined}
          data-overlap={session.overlap === true ? "true" : undefined}
          className="flex items-start gap-3"
        >
          <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-full bg-pen-orange/15 text-pen-orange">
            <ShieldAlert className="size-icon-m" />
          </span>
          <div className="min-w-0">
            <h2 className="font-serif text-subtitle text-foreground">{title}</h2>
            <p className="mt-2 text-body text-muted-foreground">{body}</p>
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" size="sm" data-testid="trust-later" onClick={onLater}>
            {t("trustLater")}
          </Button>
          {session.overlap ? null : (
            <Button size="sm" data-testid="trust-confirm" onClick={onTrust}>
              {t("trustAction")}
            </Button>
          )}
        </div>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}

/**
 * The one step before full access: what stops being asked, and a choice between keeping the current
 * mode and going ahead. It opens for a change to full access only; the other modes change at once.
 */
function FullAccessDialog({ open, onOpenChange, onConfirm }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <CenterMorphModal open={open} onOpenChange={onOpenChange}>
      <CenterMorphModalContent
        ariaLabel={t("fullAccessTitle")}
        showCloseButton={false}
        className="w-full max-w-sm border border-border bg-card p-6 shadow-elevation-high"
      >
        <div data-testid="full-access-dialog" className="flex items-start gap-3">
          <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-full bg-pen-orange/15 text-pen-orange">
            <Unlock className="size-icon-m" />
          </span>
          <div className="min-w-0">
            <h2 className="font-serif text-subtitle text-foreground">{t("fullAccessTitle")}</h2>
            <p className="mt-2 text-body text-muted-foreground">{t("fullAccessBody")}</p>
          </div>
        </div>
        {/* Keeping the current mode is the safe answer, so it is the first control reached. */}
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" size="sm" data-testid="full-access-cancel" onClick={() => onOpenChange(false)}>
            {t("fullAccessCancel")}
          </Button>
          <Button variant="outline" size="sm" data-testid="full-access-confirm"
            className="border-pen-orange text-pen-orange hover:bg-pen-orange/10 hover:text-pen-orange"
            onClick={onConfirm}>
            {t("fullAccessConfirm")}
          </Button>
        </div>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}

/** How many diff lines one file shows before the rest scrolls; a huge patch is not all mounted. */
/**
 * One changed file in the conversation's change card: clicking an image opens it in the right
 * Image panel, and clicking a code/text file opens the right Review panel focused on that file.
 */
function ChangedFile({ file }: {
  file: { path: string; added: number; deleted: number };
}) {
  const { t } = useI18n();
  const cwd = useContext(ConversationCwdContext);
  const openPicture = useContext(ImagePreviewContext);
  const openReview = useContext(OpenReviewContext);
  const openFile = useContext(OpenFileContext);
  const image = isImageFilePath(file.path);
  const { name, dir, ext } = splitFilePath(file.path);
  const handleOpen = () => {
    if (image) {
      openPicture("", file.path, file.path);
      return;
    }
    openReview("turn", file.path);
  };
  return (
    <div data-testid="changed-file" data-path={file.path} className="flex w-full min-w-0 items-center gap-1 rounded-lg px-2 py-1 transition-colors hover:bg-hover/70">
      <button
        type="button"
        onClick={handleOpen}
        className="group/file flex min-w-0 flex-1 items-center gap-2 py-0.5 text-left outline-none"
      >
        <FileTypeIcon ext={ext} isImage={image} />
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="shrink-0 text-caption font-medium text-foreground">{name}</span>
          {dir ? <span className="min-w-0 truncate text-caption text-tertiary">{dir}</span> : null}
        </span>
      </button>
      {cwd ? (
        <TooltipButton
          label={t("openFileLocally")}
          variant="ghost"
          size="icon"
          data-testid="changed-file-open"
          onClick={() => openFile(file.path)}
          className="size-6 shrink-0 text-tertiary hover:text-foreground"
        >
          <ExternalLink className="size-icon-xs" aria-hidden="true" />
        </TooltipButton>
      ) : null}
      <span className="flex shrink-0 items-center gap-1.5 text-caption font-medium tabular-nums">
        <span className="text-pen-green">+{file.added}</span>
        <span className="text-pen-pink">-{file.deleted}</span>
      </span>
    </div>
  );
}

/** The files a turn changed, presented as a collapsible card with a review entry. */
function ChangesCard({ files }: {
  files: { path: string; added: number; deleted: number }[];
}) {
  const { t } = useI18n();
  const openReview = useContext(OpenReviewContext);
  const added = files.reduce((n, f) => n + f.added, 0);
  const deleted = files.reduce((n, f) => n + f.deleted, 0);
  const [open, setOpen] = useState(false);
  // One file is one file: the plural form with a 1 in it reads as a mistake in every language
  // that has a singular.
  const title = files.length === 1 ? t("filesChangedOne") : t("filesChanged", { count: files.length });
  return (
    <div data-testid="changes-card" className="w-full overflow-hidden rounded-xl border border-border bg-card/70">
      <div className={cn("flex items-center justify-between gap-2 px-3 py-2", open && "border-b border-border/70")}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none"
        >
          <span className="truncate text-body-s font-medium text-foreground">{title}</span>
          <span className="flex shrink-0 items-center gap-1.5 text-caption font-medium tabular-nums">
            <span className="text-emerald-600 dark:text-emerald-400">+{added}</span>
            <span className="text-rose-600 dark:text-rose-400">-{deleted}</span>
          </span>
          <RowTriangle open={open} />
        </button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => openReview("turn")}
          data-testid="changes-review"
          className="h-7 shrink-0 gap-1.5 rounded-lg border border-border bg-background/80 px-2.5 text-caption font-medium text-foreground shadow-none hover:bg-hover"
        >
          <FileSearch className="size-3.5 text-muted-foreground" aria-hidden="true" />
          {t("reviewChanges")}
        </Button>
      </div>
      <AgentDisclosure open={open}>
        <div className="grid min-w-0 grid-cols-1 gap-0.5 px-1.5 py-1.5">
          {files.map((file) => <ChangedFile key={file.path} file={file} />)}
        </div>
      </AgentDisclosure>
    </div>
  );
}

/**
 * A line between the messages that says what happened around them: the harness asked the model to
 * stop repeating itself, earlier conversation was folded into a summary, the model trimmed its own
 * context. The words are the page's, in its language. A folded summary can be opened, so a person
 * can read what was kept in the earlier conversation's place.
 */
function ThreadNote({ item }: { item: Extract<Item, { kind: "note" }> }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const line = item.note === "stall-warning" ? t("stallWarning")
    : item.note === "stall-stop" ? t("stallStop")
      : item.note === "compacting" ? t("compactingNote")
        : item.note === "compacted" ? t("compacted")
          : item.note === "auto-compacted"
            ? t("autoCompacted", { percent: item.window ? Math.round(((item.usage ?? 0) / item.window) * 100) : 0 })
            : item.note === "context-edited" ? `${t("contextEdited")} ${t("tokensNow", { count: item.tokens ?? 0 })}`
              : item.note === "compact-failed" ? t("compactFailed", { error: item.text })
                : item.note === "retracted" ? t("messageRetracted")
                  : item.note === "retract-failed" ? t("retractFailed", { error: item.text })
                    : item.note === "retract-no-files" ? t("retractNoFiles")
                      : item.note === "retract-kept-files" ? t("retractKeptFiles")
                      : item.note === "subagent-finished" ? t("subagentNotice")
                        : item.note === "goal-continuation-limit" ? t("goalContinuationLimit")
                          : item.note === "goal-continuation-held" ? t("goalContinuationHeld")
                            : item.note === "loop-detected" ? t("loopDetected", { sample: item.text })
                            : item.text;
  // A compaction or a retraction that was refused, or one whose files stayed as they were, is a
  // line here that is not a quiet aside.
  const failed = item.note === "compact-failed" || item.note === "retract-failed" || item.note === "retract-no-files";
  const dataNote = item.note ?? undefined;
  const folded = item.note === "compacted" || item.note === "auto-compacted";
  // A fold that is running is the only line here that is still working: it says so with the loader
  // every other waiting state in the app uses.
  const pending = item.note === "compacting";
  return (
    <div data-testid="thread-note" data-note={dataNote} className={cn("flex flex-col gap-1 text-caption", (pending || folded) && "items-center text-center", failed ? "text-pen-pink" : "text-tertiary")}>
      {pending ? (
        <span className="flex items-center gap-2 italic">
          <Loader variant="dots" size={14} label={line} />
          {line}
        </span>
      ) : (
        <span className={cn(!failed && "italic")}>{line}</span>
      )}
      {folded && item.summary ? (
        <>
          <button
            type="button"
            data-testid="thread-note-toggle"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="flex w-fit items-center gap-1 rounded outline-none hover:text-foreground  "
          >
            {/* A closed panel's chevron points along the row and turns down when the panel opens. */}
            <ChevronRight className={cn("size-icon-xs transition-transform", open && "rotate-90")} aria-hidden="true" />
            {t("compactedShown")}
          </button>
          <AgentDisclosure open={open}>
            <pre data-testid="thread-note-summary" className="scrollbar-visible max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-2 font-sans text-caption text-muted-foreground">{item.summary}</pre>
          </AgentDisclosure>
        </>
      ) : null}
    </div>
  );
}

/**
 * One turn of the conversation, drawn the way the library's chat example draws one: the person's
 * message, then one message of the agent's holding everything the turn produced in the order it
 * happened — the plan, the calls, the approvals, the changes, the reply. Each row is drawn by
 * `ThreadItem`; tool calls that ran one after another are drawn together by `TurnActivity`.
 */
/** The source of a fenced block, as Markdown hands it over: text, with the one newline it adds. */
/**
 * A block that grows into place. A code block that appeared at its full height in one frame would
 * move everything under it, and with the end of the reply held at the bottom of the box that is a
 * jump of the whole reply. The rows go from nothing to the block's own height, so a block that is
 * still being written keeps growing after it has arrived.
 */
function GrowingBlock({ children }: { children: ReactNode }) {
  const reduce = useReducedMotion() ?? false;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setOpen(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  if (reduce) return <>{children}</>;
  return (
    <div className={cn("grid transition-[grid-template-rows] duration-200 ease-out", open ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}>
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

/** Opens the picture preview; the lightbox itself is rendered once, by the page. */
const ImagePreviewContext = createContext<(src: string, alt: string, path?: string) => void>(() => {});
/** The open conversation's folder, for a row that has to read a file again (an old image read). */
const ConversationCwdContext = createContext<string>("");

/**
 * Opens the review panel on a source, from anywhere in the thread. A context rather than a
 * callback passed down: the change card is drawn several rows deep inside memoized turns, and the
 * one thing it needs from the page is this.
 */
const OpenReviewContext = createContext<(source: ReviewSource, focusPath?: string) => void>(() => {});
const OpenFileContext = createContext<(filePath: string) => void>(() => {});
const AskAnswerContext = createContext<(askId: string, answers: AskCardAnswer[], cancelled?: boolean) => Promise<void>>(
  async () => {},
);
const WidgetSendContext = createContext<(text: string) => void>(() => {});

/** Known command, skill, and sub-agent names so sent pills match the composer's chip. */
const InvocationCatalogContext = createContext<{
  commands: ReadonlySet<string>;
  skills: ReadonlySet<string>;
  subagents: ReadonlySet<string>;
}>({
  commands: new Set(["init", "compact", "goal", "computer", "browser", "team"]),
  skills: new Set(),
  subagents: new Set(),
});

const BUILTIN_COMMAND_LABEL: Record<string, string> = {
  browser: "cmdBrowser",
  team: "cmdTeam",
  computer: "cmdComputer",
  goal: "cmdGoal",
  compact: "cmdCompact",
  init: "cmdInit",
};

const BUILTIN_COMMAND_DESC: Record<string, string> = {
  browser: "cmdBrowserDesc",
  team: "cmdTeamDesc",
  computer: "cmdComputerDesc",
  goal: "cmdGoalDesc",
  compact: "cmdCompactDesc",
  init: "cmdInitDesc",
};

function UserMessageBody({ text }: { text: string }) {
  const { t } = useI18n();
  const catalog = useContext(InvocationCatalogContext);
  const trimmed = text.trim();
  const cmdMatch = /^(\/([A-Za-z0-9._-]+))(?:\s+([\s\S]*))?$/.exec(trimmed);
  const skillMatch = !cmdMatch ? /^(\$([A-Za-z0-9._-]+))(?:\s+([\s\S]*))?$/.exec(trimmed) : null;
  const subagentMatch = !cmdMatch && !skillMatch ? /^(@agent:([A-Za-z0-9-]+))(?:\s+([\s\S]*))?$/.exec(trimmed) : null;
  const invocation = cmdMatch && catalog.commands.has(cmdMatch[2])
    ? {
        kind: "command" as const,
        label: BUILTIN_COMMAND_LABEL[cmdMatch[2]] ? t(BUILTIN_COMMAND_LABEL[cmdMatch[2]]) : cmdMatch[2],
        name: cmdMatch[2],
        rest: cmdMatch[3] ?? "",
      }
    : skillMatch && catalog.skills.has(skillMatch[2])
      ? { kind: "skill" as const, label: skillMatch[2], name: skillMatch[2], rest: skillMatch[3] ?? "" }
      : subagentMatch && catalog.subagents.has(subagentMatch[2])
        ? { kind: "subagent" as const, label: subagentMatch[2], name: subagentMatch[2], rest: subagentMatch[3] ?? "" }
        : null;
  if (!invocation) return <>{text}</>;
  return (
    <span className="inline-flex flex-wrap items-baseline gap-1.5 whitespace-pre-wrap">
      <span className="inline-flex items-center gap-1 self-center rounded-full bg-background/15 px-2.5 py-0.5 text-caption font-medium">
        <SlashKindIcon
          name={invocation.name}
          skill={invocation.kind === "skill"}
          subagent={invocation.kind === "subagent"}
          className="size-3.5 shrink-0"
        />
        <span>{invocation.label}</span>
      </span>
      {invocation.rest ? <span>{invocation.rest}</span> : null}
    </span>
  );
}

/** A command as the `/` panel lists it. */
interface SlashCommand {
  value: string;
  label: string;
  description?: string;
  source?: string;
}

function commandItems(rows: ReadonlyArray<{ name: string; description?: string; argumentHint?: string; source?: string }>): SlashCommand[] {
  return rows.map((row) => ({
    value: row.name, label: row.name, description: row.description || row.argumentHint || "", source: row.source,
  }));
}

/** A picture in the conversation: a press opens it centred, at its own size. */
function PreviewImage({ src, alt, path, className }: { src: string; alt: string; path?: string; className?: string }) {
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

/** The picture, centred over the page; Escape, the backdrop or the close button puts it away. */
function ImageLightbox({ picture, onClose }: {
  picture: { src: string; alt: string } | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <CenterMorphModal open={Boolean(picture)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <CenterMorphModalContent
        ariaLabel={picture?.alt || t("imagePreview")}
        className="w-auto max-w-none border-0 bg-transparent p-0 shadow-none"
        backdropClassName="bg-background/80"
      >
        {picture ? (
          <img
            data-testid="image-preview"
            src={picture.src}
            alt={picture.alt}
            referrerPolicy="no-referrer"
            className="max-h-[80vh] max-w-[88vw] rounded-lg object-contain"
          />
        ) : null}
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}

/**
 * How the Markdown of a reply is drawn. A fenced block is the library's code block, with the
 * language and a copy button; anything else is drawn as Markdown draws it. While a reply is being
 * written a block grows into place (`grow`), so that it does not move the reply in one frame.
 */
const markdownComponents = (grow: boolean) => createMarkdownComponents({
  wrapBlock: grow ? (node) => <GrowingBlock>{node}</GrowingBlock> : undefined,
  isBlockElement: (node) => (node as { type?: unknown }).type === GrowingBlock,
  onCopy: (text) => bridge()?.clipboardWriteText?.(text) ?? Promise.reject(new Error("no clipboard")),
  renderImage: ({ src, alt }) => (
    <PreviewImage src={String(src ?? "")} alt={alt ?? ""} className="max-h-80 max-w-full rounded-lg border border-border object-contain" />
  ),
});

/** The Markdown of a reply that is read back, and of one that is being written. */
const markdownCode = markdownComponents(false);
const markdownCodeLive = markdownComponents(true);

type ToolRow = Extract<Item, { kind: "tool" }>;
type ReasoningRow = Extract<Item, { kind: "reasoning" }>;

/** The review facts of a tool event, if it carries any: only the known shapes travel to a row. */
function reviewMetaOf(value: unknown): ToolRow["review"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const count = (key: string): number => (typeof record[key] === "number" && Number.isFinite(record[key]) ? record[key] as number : 0);
  return {
    ...(typeof record.model === "string" && record.model ? { model: record.model } : {}),
    ...(typeof record.provider === "string" && record.provider ? { provider: record.provider } : {}),
    durationMs: count("durationMs"),
    inputTokens: count("inputTokens"),
    cachedTokens: count("cachedTokens"),
    outputTokens: count("outputTokens"),
    ...(typeof record.verdict === "string" ? { verdict: record.verdict } : {}),
  };
}

/** Why a write was refused for what had not been read; absent when the call was not such a refusal. */
function readBeforeWriteOf(value: unknown): ToolRow["readBeforeWrite"] | undefined {
  const raw = (value as { readBeforeWrite?: unknown } | null)?.readBeforeWrite;
  return raw === "unread" || raw === "changed" ? raw : undefined;
}

/**
 * The path a refused write names, made safe to put into a message the person is about to send. The
 * name comes from the model, so it is flattened to one line of printable text and cut short: a path
 * cannot carry anything else into the prompt that way.
 */
function promptPath(target: string | undefined): string {
  return (target ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
}

/** The diff facts of a write/edit tool event, if it carries any: only known shapes reach the row. */
function diffMetaOf(value: unknown): ToolRow["diff"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.hunks)) return undefined;
  const count = (key: string): number => (typeof record[key] === "number" && Number.isFinite(record[key]) && record[key] as number > 0 ? Math.floor(record[key] as number) : 0);
  const hunks: NonNullable<ToolRow["diff"]>["hunks"] = [];
  for (const raw of record.hunks) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const hunk = raw as Record<string, unknown>;
    const lines = Array.isArray(hunk.lines) ? hunk.lines.filter((line): line is string => typeof line === "string") : [];
    if (!lines.length) continue;
    hunks.push({
      oldStart: count("oldStart"), oldLines: count("oldLines"),
      newStart: count("newStart"), newLines: count("newLines"),
      lines,
    });
  }
  if (!hunks.length) return undefined;
  return {
    ...(typeof record.path === "string" && record.path ? { path: record.path } : {}),
    additions: count("additions"), deletions: count("deletions"),
    truncated: record.truncated === true, hunks,
  };
}

/** A bounded tool diff flattened into the lines `FileDiff` draws, with old/new line numbers. */
function diffLinesOf(diff: NonNullable<ToolRow["diff"]>): FileDiffLine[] {
  const lines: FileDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  diff.hunks.forEach((hunk, hunkIndex) => {
    oldLine = hunk.oldStart;
    newLine = hunk.newStart;
    hunk.lines.forEach((raw, lineIndex) => {
      const marker = raw[0];
      const content = raw.slice(1);
      const id = `${hunkIndex}:${lineIndex}`;
      if (marker === "+") {
        lines.push({ id, type: "added", newLine, content });
        newLine += 1;
      } else if (marker === "-") {
        lines.push({ id, type: "removed", oldLine, content });
        oldLine += 1;
      } else {
        lines.push({ id, type: "context", oldLine, newLine, content });
        oldLine += 1;
        newLine += 1;
      }
    });
  });
  return lines;
}

/** What kind of step a call is, from the tool's name. */
type StepKind = "read" | "write" | "edit" | "command" | "search" | "fetch" | "web" | "mcp" | "review" | "other";

function stepKind(name: string): StepKind {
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
function stepTarget(item: ToolRow): string {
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
function stepPhrase(item: ToolRow, t: Translate, running: boolean): string {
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
function stepLine(item: ToolRow, t: Translate): string {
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
function groupSummary(tools: ToolRow[], t: Translate): string {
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

function StepIcon({ status }: { status: ToolStatus }) {
  if (status === "running") return <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />;
  if (status === "success") return <CircleCheck className="size-3" aria-hidden="true" />;
  if (status === "concerns") return <CircleAlert className="size-3 text-pen-orange" aria-hidden="true" />;
  if (status === "stopped") return <Ban className="size-3" aria-hidden="true" />;
  return <CircleX className="size-3 text-pen-pink" aria-hidden="true" />;
}

/** The triangle of a row that opens downward: it points along the row while it is closed, and down while it is open. */
function RowTriangle({ open }: { open: boolean }) {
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
const STEP_LINE = "group flex h-7 min-w-0 w-full items-center gap-1.5 rounded-full px-1 text-left text-muted-foreground outline-none transition-colors hover:text-foreground  ";

/**
 * One call, as one line: what it did and what it worked on, with its output folded under it. A row
 * with nothing to open is the line alone.
 *
 * A line that does not fit is cut short, and nothing floats over the conversation to say the rest:
 * the row opens instead, and what the line could not carry is the first thing in its panel — the
 * command itself for a command, the whole sentence for anything else.
 */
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

function StepRow({ item }: { item: ToolRow }) {
  const { t } = useI18n();
  const sendPrompt = useContext(WidgetSendContext);
  const running = item.status === "running";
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
          <span>{item.readBeforeWrite === "unread" ? t("readBeforeWriteUnread") : t("readBeforeWriteChanged")}</span>
          {item.target ? (
            <button
              type="button"
              data-testid="step-read-before-write-action"
              className="underline underline-offset-2 outline-none"
              onClick={() => sendPrompt(t("readBeforeWriteAsk", { path: promptPath(item.target) }))}
            >
              {t("readBeforeWriteAction")}
            </button>
          ) : null}
        </p>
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
}

/**
 * Calls that ran one after another, as one line that opens into them. While one is running the line
 * says what it is doing and how long the group has taken; when the last one is over it says what
 * the group did, and folds. An approval the person has not answered keeps the group open: folding
 * it away would hide the question the turn is waiting on.
 */
/** Whether a run of steps is still the active trailing stretch of an in-progress turn. */
function isActiveStepRun(items: readonly Item[], run: { at: number; rows: readonly { index: number }[] }, activeTurn: boolean): boolean {
  if (!activeTurn) return false;
  const after = (run.rows[run.rows.length - 1]?.index ?? run.at - 1) + 1;
  for (let i = after; i < items.length; i += 1) {
    // A steered message is a marker inside the running turn, like the totals: it does not end the
    // stretch of work the turn is still doing.
    if (items[i].kind !== "stats" && items[i].kind !== "user") return false;
  }
  return true;
}

function StepGroup({ rows, onApprove, showThinking, active = false }: {
  rows: { item: Item }[];
  onApprove: (id: string, allow: boolean) => Promise<void>;
  /** A thought inside the stretch is drawn in its panel, and folds with it like every other row. */
  showThinking: boolean;
  /** True while the enclosing turn is still executing this trailing stretch of work. */
  active?: boolean;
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
            : <ThreadItem key={item.id} item={item} live={active && rowIndex === rows.length - 1}
                onApprove={onApprove} showThinking={showThinking} />))}
        </div>
      </AgentDisclosure>
    </div>
  );
}

/** A line that says what the turn is doing now, with nothing to open. */
function StatusLine({ text, busy = false }: { text: string; busy?: boolean }) {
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
function ThoughtRow({ item, current, show }: { item: ReasoningRow; current: boolean; show: boolean }) {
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
  if (!show) return thinking ? <StatusLine text={t("thinkingFor", { duration: durationText(seconds, t) })} /> : null;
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

/**
 * What a scheduled task left in the assistant's conversation: the prompt it was given on the line,
 * and what came back folded under it. A run that failed says why where the reply would be. The
 * panel starts with the whole prompt, since the line carries only as much of it as fits.
 */
function ScheduledRow({ item }: { item: Extract<Item, { kind: "scheduled" }> }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="scheduled-run" data-ok={item.ok ? "true" : "false"} data-open={open ? "true" : "false"} className="w-full">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={STEP_LINE}>
        <span className="grid size-3.5 shrink-0 place-items-center">
          {item.ok
            ? <CalendarClock className="size-3" aria-hidden="true" />
            : <CircleAlert className="size-3 text-pen-pink" aria-hidden="true" />}
        </span>
        <span data-line className="min-w-0 shrink-0 text-caption">
          {item.ok ? t("scheduledRun") : t("scheduledRunFailed")}
        </span>
        <RowTriangle open={open} />
        <span className="min-w-0 truncate text-caption text-tertiary">{item.prompt}</span>
      </button>
      <AgentDisclosure open={open} className="grid min-w-0 grid-cols-1 gap-1 px-1">
        <p data-testid="scheduled-prompt" className="whitespace-pre-wrap break-words border-l border-border pl-2 text-caption text-muted-foreground">
          {item.prompt}
        </p>
        {item.error ? (
          <p data-testid="scheduled-error" className="border-l border-border pl-2 text-caption text-pen-pink">{item.error}</p>
        ) : null}
        {item.reply ? (
          <div data-testid="scheduled-reply" className="prose prose-sm max-w-none break-words [overflow-wrap:anywhere] border-l border-border pl-2 dark:prose-invert">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownCode}>{item.reply}</ReactMarkdown>
          </div>
        ) : null}
      </AgentDisclosure>
    </div>
  );
}

/**
 * A sub-agent the turn started, as one line: which one ran, what it was asked to do, and how it
 * stands — running until it has ended, then how it ended and nothing more. What it did is in the
 * side panel, which the line opens: a line of this conversation is not where a second one fits.
 */
function SubagentCard({ item }: { item: SubagentRow }) {
  const { t } = useI18n();
  const { open } = useSubagents();
  const status = t(subagentStatusKey(item.status));
  return (
    <button
      type="button"
      data-testid="subagent-card"
      data-agent-id={item.agentId}
      data-status={item.status}
      onClick={() => open(item.agentId)}
      aria-label={`${item.name}: ${status}`}
      className={STEP_LINE}
    >
      <span className="grid size-3.5 shrink-0 place-items-center"><SubagentMark status={item.status} /></span>
      <span className="shrink-0 text-caption">{item.name}</span>
      <span data-line className="min-w-0 truncate text-caption text-tertiary">{item.description}</span>
      <span
        data-testid="subagent-card-status"
        className={cn("shrink-0 text-caption", item.status === "failed" ? "text-pen-pink" : "text-muted-foreground")}
      >
        {status}
      </span>
    </button>
  );
}

/**
 * One message of the person's: its bubble, the pictures it carried, and the actions that belong to
 * it. Drawn for the message that opens a turn and, inside that turn, for a message steered into it
 * while it was running.
 */
/** A message from a Lead or Worker: attributed, not the person's own bubble, and openable. */
function TeamMessageRow({ user }: { user: Extract<Item, { kind: "user" }> }) {
  const { t } = useI18n();
  const sender = user.sender ?? {};
  const who = [sender.role, sender.label && sender.label.toLowerCase() !== String(sender.role ?? "").toLowerCase() ? sender.label : ""]
    .filter(Boolean).join(" · ");
  const openSessionId = sender.sessionId;
  return (
    <div
      data-testid={`team-message-${user.from ?? "team"}`}
      data-from={user.from}
      className="w-full min-w-0 rounded-xl border border-border bg-muted/40 px-3 py-2"
    >
      <div className="flex min-w-0 items-center gap-2 text-caption text-tertiary">
        <UsersRound className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {user.from === "worker" ? t("teamFromWorker", { who: who || t("teamWorker") }) : t("teamFromLead")}
        </span>
        {openSessionId && user.from === "worker" ? (
          <Button
            size="sm"
            variant="ghost"
            data-testid="team-message-open-worker"
            className="h-6 shrink-0 px-1.5 text-caption"
            onClick={() => window.dispatchEvent(new CustomEvent("nexon:open-session", { detail: { id: openSessionId } }))}
          >
            {t("teamOpenWorker")}
          </Button>
        ) : null}
      </div>
      <div className="prose prose-sm mt-1 max-w-none break-words text-body leading-relaxed text-foreground [overflow-wrap:anywhere] dark:prose-invert">
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownCode}>
          {teamMessageBody(user.text)}
        </ReactMarkdown>
      </div>
    </div>
  );
}

/** The host prefix already appears in the row header; drop it from the rendered body. */
function teamMessageBody(text: string): string {
  const stripped = text.replace(/^\[From (?:Lead|Worker)[^\]]*\]\s*/, "");
  return stripped.trim() ? stripped : text;
}

const PersonMessage = memo(function PersonMessage({ user, attachments, sessionId, busy, onRetract }: {
  user: Extract<Item, { kind: "user" }>;
  /** Every attachment of the conversation, for the pictures a message carried. */
  attachments: Attachment[];
  sessionId: string | null;
  /** Whether the conversation is running a turn: a message cannot be taken back then. */
  busy: boolean;
  /** Takes this message back, when it is one that can be taken back on its own. */
  onRetract?: (n: number) => void;
}) {
  const { t } = useI18n();
  // The person's own message can be kept as text, the way a reply can.
  const messageText = user.text;
  const { copied, copy: copyMessage } = useCopy({
    text: messageText,
    onCopy: () => bridge()?.clipboardWriteText?.(messageText) ?? Promise.reject(new Error("no clipboard")),
  });
  // The pictures the person's message carried, looked up by the name the service kept.
  const pictures = useMemo(() => {
    if (!user.attachments?.length || !sessionId) return [];
    return user.attachments
      .map((name) => attachments.find((row) => row.name === name && row.kind === "image"))
      .filter((row): row is Attachment => row !== undefined);
  }, [user, attachments, sessionId]);
  // The message and its own actions under it, flush with the bubble's right edge. The wrapper is
  // what the hover is on: the actions show while the pointer is on the bubble or in the row right
  // under it, which is where it has to be to press one.
  return (
    <div className="group/msg flex w-full flex-col items-end">
      <Message from="user">
        <MessageBubble variant="solid">
          {/* The bubble's own surface and text colour come from its content: without it the
              message is plain text on the page, with no bubble in either theme. */}
          <MessageBubbleContent>
            {pictures.length > 0 ? (
              <div className="mb-1.5 flex flex-wrap gap-1.5">
                {pictures.map((row) => (
                  <PreviewImage
                    key={row.id}
                    src={`/api/sessions/${sessionId}/attachments/${encodeURIComponent(row.id)}`}
                    alt={row.name}
                    className="max-h-40 max-w-56 rounded-lg border border-border object-cover"
                  />
                ))}
              </div>
            ) : null}
            <MessageContent><UserMessageBody text={user.text} /></MessageContent>
          </MessageBubbleContent>
        </MessageBubble>
      </Message>
      {/* A message sent into the running turn says so under its bubble: what it is, and until
          the model has it, when it will be read. The line stays after that, so nothing moves
          when the message stops waiting. */}
      {user.steer === true ? (
        <p data-testid="steer-status" className="mt-1 text-caption text-tertiary">
          {user.steerPending === true ? t("steerPending") : t("steerLabel")}
        </p>
      ) : null}
      {/* What a person can do to their own message: keep its words, or take it back. Both are
          the message's own, so they appear with it and nowhere else; the row keeps its height
          while hidden, so nothing moves when the pointer arrives. A turn that is running must
          be stopped before a message can be taken back, so that one is not offered then.
          Starting again is not here: it belongs to the end of the turn, under its reply. */}
      <div className="flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100">
        <TooltipButton
          label={copied ? t("copiedMessage") : t("copyMessage")}
          variant="ghost"
          size="icon"
          data-testid="message-copy"
          onClick={() => void copyMessage()}
        >
          {copied ? <Check className="size-icon-xs" aria-hidden="true" /> : <Copy className="size-icon-xs" aria-hidden="true" />}
        </TooltipButton>
        {onRetract && typeof user.n === "number" ? (
          <TooltipButton
            label={t("retractMessage")}
            variant="ghost"
            size="icon"
            data-testid="message-retract"
            disabled={busy}
            onClick={() => onRetract(user.n as number)}
          >
            <Undo2 className="size-icon-xs" aria-hidden="true" />
          </TooltipButton>
        ) : null}
      </div>
    </div>
  );
});

/**
 * One turn of the conversation: the person's message, then one message of the agent's holding
 * everything the turn produced in the order it happened — the calls, the approvals, the changes,
 * the reply. Each row is drawn by `ThreadItem`; calls that ran one after another are drawn
 * together by `StepGroup`.
 *
 * It is memoized on its own props, and `threadTurns` hands back the same turn while nothing in it
 * changed: a long conversation is not redrawn from the top because its last reply grew.
 */
const TurnBlock = memo(function TurnBlock({ turn, sessionId, busy, current, attachments, onApprove, onRetract, onFork, lastUserMessage, showThinking }: {
  turn: ThreadTurn<Item>;
  sessionId: string | null;
  /** Whether the conversation is running a turn. */
  busy: boolean;
  /** Whether this is the turn the running turn is: the last one. */
  current: boolean;
  /** Every attachment of the conversation, for the pictures a message carried. */
  attachments: Attachment[];
  onApprove: (id: string, allow: boolean) => Promise<void>;
  /** Takes the person's own message back, by the number the service gave it. */
  onRetract?: (n: number) => void;
  /** Starts a new conversation from the end of this turn; the reason it was refused, if it was. */
  onFork?: (before?: number) => Promise<string | null>;
  /** The number of the last message the person sent, for what the end of a turn leaves out. */
  lastUserMessage: number;
  /** Whether a finished thought stays in the conversation as a line that opens. */
  showThinking: boolean;
}) {
  const { t } = useI18n();
  const user = turn.user;
  const shown = turn.rows;
  // The line under the reply: what this turn's calls used. Only the turn's last reply carries it,
  // and only once the turn is over.
  const stats = shown.find((row): row is StatsRow => row.kind === "stats");
  const lastReply = shown.reduce((last, row, index) => (row.kind === "assistant" ? index : last), -1);
  // What can be done to a reply belongs to the end of a turn: while the turn is running its newest
  // reply is not the end of it, and a row of actions under it would stand between that message and
  // whatever the turn does next.
  const turnOver = !(busy && current);
  const startedAt = user?.kind === "user" ? user.at : undefined;
  const hasChanges = shown.some((row) => row.kind === "changes" && row.files.length > 0);
  const lastReplyItem = lastReply >= 0 ? shown[lastReply] : undefined;
  const sources = useMemo(() => collectTurnSources(shown), [shown]);
  const turnFiles = useMemo(() => {
    const seen = new Map<string, { path: string; added: number; deleted: number }>();
    for (const row of shown) {
      // Only what a call actually changed: a refused or failed write changed nothing, and a path
      // it named may lead anywhere.
      if (row.kind !== "tool" || (row.name !== "write" && row.name !== "edit") || !row.target || row.status !== "success") continue;
      const held = seen.get(row.target) ?? { path: row.target, added: 0, deleted: 0 };
      held.added += row.diff?.additions ?? 0;
      held.deleted += row.diff?.deletions ?? 0;
      seen.set(row.target, held);
    }
    return [...seen.values()];
  }, [shown]);
  const showTurnActions = turnOver && lastReplyItem?.kind === "assistant";
  const showTurnStats = Boolean(stats && stats.endedAt !== undefined);
  const endFork = onFork && turnOver && user?.kind === "user" && typeof user.n === "number"
    ? {
        before: user.n < lastUserMessage ? user.n + 1 : undefined,
        disabled: busy,
        onFork,
      }
    : undefined;
  // What the turn did, as stretches of work: the calls it ran without an answer between them, with
  // the thoughts they had. Any stretch with more than one row — two calls, or a call with the
  // thought that led to it — folds into one line, so the same work never changes shape just
  // because it happened to contain one call. A lone call with no thought is drawn as itself.
  const runs = stepRuns(shown);
  const runAt = new Map(runs
    .filter((run) => run.rows.length > 1)
    .flatMap((run) => run.rows.map((row) => [row.index, run] as const)));
  return (
    <div
      className="flex flex-col gap-3"
      style={current ? undefined : { contentVisibility: "auto", containIntrinsicSize: "auto 260px" }}
    >
      {user?.kind === "user" ? (
        user.from
          ? <TeamMessageRow user={user} />
          : <PersonMessage user={user} attachments={attachments} sessionId={sessionId} busy={busy} onRetract={onRetract} />
      ) : null}
      {shown.length === 0 && busy && current ? (
        <Message from="assistant" animateIn={false}>
          <MessageContent className="w-full gap-2">
            <StatusLine text={t("phaseThinking")} busy />
          </MessageContent>
        </Message>
      ) : null}
      {shown.length > 0 ? (
        // A turn's rows arrive one after another, each with its own entrance, and a reply that is
        // still being written would be drawn under a block entrance's scale and translate, which
        // shows as ghosted text. The block itself never pops: playing it when the turn ends — just
        // as the person starts reading — made the whole answer grow from the corner at once.
        <Message from="assistant" animateIn={false}>
          <MessageContent className="w-full gap-2">
            {shown.map((item, index) => {
              // A message steered into the running turn stays inside the turn it was sent into,
              // drawn where it was sent. Taking it back on its own is refused: it goes with the
              // message that opened the turn.
              if (item.kind === "user") {
                return (
                  <div key={item.id} className="w-full min-w-0">
                    {item.from
                      ? <TeamMessageRow user={item} />
                      : <PersonMessage user={item} attachments={attachments} sessionId={sessionId} busy={busy} />}
                  </div>
                );
              }
              // The last row of the last turn is the one the turn is still producing.
              const live = busy && current && index === shown.length - 1;
              const run = runAt.get(index);
              if (run) {
                // A group is drawn once, where its first call happened.
                if (index !== run.at) return null;
                return (
                  <StepGroup key={`group-${item.id}`} rows={run.rows}
                    onApprove={onApprove} showThinking={showThinking} active={isActiveStepRun(shown, run, !turnOver)} />
                );
              }
              return (
                <div key={item.id} className="w-full min-w-0">
                  <ThreadItem
                    item={item}
                    // The last row of the last turn is the one the turn is still producing.
                    live={live}
                    onApprove={onApprove}
                    showThinking={showThinking}
                  />
                </div>
              );
            })}
            {/* The external pages this turn read: search hits and fetched URLs, listed once per turn
                with the library's Citations disclosure. A turn with no outside source shows nothing. */}
            {sources.length > 0 ? (
              <div data-testid="turn-sources">
                <Citations citations={sources.map((source) => (
                  source.url
                    ? { id: source.url, title: source.title, domain: sourceDomain(source.url), url: source.url }
                    : { id: `file:${source.path}`, title: source.title, icon: <FileCode2 className="size-3.5" /> }
                ))} />
              </div>
            ) : null}
            {/* A turn the folder had no snapshot for (an older conversation, say) still gets the
                same change card from the files its calls changed, so a file opens in Review. */}
            {turnOver && !hasChanges && turnFiles.length > 0 ? <ChangesCard files={turnFiles} /> : null}
            {turnOver && (showTurnActions || showTurnStats) ? (
              <TurnBottomBar
                stats={showTurnStats ? stats : undefined}
                startedAt={startedAt}
                replyText={showTurnActions ? lastReplyItem.text : undefined}
                fork={showTurnActions ? endFork : undefined}
              />
            ) : null}
          </MessageContent>
        </Message>
      ) : null}
    </div>
  );
});

/** Unified turn-end status bar (Plan A): copy/fork actions first on the left, then compact time/duration and diagnostic popover pill. */
function TurnBottomBar({ stats, startedAt, replyText, fork }: {
  stats?: StatsRow;
  startedAt?: number;
  replyText?: string;
  fork?: { before: number | undefined; disabled: boolean; onFork: (before?: number) => Promise<string | null> };
}) {
  const { t } = useI18n();
  const [forkReason, setForkReason] = useState<string | null>(null);
  return (
    <div className="mt-1 flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {replyText !== undefined ? (
          <TurnEndActions text={replyText} fork={fork} onForkError={setForkReason} />
        ) : null}
        {stats && replyText !== undefined ? (
          <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-border" />
        ) : null}
        {stats ? <TurnFooter stats={stats} startedAt={startedAt} inline /> : null}
      </div>
      {forkReason ? (
        <p data-testid="reply-fork-failed" className="text-caption text-pen-pink">{t("forkFailed", { error: forkReason })}</p>
      ) : null}
    </div>
  );
}

/** Turn-level reply actions placed inline at the end of the bottom status bar. */
function TurnEndActions({ text, fork, onForkError }: {
  text: string;
  fork?: { before: number | undefined; disabled: boolean; onFork: (before?: number) => Promise<string | null> };
  onForkError?: (reason: string | null) => void;
}) {
  const { t } = useI18n();
  const plain = useMemo(() => withoutPlanFence(text, false), [text]);
  const { copied, copy } = useCopy({
    text: plain,
    onCopy: () => bridge()?.clipboardWriteText?.(plain) ?? Promise.reject(new Error("no clipboard")),
  });
  return (
    <div className="inline-flex items-center gap-0.5 text-tertiary">
      <ResponseAction
        label={copied ? t("copiedMessage") : t("copyMessage")}
        onClick={() => void copy()}
      >
        {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
      </ResponseAction>
      {fork ? (
        <ResponseAction
          label={t("forkMessage")}
          testId="reply-fork"
          disabled={fork.disabled}
          onClick={() => { void fork.onFork(fork.before).then((reason) => onForkError?.(reason)); }}
        >
          <GitBranch className="size-3.5" aria-hidden="true" />
        </ResponseAction>
      ) : null}
    </div>
  );
}

/** The totals of one turn's model calls, as the reducer keeps them. */
type StatsRow = Extract<Item, { kind: "stats" }>;

/**
 * Shared 60-second visibility-aware clock for relative timestamps in `TurnFooter`: one timer for
 * the whole window, paused whenever the window is hidden so idle backgrounds wake zero timers.
 */
const minuteListeners = new Set<() => void>();
let minuteTimer: number | null = null;
let visibilityBound = false;

function notifyMinuteListeners(): void {
  for (const listener of minuteListeners) listener();
}

function syncMinuteTimer(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const shouldRun = minuteListeners.size > 0 && document.visibilityState === "visible";
  if (shouldRun && minuteTimer === null) {
    minuteTimer = window.setInterval(notifyMinuteListeners, 60_000);
  } else if (!shouldRun && minuteTimer !== null) {
    window.clearInterval(minuteTimer);
    minuteTimer = null;
  }
}

function useMinuteTick(): number {
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    const update = () => setTick(Date.now());
    minuteListeners.add(update);
    if (!visibilityBound && typeof document !== "undefined") {
      visibilityBound = true;
      document.addEventListener("visibilitychange", () => {
        syncMinuteTimer();
        if (document.visibilityState === "visible") notifyMinuteListeners();
      });
    }
    syncMinuteTimer();
    return () => {
      minuteListeners.delete(update);
      syncMinuteTimer();
    };
  }, []);
  return tick;
}

function formatTurnRelativeTime(endedSec: number, nowMs: number, locale: string, justNowText: string): string {
  const endedMs = endedSec * 1000;
  const diffSec = Math.max(0, Math.floor((nowMs - endedMs) / 1000));
  if (diffSec < 60) return justNowText;
  try {
    const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: locale === "fr" ? "short" : "narrow" });
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return rtf.format(-diffMin, "minute");
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return rtf.format(-diffHour, "hour");
    const diffDay = Math.floor(diffHour / 24);
    if (diffDay < 7) return rtf.format(-diffDay, "day");
    return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(endedMs);
  } catch {
    return new Date(endedMs).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }
}

function formatTurnFullTime(endedSec: number, locale: string): string {
  const endedMs = endedSec * 1000;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(endedMs);
  } catch {
    return new Date(endedMs).toLocaleString();
  }
}

/**
 * The quiet line under a reply: when the turn ended (relative time with full date-time on hover),
 * how long it took, and what it produced.
 */
function TurnFooter({ stats, startedAt, inline = false }: { stats: StatsRow; startedAt?: number; inline?: boolean }) {
  const { t, locale } = useI18n();
  const nowMs = useMinuteTick();
  const ended = stats.endedAt ?? 0;
  const seconds = startedAt !== undefined ? Math.max(0, ended - startedAt) : null;
  const rate = tokensPerSecond(stats.rateTokens, stats.streamMs);
  // How much of what this turn sent was read from the provider's cache rather than paid for again.
  const cached = stats.inputTokens > 0 ? Math.round((stats.cachedTokens / stats.inputTokens) * 100) : null;
  const relativeTime = ended > 0 ? formatTurnRelativeTime(ended, nowMs, locale, t("turnJustNow")) : null;
  const fullTime = ended > 0 ? formatTurnFullTime(ended, locale) : "";
  const compactPill: string[] = [];
  if (stats.outputTokens > 0) compactPill.push(formatTokenCount(stats.outputTokens));
  if (cached !== null) compactPill.push(`${cached}%`);
  if (compactPill.length === 0 && rate !== null) compactPill.push(`${rate} tok/s`);
  const hasDiagnostics = stats.outputTokens > 0 || rate !== null || cached !== null || stats.diverged > 0;

  const items: ReactNode[] = [];
  if (relativeTime) {
    items.push(
      <Tooltip key="time" content={fullTime} side="top">
        <span data-testid="turn-time" className="cursor-default transition-colors hover:text-foreground">
          {relativeTime}
        </span>
      </Tooltip>,
    );
  }
  if (seconds !== null) {
    items.push(
      <Tooltip key="took" content={t("turnTook", { duration: durationText(seconds, t) })} side="top">
        <span data-testid="turn-duration" className="cursor-default transition-colors hover:text-foreground">
          {compactDurationText(seconds)}
        </span>
      </Tooltip>,
    );
  }
  if (hasDiagnostics) {
    const speedNode = rate !== null ? (
      <span
        data-testid="turn-speed"
        data-approx={stats.rateApprox ? "true" : undefined}
        className="text-foreground"
      >
        {stats.rateApprox ? t("turnSpeedApprox", { rate }) : t("turnSpeed", { rate })}
      </span>
    ) : null;
    items.push(
      <MorphPopover key="diagnostics" className="inline-flex">
        <MorphPopoverTrigger>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="turn-diagnostics-trigger"
            className="h-5 gap-1.5 rounded-full border-border/80 bg-background/60 px-2 py-0 text-caption font-normal text-tertiary hover:text-foreground"
          >
            {compactPill.length > 0 ? <span>{compactPill.join(" · ")}</span> : null}
            {stats.diverged > 0 ? (
              <span className="font-medium text-pen-orange">!{stats.diverged}</span>
            ) : null}
          </Button>
        </MorphPopoverTrigger>
        <MorphPopoverContent side="top" align="start" sideOffset={6} className="w-60 p-2.5 text-caption">
          <p className="mb-1.5 font-medium text-foreground">{t("turnDiagnostics")}</p>
          <dl className="flex flex-col gap-1 tabular-nums">
            {seconds !== null ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-tertiary">{t("turnStatDuration")}</dt>
                <dd className="text-foreground">{durationText(seconds, t)}</dd>
              </div>
            ) : null}
            {stats.outputTokens > 0 ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-tertiary">{t("turnStatTokens")}</dt>
                <dd data-testid="turn-tokens" className="text-foreground">{t("turnTokens", { count: stats.outputTokens })}</dd>
              </div>
            ) : null}
            {speedNode ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-tertiary">{t("turnStatSpeed")}</dt>
                <dd>
                  {stats.rateApprox ? (
                    <Tooltip content={t("turnSpeedApproxHint")} side="left">
                      <span className="cursor-default underline decoration-dotted underline-offset-2">{speedNode}</span>
                    </Tooltip>
                  ) : speedNode}
                </dd>
              </div>
            ) : null}
            {cached !== null ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-tertiary">{t("turnStatCache")}</dt>
                <dd data-testid="turn-cache" className="text-foreground">{t("turnCacheHit", { percent: cached })}</dd>
              </div>
            ) : null}
            {stats.diverged > 0 ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-tertiary">{t("turnStatPrefix")}</dt>
                <dd data-testid="turn-prefix-changed" className="font-medium text-pen-orange">
                  {t("turnPrefixChanged", { count: stats.diverged })}
                </dd>
              </div>
            ) : null}
          </dl>
        </MorphPopoverContent>
      </MorphPopover>,
    );
  }
  return (
    <div
      data-testid="turn-footer"
      className={cn(
        "flex flex-wrap items-center gap-x-1.5 gap-y-1 text-caption tabular-nums text-tertiary",
        !inline && "px-1",
      )}
    >
      {items.map((node, idx) => (
        <span key={idx} className="inline-flex items-center gap-1.5">
          {idx > 0 ? <span aria-hidden="true" className="text-quaternary">·</span> : null}
          {node}
        </span>
      ))}
    </div>
  );
}

/** How tall a sub-agent's task is kept while it is folded: four lines or so. */
const TASK_FOLDED_HEIGHT = 72;

/**
 * What the sub-agent was asked, as the model wrote it. A task is Markdown — its title line, a
 * quote of the person's words, a list of what counts as done — so it is drawn the way a reply is,
 * not as the marks themselves (the user's mark of that, 2026-12-13: 「会有 > …-」). A long one is
 * folded to a few lines until the person opens it, and folds again when they close it.
 */
function SubagentTask({ text }: { text: string }) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const [open, setOpen] = useState(false);
  /**
   * Whether there is more than a folded box shows, decided from the words themselves — four lines
   * or a few hundred characters — not by measuring after the first paint. A measurement would set
   * the height after the component had already drawn at "auto", and every switch between
   * sub-agents would then play the fold: the task unrolled in full and shrank again. Animation is
   * for what the person does, never for a panel being opened.
   */
  const long = useMemo(() => text.length > 240 || text.split("\n").length > 4, [text]);
  const body = useMemo(() => (
    <div className="prose prose-sm max-w-none break-words pb-1 pl-2 [overflow-wrap:anywhere] dark:prose-invert">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownCode}>{text}</ReactMarkdown>
    </div>
  ), [text]);
  return (
    <div data-testid="subagent-task" data-open={open ? "true" : "false"} data-long={long ? "true" : "false"} className="w-full border-l border-border">
      <motion.div
        initial={false}
        animate={{ height: open || !long ? "auto" : TASK_FOLDED_HEIGHT }}
        // Eased rather than sprung: a sprung height overshoots, and a line shows again after it
        // had been folded away.
        transition={reduce ? { duration: 0 } : { duration: 0.2, ease: "easeOut" }}
        className="relative overflow-hidden"
      >
        {body}
        {/* The fold: the last line fades into the surface, so it reads as cut off rather than ended. */}
        <div
          aria-hidden="true"
          className={cn("pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-b from-transparent to-background transition-opacity", open ? "opacity-0" : "opacity-100")}
        />
      </motion.div>
      {long || open ? (
        <button
          type="button"
          aria-expanded={open}
          data-testid="subagent-task-toggle"
          onClick={() => setOpen(!open)}
          className={cn(STEP_LINE, "w-auto")}
        >
          <RowTriangle open={open} />
          <span>{open ? t("subagentTaskLess") : t("subagentTaskMore")}</span>
        </button>
      ) : null}
    </div>
  );
}

/** Nothing to approve: a sub-agent's record holds no question for the person. */
const answerNobody = async (): Promise<void> => {};

/**
 * What one sub-agent did, read-only, in the side panel: its task, then the rows of its work drawn
 * the way a turn of this conversation is drawn — the thoughts, the calls, the reply. The service
 * keeps the record and hands it over from a cursor, so it is read again while the sub-agent runs
 * and once more when it has ended, and then no more. The box keeps to the newest row while the
 * reader is at the end, and stops following when they scroll back.
 */
function SubagentTrace({ sessionId, agentId }: { sessionId: string | null; agentId: string }) {
  const { t } = useI18n();
  const status = useSubagents().rows.find((row) => row.agentId === agentId)?.status ?? "running";
  const running = status === "running";
  const [items, setItems] = useState<Item[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** How far into the record has been read: the number of its last line. */
  const cursor = useRef(0);
  // Another sub-agent, or another conversation, is another record: neither the rows nor the place
  // in it carry over.
  useEffect(() => {
    cursor.current = 0;
    setItems([]);
    setError(null);
  }, [sessionId, agentId]);
  useEffect(() => {
    if (!sessionId) return;
    let alive = true;
    let timer = 0;
    // One read at a time: a long record is read in parts, and a part still being read when the
    // next moment comes would ask for the same lines twice.
    let reading = false;
    const read = async (): Promise<void> => {
      if (reading) return;
      reading = true;
      try {
        // The record comes in parts; a full part means there is more, and it is read at once rather
        // than a moment later, so a long record opens whole.
        for (;;) {
          const before = cursor.current;
          const data = await api.subagentTrace(sessionId, agentId, before);
          if (!alive) return;
          cursor.current = data.cursor;
          setItems((current) => data.events.reduce((rows, event) => reduceEvent(rows, event, false), current));
          setError(null);
          if (!data.more || (data.cursor === before && data.events.length === 0)) break;
        }
      } catch (failure) {
        // Said where the rows would be. While the sub-agent runs the record is read again, and a
        // later read that works takes the line away.
        if (alive) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        reading = false;
      }
    };
    void read();
    // The last read is the one that follows the ending: it brings whatever the run wrote last.
    if (running) {
      timer = window.setInterval(() => {
        if (!document.hidden) void read();
      }, 800);
    }
    const onVisible = () => {
      if (running && !document.hidden) void read();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, [sessionId, agentId, running]);
  /** Whether the box keeps to the newest row; the reader scrolling back turns it off. */
  const following = useRef(true);
  const box = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node || !following.current) return;
    node.scrollTop = node.scrollHeight;
  }, [items]);
  // Once the run is over nothing of it is still arriving. A reply it left open — a run that was
  // stopped, or cut off — is shown whole, the way a turn's last reply is when the turn ends; a call
  // it left open cannot still be running, so it is settled the way a stopped turn settles one.
  const settled = useMemo(
    () => (running ? items : items.map((row) => (
      row.kind === "assistant" && row.live ? { ...row, live: false }
        : row.kind === "tool" && row.status === "running" ? { ...row, status: "stopped" as const }
          : row
    ))),
    [items, running],
  );
  const runs = stepRuns(settled);
  const runAt = new Map(runs
    .filter((run) => run.rows.length > 1)
    .flatMap((run) => run.rows.map((row) => [row.index, run] as const)));
  const task = settled.find((row) => row.kind === "user");
  return (
    <div
      ref={box}
      data-testid="subagent-trace"
      data-status={status}
      onScroll={(event) => {
        const node = event.currentTarget;
        following.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 24;
      }}
      className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-2"
    >
      {task?.kind === "user" ? <SubagentTask text={task.text} /> : null}
      {settled.map((item, index) => {
        // The task is said above, and the totals are this conversation's concern, not the panel's.
        if (item.kind === "user" || item.kind === "stats") return null;
        const run = runAt.get(index);
        // A group is drawn once, where its first call happened.
        if (run) {
          if (index !== run.at) return null;
          return (
            <StepGroup key={`group-${item.id}`} rows={run.rows}
              onApprove={answerNobody} showThinking active={isActiveStepRun(settled, run, running)} />
          );
        }
        return (
          <div key={item.id} className="w-full">
            <ThreadItem
              item={item}
              live={running && index === settled.length - 1}
              onApprove={answerNobody}
              // The panel is where the whole of the work is read: a thought is never folded away.
              showThinking
            />
          </div>
        );
      })}
      {running ? <StatusLine text={t("subagentRunning")} /> : null}
      {error ? (
        <p data-testid="subagent-trace-error" className="text-caption text-pen-pink">{t("subagentLoadFailed", { error })}</p>
      ) : null}
    </div>
  );
}

/**
 * The text a streaming reply shows. What has arrived is shown a little at a time, at a pace that
 * keeps up with what is waiting, so the text grows steadily and the tail keeps filling in after
 * the last piece has arrived (see `nextReveal`). Nothing is held back when the person asked for
 * less motion or the window is not in front.
 *
 * `live` only decides where the text starts: a reply that is being written starts empty and is
 * filled in from its first character, while one read back from a conversation is shown whole.
 */
function useRevealed(text: string, live: boolean): string {
  const reduce = useReducedMotion() ?? false;
  const [shown, setShown] = useState(live ? "" : text);
  const revealRef = useRef(startReveal(live ? 0 : text.length));
  const lastEmitRef = useRef(0);
  useEffect(() => {
    const whole = () => { revealRef.current = startReveal(text.length); setShown(text); };
    if (reduce || document.hidden || text.length <= revealRef.current.shown) { whole(); return; }
    let frame = 0;
    const tick = (now: number) => {
      const next = nextReveal(revealRef.current, text.length, now);
      revealRef.current = next;
      // Pace React state commits (~33ms) so streaming replies never trigger 60-120Hz Markdown AST allocations.
      const done = next.shown >= text.length;
      if (done || now - lastEmitRef.current >= 33) {
        lastEmitRef.current = now;
        setShown(text.slice(0, next.shown));
      }
      frame = !done ? requestAnimationFrame(tick) : 0;
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [text, reduce]);
  return shown;
}

/**
 * Split a streaming Markdown document into completed top-level blocks and a trailing active tail.
 * Keeping completed paragraphs/code blocks frozen prevents ReactMarkdown from re-parsing the
 * entire conversation reply on every streaming token.
 */
function splitStableMarkdownBlocks(markdown: string): { stable: string[]; tail: string } {
  if (markdown.length < 480) return { stable: [], tail: markdown };
  if (/\[[^\]]+\]\[[^\]]*\]/.test(markdown) || /^\s*\[[^\]]+\]:\s+\S+/m.test(markdown)) {
    return { stable: [], tail: markdown };
  }
  const lines = markdown.split("\n");
  const stable: string[] = [];
  let blockStart = 0;
  let fenceChar = "";
  let fenceLen = 0;
  let prevNonEmpty = "";
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    if (fenceChar) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      prevNonEmpty = line;
      continue;
    }
    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (openMatch) {
      fenceChar = openMatch[1][0];
      fenceLen = openMatch[1].length;
      prevNonEmpty = line;
      continue;
    }
    if (line.trim() !== "") {
      prevNonEmpty = line;
      continue;
    }
    // Look ahead past consecutive blank lines to inspect the start of the next block.
    let nextIdx = i + 1;
    while (nextIdx < lines.length && lines[nextIdx].trim() === "") nextIdx += 1;
    if (nextIdx >= lines.length) break;
    const nextLine = lines[nextIdx];
    const indented = /^(?: {2,}|\t)/.test(nextLine);
    const sameList = /^\s*(?:[-*+]|\d+[.)])\s/.test(prevNonEmpty) && /^\s*(?:[-*+]|\d+[.)])\s/.test(nextLine);
    const sameQuote = /^\s*>/.test(prevNonEmpty) && /^\s*>/.test(nextLine);
    const sameTable = /^\s*\|/.test(prevNonEmpty) && /^\s*\|/.test(nextLine);
    if (!indented && !sameList && !sameQuote && !sameTable) {
      const chunk = lines.slice(blockStart, i).join("\n").trim();
      if (chunk) stable.push(chunk);
      blockStart = nextIdx;
      i = nextIdx - 1;
    }
  }
  if (stable.length === 0) return { stable: [], tail: markdown };
  return { stable, tail: lines.slice(blockStart).join("\n") };
}

const StableMarkdownBlock = memo(function StableMarkdownBlock({ text }: { text: string }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownCode}>{text}</ReactMarkdown>;
});

/**
 * A reply, with what its Markdown makes of it. Parsing the Markdown is the costly part of drawing
 * a reply, so it is done once per text rather than once per render: while a reply streams, only
 * the trailing unclosed block is re-parsed while completed top-level blocks stay memoized.
 */
function ReplyRow({ item }: {
  item: Extract<Item, { kind: "assistant" }>;
}) {
  const text = useRevealed(item.text, item.live === true);
  const { plain, citations } = useMemo(
    () => ({ plain: withoutPlanFence(text, item.live === true), citations: answerCitations(text) }),
    [text, item.live],
  );
  const body = useMemo(() => {
    // Nexon: a reply is prose, and prose wraps. An address, a path or an unbroken run of characters
    // in it used to push the whole reply sideways into a scrollbar of its own; a fenced block keeps
    // its own lines (`white-space: pre`), so it still scrolls inside its own box.
    if (item.live) {
      const { stable, tail } = splitStableMarkdownBlocks(plain);
      if (stable.length > 0) {
        return (
          <div className="prose prose-sm max-w-none break-words [overflow-wrap:anywhere] dark:prose-invert [&>*+p]:mt-3">
            {stable.map((block, index) => (
              <StableMarkdownBlock key={index} text={block} />
            ))}
            {tail ? (
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownCodeLive}>{tail}</ReactMarkdown>
            ) : null}
          </div>
        );
      }
    }
    return (
      <div className="prose prose-sm max-w-none break-words [overflow-wrap:anywhere] dark:prose-invert">
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={item.live ? markdownCodeLive : markdownCode}>{plain}</ReactMarkdown>
      </div>
    );
  }, [plain, item.live]);
  return (
    <div className="w-full" data-testid="reply-row">
      {/* Turn-level copy and fork actions live in `TurnBottomBar` at the end of the turn status row;
          here `StreamingResponse` only shows a footer row when citations exist. */}
      <StreamingResponse
        status={item.live === true ? "streaming" : "complete"}
        sources={citations}
        showActions={citations.length > 0}
      >
        {body}
      </StreamingResponse>
    </div>
  );
}

function AskThreadItem({ item }: { item: Extract<Item, { kind: "ask" }> }) {
  const { t } = useI18n();
  const answerAsk = useContext(AskAnswerContext);
  return (
    <AskCard
      askId={item.askId}
      questions={item.questions}
      status={item.status}
      answers={item.answers}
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
      onSubmit={(id, answers) => answerAsk(id, answers, false)}
      onDismiss={(id) => answerAsk(id, [], true)}
    />
  );
}

function WidgetThreadItem({ item }: { item: Extract<Item, { kind: "widget" }> }) {
  const { t } = useI18n();
  const sendWidgetPrompt = useContext(WidgetSendContext);
  return (
    <WidgetFrame
      title={item.title}
      html={item.html}
      height={item.height}
      onSendPrompt={sendWidgetPrompt}
      labels={{
        interactiveBadge: t("widgetInteractive"),
        reset: t("widgetReset"),
      }}
    />
  );
}

function PlanThreadItem({ item }: { item: Extract<Item, { kind: "plan" }> }) {
  const { t } = useI18n();
  const sendPrompt = useContext(WidgetSendContext);
  return (
    <PlanCard
      id={item.planId}
      title={item.title}
      summary={item.summary}
      body={item.body}
      steps={item.steps}
      requestApproval={item.requestApproval}
      onSendPrompt={sendPrompt}
      labels={{
        badgePending: t("planCardPending"),
        badgeApproved: t("planCardApproved"),
        badgeRevise: t("planCardRevise"),
        badgeDismissed: t("planCardDismissed"),
        badgeInfo: t("planCardInfo"),
        stepsLabel: t("planCardSteps"),
        copy: t("planCardCopy"),
        copied: t("planCardCopied"),
        expand: t("planCardExpand"),
        approve: t("planCardApprove"),
        revise: t("planCardReviseAction"),
        dismiss: t("planCardDismiss"),
        revisePlaceholder: t("planCardRevisePlaceholder"),
        sendFeedback: t("planCardSendFeedback"),
        cancel: t("closeConfirmCancel"),
        approvePrompt: t("planCardApprovePrompt"),
        revisePromptPrefix: t("planCardRevisePromptPrefix"),
      }}
    />
  );
}

/**
 * One row of a turn. The turn's message wraps it (see `TurnBlock`); a row is only its own content.
 * It is memoized on its own props, so a turn whose reply is still streaming does not redraw the
 * rows above it.
 */
const ThreadItem = memo(function ThreadItem({ item, live, onApprove, showThinking = false }: {
  item: Item;
  /** Whether this is the row the running turn is producing right now. */
  live: boolean;
  onApprove: (id: string, allow: boolean) => Promise<void>;
  /** Whether a finished thought stays in the conversation as a line that opens. */
  showThinking?: boolean;
}) {
  const { t } = useI18n();
  if (item.kind === "reasoning") return <ThoughtRow item={item} current={live} show={showThinking} />;
  if (item.kind === "assistant") return <ReplyRow item={item} />;
  if (item.kind === "tool") return <StepRow item={item} />;
  if (item.kind === "scheduled") return <ScheduledRow item={item} />;
  if (item.kind === "subagent") return <SubagentCard item={item} />;
  if (item.kind === "ask") {
    return <AskThreadItem item={item} />;
  }
  if (item.kind === "widget") {
    return <WidgetThreadItem item={item} />;
  }
  if (item.kind === "plan") {
    return <PlanThreadItem item={item} />;
  }
  if (item.kind === "approval") {
    // A category the harness refuses in every mode has no "confirm this command" reason to give:
    // the card says it is refused for good instead, and offers no way to allow it.
    const reason = item.terminal ? t("approvalTerminal")
      : item.reason === "plan" ? t("approvalReasonPlan")
        : item.reason === "outside" ? t("approvalReasonOutside")
          : item.reason === "network" ? t("approvalReasonNetwork")
            : item.reason === "broad" ? t("approvalReasonBroad")
              : item.reason === "opaque" ? t("approvalReasonOpaque")
                : item.reason === "risky" ? t("approvalReasonRisky")
                  : item.reason === "dangerous" ? t("approvalReasonDangerous") : t("approvalReasonConfirm");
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
              {reason}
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
        onApprove={() => void onApprove(item.approvalId, true)}
        onDeny={() => void onApprove(item.approvalId, false)}
      />
    );
  }
  if (item.kind === "changes") {
    return <ChangesCard files={item.files} />;
  }
  if (item.kind === "note") {
    return <ThreadNote item={item} />;
  }
  // The person's messages — the one that opens a turn and any steered into it — are drawn by the
  // turn that holds them (`TurnBlock`); no other row is left.
  if (item.kind !== "receipt") return null;
  // A turn that ended without a reply says which way it ended, in the page's language. A person
  // stopping it is not a failure and is not drawn as one; the harness's own reason follows in a
  // quieter line when there is one.
  const heading = item.stopped ? t("turnStopped") : t("turnIncomplete");
  return (
    <div data-testid="thread-receipt" data-stopped={item.stopped ? "true" : undefined} data-error={item.error ? "true" : undefined}
      className={cn("flex flex-col gap-0.5 text-caption", item.stopped ? "text-tertiary" : "text-pen-pink")}>
      <span>{heading}</span>
      {item.detail && !item.stopped ? <span className="text-tertiary">{item.detail}</span> : null}
    </div>
  );
});

