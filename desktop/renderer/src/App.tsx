import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { motion, useReducedMotion } from "motion/react";
import {
  Archive,
  Bot,
  Check,
  ChevronDown,
  ClipboardList,
  Download,
  FileCode2,
  FolderGit2,
  LoaderCircle,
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
  Square,
  Trash2,
  TriangleAlert,
  Unlock,
  X,
  type LucideIcon,
} from "lucide-react";
import { AgentActivity, type AgentActivityItem } from "@/components/agents/agent-activity";
import { Citations, type CitationItem } from "@/components/agents/citations";
import { ContextMeter, type ContextSegment } from "@/components/agents/context-meter";
import { AgentProgress } from "@/components/agents/loading-states/agent-progress";
import { ReasoningText } from "@/components/agents/loading-states/reasoning-text";
import { ThinkingShimmer } from "@/components/agents/loading-states/thinking-shimmer";
import { Message, MessageBubble, MessageContent } from "@/components/agents/message";
import { MessageScroller } from "@/components/agents/message-scroller";
import { PromptInput } from "@/components/agents/prompt-input";
import { TodoList, type TodoItem as TodoRow } from "@/components/agents/todo-list";
import { ToolApproval } from "@/components/agents/tool-approval";
import { ToolResult, ToolResultOutput } from "@/components/agents/tool-result";
import { AnimatedSidebarProvider } from "@/components/motion/animated-sidebar";
import { escapeClaimed } from "@/lib/layers";
import { useLayoutSize } from "@/lib/layout";
import { Button } from "@/components/motion/button";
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
import { api, eventSource, type Attachment, type Overview, type SessionRow, type SessionState, type UiEvent } from "./api";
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
import { HelpModal } from "./components/help-modal";
import { TooltipButton } from "./components/tooltip-button";
import { SettingsWindow } from "./settings";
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
  | { id: string; kind: "tool"; command: string; description?: string; output: string;
      status: ToolStatus }
  | { id: string; kind: "changes"; files: { path: string; added: number; deleted: number }[] }
  | { id: string; kind: "note"; text: string }
  | { id: string; kind: "receipt"; text: string; error?: boolean }
  | { id: string; kind: "approval"; approvalId: string; command: string; description?: string;
      reason?: string; status: "pending" | "approved" | "denied" }
  | ActivityCard;

