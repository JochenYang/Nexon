import { isValidElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { motion, useReducedMotion } from "motion/react";
import {
  Archive,
  Bot,
  ChevronDown,
  ClipboardList,
  Download,
  FileCode2,
  FolderGit2,
  MoreHorizontal,
  PanelLeftClose,
  Paperclip,
  PenLine,
  Pin,
  Plus,
  Settings as SettingsIcon,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Unlock,
  X,
  type LucideIcon,
} from "lucide-react";
import { AgentActivity, type AgentActivityItem } from "@/components/agents/agent-activity";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { type CitationItem } from "@/components/agents/citations";
import { ContextMeter, type ContextSegment } from "@/components/agents/context-meter";
import { AgentProgress } from "@/components/agents/loading-states/agent-progress";
import { StreamingResponse } from "@/components/agents/streaming-response";
import { Message, MessageBubble, MessageContent } from "@/components/agents/message";
import { MessageScroller } from "@/components/agents/message-scroller";
import { PromptInput } from "@/components/agents/prompt-input";
import { TodoList, type TodoItem as TodoRow } from "@/components/agents/todo-list";
import { ToolApproval } from "@/components/agents/tool-approval";
import { ToolResult, ToolResultOutput } from "@/components/agents/tool-result";
import { FileDiff } from "@/components/agents/file-diff";
import { AnimatedSidebarProvider } from "@/components/motion/animated-sidebar";
import { Alert, AlertAction, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { escapeClaimed } from "@/lib/layers";
import { useLayoutSize } from "@/lib/layout";
import { codeLanguageOf, languageOf, patchToLines } from "@/lib/patch";
import { CodeBlock } from "@/components/agents/code-block";
import { threadTurns, type ThreadTurn } from "@/lib/thread-rows";
import { endsThought, newTrack, place, type Track } from "@/lib/conversation/adapter";
import { useAsync } from "./panels/shared";
import { Button } from "@/components/motion/button";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { Input } from "@/components/motion/input";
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
import { cn } from "@/lib/utils";
import { api, eventSource, type Attachment, type Overview, type ProviderRow, type SessionRow, type SessionState, type UiEvent } from "./api";
import { I18nProvider, resolveLocale, useI18n, type Locale } from "./i18n";
import { BrandMark, Splash } from "./Brand";
import { TitleBar, bridge } from "./TitleBar";
import { PANELS, SidePanel, usePanels, type PanelId } from "./panels";
import { PanelLauncher } from "./panels/launcher";
import { RightColumn } from "./panels/right-column";
import { Sidebar } from "./sidebar";
import { TerminalDock } from "./panels/terminal-dock";
import { AboutModal } from "./components/about-modal";
import { AddContextPanel, type AddContextSkill } from "./components/add-context-panel";
import { ModelPicker, ModelPickerButton } from "./components/model-picker";
import { SlashPanel, slashMatches } from "./components/slash-panel";
import { HelpModal } from "./components/help-modal";
import { TooltipButton } from "./components/tooltip-button";
import { SettingsWindow } from "./settings";
import { normalizeBase } from "./settings/pages/providers";
import { SchedulesView } from "./views/schedules";

type PermissionMode = "plan" | "confirm" | "autonomous" | "full";
const MODES: PermissionMode[] = ["plan", "confirm", "autonomous", "full"];
/** What one message may carry: the count and the size the attachment picker enforces. */
const MAX_ATTACHMENTS = 8;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** What each mode looks like in the composer: an icon, its name and the one line that says what it does. */
const MODE_ICONS: Record<PermissionMode, LucideIcon> = {
  plan: ClipboardList, confirm: ShieldCheck, autonomous: Bot, full: Unlock,
};
const MODE_NAMES = {
  plan: "modePlan", confirm: "modeConfirm", autonomous: "modeAutonomous", full: "modeFull",
} as const;
const MODE_HINTS = {
  plan: "modePlanHint", confirm: "modeConfirmHint", autonomous: "modeAutonomousHint", full: "modeFullHint",
} as const;

type ToolStatus = "running" | "success" | "error" | "denied" | "stopped";

/** One row of a turn's activity: a tool call with its state, or a reply the model wrote. */
type ActivityEntry = {
  id: string;
  kind: "tool" | "message";
  label: string;
  detail?: string;
  status?: ToolStatus;
  /** Which built-in tool ran: `bash`, `fetch` or `websearch`. */
  tool?: string;
  /** What a search looked for or what a fetch read, when it is one of those. */
  arg?: string;
};

/** A turn's activity card; `live` while the turn runs, so it stays expanded. */
type ActivityCard = {
  id: string;
  kind: "activity";
  live: boolean;
  entries: ActivityEntry[];
  startedAt: number;
  endedAt?: number;
};

type Item =
  | { id: string; kind: "user"; text: string; at?: number; fresh?: boolean }
  | { id: string; kind: "assistant"; text: string; live?: boolean; at?: number; fresh?: boolean }
  // What the model thought before an answer: as it arrived (`at` is when it began) or as the
  // journal kept it whole. `endedAt` is when the model moved on.
  | { id: string; kind: "reasoning"; text: string; at?: number; endedAt?: number }
  | { id: string; kind: "tool"; command: string; description?: string; output: string;
      status: ToolStatus;
      /** Which call this row is, from the event adapter; a call keeps one identity from start to end. */
      callId?: string;
      /** When the command began and ended, for how long it took. */
      startedAt?: number;
      endedAt?: number }
  // `source` says where the list came from: a snapshot when the folder has no Git, and then each
  // file's diff is this conversation's to give.
  | { id: string; kind: "changes"; files: { path: string; added: number; deleted: number }[]; source?: "snapshot" }
  // A line the page adds between the messages, saying what happened around them. Which kind it is
  // decides its words: the page translates them, so they are not the service's own English.
  | { id: string; kind: "note"; text: string; note?: "stall-warning" | "stall-stop" | "compacted" | "context-edited"; tokens?: number; summary?: string }
  // A line the harness adds when a turn ends some way other than with a reply. `stopped` marks the
  // ones the person ended; `detail` is the harness's own reason, for anyone who wants it.
  | { id: string; kind: "receipt"; text: string; error?: boolean; stopped?: boolean; detail?: string }
  | { id: string; kind: "approval"; approvalId: string; command: string; description?: string;
      reason?: string; status: "pending" | "approved" | "denied" }
  | ActivityCard;

let counter = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${counter++}`;

/** Closes the thought being streamed, if the turn still has one open, at `at`. */
function endThought(items: Item[], at: number): Item[] {
  const last = items[items.length - 1];
  if (!last || last.kind !== "reasoning" || last.endedAt !== undefined) return items;
  return [...items.slice(0, -1), { ...last, endedAt: at }];
}

/** Seconds since the epoch, the unit the event stream stamps its events with. */
const nowSeconds = () => Date.now() / 1000;

/** Where the running turn's activity card sits, or -1 when no turn is open. */
function liveActivityIndex(items: Item[]): number {
  for (let at = items.length - 1; at >= 0; at -= 1) {
    const item = items[at];
    if (item.kind === "activity" && item.live) return at;
  }
  return -1;
}

/** What a search looked for, or what address a fetch read: the built-in tools name it in their arguments. */
function toolTarget(args: { query?: string; url?: string }): string | undefined {
  const named = typeof args.query === "string" ? args.query : typeof args.url === "string" ? args.url : "";
  return named.trim() ? named.trim() : undefined;
}

/** Appends a row to the running turn's card, opening one when the turn has none yet. */
function addActivity(items: Item[], entry: ActivityEntry, at: number): Item[] {
  const index = liveActivityIndex(items);
  if (index < 0) {
    return [...items, { id: nextId("act"), kind: "activity", live: true, entries: [entry], startedAt: at }];
  }
  const card = items[index] as ActivityCard;
  const next = items.slice();
  next[index] = { ...card, entries: [...card.entries, entry] };
  return next;
}

/** Settles the tool row that is still running, which is the one `tool_end` just finished. */
function settleActivity(items: Item[], status: ToolStatus): Item[] {
  const index = liveActivityIndex(items);
  if (index < 0) return items;
  const card = items[index] as ActivityCard;
  const entries = card.entries.slice();
  for (let at = entries.length - 1; at >= 0; at -= 1) {
    if (entries[at].status === "running") {
      entries[at] = { ...entries[at], status };
      break;
    }
  }
  const next = items.slice();
  next[index] = { ...card, entries };
  return next;
}

/** Folds the turn's card once the turn is over. */
function closeActivity(items: Item[], at: number): Item[] {
  const index = liveActivityIndex(items);
  if (index < 0) return items;
  const card = items[index] as ActivityCard;
  const next = items.slice();
  next[index] = { ...card, live: false, endedAt: at };
  return next;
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
  if (endsThought(ev.type)) items = endThought(items, at);
  switch (ev.type) {
    case "user":
      return [...items, { id: nextId("u"), kind: "user", text: String(ev.text ?? ""), at: ev.at, fresh: live }];
    case "assistant":
      return [...items, { id: nextId("a"), kind: "assistant", text: String(ev.text ?? ""), at: ev.at, fresh: live }];
    case "reasoning_delta": {
      // The thought arrives in pieces; they make one block where the thought happened.
      const delta = String(ev.delta ?? "");
      const last = items[items.length - 1];
      if (last && last.kind === "reasoning" && last.endedAt === undefined) {
        return [...items.slice(0, -1), { ...last, text: last.text + delta }];
      }
      return [...items, { id: nextId("th"), kind: "reasoning", text: delta, at }];
    }
    case "reasoning":
      // A reload brings the thought whole, before the reply it preceded; the journal says when it
      // began and ended, so the block can still say how long it took.
      return [...items, { id: nextId("th"), kind: "reasoning", text: String(ev.text ?? ""), at: typeof ev.startedAt === "number" ? ev.startedAt : ev.at, endedAt: ev.at }];
    case "text": {
      const delta = String(ev.delta ?? "");
      const last = items[items.length - 1];
      if (last && last.kind === "assistant" && last.live) {
        const copy = items.slice(0, -1);
        return [...copy, { ...last, text: last.text + delta }];
      }
      // A new block of prose is one more thing the turn did; its card records it.
      const withActivity = addActivity(items, { id: nextId("act-msg"), kind: "message", label: "" }, at);
      return [...withActivity, { id: nextId("a"), kind: "assistant", text: delta, live: true, fresh: live }];
    }
    case "model_call": {
      const last = items[items.length - 1];
      if (last && last.kind === "assistant" && last.live) {
        return [...items.slice(0, -1), { ...last, live: false }];
      }
      return items;
    }
    case "tool_start": {
      const args = (ev.args ?? {}) as { command?: string; description?: string; query?: string; url?: string };
      const command = String(args.command ?? "");
      const withActivity = addActivity(items, {
        id: nextId("act-tool"), kind: "tool", label: String(args.description ?? ""),
        detail: command, status: "running", tool: String(ev.name ?? "bash"), arg: toolTarget(args),
      }, at);
      return [...withActivity, {
        id: nextId("t"), kind: "tool", command, callId: ev.callId as string | undefined, startedAt: at,
        description: args.description, output: "", status: "running",
      }];
    }
    case "tool_output": {
      const last = items[items.length - 1];
      if (last && last.kind === "tool") {
        return [...items.slice(0, -1), { ...last, output: last.output + String(ev.delta ?? "") }];
      }
      return items;
    }
    case "tool_end": {
      const status: ToolStatus = ev.status === "denied" ? "denied"
        : ev.status === "stopped" ? "stopped"
          : ev.ok === false ? "error" : "success";
      const args = (ev.args ?? {}) as { command?: string; description?: string; query?: string; url?: string };
      const command = String(args.command ?? "");
      const last = items[items.length - 1];
      const base = last && last.kind === "tool"
        ? settleActivity(items, status)
        : addActivity(items, {
          id: nextId("act-tool"), kind: "tool", label: String(args.description ?? ""),
          detail: command, status, tool: String(ev.name ?? "bash"), arg: toolTarget(args),
        }, at);
      const tail = base[base.length - 1];
      if (tail && tail.kind === "tool") {
        return [...base.slice(0, -1), {
          ...tail,
          output: String(ev.output ?? tail.output),
          status,
          endedAt: at,
        }];
      }
      return [...base, {
        id: nextId("t"), kind: "tool", command,
        output: String(ev.output ?? ""), status, callId: ev.callId as string | undefined, endedAt: at,
      }];
    }
    case "tool": {
      const args = (ev.args ?? {}) as { command?: string; description?: string; query?: string; url?: string };
      const command = String(args.command ?? "");
      const status: ToolStatus = ev.ok === false ? "error" : "success";
      const withActivity = addActivity(items, {
        id: nextId("act-tool"), kind: "tool", label: String(args.description ?? ""),
        detail: command, status, tool: String(ev.name ?? "bash"), arg: toolTarget(args),
      }, at);
      return [...withActivity, {
        id: nextId("t"), kind: "tool",
        command,
        description: args.description,
        output: String(ev.output ?? ""),
        status,
      }];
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
    case "compaction":
      return [...items, {
        id: nextId("n"), kind: "note", text: "", note: "compacted", summary: String(ev.summary ?? ""),
      }];
    case "turn_end": {
      const status = String(ev.status ?? "");
      const closed = closeActivity(items, at);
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
      return closeActivity(items, at);
    case "approval_request":
      return [...items, {
        id: nextId("p"), kind: "approval", approvalId: String(ev.id ?? ""),
        command: String(ev.command ?? ""), description: String(ev.description ?? ""),
        reason: String(ev.reason ?? "confirm"), status: "pending",
      }];
    case "approval_result": {
      const id = String(ev.id ?? "");
      const status = ev.allow === true ? "approved" : "denied";
      return items.map((item) =>
        item.kind === "approval" && item.approvalId === id ? { ...item, status } : item);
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

/** The transcript's own role names, as the context meter's segments show them. */
function contextKindLabel(kind: string, t: Translate): string {
  switch (kind) {
    case "user": return t("contextKindUser");
    case "assistant": return t("contextKindAssistant");
    case "call": return t("contextKindCall");
    case "result": return t("contextKindResult");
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
 * no closing mark yet, so it goes too — it is the tail of the text.
 */
function withoutPlanFence(text: string): string {
  const kept: string[] = [];
  let open: { marker: string; plan: boolean } | null = null;
  for (const line of text.split("\n")) {
    if (open) {
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
      const closes = Boolean(close) && close![1][0] === open.marker[0] && close![1].length >= open.marker.length;
      if (!open.plan) kept.push(line);
      if (closes) open = null;
      continue;
    }
    const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      open = { marker: fence[1], plan: /^\s*todo\s*$/.test(fence[2]) };
      if (!open.plan) kept.push(line);
      continue;
    }
    kept.push(line);
  }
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
type TurnPhase = "thinking" | "executing" | "approval";

/**
 * The turn's phase from its rows, for the wait shown until the turn has produced anything of its
 * own: a command waiting for the person comes first, then a command running; with none of these
 * the model is thinking. A reply being written needs no label: the words are the sign.
 */
function turnPhase(rows: Item[]): TurnPhase {
  if (rows.some((row) => row.kind === "approval" && row.status === "pending")) return "approval";
  if (rows.some((row) => row.kind === "tool" && row.status === "running")) return "executing";
  return "thinking";
}

const PHASE_LABEL = {
  thinking: "phaseThinking",
  executing: "phaseExecuting",
  approval: "phaseApproval",
} as const;

/**
 * One turn's activity: what it ran, in order, with the state each call ended in. While the turn
 * runs its title says what the turn is doing; once over it folds into a summary.
 */
function TurnActivity({ card }: { card: ActivityCard }) {
  const { t } = useI18n();
  const [elapsed, setElapsed] = useState(() => Math.max(0, nowSeconds() - card.startedAt));

  useEffect(() => {
    if (!card.live) {
      setElapsed(Math.max(0, (card.endedAt ?? nowSeconds()) - card.startedAt));
      return;
    }
    const timer = window.setInterval(
      () => setElapsed(Math.max(0, nowSeconds() - card.startedAt)), 500,
    );
    return () => window.clearInterval(timer);
  }, [card.live, card.startedAt, card.endedAt]);

  // The card holds the turn's tool calls, each as the library's row for its kind: a web search is
  // a search row, a fetch is a read, a command is a run. The reply is its own row in the turn,
  // so it is not repeated here.
  const rows = useMemo<AgentActivityItem[]>(() => card.entries.flatMap((entry): AgentActivityItem[] => {
    if (entry.kind !== "tool") return [];
    if (entry.tool === "websearch") {
      return [{ id: entry.id, type: "search", query: entry.arg ?? entry.detail ?? entry.label }];
    }
    const action = entry.tool === "fetch" ? "read" : "run";
    const target = entry.arg ?? entry.detail ?? (entry.label || t("activityRun"));
    return [{ id: entry.id, type: "tool", action, target }];
  }), [card.entries, t]);

  // The card is the turn's tool calls, and only that: a turn that has run nothing yet has no
  // card, and one that ran nothing has nothing to look back at.
  if (rows.length === 0) return null;

  return (
    <AgentActivity
      items={rows}
      status={card.live ? "working" : "complete"}
      duration={elapsed}
    />
  );
}

function useTheme(theme: string | undefined) {
  useEffect(() => {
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

/** What `/api/boot.js` applied before the first frame: the theme when it named one of the three, and the language. */
function initialBoot(): { theme?: string; language?: string } {
  const boot = (window as unknown as { __nexonBoot?: { theme?: unknown; language?: unknown } }).__nexonBoot;
  return {
    ...(boot?.theme === "light" || boot?.theme === "dark" || boot?.theme === "system" ? { theme: boot.theme } : {}),
    ...(typeof boot?.language === "string" && boot.language !== "system" ? { language: boot.language } : {}),
  };
}

export default function App() {
  // The first render uses the theme and the language the page already has, so the startup screen
  // never shows the system's or the browser's while the saved ones are on their way.
  const [settings, setSettings] = useState<Record<string, unknown>>(() => {
    const { theme } = initialBoot();
    return theme === undefined ? {} : { web_theme: theme };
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

  const changeSetting = useCallback(async (key: string, value: unknown) => {
    setSettings((current) => ({ ...current, [key]: value }));
    if (key === "language") setLocale(resolveLocale(value as string | undefined));
    try {
      const data = await api.saveSetting(key, value);
      setSettings({ ...data, ...data.values });
    } catch {
      // The page keeps the choice for this window; the next start reads the saved one.
    }
  }, []);

  return (
    <I18nProvider locale={locale}>
      {!splashed && <SplashGate onDone={() => {
        sessionStorage.setItem("nexon.splashed", "1");
        setSplashed(true);
      }} />}
      <Workbench settings={settings} changeSetting={changeSetting} />
    </I18nProvider>
  );
}

function Workbench({ settings, changeSetting }: {
  settings: Record<string, unknown>;
  changeSetting: (key: string, value: unknown) => void;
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
  const [session, setSession] = useState<SessionState | null>(null);
  // Why the open conversation could not be read, while it cannot: it is said in the conversation.
  const [sessionFailure, setSessionFailure] = useState<string | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<PermissionMode>("confirm");
  const [panel, setPanel] = useState<PanelId | null>(null);
  // The launcher is the right-hand column listing every panel; a panel replaces it once one is opened.
  const [launcher, setLauncher] = useState(false);
  /** Whether the right-hand column is showing; the title bar's control toggles it. */
  const [rightOpen, setRightOpen] = useState(false);
  /** Full access is asked for before it is turned on: it is the one mode that stops asking. */
  const [askFullAccess, setAskFullAccess] = useState(false);
  // The question is about the conversation that was open when it was asked: opening another one
  // withdraws it, so a confirmation cannot land on a conversation the person did not choose it for.
  useEffect(() => { setAskFullAccess(false); }, [sessionId]);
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
  /** The terminal dock: open or closed, and mounted from its first opening so its shells survive. */
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // The main area shows the thread, or the scheduled tasks the sidebar opens over it.
  const [view, setView] = useState<"chat" | "schedules">("chat");
  const [aboutOpen, setAboutOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState("");
  const [commands, setCommands] = useState<{ value: string; label: string; description?: string; source?: string }[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  // The files waiting to go out with the next message; the service owns that list and this mirrors it.
  const [pendingItems, setPendingItems] = useState<Attachment[]>([]);
  /** The hidden input the plus panel's file row opens: a click shows the system picker at once. */
  const fileInput = useRef<HTMLInputElement>(null);
  // The panel the composer's plus opens: what this prompt can be given, beyond the text.
  const [addOpen, setAddOpen] = useState(false);
  /** The model menu above the input, and the provider profiles it lists. */
  const [pickerOpen, setPickerOpen] = useState(false);
  /** Bumped by "try again" on a conversation that could not be read: it is opened again from its first request. */
  const [reconnect, setReconnect] = useState(0);
  const [providerRows, setProviderRows] = useState<ProviderRow[]>([]);
  const [skills, setSkills] = useState<AddContextSkill[]>([]);
  /** Whether this conversation's skills were asked for, so the `/` panel does not ask twice. */
  const skillsLoaded = useRef(false);
  /** Which skills request the panel's list still answers for. */
  const skillsTicket = useRef(0);
  /** Where the event stream is: the last number applied and the turn and tool call it is on. */
  const trackRef = useRef<Track>(newTrack());
  const { toasts, showToast, dismissToast } = useAnimatedToastStack();
  const notifyRef = useRef<unknown>(settings.notify);
  // The plan the model keeps; `null` until a session state or a `todo` event carries one.
  const [todos, setTodos] = useState<TodoRow[] | null>(null);
  // What the transcript is made of, for the context meter's segments.
  const [breakdown, setBreakdown] = useState<Awaited<ReturnType<typeof api.context>> | null>(null);
  useEffect(() => { notifyRef.current = settings.notify; }, [settings.notify]);
  /** What an event's handler reads at the moment the event arrives; the stream is not reopened when these change. */
  const streamRef = useRef({ nextQuestion: settings.next_question, locale, t });
  streamRef.current = { nextQuestion: settings.next_question, locale, t };

  const loadOverview = useCallback(async () => {
    try {
      setOverview(await api.overview());
    } catch {
      // The sidebar keeps its last list.
    }
  }, []);

  // The data page can bring a conversation back or delete one: the list behind the settings is
  // read again on the way out, whichever way it is closed.
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => { void loadOverview(); }, [loadOverview]);
  useEffect(() => {
    if (overview) (window as unknown as { __nexonReady?: boolean }).__nexonReady = true;
  }, [overview]);
  useEffect(() => {
    if (!session?.busy) return;
    const timer = setInterval(() => void loadOverview(), 3000);
    return () => clearInterval(timer);
  }, [session?.busy, loadOverview]);

  const loadSession = useCallback(async (id: string) => {
    try {
      const data = await api.session(id);
      setSession(data.state);
      setTodos(readTodos(data.state));
      setItems(data.history.reduce((rows, event) => reduceEvent(rows, event, false), [] as Item[]));
      const saved = data.state.mode as PermissionMode | undefined;
      if (saved && MODES.includes(saved)) setMode(saved);
      if (id === sessionIdRef.current) setSessionFailure(null);
    } catch (error) {
      // Why a conversation could not be opened is the service's to say: a folder that is gone, a
      // file it refuses to read, a conversation deleted elsewhere. It is kept where the
      // conversation would be, and stays until it can be read.
      if (id === sessionIdRef.current) setSessionFailure(error instanceof Error ? error.message : String(error));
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
    } catch {
      if (id !== sessionIdRef.current) return;
      setPendingItems([]);
    }
  }, []);

  useEffect(() => {
    if (!sessionId) {
      setSession(null);
      setItems([]);
      setCommands([]);
      setSuggestions([]);
      setPendingItems([]);
      setSessionFailure(null);
      return;
    }
    setSessionFailure(null);
    let alive = true;
    let close: (() => void) | null = null;
    // A conversation that cannot be read is asked for once. Nothing else is asked for until it
    // can be: the lists beside it, and the event stream, which would keep retrying on its own.
    const open = () => eventSource(
      sessionId,
      (event) => {
        if (event.type === "hello") {
          void loadSession(sessionId).catch(() => {});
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
        if (event.type === "todo") {
          setTodos(readTodos(event));
        }
        if (event.type === "attachments_changed") {
          void refreshAttachments(sessionId);
        }
        if (event.type === "title") {
          // The title follows the task: the header and the list show it as soon as it changes.
          const title = String(event.title ?? "");
          setSession((current) => (current ? { ...current, title } : current));
          void loadOverview();
        }
        if (event.type === "turn_end") {
          void loadOverview();
          // What the page was set to when the event arrived, not when the stream was opened.
          const { t, locale, nextQuestion } = streamRef.current;
          if (event.status === "done" && nextQuestion === true) {
            void api.suggestions(sessionId)
              .then((data) => setSuggestions(data.suggestions.map((row) => row.text)))
              .catch(() => setSuggestions([]));
          }
          if (document.hidden && notifyRef.current !== "off") {
            bridge()?.notify?.(
              t("newConversation"), String(event.summary || ""), sessionId,
              { ok: event.status === "done", dark: document.documentElement.classList.contains("dark"), lang: locale },
            );
            bridge()?.attention?.();
          }
        }
        // Each event is placed before it changes the conversation: a replayed one is dropped, a
        // missed one means the conversation is read again, and a tool event carries its call.
        const placed = place(event, trackRef.current);
        trackRef.current = placed.next;
        if (placed.gap) {
          void loadSession(sessionId).catch(() => {});
          return;
        }
        if (!placed.keep) return;
        setItems((current) => reduceEvent(current, { ...event, callId: placed.toolCall ?? undefined }, placed.turn > 0));
      },
      () => {},
    );
    void loadSession(sessionId).then(() => {
      if (!alive) return;
      void refreshAttachments(sessionId);
      void api.commands(sessionId)
        .then((data) => setCommands(data.commands.map((row) => ({
          value: row.name, label: row.name, description: row.description || row.argumentHint || "", source: row.source,
        }))))
        .catch(() => setCommands([]));
      // A new stream starts its numbering afresh.
      trackRef.current = newTrack();
      close = open();
    }).catch(() => {});
    return () => { alive = false; close?.(); };
  }, [sessionId, reconnect, loadSession, loadOverview, refreshAttachments]);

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
      void api.search(needle).then((data) => setHits(data.hits.slice(0, 20))).catch(() => setHits([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);

  const create = useCallback(async () => {
    setView("chat");
    const made = await api.createSession(overview?.cwd);
    location.hash = made.id;
    setSessionId(made.id);
    await loadOverview();
    return made.id;
  }, [overview?.cwd, loadOverview]);

  const send = useCallback(async (text: string, sendMode: "steer" | "queue" = "steer") => {
    const clean = text.trim();
    if (!clean) return;
    let id = sessionId;
    if (!id) id = await create();
    await api.config(id, "mode", mode);
    await api.message(id, clean, sendMode);
    // The turn is running from here. The session's own state arrives with the service's next event
    // that carries one, which for a slow model is the first streamed words: until then the composer
    // would still offer nothing to stop the turn with. Marking it busy now shows the stop button at
    // once; the service's state replaces this as soon as it arrives.
    if (session) setSession({ ...session, busy: true });
    setDraft("");
    setSuggestions([]);
  }, [sessionId, session, create, mode]);

  /** The plus panel's file row: the picker opens at once, and what comes back goes to the service. */
  const uploadAttachments = useCallback(async (files: File[]) => {
    if (!sessionId || files.length === 0) return;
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
        await api.addAttachment(sessionId, file.name, data, file.type || undefined);
      } catch (failure) {
        showToast({
          title: file.name,
          description: failure instanceof Error ? failure.message : String(failure),
          status: "error",
        });
      }
    }
    await refreshAttachments(sessionId);
  }, [sessionId, pendingItems.length, refreshAttachments, showToast, t]);

  /** Dropping a file from the list drops it in the service too; the list is the service's answer. */
  const removeAttachment = useCallback(async (attachmentId: string) => {
    if (!sessionId) return;
    try {
      await api.removeAttachment(sessionId, attachmentId);
    } finally {
      await refreshAttachments(sessionId);
    }
  }, [sessionId, refreshAttachments]);

  /** Skills belong to a conversation: the list is the one the conversation's folder offers. */
  const loadSkills = useCallback(async (id: string) => {
    const ticket = ++skillsTicket.current;
    try {
      const data = await api.skills(id);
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

  /**
   * A model chosen in the menu is what new conversations start with. The open conversation follows
   * only on its own provider: the same id on another profile is a different model.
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
    await Promise.all([changeSetting("provider", providerId), changeSetting("model", model)]);
    void loadOverview();
    // Only the two fields the service was asked about are taken from its answer, so a turn event
    // that arrives in between is not overwritten by a state that was a moment older.
    if (sessionId && liveSession?.provider_id === providerId) {
      void api.config(sessionId, "model", model)
        .then((data) => setSession((current) => (current?.id === sessionId ? { ...current, model: data.state.model } : current)))
        .catch(() => undefined);
    }
  }, [changeSetting, loadOverview, sessionId, liveSession?.provider_id, showToast, t]);

  /**
   * The reasoning effort is a default for new conversations, and the open one takes it at once.
   * What the open conversation now has is read from its answer: the page shows that value, and
   * would otherwise keep showing the old one until the next event of the conversation.
   */
  const changeEffort = useCallback((level: string) => {
    void changeSetting("reasoning_effort", level || null);
    if (!sessionId) return;
    void api.config(sessionId, "reasoning_effort", level)
      .then((data) => setSession((current) => (current?.id === sessionId ? { ...current, reasoning_effort: data.state.reasoning_effort } : current)))
      .catch(() => undefined);
  }, [changeSetting, sessionId]);

  /**
   * The `/` panel is open while the prompt is a slash and the start of one word. What follows the
   * slash narrows both groups; the arrow keys and Enter work from the prompt, which keeps the focus.
   */
  const slashQuery = /^\/([\w-]*)$/.exec(draft)?.[1] ?? null;
  const slashOpen = slashQuery !== null;
  const slashCommands = useMemo(
    () => commands.filter((row) => slashMatches(slashQuery ?? "", row.value, row.description ?? "")),
    [commands, slashQuery],
  );
  const slashSkills = useMemo(
    () => skills.filter((row) => slashMatches(slashQuery ?? "", row.name, row.description)),
    [skills, slashQuery],
  );
  const [slashActive, setSlashActive] = useState(0);
  useEffect(() => { setSlashActive(0); }, [slashQuery]);
  // A retry reads the conversation again: what the panel learned about its skills is asked afresh.
  useEffect(() => { skillsLoaded.current = false; }, [sessionId, reconnect]);
  useEffect(() => {
    if (!slashOpen) return;
    // One panel at a time above the input.
    setAddOpen(false);
    setPickerOpen(false);
    // A conversation that could not be read has no skills to list: nothing more is asked of it.
    if (sessionFailure !== null) return;
    // Skills belong to a conversation, so their group fills in once there is one; the commands
    // of the folder are listed before that.
    if (sessionId && !skillsLoaded.current) {
      skillsLoaded.current = true;
      void loadSkills(sessionId);
    } else if (!sessionId && commands.length === 0) {
      void api.folderCommands()
        .then((data) => setCommands(data.commands.map((row) => ({
          value: row.name, label: row.name, description: row.description || row.argumentHint || "", source: row.source,
        }))))
        .catch(() => undefined);
    }
  }, [slashOpen, sessionId, sessionFailure, commands.length, loadSkills]);
  const pickSlash = (index: number) => {
    const command = slashCommands[index];
    if (command) {
      setDraft(`/${command.value} `);
      return;
    }
    const skill = slashSkills[index - slashCommands.length];
    if (skill) setDraft(`$${skill.name} `);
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

  /** A conversation's own flags, from the sidebar as well as from the thread's menu. */
  const flagSession = useCallback(async (id: string, name: "pinned" | "archived", on: boolean) => {
    await api.flag(id, name, on);
    if (name === "archived" && on && id === sessionId) {
      location.hash = "";
      setSessionId(null);
    }
    await loadOverview();
  }, [sessionId, loadOverview]);

  const deleteSession = useCallback(async (id: string) => {
    await api.remove(id);
    if (id === sessionId) {
      location.hash = "";
      setSessionId(null);
    }
    await loadOverview();
  }, [sessionId, loadOverview]);

  /** A conversation inside a project, started from that project's row; `null` is the default folder. */
  const createIn = useCallback(async (cwd: string | null) => {
    setView("chat");
    const made = await api.createSession(cwd);
    location.hash = made.id;
    setSessionId(made.id);
    await loadOverview();
  }, [loadOverview]);

  /** A conversation renamed from the sidebar's tree; the tree puts the old name back if this fails. */
  const renameFromTree = useCallback(async (id: string, name: string) => {
    const data = await api.title(id, name);
    if (id === sessionId) setSession(data.state);
    await loadOverview();
  }, [sessionId, loadOverview]);

  const remove = useCallback(async () => {
    if (!sessionId) return;
    await api.remove(sessionId);
    location.hash = "";
    setSessionId(null);
    await loadOverview();
  }, [sessionId, loadOverview]);

  const togglePin = useCallback(async () => {
    if (!sessionId || !session) return;
    const data = await api.flag(sessionId, "pinned", !session.pinned);
    setSession(data.state);
    await loadOverview();
  }, [sessionId, session, loadOverview]);

  const commitRename = useCallback(async () => {
    if (!sessionId) return;
    setRenaming(false);
    const name = renameText.trim();
    if (!name || name === (session?.title ?? "")) return;
    const data = await api.title(sessionId, name);
    setSession(data.state);
    await loadOverview();
  }, [sessionId, renameText, session?.title, loadOverview]);

  const archive = useCallback(async () => {
    if (!sessionId) return;
    await api.flag(sessionId, "archived", true);
    location.hash = "";
    setSessionId(null);
    await loadOverview();
  }, [sessionId, loadOverview]);

  const exportMarkdown = useCallback(() => {
    if (sessionId) location.href = `/api/sessions/${sessionId}/export?format=md`;
  }, [sessionId]);

  const addProject = useCallback(async () => {
    const shell = bridge();
    const picked = shell?.pickFolder ? await shell.pickFolder() : window.prompt(t("projects")) ?? null;
    if (!picked) return;
    await api.addProject(picked);
    // A folder the person just opened is where they want to work, so the conversation starts there.
    await createIn(picked);
  }, [t, createIn]);

  const trust = useCallback(async () => {
    if (!sessionId) return;
    const data = await api.trust(sessionId);
    setSession(data.state);
    showToast({ title: t("trustAction"), status: "success" });
  }, [sessionId, showToast, t]);

  /** One entry point for the native menu, the page's own menu bar and the keyboard shortcuts. */
  const runCommand = useCallback(async (name: string, value?: unknown) => {
    switch (name) {
      case "new":
        await create();
        return;
      case "settings":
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
        await api.addProject(picked);
        // The native menu's entry behaves like the page's own: a folder the person opened is where
        // they want to work, so the conversation starts there.
        await createIn(picked);
        return;
      }
      case "find":
        document.getElementById("session-search")?.focus();
        return;
      case "session":
        if (typeof value === "string" && value) await openSession(value);
        return;
      case "workbench": {
        const key = String(value ?? "") as PanelId;
        if (!PANELS.some((row) => row.id === key)) return;
        if (!sessionId) await create();
        if (key === "terminal") {
          // The terminal is a dock at the bottom of the session page, not a column panel; its
          // shortcut opens it, and the dock's own close button or the title bar's toggle hides it.
          setTerminalMounted(true);
          setTerminalOpen(true);
          return;
        }
        // Pressing the shortcut of the panel already showing closes the column.
        const showing = rightOpen && !launcher && panel === key;
        setPanel(key);
        setLauncher(false);
        if (showing) closeColumn();
        else setRightOpen(true);
        return;
      }
      case "panel": {
        if (rightOpen) { closeColumn(); return; }
        // An empty column would be a blank strip: the launcher lists what can go in it.
        if (!panel && !launcher) setLauncher(true);
        setRightOpen(true);
        return;
      }
      case "terminal":
        setTerminalMounted(true);
        setTerminalOpen((open) => !open);
        return;
      case "update-ready":
        showToast({
          title: t("updateReady"),
          description: String(value ?? ""),
          status: "info",
          duration: 0,
          action: { label: t("updateInstall"), onClick: () => void bridge()?.installUpdate?.() },
        });
        return;
      default:
        return;
    }
  }, [create, addProject, createIn, openSession, sessionId, showToast, t, launcher, panel, rightOpen, closeColumn]);

  // The shell's menu and the page's own menu bar both end here; the listener is registered once and
  // reads the newest handler, so a changing session never stacks duplicate listeners.
  const commandRef = useRef(runCommand);
  useEffect(() => { commandRef.current = runCommand; }, [runCommand]);
  useEffect(() => {
    bridge()?.onCommand?.((name, value) => { void commandRef.current(name, value); });
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (mod) {
        // Ctrl/Cmd+K belongs to the command palette, which listens for it itself, and Ctrl/Cmd+B to the
        // sidebar provider, which owns the collapse: a second listener here would toggle it twice.
        if (key === "n") { event.preventDefault(); void create(); }
        // Settings is a page, so its shortcut is a toggle and Escape is the way back from it.
        else if (key === ",") { event.preventDefault(); setSettingsOpen((open) => !open); }
        else if (key === "o") { event.preventDefault(); void addProject(); }
        return;
      }
      // Escape leaves the settings page, unless something is open on top of it (a select or a menu
      // closes itself first: the layer registry says whose key this is).
      if (event.key === "Escape" && settingsOpen && !event.defaultPrevented && !escapeClaimed(event)) {
        event.preventDefault();
        closeSettings();
        return;
      }
      // Alt+1..9 open the workbench panels, in the order the switcher shows them.
      if (event.altKey && /^[1-9]$/.test(key)) {
        const next = PANELS[Number(key) - 1]?.id;
        if (next) {
          event.preventDefault();
          void runCommand("workbench", next);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [create, addProject, runCommand, settingsOpen, closeSettings]);

  // Everything the command palette lists: every project's conversations, and the ones that belong
  // to no project — the default working directory.
  const allSessions = useMemo<SessionRow[]>(() => [
    ...(overview?.no_project.sessions ?? []),
    ...(overview?.projects ?? []).flatMap((project) => project.sessions),
  ], [overview]);

  const panels = usePanels();

  const paletteItems = useMemo<CommandItem[]>(() => {
    const actions: CommandItem[] = [
      { id: "new", label: t("newConversation"), group: t("menuFile"), hint: "Ctrl+N", icon: Plus, onSelect: () => void runCommand("new") },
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
      onSelect: () => { if (project.path) void createIn(project.path); },
    }));
    return [...actions, ...sessions, ...projects];
  }, [t, overview, panels, runCommand, openSession, allSessions, createIn]);

  // The one panel the header names; the launcher behind it lists all eight.

  // What the thread shows while a turn runs: nothing is streaming and no tool is running.
  const busy = Boolean(session?.busy);
  const lastItem = items[items.length - 1];
  const streaming = items.some((item) => item.kind === "assistant" && item.live);
  const toolRunning = lastItem?.kind === "tool" && lastItem.status === "running";
  // The conversation as it is drawn: one turn after each message of the person's.
  const turns = useMemo(() => threadTurns(items), [items]);
  const planTurn = turns.reduce((last, turn, at) => (turn.rows.length > 0 ? at : last), -1);
  // The wait is shown until the turn has produced anything of its own: a thought, a running tool,
  // or the reply streaming.
  const thinking = lastItem?.kind === "reasoning";
  const waiting = busy && !streaming && !toolRunning && !thinking;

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
    return [...totals.entries()].map(([kind, tokens]) => ({ key: kind, label: contextKindLabel(kind, t), tokens }));
  }, [breakdown, usedTokens, t]);

  const todoItems = todos ?? [];

  return (
    // Text can be selected where there is something to copy from — the conversation and the
    // terminal — and nowhere else: a sidebar, a settings page or a title bar is not a document,
    // and a selection there is always an accident.
    <div className="flex h-dvh select-none flex-col overflow-hidden bg-background text-foreground">
      <TitleBar onCommand={(name, value) => void runCommand(name, value)}
        sidebarOpen={sideOpen} panelOpen={rightOpen} terminalOpen={terminalOpen} />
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
        // The width the sidebar was last dragged to, handed to beUI's sidebar the way it takes one.
        style={{ "--sidebar-width": `${sidebarWidth}px` }}
        className="min-h-0 flex-1 overflow-hidden"
      >
        <Sidebar
          overview={overview}
          sessionId={sessionId}
          schedulesOpen={view === "schedules"}
          search={search}
          onSearch={setSearch}
          hits={hits}
          width={sidebarWidth}
          onWidth={setSidebarWidth}
          onNew={() => void create()}
          onSchedules={() => setView("schedules")}
          onAddProject={() => void addProject()}
          onOpen={(id) => void openSession(id)}
          onCreateIn={(cwd) => void createIn(cwd)}
          onFlag={(id, name, on) => void flagSession(id, name, on)}
          onDelete={(id) => void deleteSession(id)}
          onExport={(id) => { location.href = `/api/sessions/${id}/export?format=md`; }}
          onRemoveProject={(path) => void api.removeProject(path).then(loadOverview)}
          onRename={renameFromTree}
          onSettings={() => setSettingsOpen(true)}
        />

        <main className="relative flex min-w-0 flex-1 flex-col">
          {view === "schedules" && (
            <div className="absolute inset-0 z-10 overflow-y-auto bg-background">
              <SchedulesView onClose={() => setView("chat")} />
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
                  onBlur={() => void commitRename()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void commitRename();
                    if (event.key === "Escape") setRenaming(false);
                  }}
                />
              ) : (
                <h1 className="truncate font-serif text-title">{session?.title || t("newConversation")}</h1>
              )}
            </div>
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
                    <DropdownMenuItem className="gap-2" onSelect={exportMarkdown}>
                      <Download className="size-icon-s" />
                      {t("exportMarkdown")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem className="gap-2" tone="destructive" onSelect={() => void remove()}>
                      <Trash2 className="size-icon-s" />
                      {t("delete")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
          </header>

          {session && session.trusted === false && (
            // A folder that was isolated after an unattended run found its `.nexon/` changed says so:
            // trusting it again lifts the isolation, which is not a decision to make without knowing.
            <div
              data-testid="trust-banner"
              data-quarantined={session.quarantined === true ? "true" : undefined}
              className="flex items-center gap-3 border-b border-border bg-accent/40 px-5 py-2 text-body dark:bg-accent/15"
            >
              <ShieldAlert className="size-icon-m shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="font-medium">{session.quarantined ? t("trustQuarantinedTitle") : t("trustTitle")}</p>
                <p className="text-caption text-muted-foreground">
                  {session.quarantined ? t("trustQuarantinedBody") : t("trustBody")}
                </p>
              </div>
              <Button size="sm" onClick={() => void trust()}>{t("trustAction")}</Button>
            </div>
          )}

          <MessageScroller
            data-testid="thread"
            className="min-h-0 flex-1"
            viewportClassName="px-5 py-6"
            contentClassName="mx-auto flex min-h-full w-full max-w-3xl select-text flex-col gap-3"
            followOutput
            busy={busy}
            jumpButton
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
              <Alert data-testid="thread-failure" variant="destructive" className="mx-auto w-full max-w-2xl">
                <AlertIcon />
                <AlertContent>
                  <AlertTitle>{t("sessionMissing")}</AlertTitle>
                  {sessionFailure && !/no such session/i.test(sessionFailure) && (
                    <AlertDescription>{sessionFailure}</AlertDescription>
                  )}
                  <AlertAction>
                    <Button
                      size="sm"
                      variant="secondary"
                      data-testid="thread-failure-retry"
                      onClick={() => setReconnect((at) => at + 1)}
                    >
                      {t("tryAgain")}
                    </Button>
                    <Button size="sm" variant="outline" data-testid="thread-failure-new" onClick={() => { location.hash = ""; setSessionId(null); }}>
                      {t("newConversation")}
                    </Button>
                  </AlertAction>
                </AlertContent>
              </Alert>
            )}
            {turns.map((turn, at) => (
              <TurnBlock
                key={turn.user?.id ?? `turn-${at}`}
                turn={turn}
                cwd={session?.cwd ?? ""}
                sessionId={sessionId}
                // The plan belongs to the turn that is making it: the last one with rows.
                todo={at === planTurn ? todoItems : []}
                busy={busy}
                current={at === turns.length - 1}
                onApprove={async (id, allow) => {
                  if (!sessionId) return;
                  await api.approve(sessionId, id, allow);
                }}
              />
            ))}
            {/* Until the turn has produced anything the thread says so with the library's wait;
                from then on what the turn produces is its own row: the thought, a running tool,
                the streaming reply. */}
            {busy && waiting && (
              <div className="flex h-7 items-center text-muted-foreground">
                {/* What the turn is doing, from what it has produced: waiting for the person's
                    answer, or thinking until the model's first word. */}
                <AgentProgress label={t(PHASE_LABEL[turnPhase(items)])} />
              </div>
            )}
          </MessageScroller>

          <div className="border-t border-border px-5 py-3">
            {/* The panels above the input and the input itself share this element, so Escape reaches
                it from a panel's own search box as well as from the prompt. */}
            <div className="relative mx-auto max-w-3xl" onKeyDownCapture={(event) => {
              if (event.key === "Escape" && (addOpen || pickerOpen || slashOpen)) {
                event.preventDefault();
                event.stopPropagation();
                setAddOpen(false);
                setPickerOpen(false);
                // The `/` panel follows the prompt: it closes when the slash is taken back out.
                if (slashOpen) setDraft(draft.replace(/\/[\w-]*$/, ""));
              }
            }}>
              {suggestions.length > 0 && !session?.busy && (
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
                      <Paperclip className="size-icon-xs text-muted-foreground" aria-hidden="true" />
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
                  skills={skills
                    .filter((row) => slashMatches(slashQuery ?? "", row.name, row.description))
                    .map((row) => ({ name: row.name, description: row.description, source: row.source }))}
                  active={slashActive}
                  labels={{
                    commands: t("slashCommands"),
                    skills: t("slashSkills"),
                    noMatches: t("slashNoMatches"),
                    hint: t("slashHint"),
                    builtin: t("slashBuiltin"),
                    user: t("slashUser"),
                    project: t("slashProject"),
                  }}
                  onPickCommand={(name) => setDraft(`/${name} `)}
                  onPickSkill={(name) => setDraft(`$${name} `)}
                />
              ) : null}
            </div>
              <div className="@container" onKeyDownCapture={(event) => {
                // While the `/` panel is open its rows take the arrow keys, Enter and Tab; the
                // prompt keeps the focus and shows what was picked.
                const rows = slashCommands.length + slashSkills.length;
                if (slashOpen && rows > 0 && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.key === "ArrowDown") setSlashActive((at) => Math.min(rows - 1, at + 1));
                  else if (event.key === "ArrowUp") setSlashActive((at) => Math.max(0, at - 1));
                  else pickSlash(slashActive);
                  return;
                }
                if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && draft.trim()) {
                  event.preventDefault();
                  event.stopPropagation();
                  void send(draft, "queue");
                }
              }}>
                <PromptInput
                  value={draft}
                  onValueChange={setDraft}
                  loading={Boolean(session?.busy)}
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
                      <ModelPickerButton
                        model={liveSession?.model || overview?.model || savedModel}
                        open={pickerOpen}
                        label={t("modelMenu")}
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
                          labels={{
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
                            levels: {
                              minimal: t("reasoningEffortMinimal"),
                              low: t("reasoningEffortLow"),
                              medium: t("reasoningEffortMedium"),
                              high: t("reasoningEffortHigh"),
                              xhigh: t("reasoningEffortXhigh"),
                              max: t("reasoningEffortMax"),
                            },
                          }}
                        />
                      </ModelPickerButton>
                      {contextLimit > 0 && (
                        <ContextMeter
                          segments={contextSegments}
                          limit={contextLimit}
                          side="top"
                          align="end"
                          // A composer this narrow has no room for the meter beside the model menu:
                          // it would push the row to a third line, so it steps aside.
                          className="ml-auto shrink-0 @max-[420px]:hidden"
                        />
                      )}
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
                {SHORTCUTS.map((shortcut) => (
                  <li key={shortcut.keys} className="flex items-center gap-1">
                    <kbd className="rounded border border-border bg-muted px-1 py-px font-mono text-caption text-muted-foreground">{shortcut.keys}</kbd>
                    <span>{t(shortcut.label)}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          {/* The terminal docks at the bottom of the session page; it mounts on its first opening, so
              a session that never opens one starts no shell. */}
          {terminalMounted && sessionId ? (
            <TerminalDock
              open={terminalOpen}
              sessionId={sessionId}
              // The session state is still the previous one until the new one loads; an empty folder
              // starts no shell, so a switch never opens one in the folder that was left.
              cwd={session?.id === sessionId ? session.cwd : ""}
              onClose={() => setTerminalOpen(false)}
            />
          ) : null}
        </main>

        {/* The column stays mounted while it is closed, so a panel keeps what it loaded and the
            closing animation has something to show. */}
        {sessionId && columnMounted && (launcher || panel) ? (
            <RightColumn open={rightOpen} onClosed={() => setColumnClosing(false)}>
            {launcher ? (
              <PanelLauncher
                title={t("panels")}
                panels={panels}
                active={panel}
                onOpen={(id) => {
                  if (id === "terminal") {
                    setTerminalMounted(true);
                    setTerminalOpen(true);
                    setLauncher(false);
                    closeColumn();
                    return;
                  }
                  setPanel(id);
                  setLauncher(false);
                  setRightOpen(true);
                }}
                onClose={closeColumn}
              />
            ) : panel ? (
              <SidePanel
                panel={panel}
                sessionId={sessionId}
                cwd={session?.cwd ?? ""}
                session={session}
                overview={overview}
                onOpenSession={(id) => void openSession(id)}
                onClose={closeColumn}
              />
            ) : null}
          </RightColumn>
        ) : null}
      </AnimatedSidebarProvider>
      </div>
      {settingsOpen && (
        <SettingsWindow
          settings={settings}
          change={changeSetting}
          session={session}
          overview={overview}
          onClose={closeSettings}
        />
      )}
      </div>
      <AboutModal open={aboutOpen} onOpenChange={setAboutOpen} version={overview?.version} />
      <FullAccessDialog open={askFullAccess} onOpenChange={setAskFullAccess} onConfirm={() => {
        setAskFullAccess(false);
        applyMode("full");
      }} />
      <HelpModal open={helpOpen} onOpenChange={setHelpOpen} />
      <AnimatedToastStack toasts={toasts} onDismiss={dismissToast} position="bottom-right" fixed />
    </div>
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
  { title: "principleModel", body: "principleModelBody" },
  { title: "principleContext", body: "principleContextBody" },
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
const MAX_THREAD_DIFF_LINES = 400;

/**
 * One changed file in the conversation's change card: its name and counts in a header, and the
 * diff itself once it is opened. The patch is asked for the first time the file is opened, so a
 * turn that touched many files does not fetch every patch up front.
 */
function ChangedFile({ file, cwd, sessionId, source }: {
  file: { path: string; added: number; deleted: number };
  cwd: string;
  /** The conversation, asked for the diff when its folder has no Git to ask. */
  sessionId: string | null;
  /** Where the change list came from: a repository, or this conversation's first snapshot. */
  source?: "snapshot";
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const state = useAsync(() => {
    if (!open) return Promise.resolve(null);
    if (source === "snapshot" && sessionId) return api.sessionDiff(sessionId, file.path);
    return cwd ? api.gitDiff(cwd, file.path) : Promise.resolve(null);
  }, [open, cwd, sessionId, source, file.path]);
  const lines = useMemo(() => patchToLines(state.data?.patch ?? ""), [state.data]);
  return (
    <div data-testid="changed-file" data-path={file.path} className="flex flex-col gap-1">
      <FileDiff
        file={file.path}
        // Until the patch arrives the header still carries the counts the service reported.
        lines={lines.slice(0, MAX_THREAD_DIFF_LINES)}
        status="complete"
        open={open}
        onOpenChange={setOpen}
        language={languageOf(file.path)}
        maxHeight={260}
        copyText={state.data?.patch || undefined}
      />
      {open && state.loading ? <p className="text-caption text-tertiary">{t("diffLoading")}</p> : null}
      {open && state.error ? <p className="text-caption text-pen-pink">{state.error}</p> : null}
      {lines.length > MAX_THREAD_DIFF_LINES ? <p className="text-caption text-tertiary">{t("diffCut", { count: MAX_THREAD_DIFF_LINES })}</p> : null}
    </div>
  );
}

/** The files a turn changed, each one opened to its diff. */
function ChangesCard({ files, cwd, sessionId, source }: {
  files: { path: string; added: number; deleted: number }[];
  cwd: string;
  sessionId: string | null;
  source?: "snapshot";
}) {
  const { t } = useI18n();
  const added = files.reduce((n, f) => n + f.added, 0);
  const deleted = files.reduce((n, f) => n + f.deleted, 0);
  return (
    <ToolResult
      data-testid="changes-card"
      tool="git"
      kind="custom"
      icon={<FolderGit2 className="size-icon-s" />}
      title={t("filesChanged", { count: files.length })}
      meta={`+${added} −${deleted}`}
      status="success"
      defaultOpen={false}
    >
      <div className="flex flex-col gap-2">
        {files.map((file) => <ChangedFile key={file.path} file={file} cwd={cwd} sessionId={sessionId} source={source} />)}
      </div>
    </ToolResult>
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
      : item.note === "compacted" ? t("compacted")
        : item.note === "context-edited" ? `${t("contextEdited")} ${t("tokensNow", { count: item.tokens ?? 0 })}`
          : item.text;
  const dataNote = item.note ?? undefined;
  return (
    <div data-testid="thread-note" data-note={dataNote} className="flex flex-col gap-1 text-caption text-tertiary">
      <span className="italic">{line}</span>
      {item.note === "compacted" && item.summary ? (
        <>
          <button
            type="button"
            data-testid="thread-note-toggle"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="flex w-fit items-center gap-1 rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            {/* An open panel shows its chevron turned round: the way this app's other panels read. */}
            <ChevronDown className={cn("size-icon-xs transition-transform", open && "rotate-180")} aria-hidden="true" />
            {t("compactedShown")}
          </button>
          <AgentDisclosure open={open}>
            <pre data-testid="thread-note-summary" className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-2 font-sans text-caption text-muted-foreground">{item.summary}</pre>
          </AgentDisclosure>
        </>
      ) : null}
    </div>
  );
}

/**
 * One turn of the conversation, drawn the way the library's chat example draws one: the person's
 * message, then one message of the agent's holding everything the turn produced in the order it
 * happened — the plan, the calls, the approvals, the changes, the reply — with the activity card
 * last. Each row is drawn by `ThreadItem`.
 */
/**
 * How the Markdown of a reply is drawn. A fenced block that names a language is the library's
 * code block, with the language and a copy button; a fenced block without one keeps its line
 * breaks; anything else is drawn as Markdown draws it.
 */
const markdownCode: Components = {
  pre: ({ children }) => {
    const only = Array.isArray(children) ? children[0] : children;
    // The code renderer below already drew the block; only a nameless block needs the element.
    return isValidElement(only) && only.type === CodeBlock ? <>{children}</> : (
      <pre className="w-full overflow-x-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-caption">{children}</pre>
    );
  },
  code: ({ className, children }) => {
    const named = /language-([\w+#.-]+)/.exec(className ?? "")?.[1];
    if (!named) return <code className={className}>{children}</code>;
    const text = String(children ?? "").replace(/\n$/, "");
    return (
      <CodeBlock
        className="my-1"
        code={text}
        language={codeLanguageOf(named)}
        onCopy={() => bridge()?.clipboardWriteText?.(text) ?? Promise.reject(new Error("no clipboard"))}
      />
    );
  },
};

/** The thought as the lines a person reads: one per sentence, the last still being written. */
function thoughtLines(text: string): string[] {
  return text.split(/\n+|(?<=[.!?。！？])\s+/).map((line) => line.trim()).filter((line) => line !== "");
}

/**
 * What the model thought before an answer, where it happened in the turn — the library's activity
 * with text rows: the sentences stream in while the model thinks, and once it moves on the block
 * folds to "Thought for 9 s", to be opened when the person wants to read it.
 */
function ReasoningBlock({ item, live }: { item: Extract<Item, { kind: "reasoning" }>; live: boolean }) {
  // How long the model thought: counted while it thinks, fixed once it moves on.
  const [now, setNow] = useState(() => nowSeconds());
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(nowSeconds()), 500);
    return () => window.clearInterval(timer);
  }, [live]);
  const seconds = Math.max(0, Math.round((item.endedAt ?? (live ? now : item.at ?? now)) - (item.at ?? now)));
  const rows = useMemo<AgentActivityItem[]>(() => thoughtLines(item.text).map((content, at) => ({ id: `${item.id}:${at}`, type: "text", content })), [item.id, item.text]);
  return (
    <div data-testid="thread-reasoning" data-seconds={seconds}>
      <AgentActivity items={rows} contentType="text" status={live ? "working" : "complete"} duration={seconds} />
    </div>
  );
}

function TurnBlock({ turn, cwd, sessionId, todo, busy, current, onApprove }: {
  turn: ThreadTurn<Item>;
  cwd: string;
  sessionId: string | null;
  /** The plan the turn is making; empty when there is none. */
  todo: TodoRow[];
  /** Whether the conversation is running a turn. */
  busy: boolean;
  /** Whether this is the turn the running turn is: the last one. */
  current: boolean;
  onApprove: (id: string, allow: boolean) => Promise<void>;
}) {
  const user = turn.user;
  // A card with no tool call shows nothing, and leaves no empty row in the turn.
  const shown = turn.rows.filter((row) => row.kind !== "activity" || row.entries.some((entry) => entry.kind === "tool"));
  return (
    <>
      {user?.kind === "user" ? (
        <Message from="user" animateIn={user.fresh === true}>
          <MessageBubble variant="solid" animateIn={user.fresh === true}>
            <MessageContent>{user.text}</MessageContent>
          </MessageBubble>
        </Message>
      ) : null}
      {shown.length > 0 ? (
        <Message from="assistant" animateIn={shown.some((row) => "fresh" in row && row.fresh === true)}>
          <MessageContent className="w-full gap-2">
            {todo.length > 0 ? <TodoList items={todo} /> : null}
            {shown.map((item, row) => (
              <div key={item.id} className="w-full">
                <ThreadItem
                  item={item}
                  cwd={cwd}
                  sessionId={sessionId}
                  // The last row of the last turn is the one the turn is still producing.
                  live={busy && current && row === shown.length - 1}
                  onApprove={onApprove}
                />
              </div>
            ))}
          </MessageContent>
        </Message>
      ) : null}
    </>
  );
}

/** One row of a turn. The turn's message wraps it (see `TurnBlock`); a row is only its own content. */
function ThreadItem({ item, cwd, sessionId, live, onApprove }: {
  item: Item;
  /** The folder the conversation works in, where the changed files are. */
  cwd: string;
  /** The conversation, for what only it can answer: a diff against its own first snapshot. */
  sessionId: string | null;
  /** Whether this is the row the running turn is producing right now. */
  live: boolean;
  onApprove: (id: string, allow: boolean) => Promise<void>;
}) {
  const { t } = useI18n();
  if (item.kind === "reasoning") return <ReasoningBlock item={item} live={live} />;
  if (item.kind === "assistant") {
    const citations = answerCitations(item.text);
    const plain = withoutPlanFence(item.text);
    return (
      <div className="w-full">
        {/* The library's reply container: the text while it streams, then a copy action and the
            sources, so a reply can be kept without selecting it by hand. The container marks its
            own state with `data-state`; it takes no other attribute. */}
        <StreamingResponse
          status={item.live ? "streaming" : "complete"}
          copyText={plain}
          onCopy={() => bridge()?.clipboardWriteText?.(plain) ?? Promise.reject(new Error("no clipboard"))}
          sources={citations}
        >
          <div className="prose prose-sm max-w-none dark:prose-invert">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownCode}>{plain}</ReactMarkdown>
          </div>
        </StreamingResponse>
        {item.live && <span className="ml-1 inline-block size-2 animate-pulse rounded-full bg-pen-blue" />}
      </div>
    );
  }
  if (item.kind === "activity") {
    return <TurnActivity card={item} />;
  }
  if (item.kind === "tool") {
    // How long the command took, when both of its ends were seen.
    const seconds = item.startedAt !== undefined && item.endedAt !== undefined ? Math.max(0, Math.round(item.endedAt - item.startedAt)) : null;
    return (
      <ToolResult
        tool="bash"
        title={item.description || item.command.split("\n")[0]}
        status={item.status === "running" ? "running" : item.status === "success" ? "success" : "error"}
        meta={seconds === null ? undefined : t("tookSeconds", { seconds })}
        copyText={item.output}
      >
        <ToolResultOutput language="bash">
          {/* A denied call carries its own reason ("this folder is not trusted yet", "a hook blocked
              it"); the generic sentence would name the wrong cause. */}
          {item.status === "denied" ? (item.output?.trim() || t("commandBlocked"))
            : item.status === "stopped" ? t("stopped")
              : item.output || (item.status === "running" ? "…" : "")}
        </ToolResultOutput>
      </ToolResult>
    );
  }
  if (item.kind === "approval") {
    const reason = item.reason === "plan" ? t("approvalReasonPlan")
      : item.reason === "outside" ? t("approvalReasonOutside")
        : item.reason === "network" ? t("approvalReasonNetwork")
          : item.reason === "broad" ? t("approvalReasonBroad") : t("approvalReasonConfirm");
    return (
      <ToolApproval
        tool={item.command}
        title={t("approvalTitle")}
        description={reason}
        status={item.status === "pending" ? "pending" : item.status === "approved" ? "approved" : "denied"}
        onApprove={() => void onApprove(item.approvalId, true)}
        onDeny={() => void onApprove(item.approvalId, false)}
      />
    );
  }
  if (item.kind === "changes") {
    return <ChangesCard files={item.files} cwd={cwd} sessionId={sessionId} source={item.source} />;
  }
  if (item.kind === "note") {
    return <ThreadNote item={item} />;
  }
  // The person's message is drawn by the turn that holds it (`TurnBlock`); no other row is left.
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
}

