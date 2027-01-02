import { createContext, lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { MotionConfig, motion, useReducedMotion } from "motion/react";
import { codeFontFamily, customFontFamily, resolveTerminalFont } from "./lib/fonts";
import { greetingKeys } from "./lib/greeting";
import { isWorkModeOnboardingOpen, loadSettingsWithTimeout, settingWriteIsOptimistic, settingsAfterFailedWrite } from "./lib/onboarding-gate";
import {
  resolveThemeIsDark,
  runThemeReveal,
  writeDocumentDark,
  writeDocumentPreset,
} from "./lib/theme-transition";
import { ThemeCommitController } from "./lib/theme-commit";
import {
  Archive,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  Code2,
  FileText,
  Mail,
  FolderOpen,
  FolderPlus,
  Presentation,
  Table2,
  CircleAlert,
  ClipboardList,
  Copy,
  Download,
  FileSearch,
  FolderGit2,
  GitBranch,
  MessageCircle,
  MoreHorizontal,
  Origami,
  PanelLeftClose,
  Paperclip,
  PenLine,
  Pin,
  PanelRightClose,
  PanelRightOpen,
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
import { ApprovalRow, RowTriangle, STEP_LINE, StatusLine, StepGroup, StepRow, ThoughtRow, isActiveStepRun } from "@/components/thread-steps";
import { clearAgentCodeCache } from "@/components/agents/agent-code";
import { dropSessionCaches, pruneSessionCaches } from "@/lib/cache-budget";
import { createCoalescedRunner } from "@/lib/coalesced-runner";
import { builtinCompactActive, composerActionOf } from "@/lib/composer-input";
import { Citations } from "@/components/agents/citations";
import { ContextMeter, formatTokenCount, type ContextSegment } from "@/components/agents/context-meter";
import { AgentProgress } from "@/components/agents/loading-states/agent-progress";
import { ResponseAction, StreamingResponse } from "@/components/agents/streaming-response";
import { Message, MessageBubble, MessageBubbleContent, MessageContent } from "@/components/agents/message";
import { MessageScroller } from "@/components/agents/message-scroller";
import { ConversationComposer, ComposerToolbar, commandItems, type ComposerHandle, type SlashCommand } from "@/components/agents/conversation-composer";
import { QueuedInputs } from "@/components/agents/queued-inputs";
const QuickWindow = lazy(() => import("@/views/quick-window").then((m) => ({ default: m.QuickWindow })));
import { TodoList, type TodoItem as TodoRow } from "@/components/agents/todo-list";
import { GoalBar } from "@/components/agents/goal-bar";
import { SshPicker, sshConnectionName } from "@/components/agents/ssh-picker";
import { AskCard, type AskCardAnswer } from "@/components/agents/ask-card";
import { WidgetFrame } from "@/components/agents/widget-frame";
import { PlanCard } from "@/components/agents/plan-card";
import { RetractDialog, type RetractAsk } from "@/components/retract-dialog";
import { AnimatedSidebarProvider } from "@/components/motion/animated-sidebar";
import { ResizeHandle } from "@/components/motion/resize-handle";
import { Alert, AlertAction, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { escapeClaimed } from "@/lib/layers";
import { collectTurnSources, sourceDomain } from "@/lib/turn-sources";
import { useLayoutSize } from "@/lib/layout";
import { onExtensionsChanged } from "@/lib/extensions-changed";
import { type AttentionRow, attentionCounts, createOverviewGate, emptyLedger, forget, markFinished, overviewRows, settleLedger } from "@/lib/taskbar-badge";
import { useCopy } from "@/lib/hooks/use-copy";
import { useMessages } from "@/lib/i18n";
import { FileTypeIcon, isImageFilePath, splitFilePath } from "@/lib/file-badge";
import {
  ConversationCwdContext,
  ConversationIdContext,
  ImagePreviewContext,
  OpenFileContext,
  OpenReviewContext,
  WidgetSendContext,
  type ImagePreviewMode,
} from "@/lib/thread-context";
import { openFileWithOpener } from "@/lib/file-opener";
import { OpenFileMenuButton, SharedFileOpenConfirmHost } from "@/components/open-file-menu";
import { TEXT_SHIMMER_CLASS_NAME, TEXT_SHIMMER_KEYFRAMES, textShimmerStyle } from "@/lib/text-shimmer";
import { createMarkdownComponents } from "@/lib/markdown";
import { collectSessionImages } from "@/lib/session-images";
import { forkHostIndexes, opensNoticeTurn, stepRuns, threadTurns, turnProcessFolds, type ThreadTurn } from "@/lib/thread-rows";
import {
  SubagentsContext,
  subagentFlavour,
  subagentStatusKey,
  useSubagents,
  type SubagentRow,
  type SubagentsApi,
} from "@/lib/subagents";
import { SUBAGENT_FLAVOURS, SubagentMark, SubagentStatusChip } from "@/components/subagents";
import { BackgroundTasksStatusChip } from "@/components/background-tasks";
import { CodeIndexStatusChip } from "@/components/code-index-status";
import { compactDurationText, durationText } from "@/lib/duration";
import { useNowSeconds } from "@/lib/clock";
import { tokensPerSecond } from "@/lib/rate";
import { nextReveal, startReveal } from "@/lib/reveal";
import { newTrack, place, type Track } from "@/lib/conversation/adapter";
import {
  APPENDS,
  cutAt,
  nextId,
  nowSeconds,
  readTodos,
  reduceEvent,
  type Item,
  type StatsRow,
} from "./lib/thread-items";
import { Button } from "@/components/motion/button";
import { MorphPopover, MorphPopoverContent, MorphPopoverTrigger } from "@/components/motion/popover-morph";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { Input } from "@/components/motion/input";
import { Loader } from "@/components/motion/loader";
import { ParticleMorph } from "@/components/motion/particle-morph";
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
import { updateSurfaceVisible } from "@/lib/update-surface";
import { cn } from "@/lib/utils";
import { api, eventSource, globalEvents, type Attachment, type CodeReviewBinding, type Overview, type ProviderRow, type ReviewSource, type ReviewTarget, type SessionRow, type SessionState, type SubagentOverviewRow, type TeamsPayload, type UiEvent } from "./api";
import { I18nProvider, resolveLocale, useI18n, type Locale } from "./i18n";
import { BrandMark, Splash } from "./Brand";
import { TitleBar, bridge } from "./TitleBar";
import { PANELS, PersistentBrowserPanel, SidePanel, panelIndexForKey, usePanels, type PanelId } from "./panels";
import { PanelTabs } from "./panels/column-tabs";
import { PanelLauncher } from "./panels/launcher";
import { RightColumn } from "./panels/right-column";
import { Sidebar } from "./sidebar";
import { primeGitStatus } from "./panels/git-panel";
const TerminalDock = lazy(() => import("./panels/terminal-dock").then((m) => ({ default: m.TerminalDock })));
const SettingsWindow = lazy(() => import("./settings").then((m) => ({ default: m.SettingsWindow })));
const SchedulesView = lazy(() => import("./views/schedules").then((m) => ({ default: m.SchedulesView })));
const AutomationsView = lazy(() => import("./views/automations").then((m) => ({ default: m.AutomationsView })));
const PluginsView = lazy(() => import("./views/plugins").then((m) => ({ default: m.PluginsView })));
const CodeReviewView = lazy(() => import("./views/code-review").then((m) => ({ default: m.CodeReviewView })));
const CodeReviewSidePanel = lazy(() => import("./views/code-review").then((m) => ({ default: m.CodeReviewSidePanel })));
const CodeReviewSideStrip = lazy(() => import("./views/code-review").then((m) => ({ default: m.CodeReviewSideStrip })));
import { AboutModal } from "./components/about-modal";
import { CloseConfirmModal } from "./components/close-confirm-modal";
import { ConfirmModal } from "./components/confirm-modal";
import type { AddContextSkill } from "./components/add-context-panel";
import { SlashKindIcon, type SlashPanelSubagent } from "@/components/slash-panel";
import { ModelPicker, ModelPickerButton } from "./components/model-picker";
import { HelpModal } from "./components/help-modal";
import { UpdateCheckModal } from "./components/update-check-modal";
import { normalizeBase } from "@/lib/utils";
import { Tooltip } from "@/components/motion/tooltip";
import { TooltipButton } from "./components/tooltip-button";
import { TeamControlButton } from "./components/teams/team-control";
import { roleLabel, selectableTemplates } from "./lib/team-ui";
import { useSettingsStrings } from "./settings/use-settings-strings";

type PermissionMode = "plan" | "confirm" | "autonomous" | "full";
const MODES: PermissionMode[] = ["plan", "confirm", "autonomous", "full"];
/** Fallback limits for the attachment picker; Settings → Models can lower the image limit. */
const MAX_ATTACHMENTS = 8;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Format a byte limit for the upload rejection line, keeping whole values short. */
function byteLimitLabel(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}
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

type Translate = ReturnType<typeof useI18n>["t"];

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
    case "plan-locked": return t("retractFailedPlanLocked");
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
      // Only a backtick fence whose info string is exactly `todo` is a plan block (the kernel's
      // own rule); any other fence stays in the prose.
      const plan = fence[1][0] === "`" && /^\s*todo\s*$/.test(fence[2]);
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

/** What a running turn is doing, read from what it has produced so far — never assumed. */
type TurnPhase = "thinking" | "executing" | "approval" | "writing" | "compacting" | "advising";

/**
 * The turn's phase from its rows, for the line that says what the agent is doing: a command waiting
 * for the person comes first, then a fold in progress, then a command running, then a reply being
 * written, then the advisor reading the conversation; with none of these the model is thinking.
 */
function turnPhase(rows: Item[]): TurnPhase {
  if (rows.some((row) => (row.kind === "approval" || row.kind === "ask") && row.status === "pending")) return "approval";
  if (rows.some((row) => row.kind === "note" && row.note === "compacting")) return "compacting";
  if (rows.some((row) => row.kind === "tool" && row.status === "running")) return "executing";
  if (rows.some((row) => row.kind === "assistant" && row.live === true)) return "writing";
  if (rows.some((row) => row.kind === "note" && row.note === "advisor-checking")) return "advising";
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
  if (phase === "compacting") {
    return last((row) => (row.kind === "note" && row.note === "compacting" ? row.at : undefined));
  }
  if (phase === "advising") {
    return last((row) => (row.kind === "note" && row.note === "advisor-checking" ? row.at : undefined));
  }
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
  compacting: "phaseCompacting",
  advising: "phaseAdvising",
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
function TurnProgress({ items }: { items: Item[] }) {
  const { t } = useI18n();
  const phase = turnPhase(items);
  const from = phaseStart(items, phase);
  const now = useNowSeconds(true);
  const seconds = from === undefined ? 0 : Math.max(0, Math.round(now - from));
  // A question that waits for the person is its own status: the card says what is asked, and a
  // line under it repeating that the turn is waiting adds nothing.
  if (phase === "approval") return null;
  return (
    <div className="flex h-7 items-center text-muted-foreground">
      <AgentProgress label={t(PHASE_LABEL[phase])} elapsedText={durationText(seconds, t)} running={false} />
    </div>
  );
}

/**
 * Single combined sync for `dark`/`color-scheme` and palette preset on <html>. Combining both in
 * one layout effect guarantees an external snapshot changing light/warm -> dark/frost runs ONE
 * view transition writing both attributes, never two effects cancelling each other.
 * Local clicks already applied both via `ThemeCommitController`, so this effect is idempotent.
 */
function useThemeSurface(webTheme: string | undefined, preset: string | undefined, reduceMotionSetting: unknown) {
  const reduceRef = useRef(reduceMotionSetting);
  reduceRef.current = reduceMotionSetting;
  useLayoutEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const isReduced = () => {
      const rm = reduceRef.current;
      return rm === "always" || (rm !== "off" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    };
    const apply = () => {
      const wantDark = resolveThemeIsDark(webTheme, media.matches);
      const wantPreset = preset && ["frost", "moss", "dusk"].includes(preset) ? preset : "";
      const root = document.documentElement;
      const isDark = root.classList.contains("dark");
      const hasPreset = root.dataset.theme ?? "";
      if (isDark === wantDark && hasPreset === wantPreset) {
        const scheme = wantDark ? "dark" : "light";
        if (root.style.colorScheme !== scheme) root.style.colorScheme = scheme;
        return;
      }
      runThemeReveal(() => {
        writeDocumentDark(wantDark);
        writeDocumentPreset(preset);
      }, { start: "top-right", reduceMotion: isReduced() });
    };
    apply();
    if (webTheme === undefined || webTheme === "system") {
      const onChange = () => apply();
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
  }, [webTheme, preset]);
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
    apply("messageWidth", settings.message_width, ["narrow", "wide"], "standard");
    apply("messageLineHeight", settings.message_line_height, ["compact", "relaxed"], "default");
    apply("codeFont", settings.code_font, ["cascadia", "jetbrains"], "system");
    if (customFontFamily(settings.code_font)) root.style.setProperty("--font-code", codeFontFamily(settings.code_font));
    else root.style.removeProperty("--font-code");
    apply("codeFontSize", settings.code_font_size, ["small", "large"], "default");
    apply("reduceMotion", settings.reduce_motion, ["always"], "system");
    apply("density", settings.density, ["compact", "spacious"], "comfortable");
  }, [
    settings.message_width,
    settings.message_line_height,
    settings.code_font,
    settings.code_font_size,
    settings.reduce_motion,
    settings.density,
  ]);
}

/** What `/api/boot.js` applied before the first frame: the theme when it named one of the three, and the language. */
function initialBoot(): { theme?: string; language?: string; preset?: string; recent?: string | null } {
  const boot = (window as unknown as {
    __nexonBoot?: { theme?: unknown; language?: unknown; preset?: unknown; recent?: unknown };
  }).__nexonBoot;
  return {
    ...(boot?.theme === "light" || boot?.theme === "dark" || boot?.theme === "system" ? { theme: boot.theme } : {}),
    ...(boot?.preset === "frost" || boot?.preset === "moss" || boot?.preset === "dusk" ? { preset: boot.preset } : {}),
    ...(typeof boot?.language === "string" && boot.language !== "system" ? { language: boot.language } : {}),
    ...(typeof boot?.recent === "string" || boot?.recent === null ? { recent: boot.recent } : {}),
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
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  /** A failed settings read must not read as "first run" and pop the onboarding. */
  const [settingsLoadFailed, setSettingsLoadFailed] = useState(false);
  /** Incremented when the settings window asks to show the onboarding again. */
  const [onboardingReplay, setOnboardingReplay] = useState(0);
  const themeControllerRef = useRef<ThemeCommitController | null>(null);
  const getThemeController = useCallback(() => {
    if (!themeControllerRef.current) {
      themeControllerRef.current = new ThemeCommitController({
        readState: () => settingsRef.current,
        applyVisual: (apply) => {
          const reduceMotion = settingsRef.current.reduce_motion === "always"
            || (settingsRef.current.reduce_motion !== "off" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
          const handle = runThemeReveal(apply, { start: "top-right", reduceMotion });
          return handle.committed;
        },
        applyDom: (webTheme, preset) => {
          writeDocumentDark(resolveThemeIsDark(
            webTheme as string | undefined,
            window.matchMedia("(prefers-color-scheme: dark)").matches,
          ));
          writeDocumentPreset(preset as string | undefined);
        },
        commitState: (next, sync) => {
          settingsRef.current = next;
          if (sync) flushSync(() => setSettings(next));
          else setSettings(next);
        },
        save: async (key, value, timeoutMs) => (await api.saveSetting(key, value, false, timeoutMs)) as unknown as Record<string, unknown>,
        readServer: async (timeoutMs) => {
          const data = await api.settings(timeoutMs);
          return { ...data, ...data.values } as unknown as Record<string, unknown>;
        },
      });
    }
    return themeControllerRef.current;
  }, []);

  /** Applies a settings snapshot returned by a service call without clobbering local theme choices. */
  const applyExternalSettings = useCallback((
    data: Record<string, unknown>,
    requestEpoch?: number,
    pendingAtRequest?: { web_theme: boolean; theme_preset: boolean },
  ) => {
    // Never re-expand nested `values` onto top-level fields (top-level is authoritative once
    // optimistic writes are applied); update nested `values` from top-level inside the controller.
    return getThemeController().applyExternalPayload({ ...data }, requestEpoch, pendingAtRequest);
  }, [getThemeController]);

  /** Fetches an external snapshot and merges it once it arrives (protecting local theme clicks). */
  const runExternalSnapshot = useCallback(async (fetcher: () => Promise<unknown>) => {
    const requestEpoch = getThemeController().currentEpoch();
    const pendingAtRequest = getThemeController().pendingFlags();
    const raw = (await fetcher()) as Record<string, unknown>;
    const top = { ...raw, ...(raw.values as Record<string, unknown> | undefined) };
    return applyExternalSettings(top, requestEpoch, pendingAtRequest);
  }, [applyExternalSettings, getThemeController]);

  /** Local UI-only settings patch (e.g. sidebar fold): never touches theme values or triggers theme work. */
  const applyLocalSettingsPatch = useCallback((value: Record<string, unknown>) => {
    settingsRef.current = value;
    setSettings(value);
  }, []);

  useEffect(() => {
    let cancelled = false;
    // The read has a deadline: a hung service falls into the recoverable failed state instead of
    // leaving the splash up forever, and a late answer cannot reopen the guide afterwards.
    void loadSettingsWithTimeout(() => api.settings()).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        const data = result.data;
        const merged = { ...data, ...data.values };
        getThemeController().seed(merged);
        settingsRef.current = merged;
        setSettings(merged);
        setLocale(resolveLocale(data.values.language as string | undefined));
        setSettingsLoaded(true);
      } else {
        setLocale(resolveLocale());
        setSettingsLoadFailed(true);
        setSettingsLoaded(true);
      }
    });
      return () => { cancelled = true; };
  }, [applyExternalSettings, getThemeController]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useThemeSurface(
    settings.web_theme as string | undefined,
    settings.theme_preset as string | undefined,
    settings.reduce_motion,
  );
  useFontScale(settings.font_scale as string | undefined);
  useAppearance(settings);
  const motionPreference = settings.reduce_motion === "always" ? "always" : "user";

  const changeSetting = useCallback(async (key: string, value: unknown): Promise<string | null> => {
    const previous = settingsRef.current;
    if (key === "web_theme" || key === "theme_preset") {
      return getThemeController().set(key, value);
    }
    const next = settingWriteIsOptimistic(key) ? { ...previous, [key]: value } : previous;
    if (next !== previous) {
      settingsRef.current = next;
      setSettings(next);
    }
    if (key === "language") setLocale(resolveLocale(value as string | undefined));
    try {
      await runExternalSnapshot(() => api.saveSetting(key, value));
      setSettingsLoadFailed(false);
      return null;
    } catch (failure) {
      try {
        await runExternalSnapshot(() => api.settings());
        setLocale(resolveLocale(settingsRef.current.language as string | undefined));
      } catch {
        const rolled = settingsAfterFailedWrite(previous, settingsRef.current, key);
        if (rolled !== settingsRef.current) {
          settingsRef.current = rolled;
          setSettings(rolled);
        }
      }
      return failure instanceof Error ? failure.message : String(failure);
    }
  }, [applyExternalSettings, getThemeController, runExternalSnapshot]);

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
          {!splashed && <SplashGate ready={settingsLoaded} onDone={() => {
            sessionStorage.setItem("nexon.splashed", "1");
            setSplashed(true);
          }} />}
          <Workbench
            settings={settings}
            changeSetting={changeSetting}
            setSettings={applyLocalSettingsPatch}
            reloadExternal={(fetcher) => runExternalSnapshot(fetcher)}
            settingsLoaded={settingsLoaded}
            settingsLoadFailed={settingsLoadFailed}
            onSettingsRecovered={() => { setSettingsLoadFailed(false); setSettingsLoaded(true); }}
            onboardingReplay={onboardingReplay}
            onReplayOnboarding={() => setOnboardingReplay((value) => value + 1)}
          />
        </>
      )}
      </I18nProvider>
    </MotionConfig>
  );
}