let counter = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${counter++}`;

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
  switch (ev.type) {
    case "user":
      return [...items, { id: nextId("u"), kind: "user", text: String(ev.text ?? ""), at: ev.at, fresh: live }];
    case "assistant":
      return [...items, { id: nextId("a"), kind: "assistant", text: String(ev.text ?? ""), at: ev.at, fresh: live }];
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
      const args = (ev.args ?? {}) as { command?: string; description?: string };
      const command = String(args.command ?? "");
      const withActivity = addActivity(items, {
        id: nextId("act-tool"), kind: "tool", label: String(args.description ?? ""),
        detail: command, status: "running",
      }, at);
      return [...withActivity, {
        id: nextId("t"), kind: "tool", command,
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
      const args = (ev.args ?? {}) as { command?: string; description?: string };
      const command = String(args.command ?? "");
      const last = items[items.length - 1];
      const base = last && last.kind === "tool"
        ? settleActivity(items, status)
        : addActivity(items, {
          id: nextId("act-tool"), kind: "tool", label: String(args.description ?? ""),
          detail: command, status,
        }, at);
      const tail = base[base.length - 1];
      if (tail && tail.kind === "tool") {
        return [...base.slice(0, -1), {
          ...tail,
          output: String(ev.output ?? tail.output),
          status,
        }];
      }
      return [...base, {
        id: nextId("t"), kind: "tool", command,
        output: String(ev.output ?? ""), status,
      }];
    }
    case "tool": {
      const args = (ev.args ?? {}) as { command?: string; description?: string };
      const command = String(args.command ?? "");
      const status: ToolStatus = ev.ok === false ? "error" : "success";
      const withActivity = addActivity(items, {
        id: nextId("act-tool"), kind: "tool", label: String(args.description ?? ""),
        detail: command, status,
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
      }];
    case "context_edit":
      return [...items, { id: nextId("n"), kind: "note", text: String(ev.note ?? "") }];
    case "compaction":
      return [...items, {
        id: nextId("n"), kind: "note",
        text: String(ev.note ?? "Context compacted."),
      }];
    case "turn_end": {
      const status = String(ev.status ?? "");
      const closed = closeActivity(items, at);
      if (status === "interrupted") {
        return [...closed, { id: nextId("r"), kind: "note", text: String(ev.summary ?? "stopped") }];
      }
      if (status === "done" || status === "replied") return closed;
      return [...closed, {
        id: nextId("r"), kind: "receipt", text: String(ev.summary ?? status), error: true,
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

/** The word a screen reader hears for a tool row's state; the icon beside it is silent. */
function statusWord(status: ToolStatus | undefined, t: Translate): string {
  switch (status) {
    case "running": return t("activityRunning");
    case "success": return t("activityDone");
    case "error": return t("activityFailed");
    case "denied": return t("activityDenied");
    case "stopped": return t("stopped");
    default: return "";
  }
}

function ActivityStatusIcon({ status, reduce }: { status?: ToolStatus; reduce: boolean }) {
  if (status === "running") return <LoaderCircle className={cn("size-4", !reduce && "animate-spin")} />;
  if (status === "error") return <TriangleAlert className="size-4" />;
  if (status === "denied") return <ShieldAlert className="size-4" />;
  if (status === "stopped") return <Square className="size-4" />;
  if (status === "success") return <Check className="size-4" />;
  return null;
}

/**
 * One turn's activity: what it ran, in order, with the state each call ended in. The card stays open
 * while the turn runs and folds into a summary once it is over.
 */
function TurnActivity({ card }: { card: ActivityCard }) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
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

  const rows = useMemo<AgentActivityItem[]>(() => card.entries.map((entry) => {
    if (entry.kind === "message") {
      return { id: entry.id, type: "trace", kind: "message", label: t("activityReply") };
    }
    return {
      id: entry.id,
      type: "trace",
      kind: "run",
      label: (
        <>
          {entry.label || t("activityRun")}
          <span className="sr-only">: {statusWord(entry.status, t)}</span>
        </>
      ),
      detail: entry.detail || undefined,
      icon: <ActivityStatusIcon status={entry.status} reduce={reduce} />,
    };
  }), [card.entries, t, reduce]);

  return (
    <AgentActivity
      items={rows}
      status={card.live ? "working" : "complete"}
      duration={elapsed}
      renderWorkingStatus={({ label }) => (
        <AgentProgress label={typeof label === "string" ? label : undefined} elapsedSeconds={elapsed} />
      )}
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

export default function App() {
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [locale, setLocale] = useState<Locale>("en");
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
  const [items, setItems] = useState<Item[]>([]);
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<PermissionMode>("confirm");
  const [panel, setPanel] = useState<PanelId | null>(null);
  // The launcher is the right-hand column listing every panel; a panel replaces it once one is opened.
  const [launcher, setLauncher] = useState(false);
  /** Whether the right-hand column is showing; the title bar's control toggles it. */
  const [rightOpen, setRightOpen] = useState(false);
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
  const [commands, setCommands] = useState<{ value: string; label: string; description?: string }[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  // The files waiting to go out with the next message; the service owns that list and this mirrors it.
  const [pendingItems, setPendingItems] = useState<Attachment[]>([]);
  /** The hidden input the plus panel's file row opens: a click shows the system picker at once. */
  const fileInput = useRef<HTMLInputElement>(null);
  // The panel the composer's plus opens: what this prompt can be given, beyond the text.
  const [addOpen, setAddOpen] = useState(false);
  const [skills, setSkills] = useState<AddContextSkill[]>([]);
  /** Which skills request the panel's list still answers for. */
  const skillsTicket = useRef(0);
  const { toasts, showToast, dismissToast } = useAnimatedToastStack();
  const notifyRef = useRef<unknown>(settings.notify);
  // The plan the model keeps; `null` until a session state or a `todo` event carries one.
  const [todos, setTodos] = useState<TodoRow[] | null>(null);
  // What the transcript is made of, for the context meter's segments.
  const [breakdown, setBreakdown] = useState<Awaited<ReturnType<typeof api.context>> | null>(null);
  useEffect(() => { notifyRef.current = settings.notify; }, [settings.notify]);

  const loadOverview = useCallback(async () => {
    try {
      setOverview(await api.overview());
    } catch {
      // The sidebar keeps its last list.
    }
  }, []);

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
    const data = await api.session(id);
    setSession(data.state);
    setTodos(readTodos(data.state));
    setItems(data.history.reduce((rows, event) => reduceEvent(rows, event, false), [] as Item[]));
    const saved = data.state.mode as PermissionMode | undefined;
    if (saved && MODES.includes(saved)) setMode(saved);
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
      return;
    }
    void loadSession(sessionId).catch(() => showToast({ title: t("sessionMissing"), status: "error" }));
    void refreshAttachments(sessionId);
    void api.commands(sessionId)
      .then((data) => setCommands(data.commands.map((row) => ({
        value: row.name, label: row.name, description: row.description || row.argumentHint || "",
      }))))
      .catch(() => setCommands([]));
    const close = eventSource(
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
          if (event.status === "done" && settings.next_question === true) {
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
        setItems((current) => reduceEvent(current, event));
      },
      () => {},
    );
    return close;
  }, [sessionId, loadSession, loadOverview, refreshAttachments, settings.next_question, locale, t, showToast]);

  // The transcript's own per-item token counts, refetched when a turn changes it.
  useEffect(() => {
    if (!sessionId) {
      setBreakdown(null);
      return;
    }
    let alive = true;
    void api.context(sessionId).then(
      (data) => { if (alive) setBreakdown(data); },
      () => { if (alive) setBreakdown(null); },
    );
    return () => { alive = false; };
  }, [sessionId, session?.context_tokens, session?.context_window]);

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
    setDraft("");
    setSuggestions([]);
  }, [sessionId, create, mode]);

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

  /**
   * The plus: a panel above the input that lists what this prompt can be given. Skills belong to a
   * conversation, so one is started first when there is none — the same thing sending does.
   */
  const toggleAddContext = useCallback(async () => {
    if (addOpen) {
      setAddOpen(false);
      return;
    }
    setAddOpen(true);
    let id = sessionId;
    if (!id) id = await create();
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
  }, [addOpen, sessionId, create]);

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
        setSettingsOpen(false);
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
  }, [create, addProject, runCommand, settingsOpen]);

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
  const liveActivity = items.some((item) => item.kind === "activity" && item.live);
  const waiting = busy && !streaming && !toolRunning;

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
    <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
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
            className="min-h-0 flex-1"
            viewportClassName="px-5 py-6"
            contentClassName="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-3"
            followOutput
            busy={busy}
            jumpButton
          >
            {!sessionId && (
              <div data-testid="empty-state" className="mx-auto flex w-full max-w-2xl flex-1 flex-col items-center justify-center gap-4 text-center">
                <BrandMarkLarge />
                <p className="text-body text-muted-foreground">{t("welcomeTagline")}</p>
              </div>
            )}
            {items.map((item) => <ThreadItem key={item.id} item={item} onApprove={async (id, allow) => {
              if (!sessionId) return;
              await api.approve(sessionId, id, allow);
            }} />)}
            {/* Before the turn has produced anything the thread says so; between steps it says the model
                is thinking. A running tool already shows its own state, and streaming text is its own row. */}
            {busy && waiting && !liveActivity && (
              <div className="flex h-7 items-center text-muted-foreground">
                <ThinkingShimmer />
              </div>
            )}
            {busy && waiting && liveActivity && (
              <div className="flex h-7 items-center">
                <ReasoningText />
              </div>
            )}
          </MessageScroller>

          <div className="border-t border-border px-5 py-3">
            <div className="mx-auto max-w-3xl">
              {sessionId && (todoItems.length > 0 || busy) && (
                // The card sits on the composer, so it opens upward: the header stays where it is
                // and the list grows into the thread above it.
                <TodoList items={todoItems} direction="up" className="mb-2" />
              )}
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
              <div className="@container" onKeyDownCapture={(event) => {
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
                  model={session?.model ?? overview?.model}
                  models={[{ value: session?.model ?? overview?.model ?? "", label: session?.model ?? overview?.model ?? "" }]}
                  commands={commands}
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
                        setMode(next);
                        if (sessionId) void api.config(sessionId, "mode", next);
                      }} />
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
              <p className="mt-1.5 px-1 text-caption text-tertiary">{t("hint")}</p>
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
          onClose={() => setSettingsOpen(false)}
        />
      )}
      </div>
      <AboutModal open={aboutOpen} onOpenChange={setAboutOpen} />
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
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger>
        <Button variant="ghost" size="sm" data-testid="mode-select" aria-label={`${t("mode")}: ${current.name}`}
          className="h-8 min-w-0 gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground">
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
              <span aria-hidden="true" className="mt-0.5 flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                <row.icon className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block whitespace-nowrap text-sm text-foreground">{row.name}</span>
                <span className="block text-xs leading-4 text-muted-foreground">{row.hint}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ThreadItem({ item, onApprove }: {
  item: Item;
  onApprove: (id: string, allow: boolean) => Promise<void>;
}) {
  const { t } = useI18n();
  if (item.kind === "user") {
    return (
      <Message from="user" animateIn={item.fresh === true}>
        <MessageBubble variant="solid" animateIn={item.fresh === true}>
          <MessageContent>{item.text}</MessageContent>
        </MessageBubble>
      </Message>
    );
  }
  if (item.kind === "assistant") {
    const citations = answerCitations(item.text);
    return (
      <Message from="assistant" animateIn={item.fresh === true}>
        <MessageContent className="prose prose-sm max-w-none dark:prose-invert">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{withoutPlanFence(item.text)}</ReactMarkdown>
        </MessageContent>
        {item.live && <span className="ml-1 inline-block size-2 animate-pulse rounded-full bg-pen-blue" />}
        {citations.length > 0 && (
          <Citations citations={citations} title={t("answerSources")} className="mt-1" />
        )}
      </Message>
    );
  }
  if (item.kind === "activity") {
    return <TurnActivity card={item} />;
  }
  if (item.kind === "tool") {
    return (
      <ToolResult
        tool="bash"
        title={item.description || item.command.split("\n")[0]}
        status={item.status === "running" ? "running" : item.status === "success" ? "success" : "error"}
        copyText={item.output}
        className="my-1"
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
    const added = item.files.reduce((n, f) => n + f.added, 0);
    const deleted = item.files.reduce((n, f) => n + f.deleted, 0);
    return (
      <ToolResult
        tool="git"
        kind="custom"
        icon={<FolderGit2 className="size-icon-s" />}
        title={t("filesChanged", { count: item.files.length })}
        meta={`+${added} −${deleted}`}
        status="success"
        defaultOpen={false}
        className="my-1"
      >
        <ToolResultOutput language="text">
          {item.files.map((file) => `${file.path}  +${file.added} −${file.deleted}`).join("\n")}
        </ToolResultOutput>
      </ToolResult>
    );
  }
  if (item.kind === "note") {
    return <p className="text-caption italic text-tertiary">{item.text}</p>;
  }
  return (
    <p className={cn("text-caption", item.error ? "text-pen-pink" : "text-tertiary")}>{item.text}</p>
  );
}