const EMPTY_SKILLS: AddContextSkill[] = [];

/** Keep a trailing space on a bare leading invocation token so it restores as a composer chip. */
function withTokenTrailingSpace(text: string): string {
  const trimmed = text.trim();
  return /^(?:\/|\$|@agent:)[A-Za-z0-9._-]+$/.test(trimmed) ? `${trimmed} ` : text;
}

function Workbench({ settings, changeSetting, setSettings, reloadExternal, settingsLoaded, settingsLoadFailed, onSettingsRecovered, onboardingReplay, onReplayOnboarding }: {
  settings: Record<string, unknown>;
  /** Saves one setting; the reason the service refused it, or null when it was saved. */
  changeSetting: (key: string, value: unknown) => Promise<string | null>;
  /** Merges a settings snapshot safely with any in-flight local theme choice. */
  setSettings: (value: Record<string, unknown>) => void;
  /** Fetches a settings snapshot at call time (epoch captured before fetch) and merges it safely. */
  reloadExternal: (fetcher: () => Promise<unknown>) => Promise<unknown>;
  /** Whether the settings snapshot from the service has arrived. */
  settingsLoaded?: boolean;
  /** True when the settings read failed; the onboarding must not pop over an empty snapshot. */
  settingsLoadFailed?: boolean;
  /** Clears the failed-settings state once a later read succeeds, so the guide can be reopened. */
  onSettingsRecovered?: () => void;
  /** Incremented each time the settings window asks to show the onboarding again. */
  onboardingReplay?: number;
  /** Lets the settings window reopen the full-screen onboarding. */
  onReplayOnboarding?: () => void;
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
  /** Removes one setting from the folder's `.nexon/settings.json`, restoring the inherited value. */
  const restoreSettingOverride = useCallback(async (key: string): Promise<string | null> => {
    try {
      await reloadExternal(() => api.clearProjectOverride(key, session?.cwd ?? null).then((r) => ({ ...r.settings, ...r.settings.values })));
      return null;
    } catch (failure) {
      return failure instanceof Error ? failure.message : String(failure);
    }
  }, [reloadExternal, session?.cwd]);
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
  const draftRef = useRef("");
  /** Whether the composer holds any text: flips rarely, so the page is not redrawn per keystroke. */
  const [draftHasText, setDraftHasText] = useState(false);
  const composerRef = useRef<ComposerHandle>(null);
  const handoffBusyRef = useRef(false);
  const handoffOperationRef = useRef<{ key: string; id: string } | null>(null);
  const compactBusyRef = useRef(false);
  const [worktreeMode, setWorktreeMode] = useState(false);
  // A plugin's default prompt reaches the composer through this event, with settings closed.
  useEffect(() => {
    const fill = (event: Event) => {
      const prompt = (event as CustomEvent<{ prompt?: unknown }>).detail?.prompt;
      if (typeof prompt !== "string" || !prompt.trim()) return;
      composerRef.current?.setDraft(withTokenTrailingSpace(prompt));
      setSettingsOpen(false);
    };
    window.addEventListener("nexon:composer-fill", fill);
    return () => window.removeEventListener("nexon:composer-fill", fill);
  }, []);
  const [mode, setMode] = useState<PermissionMode>("confirm");
  /** Whether the person picked a mode on the blank page; an unpicked blank page follows the saved default. */
  const modeTouchedOnBlank = useRef(false);
  useEffect(() => {
    if (sessionId) {
      modeTouchedOnBlank.current = false;
      return;
    }
    if (modeTouchedOnBlank.current) return;
    const saved = settings.default_mode;
    if (typeof saved === "string" && MODES.includes(saved as PermissionMode)) setMode(saved as PermissionMode);
  }, [sessionId, settings.default_mode]);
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
  void appFolder;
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
  // A picture opened from one conversation belongs to that conversation, not the next one.
  useEffect(() => { setPanelImage(null); }, [sessionId]);
  useEffect(() => {
    setConfirmAction((current) => (current && current.kind !== "remove-project" && current.id !== sessionId ? null : current));
  }, [sessionId]);
  const applyMode = useCallback((next: PermissionMode) => {
    setMode(next);
    if (!sessionId) modeTouchedOnBlank.current = true;
    if (sessionId) {
      void api.config(sessionId, "mode", next).then((data) => {
        // The service may refuse a mode that cannot take effect (an untrusted folder stays on
        // confirm); the selector follows what the session actually uses, not the request.
        const actual = data.state?.mode;
        if (typeof actual === "string" && (MODES as string[]).includes(actual)) setMode(actual as PermissionMode);
      }).catch(() => undefined);
    }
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
   * A tool's picture opens in the right column, beside the conversation, so the thread keeps its
   * place; a picture that belongs to the message itself opens over the page at full size. With no
   * conversation folder and no picture URL there is nothing to show, so the centred view is the
   * fallback for a panel picture too.
   */
  const openPicture = useCallback((src: string, alt: string, path?: string, mode: ImagePreviewMode = "panel") => {
    if (mode === "lightbox") {
      setPicture({ src, alt });
      return;
    }
    if (src || session?.cwd) {
      setPanelImage({ ...(src ? { src } : {}), ...(path ? { path } : {}), alt });
      openPanel("image");
      return;
    }
    setPicture({ src, alt });
  }, [session?.cwd, openPanel]);
  /** Which changes the review panel shows; the thread's change card opens it on this turn's. */
  const [reviewSource, setReviewSource] = useState<ReviewSource>("unstaged");
  const [reviewTarget, setReviewTarget] = useState<ReviewTarget | null>(null);
  const [reviewFocus, setReviewFocus] = useState<{ path: string; nonce: number } | null>(null);
  const openReview = useCallback((source: ReviewSource, focusPath?: string, target?: ReviewTarget) => {
    setReviewSource(source);
    setReviewTarget(source === "turn" ? (target ?? null) : null);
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
  const stopSubagent = useCallback(async (agentId: string, runId?: string): Promise<string | null> => {
    if (!sessionId) return "No conversation is open.";
    try {
      await api.stopSubagent(sessionId, agentId, runId);
      return null;
    } catch (failure) {
      return failure instanceof Error ? failure.message : String(failure);
    }
  }, [sessionId]);
  // Live collaboration overview for the sub-agents panel: message receipts, acceptance and queue
  // counts. Polled every 2s while the session is open so receipts never go stale between runs.
  const [subagentOverview, setSubagentOverview] = useState<SubagentOverviewRow[]>([]);
  useEffect(() => {
    setSubagentOverview([]);
    if (!sessionId) return;
    let alive = true;
    const load = () => {
      void api.subagentOverview(sessionId)
        .then((data) => { if (alive) setSubagentOverview(data.subagents); })
        .catch(() => { /* overview is best effort; thread rows still show */ });
    };
    load();
    const timer = setInterval(load, 2_000);
    return () => { alive = false; clearInterval(timer); };
  }, [sessionId, subagentRows.length]);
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
    overview: subagentOverview,
  }), [subagentRows, subagentSelected, openSubagent, stopSubagent, subagentTrace, subagentOverview]);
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
  // The side-question tab cannot work in the assistant's conversation, so its column never holds
  // one: a tab that was open when the assistant opened is taken out as soon as it is known.
  useEffect(() => {
    if (!assistantOpen || !openPanels.includes("side")) return;
    const rest = openPanels.filter((row) => row !== "side");
    setOpenPanels(rest);
    if (activePanel === "side") setActivePanel(rest[rest.length - 1] ?? null);
    if (rest.length === 0) setLauncher(true);
  }, [assistantOpen, openPanels, activePanel]);
  /** The terminal dock: open or closed, and mounted from its first opening so its shells survive. */
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTarget, setSettingsTarget] = useState<{ page: "updates" | "models" | "code-index" | "connectors"; tab?: string; nonce: number } | null>(null);
  // Onboarding: full screen under the title bar after the splash has finished and the settings
  // snapshot has arrived. The service decides once per batch (`work_mode_onboarding_due`) using
  // the saved guide revision in the home's settings, so upgrades show it once to everyone and a
  // second window or a cleared browser cache does not ask again.
  const [onboardingReplayOpen, setOnboardingReplayOpen] = useState(false);
  useEffect(() => {
    if ((onboardingReplay ?? 0) > 0) setOnboardingReplayOpen(true);
  }, [onboardingReplay]);
  const onboardingOpen = isWorkModeOnboardingOpen({
    settingsLoaded: settingsLoaded === true,
    settingsLoadFailed: settingsLoadFailed === true,
    replayOpen: onboardingReplayOpen,
    due: settings.work_mode_onboarding_due,
  });
  const closeOnboarding = () => {
    setOnboardingReplayOpen(false);
  };
  // The main area shows the thread, or the scheduled tasks the sidebar opens over it.
  const [view, setView] = useState<"chat" | "schedules" | "automations" | "plugins" | "codeReview">("chat");
  // A conversation started from a pull request shows the pull request beside it; the binding is
  // read from the stored chat bindings when the conversation opens.
  const [codeReviewBinding, setCodeReviewBinding] = useState<CodeReviewBinding | null>(null);
  const [codeReviewSideOpen, setCodeReviewSideOpen] = useState(true);
  const [codeReviewSideWidth, setCodeReviewSideWidth] = useLayoutSize("codeReviewSideWidth", 28 * 16);
  const codeReviewSideWidthStart = useRef(codeReviewSideWidth);
  const codeReviewSideT = useMessages("codeReview", {
    sideHide: "Hide pull request panel",
    sideShow: "Show pull request panel",
    resizePanel: "Resize pull request panel",
  });
  useEffect(() => {
    if (!sessionId || view !== "chat") {
      setCodeReviewBinding(null);
      return;
    }
    let cancelled = false;
    // The previous conversation's binding must not stay on screen while this one is read.
    setCodeReviewBinding(null);
    api.codeReviewSession(sessionId).then((res) => {
      if (cancelled) return;
      setCodeReviewBinding(res.target);
      if (res.target) setCodeReviewSideOpen(true);
    }).catch(() => { if (!cancelled) setCodeReviewBinding(null); });
    return () => { cancelled = true; };
  }, [sessionId, view]);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [updateCheckOpen, setUpdateCheckOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState("");
  /** Editing the label of a fork or side branch from the header chip. */
  const [branchLabelEditing, setBranchLabelEditing] = useState(false);
  const [branchLabelText, setBranchLabelText] = useState("");
  const [branchLabelBusy, setBranchLabelBusy] = useState(false);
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
  /** Every picture this conversation has shown, oldest first, for the image panel's history. */
  const conversationImages = useMemo(
    () => collectSessionImages(items, attachmentItems, sessionId),
    [items, attachmentItems, sessionId],
  );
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
  /** Whether the reader is at the live edge, as the scroller reports it; a re-read keeps them there. */
  const atLiveEdgeRef = useRef(true);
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
  /** What the page opened at: the blank-page greeting follows the local hour of that moment. */
  const [greetingAt] = useState(() => new Date());
  const greeting = greetingKeys(greetingAt);
  const [pickerOpen, setPickerOpen] = useState(false);
  /**
   * A model chosen for the next conversation before it exists: applied to that conversation when
   * the first message creates it, never written to the supplier default.
   */
  const [draftModel, setDraftModel] = useState<{ providerId: string; model: string } | null>(null);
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
  /**
   * The connection picked on the blank page, before a conversation exists. It is only a
   * draft: the session is made with that binding when the first words are sent, and it is
   * forgotten the moment a conversation is opened instead.
   */
  const [draftSshId, setDraftSshId] = useState<string | null>(null);
  /** Bumped by "try again" on a conversation that could not be read: it is opened again from its first request. */
  const [reconnect, setReconnect] = useState(0);
  const [providerRows, setProviderRows] = useState<ProviderRow[]>([]);
  const [providersLoaded, setProvidersLoaded] = useState(false);
  const { t: settingsT } = useSettingsStrings();
  const [teamsPayload, setTeamsPayload] = useState<TeamsPayload | null>(null);
  const [skillsState, setSkillsState] = useState<{ owner: string | null; items: AddContextSkill[] }>({ owner: null, items: EMPTY_SKILLS });
  const skills = skillsState.owner === sessionId ? skillsState.items : EMPTY_SKILLS;
  const [subagents, setSubagents] = useState<SlashPanelSubagent[]>([]);
  /** Which session's skills have finished loading, so the `/` panel does not ask twice. */
  const skillsLoadedOwner = useRef<string | null | undefined>(undefined);
  /** Which session's skills request is currently in flight. */
  const skillsLoadingOwner = useRef<string | null | undefined>(undefined);
  /** Whether available sub-agents have been fetched since the last settings or extension change. */
  const subagentsLoaded = useRef(false);
  /** Which skills request the panel's list still answers for. */
  const skillsTicket = useRef(0);
  /** Which command-catalog request the panel's list still answers for. */
  const commandsTicket = useRef(0);
  const subagentsTicket = useRef(0);
  /** Where the event stream is: the last number applied and the turn and tool call it is on. */
  const trackRef = useRef<Track>(newTrack());
  /** The message this page took back itself, so its own event does not send the thread through a full read. */
  const selfRetract = useRef<number | null>(null);
  const { toasts, showToast, dismissToast, updateToast } = useAnimatedToastStack();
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
  /** Re-reads the whole snapshot: for pages whose state also lives in files the page can edit by hand. */
  const reloadSettings = useCallback(async () => {
    try {
      await reloadExternal(() => api.settings());
      onSettingsRecovered?.();
    } catch {
      // A failed re-read keeps what is shown; the next save or reopen reads again.
    }
  }, [reloadExternal, onSettingsRecovered]);
  const notifyRef = useRef<unknown>(settings.notify);
  const notifyTasksRef = useRef<unknown>(settings.notify_tasks);
  const notifySoundRef = useRef<unknown>(settings.notify_sound);
  /**
   * The open conversation's name as it is said on screen, in the page's language. The assistant's
   * conversation is named by the page, not by its record: the record keeps whatever the service
   * wrote when it was made, and a notice that reads that name would say it in that language alone.
   */
  const sessionTitleRef = useRef("");
  const sessionTitleTRef = useRef(t);
  sessionTitleTRef.current = t;
  useEffect(() => {
    sessionTitleRef.current = assistantOpen ? sessionTitleTRef.current("assistantTitle") : session?.title ?? "";
  }, [assistantOpen, session?.title, locale, t]);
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
    if (draftHasText) return;
    requestPrediction(sessionId, `${sessionId}:${placement}:${predictionTurn}`);
  }, [clearPrediction, draftHasText, items.length, placement, predictionTurn, requestPrediction, session?.busy, sessionId, settings.prompt_prediction]);

  /**
   * The dot on the app's taskbar button. A conversation counts as looked at only while the window is
   * showing it. Live status changes and overview snapshots feed the same ledger.
   *
   * Every change is reported, and the shell is the one that remembers what it last drew: it can also
   * be told to clear by no one else, and a page that kept its own copy of "what was sent" would never
   * say it again after the shell's copy was cleared underneath it.
   */
  const attentionLedgerRef = useRef(emptyLedger());
  const attentionTRef = useRef(t);
  attentionTRef.current = t;
  const attentionRowsRef = useRef<AttentionRow[]>([]);
  const visibleChatRef = useRef<string | null>(null);
  visibleChatRef.current = view === "chat" && !settingsOpen ? sessionId : null;
  const pushAttention = useCallback(() => {
    const counts = attentionCounts(attentionLedgerRef.current, attentionRowsRef.current);
    const translate = attentionTRef.current;
    const parts = [
      counts.waiting > 0 ? translate(counts.waiting === 1 ? "attentionWaitingOne" : "attentionWaitingOther", { count: counts.waiting }) : "",
      counts.error > 0 ? translate(counts.error === 1 ? "attentionErrorOne" : "attentionErrorOther", { count: counts.error }) : "",
      counts.done > 0 ? translate(counts.done === 1 ? "attentionDoneOne" : "attentionDoneOther", { count: counts.done }) : "",
    ].filter(Boolean);
    bridge()?.taskbarBadge?.(parts.length > 0 ? { counts, detail: parts.join(" · ") } : null);
  }, []);
  const pushAttentionRef = useRef(pushAttention);
  pushAttentionRef.current = pushAttention;

  /** Which look at the overview is the newest: an older answer that arrives late is left alone. */
  const overviewGateRef = useRef(createOverviewGate());
  const attentionChanges = useRef(new Map<string, AttentionRow>());
  const loadOverviewOnce = useCallback(async () => {
    const look = overviewGateRef.current.begin();
    attentionChanges.current.clear();
    try {
      const next = await api.overview();
      // Looks are started from many places and answer in no order. An older answer describes a
      // moment that has passed: taken now, a conversation that was between two turns would read as
      // finished, and one that just started as not running.
      if (!overviewGateRef.current.isCurrent(look)) return;
      // A conversation that was running and is not any more, out of sight of the person, is
      // something to read from here on.
      // Keep transitions delivered while this snapshot was in flight.
      const rows = new Map(overviewRows(next).map((row) => [row.id, row]));
      for (const [id, row] of attentionChanges.current) rows.set(id, row);
      attentionRowsRef.current = [...rows.values()];
      attentionLedgerRef.current = settleLedger(attentionLedgerRef.current, attentionRowsRef.current, document.hidden ? null : visibleChatRef.current);
      setOverview(next);
      pushAttentionRef.current();
    } catch {
      // The sidebar keeps its last list.
    }
  }, []);
  // Polls, focus changes and events can arrive together; share one request and refresh once more
  // after it settles so no trigger's update is lost.
  const loadOverview = useMemo(() => createCoalescedRunner(loadOverviewOnce), [loadOverviewOnce]);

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

  useEffect(() => {
    const onOpenSettings = (event: Event) => {
      const detail = (event as CustomEvent<{ page?: "updates" | "models"; tab?: string }>).detail;
      if (detail?.page) {
        setSettingsTarget((cur) => ({ page: detail.page!, tab: detail.tab, nonce: (cur?.nonce ?? 0) + 1 }));
      }
      setSettingsOpen(true);
    };
    window.addEventListener("nexon:open-settings", onOpenSettings);
    const onFileOpenNotice = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: string; message?: string }>).detail;
      if (!detail?.message) return;
      showToast({ title: detail.message, status: detail.kind === "error" ? "error" : "success" });
    };
    window.addEventListener("nexon:file-open-notice", onFileOpenNotice);
    return () => {
      window.removeEventListener("nexon:open-settings", onOpenSettings);
      window.removeEventListener("nexon:file-open-notice", onFileOpenNotice);
    };
  }, [showToast]);

  useEffect(() => { void loadOverview(); }, [loadOverview]);
  // The Git panel opens on the folder's last status instead of a spinner: the status is read as
  // soon as a conversation opens, before the panel is asked for.
  useEffect(() => {
    const cwd = session?.id === sessionId ? session.cwd : "";
    if (!cwd) return;
    void api.git(cwd).then(
      (status) => primeGitStatus(cwd, status),
      () => undefined,
    );
  }, [session?.id, sessionId, session?.cwd]);
  // The Review panel opens on rows too: its default source is read into the panel's cache as soon
  // as a conversation is open (and again after a turn or file change), before Review is asked for.
  // Loading the lazy chunk here as well means opening the panel waits for neither the module nor
  // the git read; the mounted panel still refreshes the source in the background.
  const reviewOpen = openPanels.includes("review");
  useEffect(() => {
    const cwd = session?.id === sessionId ? session.cwd : "";
    if (!cwd || reviewOpen) return;
    void import("./panels/review-panel")
      .then((mod) => mod.prefetchReviewListing(cwd, sessionId, "unstaged"))
      .catch(() => undefined);
  }, [session?.id, sessionId, session?.cwd, folderRefresh, reviewOpen]);
  // Another window, the assistant or a background turn can add, rename, archive or remove a
  // conversation without this page hearing an event. A slow visible-page fallback keeps the
  // sidebar's list and counts current without polling a hidden window.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadOverview();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [loadOverview]);
  useEffect(() => {
    if (overview) (window as unknown as { __nexonReady?: boolean }).__nexonReady = true;
  }, [overview]);
  const hasActiveBackground = useMemo(() => {
    if (!overview) return false;
    const active = (row: SessionRow) => row.busy || row.status === "approval" || (row.pending_approvals ?? 0) > 0;
    // Dispatched tasks count too: one running while nothing else is, the page still has a reason
    // to keep looking while it is hidden, or the dot would miss its ending until the window is seen.
    return overview.no_project.sessions.some(active)
      || overview.projects.some((project) => project.sessions.some(active))
      || (overview.dispatched ?? []).some(active);
  }, [overview]);

  useEffect(() => {
    if (!session?.busy && !hasActiveBackground) return;
    // While something runs the page keeps looking, hidden too: the taskbar button's dot is told from
    // here when a conversation ends out of sight. A hidden page's timers are slowed by the browser.
    const timer = setInterval(() => { void loadOverview(); }, 8_000);
    const onVisible = () => { void loadOverview(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [session?.busy, hasActiveBackground, loadOverview]);

  // Only showing the conversation clears its unread result. A pending request survives focus.
  useEffect(() => {
    const seen = () => {
      if (document.hidden || !visibleChatRef.current) return;
      attentionLedgerRef.current = forget(attentionLedgerRef.current, visibleChatRef.current);
      pushAttentionRef.current();
    };
    seen();
    document.addEventListener("visibilitychange", seen);
    window.addEventListener("focus", seen);
    return () => {
      document.removeEventListener("visibilitychange", seen);
      window.removeEventListener("focus", seen);
    };
  }, [sessionId, view, settingsOpen]);

  // The dot's description is in the page's language: one chosen while a dot is up is not left
  // saying it in the language it was drawn in.
  useEffect(() => { pushAttentionRef.current(); }, [locale]);

  useEffect(() => {
    const onFocus = () => {
      void loadOverview();
      // Re-read settings so another web window's completed/skipped guide also closes this window's guide.
      void reloadExternal(() => api.settings()).catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadOverview, reloadExternal]);

  const loadSession = useCallback(async (id: string) => {
    try {
      const data = await api.session(id);
      // A read that was on its way when the person opened another conversation must not put that
      // conversation's rows on the screen.
      if (id !== sessionIdRef.current) return data;
      setSession(data.state);
      setTodos(readTodos(data.state));
      // A read replaces the rows, and for the moment between the old ones leaving and the new ones
      // being measured the content is short: the browser clamps the scroll position to the top and
      // does not put it back. So a read of a conversation that is already on screen is a new
      // placement when the reader was at the live edge — which is where a second read (the
      // stream's own hello, a missed event, a retraction) finds anyone who had not scrolled up.
      const atLiveEdge = atLiveEdgeRef.current;
      setItems(data.history.reduce((rows, event) => reduceEvent(rows, event, false), [] as Item[]));
      // The first read of a conversation is what puts its rows on screen.
      if (placedFor.current !== id) {
        placedFor.current = id;
        setPlacement((count) => count + 1);
      } else if (atLiveEdge) {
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

  const prevCodeSessionRef = useRef<string | null>(sessionId);
  const prevPruneSessionRef = useRef<string | null>(sessionId);
  useEffect(() => {
    // Only clear/prune when switching to a different real session (not on stream reconnect or blank page).
    if (!sessionId) return;
    if (prevCodeSessionRef.current !== sessionId) {
      prevCodeSessionRef.current = sessionId;
      clearAgentCodeCache();
    }
    // Wait until the new session's record has loaded so `keepCwd` reflects the target workspace.
    if (session?.id === sessionId && prevPruneSessionRef.current !== sessionId) {
      prevPruneSessionRef.current = sessionId;
      pruneSessionCaches(sessionId, session.cwd);
    }
  }, [sessionId, session?.id, session?.cwd]);

  useEffect(() => {
    // The plan belongs to one conversation: a blank page or another conversation must never show
    // the rows of the one that was left while its own state is on the way.
    setTodos(null);
    if (!sessionId) {
      setSession(null);
      setItems([]);
      commandsTicket.current += 1;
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
    /** Whether this stream has already said hello; only a stream that comes back reads again. */
    let streamSeen = false;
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
          // Why the conversation could not be read is shown where it would be, and a stream that
          // keeps retrying beside it is of no use: it is closed here.
          close?.();
          close = null;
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
          // The stream was opened before the conversation was read, so what arrived meanwhile is
          // already waiting for that read and the first hello has nothing to add. A stream that
          // comes back after a break, during which events were sent to nobody, reads the record
          // again; what arrives while that read is on its way waits for it.
          if (streamSeen) void read();
          streamSeen = true;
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
        // turn as running from its first moment, whichever window or schedule started it. A notice
        // turn does the same: while a sub-agent's report, a background task's result or the goal's
        // own continuation is being worked, the conversation is busy and can be stopped.
        const startsTurn = event.type === "user" || event.type === "subagent_notice"
          || event.type === "task_notice" || event.type === "goal_notice";
        if (startsTurn && event.state) {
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
        if (event.type === "plan") {
          const nextPlan = (event.plan ?? null) as SessionState["plan"];
          setSession((current) => (current ? { ...current, plan: nextPlan } : current));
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
          // The two event streams can arrive in either order. Report before opening the notification.
          if (document.hidden) {
            attentionLedgerRef.current = markFinished(attentionLedgerRef.current, sessionId,
              event.status === "error" || event.status === "stopped_token_budget" ? "error" : "done");
            pushAttentionRef.current();
          }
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
    // The stream is opened first, so nothing that happens while the conversation is being read can
    // fall between the read and the stream: what arrives waits in `pending` and is applied on top of
    // the read. Opening it after the read, as this did before, left that moment to be covered by a
    // second read on the stream's hello — and a second read replaces the rows, which empties the
    // content for a frame and lets the browser clamp a reader who was at the end back to the top.
    // A conversation that cannot be read closes its stream again in the read itself.
    close = open();
    void read().then(() => {
      if (!alive) return;
      void refreshAttachments(sessionId);
      const ticket = ++commandsTicket.current;
      void api.commandCatalog({ session: sessionId })
        .then((data) => {
          if (ticket === commandsTicket.current) setCommands(commandItems(data.catalog.commands));
        })
        .catch(() => {
          if (ticket === commandsTicket.current) setCommands([]);
        });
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
  /** The project folder last opened: the default scope shown on the blank page. */
  const [recentProject, setRecentProject] = useState<string | null>(() => {
    const boot = initialBoot();
    if (boot.recent !== undefined) return boot.recent;
    // An older settings file had no `recent_project`; keep what the previous build left behind once.
    try { return localStorage.getItem("nexon.recent-project") || null; } catch { return null; }
  });
  const recentProjectRef = useRef(recentProject);
  const rememberProject = useCallback((project: string | null) => {
    if (recentProjectRef.current === project) return;
    recentProjectRef.current = project;
    setRecentProject(project);
    // Stored in NEXON_HOME: localStorage changes origin with the service's port every launch. An
    // empty string records "no project" because the settings file drops null values.
    void reloadExternal(() => api.saveSetting("recent_project", project ?? "")).catch(() => undefined);
  }, [reloadExternal]);
  /** Whether the sidebar's project picker is open; the shortcut and the menu open it too. */
  useEffect(() => {
    if (session?.id === sessionId && session.cwd) setLastCwd(session.cwd);
    if (session?.id === sessionId && typeof session.project === "string" && session.project) rememberProject(session.project);
  }, [session, sessionId, rememberProject]);
  /** The folder the blank page will start in: the recent project, else no project (temporary workspace). */
  const draftCwd = nextCwd === undefined ? (recentProject || lastCwd || null) : nextCwd;

  const create = useCallback(async (opts?: { worktree?: boolean }): Promise<string | null> => {
    setView("chat");
    // A task started while a conversation is open belongs to that conversation's folder. One started
    // from the blank page belongs to the folder chosen for it; with nothing chosen it continues in
    // the folder the last conversation was in, or the folder the app was opened on. `null` is the
    // choice to work without a project: the service then makes an isolated workspace.
    const here = session?.id === sessionId
      ? session.cwd
      : draftCwd;
    const useWorktree = opts?.worktree ?? worktreeMode;
    // A drafted SSH connection attaches only when the conversation is made from the blank
    // page: continuing inside an open conversation must never rebind it silently.
    const draftSsh = session?.id === sessionId ? null : draftSshId;
    try {
      const made = await api.createSession(here, {
        ...(useWorktree ? { worktree: true } : {}),
        ...(draftSsh ? { sshConnectionId: draftSsh } : {}),
      });
      // A model chosen on the blank page belongs to this conversation only.
      if (draftModel) {
        try {
          await api.config(made.id, "model", { providerId: draftModel.providerId, model: draftModel.model });
        } catch (failure) {
          showToast({
            title: t("pickerSwitchFailed", { error: failure instanceof Error ? failure.message : String(failure) }),
            status: "error",
          });
        }
        setDraftModel(null);
      }
      // The permission mode chosen on the blank page belongs to the new conversation: it is
      // written once here, never again with every later message (a stale page state must not be
      // able to overwrite the mode a conversation already runs with).
      try {
        await api.config(made.id, "mode", mode);
      } catch (failure) {
        showToast({
          title: t("mode"),
          description: failure instanceof Error ? failure.message : String(failure),
          status: "error",
        });
      }
      location.hash = made.id;
      setSessionId(made.id);
      setNextCwd(undefined);
      setWorktreeMode(false);
      setDraftSshId(null);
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
  }, [draftCwd, draftModel, session, sessionId, mode, worktreeMode, draftSshId, loadOverview, showToast, t]);

  /**
   * A new task starts on the blank page with the logo, as the app does when it opens, in the folder
   * that was chosen for it. The conversation is made when the first words are sent, so nothing
   * empty is left behind when the person changes their mind.
   */
  const newTask = useCallback((cwd?: string | null) => {
    setNextCwd(cwd === undefined ? undefined : cwd);
    setDraftModel(null);
    setWorktreeMode(false);
    setDraftSshId(null);
    setView("chat");
    location.hash = "";
    setSessionId(null);
  }, []);

  /** The shortcut and the native menu's entry open a fresh blank page in the recent project. */
  const askNewTask = useCallback(() => {
    setSideOpen(true);
    newTask();
  }, [newTask]);

  /**
   * Fold this conversation's older messages on the service side. Both the context meter's
   * Compact button and the typed `/compact` command go through here: nothing is sent as a
   * message, and the compaction events drive the pending line and the fold note in the thread.
   */
  const runCompact = useCallback(async (targetId: string): Promise<boolean> => {
    if (compactBusyRef.current) return false;
    compactBusyRef.current = true;
    setCompacting(true);
    try {
      const result = await api.compact(targetId);
      // A fold the service explicitly rejected (for example one that would not shrink the
      // request) comes back as HTTP 200 with a reason: it is a failure, not a quiet skip.
      if (typeof result.reason === "string" && result.reason.trim() !== "") {
        if (sessionIdRef.current === targetId) {
          setItems((current) => [...current, {
            id: nextId("n"), kind: "note", note: "compact-failed",
            text: result.reason ?? "",
          }]);
        }
        return false;
      }
      setSession((current) => {
        if (!current || current.id !== targetId || typeof result.tokens !== "number" || !Number.isFinite(result.tokens)) {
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
      if (sessionIdRef.current === targetId) void api.context(targetId).then(setBreakdown, () => undefined);
      return true;
    } catch (failure: unknown) {
      // The refusal is about this conversation, so it is shown in it.
      if (sessionIdRef.current === targetId) {
        setItems((current) => [...current, {
          id: nextId("n"), kind: "note", note: "compact-failed",
          text: failure instanceof Error ? failure.message : String(failure),
        }]);
      }
      return false;
    } finally {
      compactBusyRef.current = false;
      setCompacting(false);
    }
  }, []);

  /** What Enter does while a turn is running; the General settings page chooses it. Ctrl+Enter does the other. */
  const runningMode: "steer" | "queue" = settings.send_while_running === "queue" ? "queue" : "steer";
  const send = useCallback(async (text: string, sendMode?: "steer" | "queue") => {
    const clean = text.trim();
    if (!clean) return;
    clearPrediction();
    const action = composerActionOf(clean);
    if (action?.kind === "handoff") {
      // Handing off needs a conversation to read; a blank page has nothing to summarize yet.
      if (!sessionId || session?.id !== sessionId) {
        showToast({ title: t("handoffFailed"), description: t("handoffNeedsSession"), status: "error" });
        return;
      }
      if (handoffBusyRef.current) return;
      handoffBusyRef.current = true;
      const sourceId = sessionId;
      const instruction = action.instruction;
      // A retry of the same request reuses its operation id, so a response lost on the wire
      // returns the conversation the service already made instead of creating a second one.
      const opKey = `${sourceId}\n${clean}`;
      if (handoffOperationRef.current?.key !== opKey) {
        handoffOperationRef.current = { key: opKey, id: crypto.randomUUID() };
      }
      const operationId = handoffOperationRef.current.id;
      // The handoff request leaves the composer the moment it is sent and sits in the conversation
      // while the brief is written, the same as any other message the person sent.
      const pendingId = nextId("u");
      composerRef.current?.clearIfClean(clean);
      setSuggestions([]);
      setItems((current) => [...current, {
        id: pendingId, kind: "user", text: clean, at: nowSeconds(), fresh: true, optimistic: true,
      }]);
      setFollowTick((count) => count + 1);
      // A handoff waits for a model call, so the page says it is working instead of looking dead.
      const progress = showToast({ title: t("handoffProgress"), status: "loading", duration: 0 });
      try {
        const made = await api.handoff(sourceId, instruction, locale, operationId);
        handoffOperationRef.current = null;
        updateToast(progress, { title: t("handoffDone"), status: "success", duration: 3200 });
        // The person may have opened another conversation while the brief was written: the new
        // conversation is ready, but it must not pull them away from what they chose to read.
        if (sessionIdRef.current === sourceId) {
          setView("chat");
          location.hash = made.id;
          setSessionId(made.id);
        }
        await loadOverview();
      } catch (failure) {
        // Only this conversation's own screen gets its row taken off and its words back.
        if (sessionIdRef.current === sourceId) {
          setItems((current) => current.filter((item) => item.id !== pendingId));
          composerRef.current?.restoreIfEmpty(clean);
        }
        dismissToast(progress);
        showToast({
          title: t("handoffFailed"),
          description: failure instanceof Error ? failure.message : String(failure),
          status: "error",
        });
      } finally {
        handoffBusyRef.current = false;
      }
      return;
    }
    // `/compact` is a manual compaction action, not a prompt: it folds the context straight away
    // and never puts a user message in the conversation. Only the built-in command does this; a
    // user, project or plugin command of the same name replaces it and is sent as usual.
    if (action?.kind === "compact" && builtinCompactActive(commands)) {
      // The compact command takes nothing after it; words written there are not silently dropped.
      if (action.args !== "") {
        showToast({ title: t("compactNoArgs"), status: "error" });
        return;
      }
      if (!sessionId || session?.id !== sessionId) {
        showToast({ title: t("compactNeedsSession"), status: "error" });
        return;
      }
      if (compactBusyRef.current) return;
      composerRef.current?.clearIfClean(clean);
      setSuggestions([]);
      const ok = await runCompact(sessionId);
      if (!ok && sessionIdRef.current === sessionId) composerRef.current?.restoreIfEmpty(clean);
      return;
    }
    const worktreeAction = action?.kind === "worktree" ? action : null;
    const chosen = sendMode ?? runningMode;
    const open = worktreeAction ? null : sessionId;
    const outbound = worktreeAction ? worktreeAction.text : clean;
    let id = open;
    // The words leave the composer once, when they are sent, and only if they are still what was
    // sent: nothing that comes back later may clear what the person has typed since.
    const clearSent = () => composerRef.current?.clearIfClean(clean);
    if (!id) {
      id = await create(worktreeAction ? { worktree: true } : undefined);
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
      composerRef.current?.restoreIfEmpty(withTokenTrailingSpace(clean));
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
  }, [sessionId, session, create, pendingItems, runningMode, showToast, t, clearPrediction, loadOverview, locale, runCompact, commands]);

  /** The plus panel's file row, and a picture pasted into the prompt: what comes back goes to the service. */
  const uploadAttachments = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    // A picture pasted before any conversation exists starts one: an attachment belongs to a
    // conversation, and the person has already said what they want to send.
    const id = sessionId ?? await create();
    if (!id) return;
    const room = Math.max(0, MAX_ATTACHMENTS - pendingItems.length);
    const chosen = files.slice(0, room);
    const configuredImageLimit = typeof settings.media_max_image_bytes === "number"
      && Number.isInteger(settings.media_max_image_bytes) && settings.media_max_image_bytes > 0
      ? settings.media_max_image_bytes
      : MAX_ATTACHMENT_BYTES;
    if (chosen.length < files.length) {
      showToast({
        title: t("attachmentsTitle"),
        description: t("attachmentsTooMany", { max: MAX_ATTACHMENTS }),
        status: "error",
      });
    }
    for (const file of chosen) {
      const imageFile = (file.type || "").startsWith("image/");
      const limit = imageFile ? configuredImageLimit : MAX_ATTACHMENT_BYTES;
      if (file.size > limit) {
        showToast({
          title: file.name,
          description: t("attachmentsTooLarge", { size: byteLimitLabel(limit) }),
          status: "error",
        });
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
  }, [sessionId, create, pendingItems.length, refreshAttachments, showToast, t, settings.media_max_image_bytes]);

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
    skillsLoadingOwner.current = id;
    try {
      const data = id ? await api.skills(id) : await api.skillsWithoutSession();
      // A session opened while the list was loading owns the panel now.
      if (ticket !== skillsTicket.current) return;
      // A skill the service could not read, or one whose name the prompt cannot carry, would be
      // written into the prompt and sent as plain text: it is not offered.
      setSkillsState({
        owner: id,
        items: data.skills
          .filter((row) => !row.error && /^[A-Za-z0-9._-]+$/.test(row.name))
          .map((row) => ({ name: row.name, description: row.description, source: row.source })),
      });
      skillsLoadedOwner.current = id;
    } catch {
      // The panel stays open with the attachment row; it just has no skills to offer.
      if (ticket === skillsTicket.current) {
        skillsLoadedOwner.current = undefined;
        setSkillsState({ owner: id, items: EMPTY_SKILLS });
      }
    } finally {
      if (ticket === skillsTicket.current) skillsLoadingOwner.current = undefined;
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
   * Read the provider profiles the composer and the empty page use. A profile made from a preset
   * keeps the preset's mark; one made by hand has none.
   */
  const refreshProviders = useCallback(async () => {
    try {
      const [data, catalogue] = await Promise.all([
        api.providers(),
        api.providerTemplates().catch(() => ({ templates: [] })),
      ]);
      const marks = new Map(catalogue.templates.map((row) => [`${normalizeBase(row.apiBase)}\u0000${row.protocol}`, row.logoKey]));
      setProviderRows(data.providers.filter((row) => row.enabled !== false).map((row) => ({
        ...row,
        logoKey: marks.get(`${normalizeBase(row.apiBase)}\u0000${row.protocol}`),
      })));
    } catch {
      // The menu opens without a list; the page's error toast already says why.
    } finally {
      setProvidersLoaded(true);
    }
  }, []);
  useEffect(() => {
    void refreshProviders();
  }, [refreshProviders, settingsOpen]);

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
    await refreshProviders();
  }, [pickerOpen, refreshProviders]);

  const savedProviderId = String(settings.provider ?? "");
  const savedModel = String(settings.model ?? "");
  /** The open conversation's own state; a session that is still loading shows none of it. */
  const liveSession = session?.id === sessionId ? session : null;
  /**
   * The server name the composer trigger shows: the open conversation's connection, else
   * the blank page's draft (looked up in the connections the picker was last given; a
   * draft whose row is not loaded yet shows this computer until the list arrives, never
   * the raw id), else this computer.
   */
  const sshTriggerName = liveSession?.ssh_connection
    ? sshConnectionName(liveSession.ssh_connection)
    : draftSshId
      ? (() => {
          const row = sshConnections.find((candidate) => candidate.id === draftSshId);
          return row ? sshConnectionName(row) : t("sshThisComputer");
        })()
      : t("sshThisComputer");
  const pickerEffort = liveSession ? String(liveSession.reasoning_effort ?? "") : String(settings.reasoning_effort ?? "");
  const activeProviderId = liveSession?.provider_id || (!sessionId && draftModel?.providerId) || savedProviderId;
  const activeModelId = liveSession?.model || (!sessionId && draftModel?.model) || savedModel;
  // The track offers the levels of the model the effort is for: the open conversation's, else the
  // draft / saved pick for new conversations. A model nothing was said about offers every level.
  const effortProfile = providerRows.find((row) => row.id === activeProviderId);
  const pickerModel = effortProfile?.models?.find((model) => model.id === activeModelId);
  const draftProjectName = draftCwd
    ? (overview?.projects.find((project) => project.path === draftCwd)?.name
      ?? draftCwd.split(/[\\/]/).filter(Boolean).pop()
      ?? draftCwd)
    : t("composerDirNoProject");
  const pickerEfforts = pickerModel?.efforts;
  /** Whether the model refuses being told not to reason: off is offered unless its entry says so. */
  const pickerOff = pickerModel?.reasoningOff !== false;
  const effortLevels = {
    off: t("reasoningEffortOff"),
    minimal: t("reasoningEffortMinimal"),
    low: t("reasoningEffortLow"),
    medium: t("reasoningEffortMedium"),
    high: t("reasoningEffortHigh"),
    xhigh: t("reasoningEffortXhigh"),
    max: t("reasoningEffortMax"),
  };
  // What the button says after the model's name: the level the request really carries. A model said
  // to have no levels carries none, and a saved level it does not have is left out of the request,
  // so neither is shown as the current one; nothing chosen is the model's own default. Off is shown
  // only for a model that does not refuse it, because for a refusing model nothing is sent.
  const effortKnown = Object.prototype.hasOwnProperty.call(effortLevels, pickerEffort);
  const effortCarried = pickerEffort === "off"
    ? pickerOff
    : effortKnown && (pickerEfforts === undefined || pickerEfforts.includes(pickerEffort));
  const effortLabel = !effortCarried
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
    configureProvider: settingsT("providersAdd"),
    effort: t("reasoningEffort"),
    effortDefault: t("reasoningEffortNone"),
    effortDefaultHint: t("pickerEffortDefaultHint"),
    effortOutside: t("effortOutsideHint"),
    current: t("pickerCurrent"),
    vision: t("pickerVision"),
    levels: effortLevels,
  };

  /**
   * A model chosen in the menu: inside an open conversation it changes only that conversation;
   * on the blank page it is kept as a draft for the conversation the first message creates and
   * never rewrites the supplier default model.
   */
  const pickModel = useCallback(async (providerId: string, model: string) => {
    setPickerOpen(false);
    if (sessionId) {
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
      return;
    }
    setDraftModel({ providerId, model });
  }, [sessionId, showToast, t]);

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

  // The composer owns the live draft, the panels that open from it and how they search; the page
  // keeps a live ref (updated here on every edit) and only redraws when the draft becomes empty
  // or non-empty, so typing never runs this page's render.
  const mentionCwd = session?.cwd || draftCwd || "";
  const [composerSlashOpen, setComposerSlashOpen] = useState(false);
  const [composerMentionOpen, setComposerMentionOpen] = useState(false);
  const handleComposerDraft = useCallback((text: string) => {
    draftRef.current = text;
    const has = text.trim() !== "";
    setDraftHasText((prev) => (prev === has ? prev : has));
  }, []);
  // A retry, conversation switch, or trust change reads the available skills afresh. Keeping the
  // list keyed by owner prevents cross-session leakage while avoiding flicker during same-session
  // reloads so skill chips in the composer and thread do not drop to plain text.
  const sessionTrusted = session?.id === sessionId ? session.trusted : undefined;
  const blankCommandCwd = sessionId === null ? mentionCwd : "";
  useEffect(() => {
    if (sessionFailure !== null) {
      skillsLoadedOwner.current = undefined;
      skillsLoadingOwner.current = undefined;
      skillsTicket.current += 1;
      setSkillsState({ owner: sessionId, items: EMPTY_SKILLS });
      return;
    }
    void loadSkills(sessionId);
    if (sessionId === null) {
      const ticket = ++commandsTicket.current;
      void api.commandCatalog({ cwd: blankCommandCwd || undefined })
        .then((data) => {
          if (ticket === commandsTicket.current) setCommands(commandItems(data.catalog.commands));
        })
        .catch(() => undefined);
    }
  }, [sessionId, reconnect, sessionTrusted, sessionFailure, blankCommandCwd, loadSkills]);
  // Custom sub-agents live in user settings; reload when they change.
  useEffect(() => {
    subagentsLoaded.current = false;
    void loadSubagents();
  }, [settings.subagents, reconnect, loadSubagents]);
  // A plugin that was installed, switched, updated or removed changes what `/` offers. The lists
  // were read once for this conversation; they are read again, so the change is offered here
  // without the conversation being reopened.
  useEffect(() => onExtensionsChanged(() => {
    skillsLoadedOwner.current = undefined;
    skillsLoadingOwner.current = undefined;
    subagentsLoaded.current = false;
    void loadSubagents();
    if (sessionId === null) {
      // No conversation: the panel asks for the folder's commands and skills again when it next opens.
      commandsTicket.current += 1;
      setCommands([]);
      setSkillsState({ owner: null, items: EMPTY_SKILLS });
      return;
    }
    void loadSkills(sessionId);
    const ticket = ++commandsTicket.current;
    void api.commandCatalog({ session: sessionId })
      .then((data) => {
        if (ticket === commandsTicket.current) setCommands(commandItems(data.catalog.commands));
      })
      .catch(() => undefined);
  }), [sessionId, loadSkills, loadSubagents]);
  useEffect(() => {
    if (!composerSlashOpen) return;
    // One panel at a time above the input.
    setAddOpen(false);
    setPickerOpen(false);
    if (!subagentsLoaded.current) {
      subagentsLoaded.current = true;
      void loadSubagents();
    }
    // A conversation that could not be read has no skills to list: nothing more is asked of it.
    if (sessionFailure !== null) return;
    if (skillsLoadedOwner.current !== sessionId && skillsLoadingOwner.current !== sessionId) {
      void loadSkills(sessionId);
    }
    if (!sessionId && commands.length === 0) {
      const ticket = ++commandsTicket.current;
      void api.commandCatalog({ cwd: mentionCwd || undefined })
        .then((data) => {
          if (ticket === commandsTicket.current) setCommands(commandItems(data.catalog.commands));
        })
        .catch(() => undefined);
    }
  }, [composerSlashOpen, sessionId, sessionFailure, commands.length, mentionCwd, loadSkills, loadSubagents]);
  useEffect(() => {
    if (!composerMentionOpen) return;
    // One panel at a time above the input; the mention rows themselves load in the composer.
    setAddOpen(false);
    setPickerOpen(false);
    if (!subagentsLoaded.current) {
      subagentsLoaded.current = true;
      void loadSubagents();
    }
  }, [composerMentionOpen, loadSubagents]);
  const openSession = useCallback(async (id: string) => {
    setView("chat");
    setDraftSshId(null);
    setReviewTarget(null);
    location.hash = id;
    setSessionId(id);
  }, []);

  /** Archive the current assistant conversation (still searchable) and open a fresh segment. */
  const startNewAssistantSegment = useCallback(async () => {
    try {
      const data = await api.newAssistantSegment();
      if (!data.ok) {
        showToast({ title: t("newSegment"), description: data.error ?? "", status: "error" });
        return;
      }
      setAssistantId(data.id);
      await loadOverview();
      await openSession(data.id);
    } catch (failure) {
      showToast({
        title: t("newSegment"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
    }
  }, [loadOverview, openSession, showToast, t]);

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

  const beginBranchLabel = useCallback(() => {
    setBranchLabelText(session?.branch_origin?.label ?? "");
    setBranchLabelEditing(true);
  }, [session?.branch_origin?.label]);

  const commitBranchLabel = useCallback(async () => {
    if (!sessionId || !session?.branch_origin) {
      setBranchLabelEditing(false);
      return;
    }
    const label = branchLabelText.trim() || null;
    if (label === (session.branch_origin.label ?? null)) {
      setBranchLabelEditing(false);
      return;
    }
    setBranchLabelBusy(true);
    try {
      const data = await api.setBranchLabel(sessionId, label);
      setSession((current) => (current && current.id === sessionId
        ? { ...current, branch_origin: data.branch_origin }
        : current));
      setBranchLabelEditing(false);
    } catch (failure) {
      showToast({
        title: t("branchLabel"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
    } finally {
      setBranchLabelBusy(false);
    }
  }, [sessionId, session?.branch_origin, branchLabelText, showToast, t]);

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

  /** Pick a project folder for the blank-page conversation; it joins the project list and recent group. */
  const chooseDraftProject = useCallback(async () => {
    const shell = bridge();
    const picked = shell?.pickFolder ? await shell.pickFolder() : window.prompt(t("composerDirPick")) ?? null;
    if (!picked) return;
    try {
      await api.addProject(picked);
    } catch (failure) {
      showToast({
        title: t("projects"),
        description: failure instanceof Error ? failure.message : String(failure),
        status: "error",
      });
      return;
    }
    rememberProject(picked);
    setNextCwd(picked);
    await loadOverview();
  }, [loadOverview, rememberProject, showToast, t]);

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
      case "check-updates":
        setUpdateCheckOpen(true);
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
        // A surface already on screen may show the same ready state with its own install button
        // (the Help menu's check dialog, the Updates settings page): the toast would be the same
        // news twice. The version is still recorded above, so closing it does not bring the toast
        // back later. A hidden window keeps the notification and the toast it will show when
        // restored, whatever page is mounted behind it.
        if (!document.hidden && updateSurfaceVisible()) return;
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
      if (event.type === "session_attention") {
        attentionChanges.current.set(event.id, event);
        const rows = attentionRowsRef.current.filter((row) => row.id !== event.id);
        rows.push(event);
        attentionRowsRef.current = rows;
        const viewed = document.hidden ? null : visibleChatRef.current;
        const ledger = settleLedger(attentionLedgerRef.current, rows, viewed);
        // A short turn can finish before the first snapshot or during a reconnect.
        attentionLedgerRef.current = event.turn_outcome && event.id !== viewed
          ? markFinished(ledger, event.id, event.turn_outcome) : ledger;
        pushAttentionRef.current();
        return;
      }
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
      : draftCwd ?? "";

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
  const forkHosts = useMemo(() => forkHostIndexes(turns), [turns]);
  const THREAD_WINDOW_THRESHOLD = 18;
  const INITIAL_VISIBLE_TURNS = 12;
  const EARLIER_TURNS_STEP = 16;
  const threadViewportRef = useRef<HTMLElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const prependAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);
  const windowSessionRef = useRef<string | null>(sessionId);
  if (windowSessionRef.current !== sessionId) {
    windowSessionRef.current = sessionId;
    prependAnchorRef.current = null;
  }
  const [shownTurnsCount, setShownTurnsCount] = useState(INITIAL_VISIBLE_TURNS);
  useEffect(() => {
    setShownTurnsCount(INITIAL_VISIBLE_TURNS);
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
  const observerArmedRef = useRef(false);
  useEffect(() => {
    if (!placed) {
      observerArmedRef.current = false;
      return;
    }
    const frame = requestAnimationFrame(() => { observerArmedRef.current = true; });
    return () => cancelAnimationFrame(frame);
  }, [placed, sessionId]);
  useEffect(() => {
    const sentinel = topSentinelRef.current;
    const viewport = threadViewportRef.current;
    if (!sentinel || !viewport || !placed || hiddenTurns <= 0) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!observerArmedRef.current) return;
        const entry = entries[0];
        if (!entry?.isIntersecting) return;
        // Skip auto-loading when content does not yet overflow or while anchored at the bottom.
        if (viewport.scrollHeight <= viewport.clientHeight + 40) return;
        if (viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 20) return;
        loadEarlierTurns(EARLIER_TURNS_STEP);
      },
      { root: viewport, rootMargin: "320px 0px 0px 0px", threshold: 0 },
    );
    observer.observe(sentinel);
    return () => {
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
  const approve = useCallback(async (id: string, allow: boolean | "scope" | "session" | "always") => {
    if (!sessionId) return;
    await api.approve(sessionId, id, allow);
  }, [sessionId]);
  const answerAsk = useCallback(async (askId: string, answers: AskCardAnswer[], cancelled = false) => {
    if (!sessionId) return;
    await api.ask(sessionId, askId, answers, cancelled);
  }, [sessionId]);
  const sendWidgetPrompt = useCallback((text: string) => {
    composerRef.current?.setDraft(withTokenTrailingSpace(text));
  }, []);
  const planAct = useCallback(async (
    action: "approve" | "revise" | "dismiss",
    plan: { id: string; title: string; summary?: string; body: string; steps?: string[] },
  ) => {
    if (!sessionId) return;
    const data = await api.plan(sessionId, action, plan);
    setSession(data.state);
  }, [sessionId]);
  const planContext = useMemo(() => ({
    approvedPlanId: session?.plan?.status === "approved" ? session.plan.id : null,
    act: planAct,
  }), [session?.plan?.status, session?.plan?.id, planAct]);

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
        const restored = withTokenTrailingSpace(retractedText);
        composerRef.current?.updateDraft((current) => {
          if (!current.trim()) return restored;
          const kept = /^(?:\/|\$|@agent:)[A-Za-z0-9._-]+[ \t]+$/.test(current)
            ? `${current.trimEnd()} `
            : current.replace(/\s+$/, "");
          return `${kept}\n${restored}`;
        });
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
  const activeTodo = todoItems.find((row) => row.status === "in-progress");
  // Manual edits go out one after another, each built on the one before, and name the list they
  // were made on. A save the service refuses as stale (the model or another window changed the
  // list) shows the latest list instead of overwriting newer progress.
  const todoSaveRef = useRef<{ session: string | null; pending: TodoRow[] | null; chain: Promise<void>; seq: number }>({
    session: null, pending: null, chain: Promise.resolve(), seq: 0,
  });
  /** A person's edit to the step list (mark done or dismiss); the model's next update replaces it. */
  const saveTodos = (mutate: (base: TodoRow[]) => TodoRow[]): void => {
    if (!sessionId) return;
    const target = sessionId;
    const save = todoSaveRef.current;
    if (save.session !== target) {
      save.session = target;
      save.pending = null;
      save.chain = Promise.resolve();
      save.seq = 0;
    }
    const base = (save.pending ?? todoItems).slice();
    const next = mutate(base);
    save.pending = next;
    const seq = ++save.seq;
    const rows = (list: TodoRow[]) => list.map((row) => ({
      id: row.id,
      title: typeof row.title === "string" ? row.title : String(row.title ?? ""),
      status: row.status ?? "pending",
    }));
    save.chain = save.chain.then(async () => {
      try {
        const data = await api.setTodos(target, rows(next), rows(base));
        if (sessionIdRef.current !== target) return;
        setSession(data.state);
        setTodos(readTodos(data.state));
        if (!data.ok) {
          save.pending = null;
          showToast({ title: t("todoNotSaved"), description: t("todoStale"), status: "error" });
        } else if (seq === save.seq) {
          save.pending = null;
        }
      } catch (error: unknown) {
        if (sessionIdRef.current !== target) return;
        save.pending = null;
        showToast({
          title: t("todoNotSaved"),
          description: error instanceof Error ? error.message : String(error),
          status: "error",
        });
      }
    });
  };
  // The step list is folded by default and remembers its toggle per conversation; a finished list
  // folds itself. Kept here rather than left to the list's own status hook so a session switch or
  // a completion transition is deterministic.
  const [todoOpen, setTodoOpen] = useState<{ for: string | null; open: boolean }>({ for: null, open: false });
  const todoExpanded = todoOpen.for === sessionId && todoOpen.open;
  const todoAllComplete = todoItems.length > 0 && todoItems.every((row) => row.status === "completed");
  useEffect(() => {
    if (todoAllComplete) setTodoOpen({ for: sessionId, open: false });
  }, [todoAllComplete, sessionId]);
  /** Plan mode is read-only for the conversation too: retract and the edit it enables are locked. */
  const planLocked = mode === "plan";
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
    dropSessionCaches(state?.id ?? sessionIdRef.current ?? null);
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
    <ConversationIdContext.Provider value={session?.id ?? ""}>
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
    <PlanActionContext.Provider value={planContext}>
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
          pluginsOpen={view === "plugins"}
          assistantOpen={assistantOpen}
          onAssistant={() => void openAssistant()}
          search={search}
          onSearch={setSearch}
          hits={hits}
          width={sidebarWidth}
          onWidth={setSidebarWidth}
          onNew={newTask}
          onSchedules={() => setView("schedules")}
          onAutomations={() => setView("automations")}
          onPlugins={() => setView("plugins")}
          onConnectors={() => {
            setSettingsTarget((cur) => ({ page: "connectors", nonce: (cur?.nonce ?? 0) + 1 }));
            setSettingsOpen(true);
          }}
          codeReviewOpen={view === "codeReview"}
          onCodeReview={() => setView("codeReview")}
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
          savedFold={settings.sidebar_fold as Parameters<typeof Sidebar>[0]["savedFold"]}
          onFoldChange={(value) => {
            // Optimistic update so a rapid fold-unfold sequence never races on server answers.
            setSettings({ ...settings, sidebar_fold: value });
            void api.saveSetting("sidebar_fold", value).catch(() => undefined);
          }}
          savedLayout={settings.sidebar_layout as Parameters<typeof Sidebar>[0]["savedLayout"]}
          onLayoutChange={async (value) => {
            // Reuse the shared setting save: it updates optimistically and re-reads the stored
            // settings on refusal, so a failed save never overwrites another concurrent change.
            const error = await changeSetting("sidebar_layout", value);
            if (error) throw new Error(error);
          }}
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
          {view === "plugins" && (
            <div className="absolute inset-0 z-40 overflow-y-auto bg-background">
              <Suspense fallback={null}>
                <PluginsView onClose={() => setView("chat")} />
              </Suspense>
            </div>
          )}
          {view === "codeReview" && (
            <div className="absolute inset-0 z-40 overflow-hidden bg-background">
              <Suspense fallback={null}>
                <CodeReviewView
                  onClose={() => setView("chat")}
                  onOpenSession={(id) => {
                    setView("chat");
                    void openSession(id);
                  }}
                />
              </Suspense>
            </div>
          )}
          {sessionId ? (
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
                  {session?.branch_origin ? (
                    branchLabelEditing ? (
                      <Input
                        value={branchLabelText}
                        onChange={setBranchLabelText}
                        autoFocus
                        aria-label={t("branchLabel")}
                        placeholder={t("branchLabel")}
                        disabled={branchLabelBusy}
                        data-testid="branch-label-input"
                        classNames={{ field: "h-6 w-40", input: "text-caption" }}
                        onBlur={() => void commitBranchLabel()}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void commitBranchLabel();
                          if (event.key === "Escape") setBranchLabelEditing(false);
                        }}
                      />
                    ) : (
                      <>
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid="branch-origin-chip"
                          className="h-6 shrink-0 gap-1 rounded-full border border-border/70 bg-muted/60 px-2 text-caption"
                          onClick={() => {
                            const source = session.branch_origin?.source_session_id;
                            if (source && source !== sessionId) void openSession(source);
                          }}
                        >
                          <GitBranch className="size-3" aria-hidden="true" />
                          <span className="max-w-36 truncate">
                            {session.branch_origin.label
                              || t(session.branch_origin.side ? "branchSide" : "branchFork")}
                          </span>
                        </Button>
                        <TooltipButton
                          label={t("branchLabel")}
                          variant="ghost"
                          size="icon"
                          data-testid="branch-label-edit"
                          className="size-6 shrink-0"
                          onClick={beginBranchLabel}
                        >
                          <PenLine className="size-3" aria-hidden="true" />
                        </TooltipButton>
                      </>
                    )
                  ) : null}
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
            {view === "chat" && codeReviewBinding?.kind === "pull" ? (
              <TooltipButton
                label={codeReviewSideOpen ? codeReviewSideT("sideHide") : codeReviewSideT("sideShow")}
                variant={codeReviewSideOpen ? "secondary" : "ghost"}
                size="icon"
                data-testid="code-review-side-toggle"
                onClick={() => setCodeReviewSideOpen((open) => !open)}
              >
                {codeReviewSideOpen ? <PanelRightClose className="size-icon-s" /> : <PanelRightOpen className="size-icon-s" />}
              </TooltipButton>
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
                          data-testid="assistant-new-segment"
                          disabled={busy || !sessionId}
                          onSelect={() => { if (!busy && sessionId) void startNewAssistantSegment(); }}
                        >
                          <Plus className="size-icon-s" />
                          {t("newSegment")}
                        </DropdownMenuItem>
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
          ) : null}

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
            className={cn("min-h-0", sessionId ? "flex-1" : "hidden")}
            viewportRef={threadViewportRef}
            // The navigation rail keeps its gutter on every conversation, so switching between a
            // long and a short one never shifts the transcript sideways.
            viewportClassName="scrollbar-visible pl-10 pr-5"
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
            onFollowChange={(following) => { atLiveEdgeRef.current = following; }}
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
                          reasoningOff={pickerOff}
                          onPick={(providerId, model) => void repairModel(providerId, model)}
                          onEffort={changeEffort}
                          onConfigure={() => {
                            setRepairOpen(false);
                            setSettingsTarget({ page: "models", tab: "providers", nonce: Date.now() });
                            setSettingsOpen(true);
                          }}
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
                  forkMessage={forkHosts.get(turnIndex)}
                  showThinking={settings.show_thinking === true}
                  planLocked={planLocked}
                />
              );
            })}
            {/* The running-turn status line belongs to the conversation area, not to its
                transcript: it stays pinned at the lower-left just above the composer bar so
                scrolling the thread never carries it away. */}
          </MessageScroller>

          {sessionId && (busy || compacting) ? (
            <div data-testid="turn-progress-fixed" className="shrink-0 pl-10 pr-5">
              <div className="mx-auto w-full max-w-[var(--conversation-width)]">
                <TurnProgress items={items} />
              </div>
            </div>
          ) : null}

          <div className={cn(!sessionId
            ? "flex min-h-0 flex-1 flex-col justify-center px-5 pb-[11dvh] pt-8"
            : "border-t border-border px-5 py-3")}>
            {!sessionId ? (
              <div data-testid="empty-state" className="mb-10 flex w-full flex-col items-center gap-5 text-center sm:mb-8">
                <div data-testid="empty-brand" className="flex items-center gap-3 text-ink dark:text-paper">
                  <BrandMark className="size-20 -mx-4" />
                  <ParticleMorph
                    shape="NEXON"
                    gap={2.8}
                    dotSize={2.1}
                    scatterRadius={48}
                    className="-ml-7 -mr-8 h-[88px] w-[336px] font-sans font-[650] text-ink dark:text-paper"
                  />
                  <span className="sr-only">NEXON</span>
                </div>
                <p data-testid="empty-greeting" className="mx-auto max-w-2xl text-balance text-center text-[length:clamp(22px,2.6vw,30px)] font-medium leading-[1.2] text-foreground">
                  {t(greeting.key as never)}
                </p>
                {providersLoaded && providerRows.length === 0 ? (
                  <div data-testid="empty-no-provider" className="flex max-w-lg flex-col items-center gap-2">
                    <p className="text-caption text-muted-foreground">{t("pickerNoProviders")}</p>
                    <Button
                      size="sm"
                      variant="secondary"
                      data-testid="empty-configure-provider"
                      onClick={() => {
                        setSettingsTarget({ page: "models", tab: "providers", nonce: Date.now() });
                        setSettingsOpen(true);
                      }}
                    >
                      {settingsT("providersAdd")}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
            {/* The composer owns the live draft and the panels that open from it, so typing does
                not redraw this page. The status rows below stay in the page's layout and ride
                along inside the same wrapper, which the panels float above. */}
            <ConversationComposer
              ref={composerRef}
              sessionId={sessionId}
              running={Boolean(session?.busy)}
              working={busy || subagentRows.some((row) => row.status === "running")}
              placeholder={session?.busy ? t(runningMode === "queue" ? "queuePlaceholder" : "steerPlaceholder") : undefined}
              runningMode={runningMode}
              onSubmit={(value, mode) => void send(value, mode)}
              onStop={() => sessionId && void api.interrupt(sessionId)}
              onDraftChange={handleComposerDraft}
              prediction={prediction}
              onPredictionAccept={clearPrediction}
              skills={skills}
              commands={commands}
              subagents={subagents}
              teamsPayload={teamsPayload}
              mentionCwd={mentionCwd}
              addOpen={addOpen}
              pickerOpen={pickerOpen}
              onCloseAdd={() => setAddOpen(false)}
              onClosePicker={() => setPickerOpen(false)}
              onAttach={() => {
                setAddOpen(false);
                fileInput.current?.click();
              }}
              onSlashOpenChange={setComposerSlashOpen}
              onMentionOpenChange={setComposerMentionOpen}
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
              }}
            >
              {/* Status rows that belong to the whole conversation (goal, approved plan, step list,
                  queued messages) take their own space above the composer, in normal flow: floating
                  them over the thread covered the running status line and the last messages. Only
                  the transient panels (context picker, slash, mention, team) still float above the
                  composer. */}
              {sessionGoal ? (
                <div className="mb-2 w-full">
                  <GoalBar
                    goal={{
                      objective: sessionGoal.objective, status: sessionGoal.status, rubric: sessionGoal.rubric, usage: goalUsage,
                      limits: {
                        seconds: sessionGoal.limits.seconds === undefined ? "" : String(sessionGoal.limits.seconds),
                        tokens: sessionGoal.limits.tokens === undefined ? "" : String(sessionGoal.limits.tokens),
                        requests: sessionGoal.limits.requests === undefined ? "" : String(sessionGoal.limits.requests),
                      },
                    }}
                    title={t("goalTitle")}
                    criteriaLabel={t("goalCriteria")}
                    statusLabel={t(sessionGoal.status === "active" ? "goalStatusActive"
                      : sessionGoal.status === "paused" ? "goalStatusPaused"
                        : sessionGoal.status === "complete" ? "goalStatusComplete" : "goalStatusBlocked")}
                    pauseLabel={t("goalPause")}
                    resumeLabel={t("goalResume")}
                    clearLabel={t("goalClear")}
                    stoppedLabel={session?.goalStop
                      ? t("goalStopped", {
                        cap: t(session.goalStop.which === "seconds" ? "goalBudgetSeconds"
                          : session.goalStop.which === "tokens" ? "goalBudgetTokens" : "goalBudgetRequests"),
                      })
                      : undefined}
                    budgetLabels={{
                      adjust: t("goalBudgetAdjust"),
                      seconds: t("goalBudgetSeconds"),
                      tokens: t("goalBudgetTokens"),
                      requests: t("goalBudgetRequests"),
                      save: t("goalBudgetSave"),
                      hint: t("goalBudgetHint"),
                    }}
                    onBudget={(limits) => {
                      if (!sessionId) return;
                      setGoalNote(null);
                      void api.goalBudget(sessionId, limits).then((data) => setSession(data.state), (failure: unknown) => {
                        setGoalNote(t("queuedActionFailed", { error: failure instanceof Error ? failure.message : String(failure) }));
                      });
                    }}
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
              {session?.plan?.status === "approved" ? (
                <div
                  data-testid="plan-approved-locked"
                  className="mb-2 flex w-full items-center gap-2 rounded-lg border border-pen-green/40 bg-pen-green/10 px-3 py-2 text-caption text-pen-green"
                >
                  <ClipboardList className="size-icon-xs shrink-0" aria-hidden="true" />
                  <span>{t("planApprovedImmutable")}</span>
                </div>
              ) : null}
              {todoItems.length > 0 ? (
                <div className="mb-2 w-full" data-testid="todo-strip" key={sessionId ?? "draft"}>
                  {/* Collapsed by default so the thread keeps its room; expanding grows the same
                      card upward from the status bar over the thread and stays bounded, scrolling
                      to the step in progress without changing layout height. */}
                  <TodoList
                    items={todoItems}
                    direction="up"
                    expandOverlay
                    open={todoExpanded}
                    onOpenChange={(open) => setTodoOpen({ for: sessionId, open })}
                    onDismiss={() => saveTodos(() => [])}
                    onToggleItem={(item) => saveTodos((base) => base.map((row) =>
                      row.id === item.id
                        ? { ...row, status: row.status === "completed" ? "pending" : "completed" }
                        : row))}
                    collapseOnComplete={false}
                    autoOpenOnNewWork={false}
                    maxHeight="min(224px, 32dvh)"
                    summary={activeTodo ? t("todoCurrent", { title: String(activeTodo.title) }) : undefined}
                  />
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
              {suggestions.length > 0 && !session?.busy && settings.prompt_prediction !== true && (
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <span className="flex items-center gap-1 text-caption text-tertiary">
                    <Sparkles className="size-icon-xs" /> {t("suggestionsTitle")}
                  </span>
                  {suggestions.map((text) => (
                    <Button key={text} variant="outline" size="sm" onClick={() => composerRef.current?.setDraft(text)}>{text}</Button>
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
                      {row.degraded_reason ? (
                        <span
                          data-testid="attachment-degraded-reason"
                          className="max-w-48 truncate rounded-full bg-pen-orange/10 px-1.5 text-caption text-pen-orange"
                        >
                          {row.degraded_reason}
                        </span>
                      ) : null}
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
            <ComposerToolbar>
                    {/* The row under the input: what can be added to the prompt, then the mode, on
                        the left; the context meter is pushed to the right, where beUI's own model
                        menu follows it and the send button closes. */}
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
                      {/* Only an ordinary conversation can be asked beside: the service refuses the
                          assistant's, so its composer never offers the entry. */}
                      {sessionId && !assistantOpen && settings.side_questions === true ? (
                        <TooltipButton
                          label={t("sideAskEntry")}
                          variant="ghost" size="icon" data-testid="side-question-open"
                          onClick={() => openPanel("side")}
                        >
                          <MessageCircle className="size-icon-s" />
                        </TooltipButton>
                      ) : null}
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
                            onCompact={sessionId ? () => void runCompact(sessionId) : undefined}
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
                            // The trigger names the server and nothing else: the destination
                            // and run directory live in the picker's second line, so a long
                            // path never widens the composer. The drafts row is the name the
                            // blank page would create the conversation with.
                            aria-label={`${t("sshHost")}: ${sshTriggerName}`}
                            onClick={() => {
                              const opening = !sshOpen;
                              setSshOpen(opening);
                              if (opening) void api.sshConnections().then((data) => setSshConnections(data.connections), () => undefined);
                            }}
                            className="h-8 gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground"
                          >
                            <Server className="size-3.5 shrink-0" aria-hidden />
                            <span className="max-w-[10rem] truncate">{sshTriggerName}</span>
                          </Button>
                          {sshOpen ? (
                            <div className="absolute bottom-full right-0 z-30 mb-2 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card p-3 shadow-lg">
                              <SshPicker
                                connections={sshConnections}
                                currentId={liveSession?.ssh_connection?.id ?? draftSshId}
                                bindings={liveSession?.ssh_bindings}
                                labels={{
                                  host: t("sshHost"),
                                  thisComputer: t("sshThisComputer"),
                                  unverified: t("sshUnverified"),
                                  probeFailed: (error) => t("sshProbeFailed", { error }),
                                  bindings: t("sshBindings"),
                                  default: t("sshDefault"),
                                  setDefault: t("sshSetDefault"),
                                  unbind: t("sshUnbind"),
                                  unbindAll: t("sshUnbindAll"),
                                  addBinding: t("sshAddBinding"),
                                  bindingFailed: (error) => t("sshBindingFailed", { error }),
                                }}
                                onSetDefault={async (connection) => {
                                  if (!sessionId) return "no session";
                                  try {
                                    const saved = await api.sshSetDefault(sessionId, connection.id);
                                    setSession(saved.state);
                                    return null;
                                  } catch (failure) {
                                    return failure instanceof Error ? failure.message : String(failure);
                                  }
                                }}
                                onAddBinding={async (connection) => {
                                  if (!sessionId) return "no session";
                                  try {
                                    const saved = await api.sshAddBinding(sessionId, connection.id);
                                    setSession(saved.state);
                                    return null;
                                  } catch (failure) {
                                    return failure instanceof Error ? failure.message : String(failure);
                                  }
                                }}
                                onUnbind={async (connection) => {
                                  if (!sessionId) return "no session";
                                  try {
                                    const saved = await api.sshRemoveBinding(sessionId, connection.id);
                                    setSession(saved.state);
                                    return null;
                                  } catch (failure) {
                                    return failure instanceof Error ? failure.message : String(failure);
                                  }
                                }}
                                onUnbindAll={() => {
                                  if (!sessionId) return;
                                  void api.sshClearBindings(sessionId)
                                    .then((saved) => { setSession(saved.state); setDraftSshId(null); setSshOpen(false); })
                                    .catch(() => undefined);
                                }}
                                onLocal={() => {
                                  // On the blank page there is nothing to unbind yet: choosing
                                  // this computer just clears the draft, and the panel closes.
                                  if (!sessionId) {
                                    setDraftSshId(null);
                                    setSshOpen(false);
                                    return;
                                  }
                                  void api.sshSet(sessionId, "", "").then((data) => { setSession(data.state); setSshOpen(false); }, () => undefined);
                                }}
                                onPick={async (connection) => {
                                  // Before a conversation exists the pick is a draft: it is
                                  // remembered, named in the trigger, and binds the session
                                  // when that session is created — never by writing to a
                                  // session that is not there.
                                  if (!sessionId) {
                                    setDraftSshId(connection.id);
                                    setSshOpen(false);
                                    return null;
                                  }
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
                          model={liveSession?.model || (!sessionId && draftModel?.model) || overview?.model || savedModel}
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
                            saved={!sessionId && draftModel ? draftModel : { providerId: savedProviderId, model: savedModel }}
                            session={liveSession?.provider_id ? { providerId: liveSession.provider_id, model: liveSession.model } : null}
                            effort={pickerEffort}
                            efforts={pickerEfforts}
                            reasoningOff={pickerOff}
                            onPick={(providerId, model) => void pickModel(providerId, model)}
                            onEffort={changeEffort}
                            onConfigure={() => {
                              setPickerOpen(false);
                              setSettingsTarget({ page: "models", tab: "providers", nonce: Date.now() });
                              setSettingsOpen(true);
                            }}
                            onClose={() => setPickerOpen(false)}
                            labels={pickerLabels}
                          />
                        </ModelPickerButton>
                      </div>
                    </div>
            </ComposerToolbar>
            </ConversationComposer>
            {!sessionId ? (
              <div className="mx-auto mt-2 flex w-full max-w-[var(--conversation-width)] items-center justify-between gap-3 px-1 text-caption" data-testid="composer-directory">
                <DropdownMenu>
                  <DropdownMenuTrigger>
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="composer-project-picker"
                      aria-label={t("composerDirProject")}
                      className="h-7 max-w-[55%] gap-1.5 px-2 text-caption text-muted-foreground"
                    >
                      <FolderOpen className="size-icon-xs shrink-0" aria-hidden="true" />
                      <span className="min-w-0 truncate">{draftProjectName}</span>
                      <ChevronDown className="size-icon-xs shrink-0" aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-72">
                    {(() => {
                      const recent = (overview?.projects ?? [])
                        .filter((project): project is typeof project & { path: string } => project.path !== null)
                        .slice(0, 8);
                      if (recent.length === 0) return null;
                      return (
                        <>
                          <div className="px-2 py-1 text-caption text-tertiary">{t("composerDirRecent")}</div>
                          {recent.map((project) => (
                            <DropdownMenuItem
                              key={project.path}
                              data-testid={`composer-project-${project.name}`}
                              className="gap-2"
                              onSelect={() => {
                                rememberProject(project.path);
                                setNextCwd(project.path);
                              }}
                            >
                              <FolderOpen className="size-icon-s shrink-0" aria-hidden="true" />
                              <span className="min-w-0 flex-1 truncate">{project.name}</span>
                              {project.path === draftCwd ? <Check className="size-icon-s shrink-0" aria-hidden="true" /> : null}
                            </DropdownMenuItem>
                          ))}
                          <DropdownMenuSeparator />
                        </>
                      );
                    })()}
                    <DropdownMenuItem className="gap-2" data-testid="composer-project-choose" onSelect={() => void chooseDraftProject()}>
                      <FolderPlus className="size-icon-s shrink-0" aria-hidden="true" />
                      {t("composerDirPick")}
                    </DropdownMenuItem>
                    <DropdownMenuItem className="gap-2" data-testid="composer-project-none" onSelect={() => {
                      rememberProject(null);
                      setNextCwd(null);
                    }}>
                      <Circle className="size-icon-s shrink-0" aria-hidden="true" />
                      {t("composerDirNoProject")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <span
                  className="min-w-0 flex-1 truncate text-right font-mono text-caption text-tertiary"
                  data-testid="composer-directory-path"
                  aria-label={t("composerDirPath")}
                >
                  {draftCwd ?? t("composerDirTemp")}
                </span>
              </div>
            ) : null}
            {!sessionId && settings.work_mode === "office" ? (
              <div className="mx-auto mt-3 flex w-full max-w-[var(--conversation-width)] flex-wrap items-center justify-center gap-2" data-testid="office-templates">
                {([
                  { label: "workTemplateWeeklyLabel", prompt: "workTemplateWeekly", icon: FileText },
                  { label: "workTemplatePptLabel", prompt: "workTemplatePpt", icon: Presentation },
                  { label: "workTemplateMailLabel", prompt: "workTemplateMail", icon: Mail },
                  { label: "workTemplateSheetLabel", prompt: "workTemplateSheet", icon: Table2 },
                  { label: "workTemplateDocLabel", prompt: "workTemplateDoc", icon: FileText },
                  { label: "workTemplateMeetingLabel", prompt: "workTemplateMeeting", icon: ClipboardList },
                  { label: "workTemplateResearchLabel", prompt: "workTemplateResearch", icon: FileSearch },
                  { label: "workTemplateTranslateLabel", prompt: "workTemplateTranslate", icon: PenLine },
                ] as const).map(({ label, prompt: promptKey, icon: Icon }) => (
                  <Button
                    key={promptKey}
                    variant="outline"
                    size="sm"
                    data-testid={`office-template-${promptKey}`}
                    onClick={() => {
                      const prompt = t(promptKey as never);
                      composerRef.current?.setDraft(prompt, prompt.length);
                    }}
                    className="gap-1.5 text-caption font-normal text-muted-foreground hover:text-foreground"
                  >
                    <Icon className="size-icon-xs shrink-0" aria-hidden="true" />
                    {t(label as never)}
                  </Button>
                ))}
              </div>
            ) : null}
            {sessionId ? (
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
                <CodeIndexStatusChip
                  cwd={session?.cwd ?? null}
                  enabled={settings.code_index_enabled === true}
                  onOpen={() => {
                    setSettingsTarget({ page: "code-index", nonce: Date.now() });
                    setSettingsOpen(true);
                  }}
                />
                <BackgroundTasksStatusChip sessionId={sessionId} onOpen={() => openPanel("tasks")} />
              </ul>
            ) : null}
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

        {/* A pull-request conversation keeps its pull request beside the thread, collapsible so
            the conversation can take the whole width; the strip brings the panel back. */}
        {view === "chat" && codeReviewBinding?.kind === "pull" && codeReviewSideOpen ? (
          <aside
            className="relative flex max-w-[50vw] shrink-0 flex-col overflow-hidden border-l border-border bg-background"
            style={{ width: codeReviewSideWidth }}
            data-testid="code-review-side-panel"
          >
            <ResizeHandle
              side="left"
              label={codeReviewSideT("resizePanel")}
              onDragStart={() => { codeReviewSideWidthStart.current = codeReviewSideWidth; }}
              onDrag={(delta) => setCodeReviewSideWidth(Math.round(Math.min(640, Math.max(320, codeReviewSideWidthStart.current - delta))))}
              onStep={(delta) => setCodeReviewSideWidth((current) => Math.round(Math.min(640, Math.max(320, current - delta))))}
              onDoubleClick={() => setCodeReviewSideWidth(28 * 16)}
            />
            <Suspense fallback={null}>
              <CodeReviewSidePanel
                platform={codeReviewBinding.platform}
                repo={codeReviewBinding.repo}
                number={codeReviewBinding.number}
                onClose={() => setCodeReviewSideOpen(false)}
              />
            </Suspense>
          </aside>
        ) : null}
        {view === "chat" && codeReviewBinding?.kind === "pull" && !codeReviewSideOpen ? (
          <Suspense fallback={null}>
            <CodeReviewSideStrip onClick={() => setCodeReviewSideOpen(true)} />
          </Suspense>
        ) : null}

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
                reviewTarget={reviewTarget}
                onReviewTargetChange={setReviewTarget}
                reviewFocus={reviewFocus}
                onOpenPanel={openPanel}
                imageSource={panelImage}
                imageHistory={conversationImages}
                showThinking={settings.show_thinking === true}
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
            reloadSettings={reloadSettings}
            restoreOverride={restoreSettingOverride}
            session={session}
            overview={overview}
            initialPage={settingsTarget?.page}
            initialPageNonce={settingsTarget?.nonce}
            initialTab={settingsTarget?.tab}
            onClose={closeSettings}
            onReplayOnboarding={() => {
              closeSettings();
              onReplayOnboarding?.();
            }}
            onOpenSession={(id) => {
              closeSettings();
              void openSession(id);
            }}
          />
        </Suspense>
      )}
      {onboardingOpen ? (
        <WorkModeOnboarding
          settings={settings}
          changeSetting={changeSetting}
          onDone={closeOnboarding}
          replay={onboardingReplayOpen}
        />
      ) : null}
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
      <UpdateCheckModal open={updateCheckOpen} onOpenChange={setUpdateCheckOpen} />
      <ImageLightbox picture={picture} onClose={() => setPicture(null)} />
      <AnimatedToastStack toasts={toasts} onDismiss={dismissToast} position="top-center" fixed className="top-[calc(2.25rem+0.75rem)]" />
      <SharedFileOpenConfirmHost />
    </div>
    </SubagentsContext.Provider>
    </PlanActionContext.Provider>
    </WidgetSendContext.Provider>
    </AskAnswerContext.Provider>
    </OpenFileContext.Provider>
    </OpenReviewContext.Provider>
    </ConversationIdContext.Provider>
    </ConversationCwdContext.Provider>
    </ImagePreviewContext.Provider>
    </InvocationCatalogContext.Provider>
  );
}

/** The opening lockup, with its tagline in the app's language; it sits inside the provider, which owns the language. */
function SplashGate({ ready, onDone }: { ready: boolean; onDone: () => void }) {
  const { t } = useI18n();
  return <Splash tagline={t("welcomeTagline")} ready={ready} onDone={onDone} />;
}

/** The keys shown under the composer, each with what it does. The keys are the same in every language. */
const SHORTCUTS = [
  { keys: "Enter", label: "hintSend" },
  { keys: "Shift+Enter", label: "hintNewLine" },
  { keys: "Ctrl+Enter", label: "hintQueue" },
] as const;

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
function ChangedFile({ file, target }: {
  file: { path: string; added: number; deleted: number };
  target?: ReviewTarget;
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
    openReview("turn", file.path, target);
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
        <OpenFileMenuButton
          cwd={cwd}
          path={file.path}
          testId="changed-file-open"
          iconButton
          label={t("openFileLocally")}
          onPrimaryClick={() => openFile(file.path)}
        />
      ) : null}
      <span className="flex shrink-0 items-center gap-1.5 text-caption font-medium tabular-nums">
        <span className="text-pen-green">+{file.added}</span>
        <span className="text-pen-pink">-{file.deleted}</span>
      </span>
    </div>
  );
}

/** The files a turn changed, presented as a collapsible card with a review entry. */
function ChangesCard({ files, target }: {
  files: { path: string; added: number; deleted: number }[];
  target?: ReviewTarget;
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
          <span className="truncate text-body font-medium text-foreground">{title}</span>
          <span className="flex shrink-0 items-center gap-1.5 text-caption font-medium tabular-nums">
            <span className="text-pen-green">+{added}</span>
            <span className="text-pen-pink">-{deleted}</span>
          </span>
          <RowTriangle open={open} />
        </button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => openReview("turn", undefined, target)}
          data-testid="changes-review"
          className="h-7 shrink-0 gap-1.5 rounded-lg border border-border bg-background/80 px-2.5 text-caption font-medium text-foreground shadow-none hover:bg-hover"
        >
          <FileSearch className="size-3.5 text-muted-foreground" aria-hidden="true" />
          {t("reviewChanges")}
        </Button>
      </div>
      <AgentDisclosure open={open}>
        <div className="grid min-w-0 grid-cols-1 gap-0.5 px-1.5 py-1.5">
          {files.map((file) => <ChangedFile key={file.path} file={file} target={target} />)}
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

  if (item.note === "review-suggestion") {
    const openReviewSettings = () => {
      window.dispatchEvent(new CustomEvent("nexon:open-settings", { detail: { page: "models", tab: "review" } }));
    };
    const kindLabel = item.reviewKind === "periodic"
      ? t("advisorKindPeriodic")
      : item.reviewKind === "final"
        ? t("advisorKindFinal")
        : null;
    // A proactive advisor's line: one fixed hit category can open to its advice, or one fixed
    // failure cause stays a quiet aside with a shortcut back to review settings.
    if (item.failure) {
      const failureKey = item.failure === "inconclusive" ? "advisorFailureInconclusive"
        : item.failure === "timeout" ? "advisorFailureTimeout"
        : item.failure === "context_overflow" ? "advisorFailureContextOverflow"
          : "advisorFailureModelUnavailable";
      return (
        <div
          data-testid="thread-note"
          data-note="review-suggestion"
          data-failure={item.failure}
          className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-sidebar/40 px-3 py-1.5 text-caption text-muted-foreground"
        >
          <CircleAlert className="size-icon-xs shrink-0 text-pen-orange" aria-hidden="true" />
          <span className="min-w-0 flex-1">{t(failureKey)}</span>
          {item.failure === "model_unavailable" ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={openReviewSettings}
              className="h-6 shrink-0 rounded-md px-2 text-caption text-foreground hover:bg-hover"
            >
              {t("advisorOpenSettings")}
            </Button>
          ) : null}
        </div>
      );
    }
    const hitKey = item.hit === "ignored_constraint" ? "advisorHitIgnoredConstraint"
      : item.hit === "going_in_circles" ? "advisorHitGoingInCircles"
        : item.hit === "candidate_as_fact" ? "advisorHitCandidateAsFact"
          : item.hit === "ignored_advice" ? "advisorHitIgnoredAdvice"
            : item.hit === "misled_by_tool_result" ? "advisorHitMisledByToolResult"
              : "advisorHitAnswerMismatch";
    const line = t("advisorSuggestionLine", { category: t(hitKey) });
    return (
      <div
        data-testid="thread-note"
        data-note="review-suggestion"
        data-hit={item.hit}
        className="flex flex-col gap-1 rounded-lg border border-border bg-sidebar/45 px-3 py-2 text-caption"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            data-testid="review-suggestion-toggle"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="h-auto min-w-0 flex-1 justify-start gap-1.5 rounded px-0 py-0 text-left text-caption font-medium text-foreground hover:bg-transparent hover:text-foreground"
          >
            <ChevronRight className={cn("size-icon-xs shrink-0 text-tertiary transition-transform", open && "rotate-90")} aria-hidden="true" />
            <ShieldAlert className="size-icon-xs shrink-0 text-pen-orange" aria-hidden="true" />
            <span className="truncate">{line}</span>
          </Button>
          {kindLabel ? (
            <span className="shrink-0 rounded-full border border-border bg-background px-2 py-0.5 text-caption leading-none text-tertiary">
              {kindLabel}
            </span>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={openReviewSettings}
            className="h-6 shrink-0 rounded-md px-2 text-caption text-tertiary hover:bg-hover hover:text-foreground"
          >
            {t("advisorOpenSettings")}
          </Button>
        </div>
        {item.advice ? (
          <AgentDisclosure open={open}>
            <div
              data-testid="review-suggestion-advice"
              className="whitespace-pre-wrap border-t border-border/60 pt-2 pl-5 text-left text-caption leading-relaxed text-muted-foreground"
            >
              {item.advice}
            </div>
          </AgentDisclosure>
        ) : null}
      </div>
    );
  }
  // A periodic advisor check runs beside the turn: the status line says it is on, while a line in
  // the thread would blink in and out as the turn works. Only the final check, which holds the
  // reply, is a waiting line here.
  if (item.note === "advisor-checking" && item.reviewKind !== "final") return null;
  const line = item.note === "stall-warning" ? t("stallWarning")
    : item.note === "stall-stop" ? t("stallStop")
      : item.note === "compacting" ? t("compactingNote")
        : item.note === "compacted" ? t("compacted")
          : item.note === "auto-compacted"
            ? t("autoCompacted", { percent: item.window ? Math.round(((item.usage ?? 0) / item.window) * 100) : 0 })
            : item.note === "context-edited" ? `${t("contextEdited")} ${t("tokensNow", { count: item.tokens ?? 0 })}`
              : item.note === "context-folded" ? `${t("contextFolded", { count: item.count ?? 0 })} ${t("tokensNow", { count: item.tokens ?? 0 })}`
              : item.note === "compact-failed" ? t("compactFailed", { error: item.text })
                : item.note === "retracted" ? t("messageRetracted")
                  : item.note === "retract-failed" ? t("retractFailed", { error: item.text })
                    : item.note === "retract-no-files" ? t("retractNoFiles")
                      : item.note === "retract-kept-files" ? t("retractKeptFiles")
                      : item.note === "subagent-finished" ? t("subagentNotice")
                        : item.note === "goal-continuation-limit" ? t("goalContinuationLimit")
                          : item.note === "goal-continuation-held" ? t("goalContinuationHeld")
                            : item.note === "loop-detected" ? t("loopDetected", { sample: item.text })
                              : item.note === "output-limit"
                                ? t((item.count ?? 0) > 0 ? "outputLimitToolResend" : "outputLimitContinue")
                              : item.note === "retry"
                                ? (item.waitSource === "offline"
                                  ? t("retryWaitingNetwork")
                                  : t(item.waitSource === "body-hint" ? "retryWaitBody"
                                    : item.waitSource === "rate-limit-reset" ? "retryWaitReset"
                                      : item.waitSource === "retry-after-ms" || item.waitSource === "retry-after" ? "retryWaitServer"
                                        : "retryWaitBackoff", { seconds: Math.max(1, Math.ceil((item.waitMs ?? 0) / 1000)) }))
                              : item.note === "mode-notice" ? t("modeNotice")
                              : item.note === "tool-window" ? t("toolWindowChanged", { count: item.count ?? 0, names: item.text })
                              : item.note === "media-degraded"
                                ? item.source === "request" && item.reason === "images_per_request_exceeded" && (item.count ?? 0) > 0
                                  ? t("mediaDegradedHistoryImages", { count: item.count ?? 0 })
                                  : t("mediaDegradedNote", {
                                    name: item.text || t("mediaRequestLabel"),
                                    reason: item.reason ?? "",
                                  })
                              : item.note === "hook-message"
                                ? t("hookMessageLine", { message: item.text, event: item.hookEvent ?? "" })
                              : item.note === "advisor-checking" ? t("advisorChecking")
                              : item.note === "task-finished" ? t("taskNotice")
                              : item.text;
  // A compaction or a retraction that was refused, or one whose files stayed as they were, is a
  // line here that is not a quiet aside.
  const failed = item.note === "compact-failed" || item.note === "retract-failed" || item.note === "retract-no-files";
  const dataNote = item.note ?? undefined;
  const folded = item.note === "compacted" || item.note === "auto-compacted";
  // A fold that is running, or the advisor's final check that holds the reply, is the only line
  // here that is still working: it says so with the loader every other waiting state in the app uses.
  const pending = item.note === "compacting" || item.note === "advisor-checking";
  return (
    <div data-testid="thread-note" data-note={dataNote} className={cn("flex flex-col gap-1 text-caption", (pending || folded) && "items-center text-center", failed ? "text-pen-pink" : "text-tertiary")}>
      {pending ? (
        <span className="flex items-center gap-2">
          <style>{TEXT_SHIMMER_KEYFRAMES}</style>
          <Loader variant="dots" size={16} label={line} />
          {/* A fold that is running is waiting text like any other, so it carries the same one-way
              sheen; the reduced-motion rule travels with the keyframes. It uses the body size so
              the fold reads as the same status as the other running lines, not a small caption. */}
          <span className={cn("text-sm italic", TEXT_SHIMMER_CLASS_NAME)} style={textShimmerStyle(2.2)}>{line}</span>
        </span>
      ) : (
        <span className={cn(!failed && "italic")}>{line}</span>
      )}
      {folded && (item.summary || item.commands || item.deadEnds) ? (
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
            <div className="flex flex-col gap-2 text-left">
              {item.summary ? (
                <pre data-testid="thread-note-summary" className="scrollbar-visible max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-2 font-sans text-caption text-muted-foreground">{item.summary}</pre>
              ) : null}
              {/* What the fold kept for reuse, and what it already ruled out: both are what the
                  next turn needs so it does not walk the same dead ends again. */}
              {item.commands ? (
                <div data-testid="thread-note-commands">
                  <div className="text-muted-foreground">{t("compactCommands")}</div>
                  <ul className="list-inside list-disc font-mono">
                    {item.commands.map((command, at) => <li key={at}>{command}</li>)}
                  </ul>
                </div>
              ) : null}
              {item.deadEnds ? (
                <div data-testid="thread-note-dead-ends">
                  <div className="text-muted-foreground">{t("compactDeadEnds")}</div>
                  <ul className="list-inside list-disc">
                    {item.deadEnds.map((deadEnd, at) => <li key={at}>{deadEnd}</li>)}
                  </ul>
                </div>
              ) : null}
            </div>
          </AgentDisclosure>
        </>
      ) : null}
      {folded && item.prefixReused !== undefined ? (
        <span data-testid="thread-note-prefix" className="text-caption">
          {item.prefixReused ? t("compactPrefixReused") : t("compactPrefixIsolated")}
        </span>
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

/** A picture that belongs to a message: a press opens it centred over the conversation. */
const AskAnswerContext = createContext<(askId: string, answers: AskCardAnswer[], cancelled?: boolean) => Promise<void>>(
  async () => {},
);
/** The session's approved plan snapshot, for the plan card's immutable state and actions. */
const PlanActionContext = createContext<{
  approvedPlanId: string | null;
  act: (
    action: "approve" | "revise" | "dismiss",
    plan: { id: string; title: string; summary?: string; body: string; steps?: string[] },
  ) => Promise<void>;
}>({ approvedPlanId: null, act: async () => {} });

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
  if (!invocation) {
    // Pasted terminal output and code keep their line breaks, and a path or code
    // run with no spaces wraps inside the bubble instead of widening it.
    return <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</span>;
  }
  return (
    <span className="inline-flex min-w-0 flex-wrap items-baseline gap-1.5 whitespace-pre-wrap [overflow-wrap:anywhere]">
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
      onClick={() => open(src, alt, path, "lightbox")}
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
        backdropClassName="bg-scrim backdrop-blur-sm"
      >
        {picture ? (
          <img
            data-testid="image-preview"
            src={picture.src}
            alt={picture.alt}
            referrerPolicy="no-referrer"
            className="max-h-[80vh] max-w-[88vw] rounded-lg border border-border/40 bg-card/30 object-contain shadow-elevation-high"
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
  const { open, rows } = useSubagents();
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
      <span className="grid size-icon-m shrink-0 place-items-center"><SubagentMark status={item.status} seed={item.agentId} tone={subagentFlavour(rows, item.agentId, SUBAGENT_FLAVOURS)} /></span>
      <span className="shrink-0 text-caption">{item.name}</span>
      <span data-line className="min-w-0 truncate text-caption text-tertiary">{item.description}</span>
      {/* What the service actually gave it, so the card cannot disagree with the role's ceiling. */}
      {item.tools && item.tools.length > 0 ? (
        <span data-testid="subagent-card-tools" className="min-w-0 max-w-[18rem] truncate text-caption text-tertiary">
          {t("subagentTools")}: {item.tools.join(", ")}
        </span>
      ) : null}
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
          {user.from === "worker" ? t("teamFromWorker", { who: who || t("teamWorker") })
            : user.from === "task" ? t("taskFromTask")
              : user.from === "coordinator" ? t("taskFromCoordinator")
                : t("teamFromLead")}
        </span>
        {openSessionId && (user.from === "worker" || user.from === "task") ? (
          <Button
            size="sm"
            variant="ghost"
            data-testid="team-message-open-worker"
            className="h-6 shrink-0 px-1.5 text-caption"
            onClick={() => window.dispatchEvent(new CustomEvent("nexon:open-session", { detail: { id: openSessionId } }))}
          >
            {user.from === "task" ? t("taskOpenSession") : t("teamOpenWorker")}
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
  const stripped = text.replace(/^\[(?:From (?:Lead|Worker)|Task report|Coordinator task)[^\]]*\]\s*/, "");
  return stripped.trim() ? stripped : text;
}

const PersonMessage = memo(function PersonMessage({ user, attachments, sessionId, busy, onRetract, planLocked = false }: {
  user: Extract<Item, { kind: "user" }>;
  /** Every attachment of the conversation, for the pictures a message carried. */
  attachments: Attachment[];
  sessionId: string | null;
  /** Whether the conversation is running a turn: a message cannot be taken back then. */
  busy: boolean;
  /** Takes this message back, when it is one that can be taken back on its own. */
  onRetract?: (n: number) => void;
  /** Plan mode refuses retract and message editing. */
  planLocked?: boolean;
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
  // Attachments the service kept as path references rather than inline media: the bubble says
  // why, so the person knows the model received a path and an enumerated reason instead.
  const degraded = useMemo(() => {
    if (!user.attachments?.length) return [];
    return user.attachments
      .map((name) => attachments.find((row) => row.name === name && row.degraded_reason))
      .filter((row): row is Attachment => row !== undefined);
  }, [user, attachments]);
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
            {degraded.length > 0 ? (
              <p data-testid="message-media-degraded" className="mb-1.5 space-y-0.5 text-caption text-tertiary">
                {degraded.map((row) => (
                  <span key={row.id} className="block">
                    {t("mediaDegradedAttachment", { name: row.name, reason: row.degraded_reason ?? "" })}
                  </span>
                ))}
              </p>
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
          <>
            <TooltipButton
              label={planLocked ? t("planModeRetractLocked") : t("retractMessage")}
              variant="ghost"
              size="icon"
              data-testid="message-retract"
              disabled={busy || planLocked}
              onClick={() => onRetract(user.n as number)}
            >
              <Undo2 className="size-icon-xs" aria-hidden="true" />
            </TooltipButton>
            {planLocked ? (
              <span data-testid="message-retract-locked" className="text-caption text-tertiary">
                {t("planModeRetractLocked")}
              </span>
            ) : null}
          </>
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
const TurnBlock = memo(function TurnBlock({ turn, sessionId, busy, current, attachments, onApprove, onRetract, onFork, lastUserMessage, forkMessage, showThinking, planLocked = false }: {
  turn: ThreadTurn<Item>;
  sessionId: string | null;
  /** Whether the conversation is running a turn. */
  busy: boolean;
  /** Whether this is the turn the running turn is: the last one. */
  current: boolean;
  /** Every attachment of the conversation, for the pictures a message carried. */
  attachments: Attachment[];
  onApprove: (id: string, allow: boolean | "scope" | "session" | "always") => Promise<void>;
  /** Takes the person's own message back, by the number the service gave it. */
  onRetract?: (n: number) => void;
  /** Starts a new conversation from the end of this turn; the reason it was refused, if it was. */
  onFork?: (before?: number) => Promise<string | null>;
  /** The number of the last message the person sent, for what the end of a turn leaves out. */
  lastUserMessage: number;
  /** The user message whose fork boundary ends with this turn; set only on that sequence's host turn. */
  forkMessage?: number;
  /** Whether a finished thought stays in the conversation as a line that opens. */
  showThinking: boolean;
  /** Plan mode refuses retract and message editing. */
  planLocked?: boolean;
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
  const noticeRow = shown.find((row): row is Extract<Item, { kind: "note" }> => opensNoticeTurn(row));
  const startedAt = user?.kind === "user" ? user.at : noticeRow?.at;
  const hasChanges = shown.some((row) => row.kind === "changes" && row.files.length > 0);
  const lastReplyItem = lastReply >= 0 ? shown[lastReply] : undefined;
  const sources = useMemo(() => collectTurnSources(shown), [shown]);
  const turnMessage = user?.kind === "user" && typeof user.n === "number" ? user.n : undefined;
  const turnFiles = useMemo(() => {
    const seen = new Map<string, { path: string; added: number; deleted: number }>();
    for (const row of shown) {
      if (row.kind !== "tool" || row.status !== "success") continue;
      // Only what a call actually changed: a refused or failed write changed nothing, and a path
      // it named may lead anywhere. Include inner write/edit diffs emitted by `code` (PTC) too.
      if (row.name === "write" || row.name === "edit") {
        if (!row.target) continue;
        const held = seen.get(row.target) ?? { path: row.target, added: 0, deleted: 0 };
        held.added += row.diff?.additions ?? 0;
        held.deleted += row.diff?.deletions ?? 0;
        seen.set(row.target, held);
      } else if (row.name === "code" && Array.isArray(row.diffs)) {
        for (const diff of row.diffs) {
          if (!diff.path) continue;
          const held = seen.get(diff.path) ?? { path: diff.path, added: 0, deleted: 0 };
          held.added += diff.additions ?? 0;
          held.deleted += diff.deletions ?? 0;
          seen.set(diff.path, held);
        }
      }
    }
    return [...seen.values()];
  }, [shown]);
  const showTurnActions = turnOver && lastReplyItem?.kind === "assistant";
  const showTurnStats = Boolean(stats && stats.endedAt !== undefined);
  const endFork = onFork && turnOver && typeof forkMessage === "number"
    ? {
        before: forkMessage < lastUserMessage ? forkMessage + 1 : undefined,
        disabled: busy,
        onFork,
      }
    : undefined;
  // What the turn did, as stretches of work: the calls it ran without an answer between them, with
  // the thoughts they had. Any stretch with more than one row — two calls, or a call with the
  // thought that led to it — folds into one line, so the same work never changes shape just
  // because it happened to contain one call. A lone call with no thought is drawn as itself.
  // Once the turn is over and a final reply exists, fold leading work stretches into summary lines
  // while keeping any steered user messages visible on the main timeline.
  const { foldAt, foldedIndices, runAt } = useMemo(() => {
    const folds = turnProcessFolds(shown, turnOver);
    const nextFoldAt = new Map(folds.map((stretch) => [stretch.at, stretch] as const));
    const nextFolded = new Set<number>();
    for (const stretch of folds) {
      for (let i = stretch.at; i < stretch.end; i += 1) nextFolded.add(i);
    }
    const runs = stepRuns(shown);
    const nextRunAt = new Map(runs
      .filter((run) => run.rows.length > 1)
      .flatMap((run) => run.rows.map((row) => [row.index, run] as const)));
    return { foldAt: nextFoldAt, foldedIndices: nextFolded, runAt: nextRunAt };
  }, [shown, turnOver]);
  const inFold = (index: number) => foldedIndices.has(index);
  return (
    <div
      className="flex flex-col gap-3"
      style={{ contentVisibility: "auto", containIntrinsicSize: "auto 320px" }}
    >
      {user?.kind === "user" ? (
        user.from
          ? <TeamMessageRow user={user} />
          : <PersonMessage user={user} attachments={attachments} sessionId={sessionId} busy={busy} onRetract={onRetract} planLocked={planLocked} />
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
              if (inFold(index)) {
                const stretch = foldAt.get(index);
                if (!stretch) return null;
                return (
                  <StepGroup key={`process-${shown[stretch.at]?.id ?? index}`} rows={stretch.rows}
                    onApprove={onApprove} showThinking={showThinking}
                    renderRow={(row, live) => (
                      <ThreadItem
                        item={row}
                        live={live}
                        onApprove={onApprove}
                        showThinking={showThinking}
                        turnMessage={turnMessage}
                      />
                    )} />
                );
              }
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
                    turnMessage={turnMessage}
                  />
                </div>
              );
            })}
            {/* The external pages this turn read: search hits and fetched URLs, listed once per turn
                with the library's Citations disclosure. Local files stay in the files/change panels;
                a turn with no outside source shows nothing. */}
            {sources.length > 0 ? (
              <div data-testid="turn-sources">
                <Citations citations={sources.map((source) => (
                  { id: source.url, title: source.title, domain: sourceDomain(source.url), url: source.url }
                ))} />
              </div>
            ) : null}
            {/* A turn the folder had no snapshot for (an older conversation, say) still gets the
                same change card from the files its calls changed, so a file opens in Review. */}
            {turnOver && !hasChanges && turnFiles.length > 0 ? (
              <ChangesCard files={turnFiles} target={turnMessage !== undefined ? { message: turnMessage } : undefined} />
            ) : null}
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
              <Tooltip content={t("turnPrefixChanged", { count: stats.diverged })} side="top">
                <span data-testid="turn-prefix-badge" className="font-medium text-pen-orange">!{stats.diverged}</span>
              </Tooltip>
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
          {idx > 0 ? <span aria-hidden="true" className="text-tertiary/60">·</span> : null}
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
  const runAt = useMemo(() => {
    const runs = stepRuns(settled);
    return new Map(runs
      .filter((run) => run.rows.length > 1)
      .flatMap((run) => run.rows.map((row) => [row.index, run] as const)));
  }, [settled]);
  const task = settled.find((row) => row.kind === "user");
  // The external pages this run read — the same source list the conversation's turns show: links
  // its search and fetch calls opened, never the local files it read or mentioned.
  const sources = useMemo(() => collectTurnSources(settled), [settled]);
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
      {sources.length > 0 ? (
        <div data-testid="subagent-sources">
          <Citations citations={sources.map((source) => (
            { id: source.url, title: source.title, domain: sourceDomain(source.url), url: source.url }
          ))} />
        </div>
      ) : null}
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
function useRevealed(text: string, live: boolean, visible = true, pageHidden = false): string {
  const reduce = useReducedMotion() ?? false;
  const [shown, setShown] = useState(live ? "" : text);
  const revealRef = useRef(startReveal(live ? 0 : text.length));
  const lastEmitRef = useRef(0);
  useEffect(() => {
    const whole = () => { revealRef.current = startReveal(text.length); setShown(text); };
    if (reduce || pageHidden) { whole(); return; }
    if (!visible) {
      // An offscreen streaming reply must not keep parsing Markdown and growing layout while the
      // reader scrolls elsewhere. Keep its rendered text frozen; a finished reply is already final.
      if (!live) whole();
      return;
    }
    if (text.length <= revealRef.current.shown) { whole(); return; }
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
  }, [text, reduce, visible, live, pageHidden]);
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
const ReplyRow = memo(function ReplyRow({ item }: {
  item: Extract<Item, { kind: "assistant" }>;
}) {
  const replyRef = useRef<HTMLDivElement | null>(null);
  const live = item.live === true;
  const [inView, setInView] = useState(true);
  const [pageHidden, setPageHidden] = useState(() => typeof document !== "undefined" && document.hidden);
  useEffect(() => {
    if (!live) return;
    const onVisibility = () => setPageHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [live]);
  useEffect(() => {
    const node = replyRef.current;
    if (!live || !node || typeof IntersectionObserver === "undefined") return;
    const root = node.closest('[data-slot="message-scroller"]')?.querySelector<HTMLElement>("section") ?? null;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry) setInView(entry.isIntersecting);
      },
      { root, rootMargin: "240px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [live]);
  const text = useRevealed(item.text, live, inView, pageHidden);
  const plain = useMemo(() => withoutPlanFence(text, item.live === true), [text, item.live]);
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
    <div ref={replyRef} className="w-full" data-testid="reply-row">
      {/* Turn-level copy and fork actions live in `TurnBottomBar` at the end of the turn status row;
          a reply carries no source list of its own: the turn's sources are the external pages its
          tools read (see the turn's Citations), never the local files a reply mentions. */}
      <StreamingResponse status={item.live === true ? "streaming" : "complete"} showActions={false}>
        {body}
      </StreamingResponse>
    </div>
  );
});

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
  const { approvedPlanId, act } = useContext(PlanActionContext);
  return (
    <PlanCard
      id={item.planId}
      title={item.title}
      summary={item.summary}
      body={item.body}
      steps={item.steps}
      requestApproval={item.requestApproval}
      approvedImmutable={approvedPlanId !== null && approvedPlanId === item.planId}
      onSendPrompt={sendPrompt}
      onPlanAction={act}
      labels={{
        badgePending: t("planCardPending"),
        badgeApproved: t("planCardApproved"),
        badgeApprovedLocked: t("planApprovedImmutable"),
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
const ThreadItem = memo(function ThreadItem({ item, live, onApprove, showThinking = false, turnMessage }: {
  item: Item;
  /** Whether this is the row the running turn is producing right now. */
  live: boolean;
  onApprove: (id: string, allow: boolean | "scope" | "session" | "always") => Promise<void>;
  /** Whether a finished thought stays in the conversation as a line that opens. */
  showThinking?: boolean;
  /** The owning turn's user message number, used to anchor older change cards without snapshot ids. */
  turnMessage?: number;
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
    return <ApprovalRow item={item} onApprove={(id, allow) => { void onApprove(id, allow); }} />;
  }
  if (item.kind === "changes") {
    const target: ReviewTarget | undefined = (item.from || item.to || item.message || turnMessage)
      ? {
          ...(item.from ? { from: item.from } : {}),
          ...(item.to ? { to: item.to } : {}),
          ...((item.message ?? turnMessage) !== undefined ? { message: item.message ?? turnMessage } : {}),
        }
      : undefined;
    return <ChangesCard files={item.files} target={target} />;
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


/**
 * Work mode picker: a full-screen page under the title bar, shown after the splash once the
 * settings snapshot arrives and this onboarding revision is due (or reopened from Settings → Work
 * mode). Left side carries the brand, the question and the two steps; the right side has the two
 * mode cards with three example tasks each and the apps they pair with. Enter commits the
 * selection; "set up later" keeps the current mode and records this revision as seen.
 */
function WorkModeOnboarding({ settings, changeSetting, onDone, replay }: {
  settings: Record<string, unknown>;
  changeSetting: (key: string, value: unknown) => Promise<string | null>;
  onDone: () => void;
  replay?: boolean;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<"office" | "code">(settings.work_mode === "code" ? "code" : "office");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const revision = typeof settings.onboarding_revision === "string" ? settings.onboarding_revision : "";
  const needsAck = settings.work_mode_onboarding_version !== revision;
  const ackRevision = async (): Promise<string | null> => {
    if (!needsAck || revision === "") return null;
    return changeSetting("work_mode_onboarding_version", revision);
  };
  const save = async (mode: "office" | "code") => {
    if (saving) return;
    setSaving(true);
    setError("");
    // Never write work_mode when it already holds the person's choice (e.g. skipping keeps mode).
    const failed = (replay || mode !== settings.work_mode ? await changeSetting("work_mode", mode) : null)
      ?? (await ackRevision());
    setSaving(false);
    if (failed) {
      setError(failed);
      return;
    }
    onDone();
  };
  const enter = () => {
    void save(selected);
  };
  // Skipping (and reopening the guide and leaving it) keeps the current mode and records only
  // that this guide revision has been seen, so it does not pop up again on next launch.
  const later = () => {
    if (saving) return;
    setSaving(true);
    setError("");
    void ackRevision().then((failed) => {
      setSaving(false);
      if (failed) {
        setError(failed);
        return;
      }
      onDone();
    });
  };
  const modes = [
    {
      id: "office" as const,
      title: t("workModeOnboardingOffice"),
      english: "OFFICE",
      hint: t("workModeOnboardingOfficeHint"),
      examples: [
        t("workModeOnboardingOfficeExample1"),
        t("workModeOnboardingOfficeExample2"),
        t("workModeOnboardingOfficeExample3"),
      ],
      tags: t("workModeOnboardingOfficeTags"),
      icon: <FileText className="size-6" aria-hidden="true" />,
      iconClass: "bg-highlighter/60 text-ink",
    },
    {
      id: "code" as const,
      title: t("workModeOnboardingCode"),
      english: "CODE",
      hint: t("workModeOnboardingCodeHint"),
      examples: [
        t("workModeOnboardingCodeExample1"),
        t("workModeOnboardingCodeExample2"),
        t("workModeOnboardingCodeExample3"),
      ],
      tags: t("workModeOnboardingCodeTags"),
      icon: <Code2 className="size-6" aria-hidden="true" />,
      iconClass: "bg-secondary text-foreground",
    },
  ];
  const tagTones = ["bg-pen-green", "bg-pen-blue", "bg-pen-orange", "bg-pen-purple"];
  return (
    <div
      data-testid="work-mode-onboarding"
      className="absolute inset-0 z-[60] flex flex-col overflow-hidden bg-background text-foreground"
    >
      <div className="flex min-h-0 flex-1 items-center justify-center px-8 py-8 lg:px-16">
        <div className="grid w-full max-w-[1120px] grid-cols-1 items-center gap-10 lg:grid-cols-[0.85fr_1.15fr] lg:gap-14">
          <div className="min-w-0">
            <div className="mb-7 flex items-center gap-2.5 text-[15px] font-bold tracking-[2px] text-ink">
              <BrandMark className="size-7" />
              NEXON
            </div>
            <h2 className="mb-4 text-[34px] font-semibold leading-[1.2] tracking-[-0.5px] lg:text-[38px]">
              {t("workModeOnboardingTitle")}
            </h2>
            <p className="mb-8 max-w-[420px] text-[15px] leading-[1.75] text-muted-foreground">
              {t("workModeOnboardingSub")}
            </p>
            <div className="flex flex-col gap-3 text-[13px] text-muted-foreground">
              <div className="flex items-center gap-2.5">
                <span className="inline-flex size-6 items-center justify-center rounded-full bg-primary text-[12px] font-semibold text-primary-foreground">1</span>
                <span>{t("workModeOnboardingStep1")}</span>
              </div>
              <div className="flex items-center gap-2.5">
                <span className="inline-flex size-6 items-center justify-center rounded-full border border-border text-[12px] font-semibold">2</span>
                <span>{t("workModeOnboardingStep2")}</span>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            {modes.map((mode) => {
              const active = selected === mode.id;
              return (
                <Button
                  key={mode.id}
                  variant="outline"
                  size="lg"
                  data-testid={mode.id === "office" ? "work-mode-office" : "work-mode-code"}
                  data-selected={active ? "true" : undefined}
                  onClick={() => setSelected(mode.id)}
                  className={cn(
                    "flex h-auto min-h-[400px] flex-col items-start justify-start gap-0 rounded-2xl border-[1.5px] bg-card p-6 text-left transition-colors hover:bg-transparent",
                    active
                      ? "border-foreground hover:border-foreground"
                      : "border-border hover:border-border-hover",
                  )}
                >
                  <span className={cn("mb-4 inline-flex size-11 items-center justify-center rounded-xl", mode.iconClass)}>
                    {mode.icon}
                  </span>
                  <span className="text-[21px] font-semibold leading-tight text-foreground">{mode.title}</span>
                  <span className="mb-3 mt-1 text-caption font-medium tracking-[0.3px] text-tertiary">{mode.english}</span>
                  <span className="mb-4 text-[13.5px] font-normal leading-[1.65] text-muted-foreground">{mode.hint}</span>
                  <span className="mb-2 text-[12px] text-tertiary">{t("workModeOnboardingExampleLabel")}</span>
                  <span className="flex w-full flex-col gap-1.5">
                    {mode.examples.map((example) => (
                      <span key={example} className="inset-block rounded-lg px-2.5 py-2 text-[12.5px] font-normal leading-snug text-muted-foreground">
                        {example}
                      </span>
                    ))}
                  </span>
                  <span className="mt-auto flex w-full flex-wrap gap-1.5 pt-5">
                    {mode.tags.split(" · ").map((tag, index) => (
                      <span key={tag} className="inset-block inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11.5px] font-normal text-muted-foreground">
                        <span className={cn("inline-block size-2 rounded-sm", tagTones[index % tagTones.length])} />
                        {tag}
                      </span>
                    ))}
                  </span>
                </Button>
              );
            })}
          </div>
        </div>
      </div>
      <div className="flex items-center justify-between gap-4 border-t border-border px-8 py-5 lg:px-16">
        <div className="min-w-0 text-[13px] text-muted-foreground">
          {error ? (
            <span className="text-pen-pink" data-testid="work-mode-error">{error}</span>
          ) : (
            t("workModeOnboardingSelected", { mode: selected === "office" ? t("workModeOnboardingOffice") : t("workModeOnboardingCode") })
          )}
        </div>
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="md" data-testid="work-mode-later" onClick={later} disabled={saving}>
            {t("workModeOnboardingLater")}
          </Button>
          <Button
            variant="primary"
            size="md"
            data-testid="work-mode-enter"
            onClick={enter}
            disabled={saving}
            className="bg-highlighter font-semibold text-ink hover:bg-highlighter/90"
          >
            {t("workModeOnboardingEnter")}
          </Button>
        </div>
      </div>
    </div>
  );
}
