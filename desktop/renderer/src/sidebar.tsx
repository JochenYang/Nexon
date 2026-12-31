"use client";

/**
 * The app's sidebar: top actions, search, and a unified collapsible workspace tree holding
 * project groups and standalone tasks, with live per-session and per-workspace status aggregation.
 */

import {
  Archive,
  CalendarClock,
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  Download,
  Eye,
  EyeOff,
  Folder,
  FolderMinus,
  FolderOpen,
  GitPullRequest,
  GripVertical,
  LayoutGrid,
  LoaderCircle,
  MessageSquare,
  MoreHorizontal,
  Origami,
  Pencil,
  Pin,
  PinOff,
  Plug,
  Plus,
  Search,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  SquarePen,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";

/**
 * One hovered tree row per sidebar, held at the sidebar root so moving between project and
 * session rows replaces the highlight in a single render and motion can glide it there.
 */
const SidebarRowHoverContext = createContext<{ key: string | null; setKey: (key: string | null) => void }>({
  key: null,
  setKey: () => undefined,
});
import { MarqueeLabel } from "@/components/agents/ai-sidebar/marquee-label";
import { ResourceMenuAction } from "@/components/agents/ai-sidebar/resource-menu-action";
import { CitationList } from "@/components/agents/citations";
import { Button } from "@/components/motion/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import { Input } from "@/components/motion/input";
import {
  MorphPopover,
  MorphPopoverContent,
  MorphPopoverTrigger,
} from "@/components/motion/popover-morph";
import { ResizeHandle } from "@/components/motion/resize-handle";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import {
  AnimatedSidebar,
  AnimatedSidebarContent,
  AnimatedSidebarFooter,
  AnimatedSidebarGroup,
  AnimatedSidebarGroupContent,
  AnimatedSidebarGroupLabel,
  AnimatedSidebarHeader,
  AnimatedSidebarMenuButton,
  AnimatedSidebarMenuItem,
} from "@/components/motion/animated-sidebar";
import {
  SUBMENU_ITEM_VARIANTS,
  SUBMENU_VARIANTS,
} from "@/components/motion/animated-sidebar/motion";
import { TooltipButton } from "@/components/tooltip-button";
import { useTouchCapable } from "@/lib/hooks/use-touch-capable";
import { useLayoutSize } from "@/lib/layout";
import { cn } from "@/lib/utils";
import {
  fromSavedFold, parseFoldStateText, toSavedFold,
  type SavedSidebarFold, type SidebarFoldState,
} from "@/lib/sidebar-fold";
import {
  defaultSidebarLayout,
  fromSavedLayout,
  isNavHidden,
  moveNav,
  setNavHidden,
  toSavedLayout,
  type SavedSidebarLayout,
  type SidebarLayout,
  type SidebarNavId,
} from "@/lib/sidebar-layout";
import { type Overview, type ProjectGroup, type SessionRow } from "./api";
import { useI18n } from "./i18n";
import { bridge } from "./TitleBar";

export interface SidebarProps {
  overview: Overview | null;
  /** The open conversation; its row is the tree's selected one. */
  sessionId: string | null;
  /** Whether the scheduled tasks page is showing, so its row reads as the current one. */
  schedulesOpen: boolean;
  /** Whether the automations workbench is showing, so its row reads as the current one. */
  automationsOpen: boolean;
  /** Whether the plugins & marketplace view is showing, so its row reads as the current one. */
  pluginsOpen: boolean;
  /** Whether the assistant's own conversation is the one open, so its fixed entry reads as current. */
  assistantOpen: boolean;
  /** Opens the assistant: the one conversation that belongs to no project and is never put away. */
  onAssistant: () => void;
  search: string;
  onSearch: (value: string) => void;
  /** Full-text hits for the search, listed under the tree. */
  hits: { sessionId: string; title: string; snippet: string; kind: string }[];
  /** The width the sidebar was last dragged to, and where a new one goes. */
  width: number;
  onWidth: (next: number) => void;
  /** A new task: `cwd` picks a project, `null` forces no project, omitted uses the recent project. */
  onNew: (cwd?: string | null) => void;
  onSchedules: () => void;
  onAutomations: () => void;
  onPlugins: () => void;
  onOpen: (id: string) => void;
  /** Starts a conversation in a project, or in the default folder when `cwd` is null. */
  onCreateIn: (cwd: string | null) => void;
  onFlag: (id: string, name: "pinned" | "archived", on: boolean) => void;
  onDelete: (id: string) => void;
  /** Exports a conversation as a Markdown file. */
  onExport: (id: string) => void;
  /** Takes a project off the sidebar; its folder and conversations are not touched. */
  onRemoveProject: (path: string) => void;
  /** Renames a conversation. A rejected promise puts its old name back in the tree. */
  onRename: (id: string, title: string) => Promise<void>;
  onSettings: () => void;
  /** Persisted fold choices from NEXON_HOME settings (independent of the changing service port). */
  savedFold?: SavedSidebarFold | null;
  /** Saves fold choices to NEXON_HOME settings. */
  onFoldChange?: (value: Required<SavedSidebarFold>) => void;
  /** Opens the Connectors page in settings. */
  onConnectors: () => void;
  /** Opens the code review view; absent while that view does not exist, so its entry stays out of the menu. */
  onCodeReview?: () => void;
  /** Whether the code review view is showing, so its row reads as the current one. */
  codeReviewOpen?: boolean;
  /** Persisted navigation layout (order and hidden destinations) from NEXON_HOME settings. */
  savedLayout?: SavedSidebarLayout | null;
  /** Saves a navigation layout; rejection keeps the customization draft open with its error. */
  onLayoutChange?: (value: Required<SavedSidebarLayout>) => Promise<void> | void;
}

/** One destination in the sidebar's top navigation. */
interface NavItem {
  icon: ReactNode;
  label: string;
  active?: boolean;
  onSelect: () => void;
}

/** The sidebar never shrinks below this: the tree's rows need their icon, label and menu to fit. */
const MIN_SIDEBAR_WIDTH = 12 * 16;
/** Smallest expanded standalone-tasks dock height, and minimum headroom kept for the projects pane. */
const MIN_TASKS_HEIGHT = 72;
const MIN_PROJECTS_HEIGHT = 96;
const SIDEBAR_FOLD_KEY = "nexon.sidebar.v2";
const LEGACY_SIDEBAR_FOLD_KEY = "nexon.sidebar.v1";

type SessionVisualStatus = "approval" | "running" | "error" | "idle";

function loadLegacyFoldState(): SidebarFoldState {
  try {
    return (
      parseFoldStateText(localStorage.getItem(SIDEBAR_FOLD_KEY), false)
      ?? parseFoldStateText(localStorage.getItem(LEGACY_SIDEBAR_FOLD_KEY), true)
      ?? { collapsedProjects: {}, categories: { projects: true, tasks: false, dispatched: true } }
    );
  } catch {
    // Ignore damaged local state and start with projects expanded and tasks collapsed.
  }
  return { collapsedProjects: {}, categories: { projects: true, tasks: false, dispatched: true } };
}

/** A project's row id, from the path the project is. */
const projectKey = (group: ProjectGroup) => `project:${group.path ?? ""}`;

function sessionStatusOf(row: SessionRow): SessionVisualStatus {
  if (row.status === "approval" || (row.pending_approvals ?? 0) > 0) return "approval";
  if (row.status === "running" || row.busy) return "running";
  if (row.status === "error") return "error";
  return "idle";
}

interface WorkspaceSummary {
  approval: number;
  running: number;
  error: number;
  total: number;
}

function summarizeWorkspace(sessions: SessionRow[]): WorkspaceSummary {
  let approval = 0;
  let running = 0;
  let error = 0;
  for (const row of sessions) {
    const st = sessionStatusOf(row);
    if (st === "approval") approval += 1;
    else if (st === "running") running += 1;
    else if (st === "error") error += 1;
  }
  return { approval, running, error, total: sessions.length };
}

function WorkspaceStatusBadge({
  summary,
  open,
  hasChildren,
  testId,
  idleClassName,
  showCounts = true,
}: {
  summary: WorkspaceSummary;
  open: boolean;
  hasChildren: boolean;
  testId: (kind: "approval" | "running" | "error" | "count") => string;
  idleClassName?: string;
  /** Workspace rows show state icons only; numeric badges are kept for task rows. */
  showCounts?: boolean;
}) {
  const { t } = useI18n();
  const hasAlert = summary.approval > 0 || summary.running > 0 || summary.error > 0;
  if (summary.approval > 0) {
    return (
      <span
        data-testid={testId("approval")}
        aria-label={t("approvalWaiting")}
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-pen-orange/15 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-pen-orange"
      >
        <ShieldAlert className="size-3" aria-hidden="true" />
        {showCounts ? <span>{summary.approval}</span> : null}
      </span>
    );
  }
  if (summary.running > 0) {
    return (
      <span
        data-testid={testId("running")}
        aria-label={t("toolRunning")}
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-pen-blue/15 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-pen-blue"
      >
        <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        {showCounts ? <span>{summary.running}</span> : null}
      </span>
    );
  }
  if (summary.error > 0) {
    return (
      <span
        data-testid={testId("error")}
        aria-label={t("toolResult.error")}
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-pen-pink/15 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-pen-pink"
      >
        <CircleAlert className="size-3" aria-hidden="true" />
        {showCounts ? <span>{summary.error}</span> : null}
      </span>
    );
  }
  if (showCounts && !open && hasChildren && !hasAlert) {
    return (
      <span
        data-testid={testId("count")}
        className={cn("shrink-0 px-1 text-caption tabular-nums text-tertiary", idleClassName)}
      >
        {summary.total}
      </span>
    );
  }
  return null;
}

/**
 * A project's session list, opening and folding with the library's own sidebar submenu motion:
 * the same variants and the same `popLayout` presence as `AnimatedSidebarMenuSub`, so the list
 * leaves the layout as it starts to fold and the projects under it take its place at once instead
 * of waiting for the fold to finish. Rows unmount once the fold is over, so folded projects cost
 * nothing to draw.
 */
function SidebarSubmenu({ open, className, children }: {
  open: boolean;
  className?: string;
  children: ReactNode;
}) {
  const reduce = useReducedMotion() ?? false;
  return (
    <AnimatePresence initial={false} mode="popLayout">
      {open ? (
        <motion.div
          key="sidebar-submenu"
          variants={reduce ? undefined : SUBMENU_VARIANTS}
          initial={reduce ? false : "closed"}
          animate={reduce ? { opacity: 1 } : "open"}
          exit={reduce ? { opacity: 0 } : "closed"}
          transition={reduce ? { duration: 0.12 } : undefined}
          className={cn("relative min-w-0 overflow-hidden", className)}
        >
          <SidebarSubmenuBody>{children}</SidebarSubmenuBody>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

/**
 * The rows themselves. While the list folds they stay in the page for a moment, and a row that is
 * leaving must not be focused or clicked, as a folded list's rows were not before.
 */
function SidebarSubmenuBody({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  return (
    <div
      inert={!present || undefined}
      aria-hidden={!present || undefined}
      className="flex min-w-0 flex-col gap-0.5 py-0.5"
    >
      {children}
    </div>
  );
}

/**
 * A category's heading: its name, and the triangle that folds everything under it.
 */
function CategoryHeading({ label, open, onToggle, testId, action }: {
  label: string;
  open: boolean;
  onToggle: () => void;
  testId: string;
  action?: React.ReactNode;
}) {
  return (
    <div className={cn("flex shrink-0 items-center gap-1", open && "mb-1")}>
      <Button
        variant="ghost"
        size="sm"
        data-testid={testId}
        aria-expanded={open}
        onClick={onToggle}
        className="h-7 min-w-0 flex-1 justify-start gap-1 rounded-md px-2 text-[11px] font-medium uppercase tracking-[0.14em] text-tertiary hover:bg-transparent hover:text-foreground"
      >
        <span className="min-w-0 truncate">{label}</span>
        <ChevronRight className={cn("size-3 shrink-0 transition-transform duration-150", open && "rotate-90")} aria-hidden="true" />
      </Button>
      {action}
    </div>
  );
}

interface VisibleTreeNode {
  id: string;
  kind: "project" | "session";
  parentId: string | null;
  hasChildren: boolean;
}

export function Sidebar({
  overview,
  sessionId,
  schedulesOpen,
  automationsOpen,
  pluginsOpen,
  assistantOpen,
  onAssistant,
  search,
  onSearch,
  hits,
  width,
  onWidth,
  onNew,
  onSchedules,
  onAutomations,
  onPlugins,
  onOpen,
  onCreateIn,
  onFlag,
  onDelete,
  onExport,
  onRemoveProject,
  onRename,
  onSettings,
  savedFold,
  onFoldChange,
  onConnectors,
  onCodeReview,
  codeReviewOpen,
  savedLayout,
  onLayoutChange,
}: SidebarProps) {
  const { t } = useI18n();
  const canTouch = useTouchCapable();
  const needle = search.trim().toLowerCase();
  const searching = needle.length > 0;

  const { projects, tasks, dispatched, tasksSummary, parentOf, taskIds } = useMemo(() => {
    const parentOf = new Map<string, string>();
    const taskIds = new Set<string>();
    const projects: { id: string; group: ProjectGroup; sessions: SessionRow[]; summary: WorkspaceSummary }[] = [];
    const tasks: SessionRow[] = [];
    const dispatched: SessionRow[] = [];
    let allTasks: SessionRow[] = [];
    // Workers stay right under their Lead in the list; a Worker whose Lead is not in the same
    // list (archived or filtered out) stays where it is instead of disappearing.
    const withWorkers = (list: SessionRow[]): SessionRow[] => {
      const present = new Set(list.map((row) => row.id));
      const byLead = new Map<string, SessionRow[]>();
      const top: SessionRow[] = [];
      for (const row of list) {
        const lead = row.team?.role === "worker" ? row.team.lead_session_id : undefined;
        if (lead && lead !== row.id && present.has(lead)) {
          byLead.set(lead, [...(byLead.get(lead) ?? []), row]);
        } else {
          top.push(row);
        }
      }
      const ordered: SessionRow[] = [];
      for (const row of top) ordered.push(row, ...(byLead.get(row.id) ?? []));
      return ordered;
    };

    if (overview) {
      const listed = (list: SessionRow[]) => list.filter((row) => row.kind !== "assistant");
      for (const group of overview.projects) {
        const id = projectKey(group);
        const allSessions = listed(group.sessions);
        for (const row of allSessions) {
          parentOf.set(row.id, id);
        }
        const filtered = allSessions.filter((row) =>
          !needle || row.title.toLowerCase().includes(needle) || group.name.toLowerCase().includes(needle));
        if (filtered.length === 0 && needle) continue;
        projects.push({
          id,
          group,
          sessions: withWorkers(filtered),
          summary: summarizeWorkspace(allSessions),
        });
      }
      const heading = t("tasksGroup").toLowerCase();
      allTasks = listed(overview.no_project.sessions);
      for (const row of allTasks) {
        taskIds.add(row.id);
        if (needle && !row.title.toLowerCase().includes(needle) && !heading.includes(needle)) continue;
        tasks.push(row);
      }
      const orderedTasks = withWorkers(tasks);
      tasks.splice(0, tasks.length, ...orderedTasks);
      const delegatedHeading = t("dispatchedGroup").toLowerCase();
      for (const row of listed(overview.dispatched ?? [])) {
        if (needle && !row.title.toLowerCase().includes(needle) && !delegatedHeading.includes(needle)) continue;
        dispatched.push(row);
      }
    }
    return { projects, tasks, dispatched, tasksSummary: summarizeWorkspace(allTasks), parentOf, taskIds };
  }, [overview, needle, t]);

  // Persistent fold state lives in NEXON_HOME settings.json because the desktop window's
  // origin changes with the service port on every start. The first localStorage value is only
  // a one-time migration seed until the service's settings answer arrives.
  const [fold, setFold] = useState<SidebarFoldState>(() => fromSavedFold(savedFold) ?? loadLegacyFoldState());
  const userTouchedFold = useRef(false);
  const onFoldChangeRef = useRef(onFoldChange);
  onFoldChangeRef.current = onFoldChange;

  useEffect(() => {
    const fromServer = fromSavedFold(savedFold);
    if (!fromServer || userTouchedFold.current) return;
    setFold(fromServer);
  }, [savedFold]);

  const updateFold = useCallback((mutate: (current: SidebarFoldState) => SidebarFoldState) => {
    userTouchedFold.current = true;
    setFold((current) => {
      const next = mutate(current);
      onFoldChangeRef.current?.(toSavedFold(next));
      return next;
    });
  }, []);

  // Reveal a conversation's section only when the person explicitly opens that row (never on
  // startup session restore or passive `sessionId` changes), matching project-sidebar reveal rules.
  const revealSessionRow = useCallback((id: string) => {
    const parent = parentOf.get(id);
    if (parent) {
      updateFold((current) => {
        if (!current.collapsedProjects[parent] && current.categories.projects) return current;
        const nextCollapsed = { ...current.collapsedProjects };
        delete nextCollapsed[parent];
        return {
          ...current,
          collapsedProjects: nextCollapsed,
          categories: { ...current.categories, projects: true },
        };
      });
      return;
    }
    if (taskIds.has(id)) {
      updateFold((current) => (current.categories.tasks
        ? current
        : { ...current, categories: { ...current.categories, tasks: true } }));
      return;
    }
    if (dispatched.some((row) => row.id === id)) {
      updateFold((current) => (current.categories.dispatched
        ? current
        : { ...current, categories: { ...current.categories, dispatched: true } }));
    }
  }, [parentOf, taskIds, dispatched, updateFold]);

  const openSessionFromTree = useCallback((id: string) => {
    revealSessionRow(id);
    onOpen(id);
  }, [revealSessionRow, onOpen]);

  const projectsOpen = fold.categories.projects || searching;
  const tasksOpen = fold.categories.tasks || searching;
  const dispatchedOpen = fold.categories.dispatched || searching;
  const isProjectOpen = useCallback(
    (id: string, count: number) => count > 0 && (searching || fold.collapsedProjects[id] !== true),
    [fold.collapsedProjects, searching],
  );

  const toggleProject = useCallback((id: string) => {
    if (searching) return;
    updateFold((current) => {
      const nextCollapsed = { ...current.collapsedProjects };
      if (nextCollapsed[id]) delete nextCollapsed[id];
      else nextCollapsed[id] = true;
      return { ...current, collapsedProjects: nextCollapsed };
    });
  }, [searching, updateFold]);

  const [focusedId, setFocusedId] = useState<string | null>(sessionId);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // Track the active rename synchronously so menu close callbacks do not steal focus back to the row.
  const renamingIdRef = useRef<string | null>(null);
  const startRenaming = useCallback((id: string) => {
    renamingIdRef.current = id;
    setRenamingId(id);
  }, []);
  const cancelRenaming = useCallback(() => {
    renamingIdRef.current = null;
    setRenamingId(null);
  }, []);
  const [renameOverrides, setRenameOverrides] = useState<Record<string, string>>({});
  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  const visibleNodes = useMemo<VisibleTreeNode[]>(() => {
    const out: VisibleTreeNode[] = [];
    if (projectsOpen) {
      for (const project of projects) {
        const open = isProjectOpen(project.id, project.sessions.length);
        out.push({
          id: project.id,
          kind: "project",
          parentId: null,
          hasChildren: project.sessions.length > 0,
        });
        if (open) {
          for (const row of project.sessions) {
            out.push({ id: row.id, kind: "session", parentId: project.id, hasChildren: false });
          }
        }
      }
    }
    if (dispatchedOpen) {
      for (const row of dispatched) {
        out.push({ id: row.id, kind: "session", parentId: null, hasChildren: false });
      }
    }
    if (tasksOpen) {
      for (const row of tasks) {
        out.push({ id: row.id, kind: "session", parentId: null, hasChildren: false });
      }
    }
    return out;
  }, [projectsOpen, projects, isProjectOpen, dispatchedOpen, dispatched, tasksOpen, tasks]);

  const effectiveFocusedId =
    focusedId !== null && visibleNodes.some((node) => node.id === focusedId)
      ? focusedId
      : (visibleNodes[0]?.id ?? null);

  const focusRow = useCallback((id: string) => {
    setFocusedId(id);
    requestAnimationFrame(() => rowRefs.current.get(id)?.focus());
  }, []);

  useEffect(() => {
    if (!menuOpenId) return;
    const frame = requestAnimationFrame(() => {
      const menus = Array.from(document.querySelectorAll<HTMLElement>("[data-sidebar-resource-menu]"));
      menus
        .find((menu) => menu.dataset.sidebarResourceMenu === menuOpenId)
        ?.querySelector<HTMLElement>("button, a[href]")
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [menuOpenId]);

  // Deleting from a menu requires a second click within 3 seconds.
  const [armedDelete, setArmedDelete] = useState<string | null>(null);
  const armTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (armTimer.current !== null) window.clearTimeout(armTimer.current);
  }, []);
  const armDelete = useCallback((id: string) => {
    if (armTimer.current !== null) window.clearTimeout(armTimer.current);
    setArmedDelete(id);
    armTimer.current = window.setTimeout(() => {
      setArmedDelete((current) => (current === id ? null : current));
      armTimer.current = null;
    }, 3000);
  }, []);

  // Copying a row's id keeps the menu open and flips the label briefly on success.
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);
  const copyId = useCallback((id: string) => {
    void (bridge()?.clipboardWriteText?.(id) ?? Promise.reject(new Error("no clipboard")))
      .then(() => {
        setCopiedId(id);
        if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => {
          copyTimer.current = null;
          setCopiedId((current) => (current === id ? null : current));
        }, 1600);
      })
      .catch(() => undefined);
  }, []);

  const commitRename = useCallback((id: string, currentTitle: string, nextTitle: string) => {
    const trimmed = nextTitle.trim();
    renamingIdRef.current = null;
    setRenamingId(null);
    if (!trimmed || trimmed === currentTitle) return;
    setRenameOverrides((current) => ({ ...current, [id]: trimmed }));
    void onRename(id, trimmed).then(
      () => {
        setRenameOverrides((current) => {
          if (!(id in current)) return current;
          const next = { ...current };
          delete next[id];
          return next;
        });
      },
      () => {
        setRenameOverrides((current) => {
          if (!(id in current)) return current;
          const next = { ...current };
          delete next[id];
          return next;
        });
      },
    );
  }, [onRename]);

  const handleTreeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>, node: VisibleTreeNode) => {
    const index = visibleNodes.findIndex((item) => item.id === node.id);
    const previous = index > 0 ? visibleNodes[index - 1] : undefined;
    const next = index >= 0 && index < visibleNodes.length - 1 ? visibleNodes[index + 1] : undefined;

    if (event.key === "ArrowDown" && next) {
      event.preventDefault();
      focusRow(next.id);
      return;
    }
    if (event.key === "ArrowUp" && previous) {
      event.preventDefault();
      focusRow(previous.id);
      return;
    }
    if (event.key === "Home" && visibleNodes[0]) {
      event.preventDefault();
      focusRow(visibleNodes[0].id);
      return;
    }
    if (event.key === "End" && visibleNodes.at(-1)) {
      event.preventDefault();
      focusRow(visibleNodes.at(-1)!.id);
      return;
    }
    if (event.key === "ArrowRight" && node.kind === "project" && node.hasChildren) {
      event.preventDefault();
      const open = isProjectOpen(node.id, 1);
      if (!open) toggleProject(node.id);
      else if (next?.parentId === node.id) focusRow(next.id);
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (node.kind === "project" && node.hasChildren && isProjectOpen(node.id, 1)) {
        toggleProject(node.id);
      } else if (node.parentId) {
        focusRow(node.parentId);
      }
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (node.kind === "project") {
        if (node.hasChildren) toggleProject(node.id);
      } else {
        openSessionFromTree(node.id);
      }
      return;
    }
    if (event.key === "F2" && node.kind === "session") {
      event.preventDefault();
      startRenaming(node.id);
      return;
    }
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      setMenuOpenId(node.id);
    }
  }, [focusRow, isProjectOpen, openSessionFromTree, startRenaming, toggleProject, visibleNodes]);

  const widthAtDragStart = useRef(width);
  const limit = (next: number) => Math.round(Math.min(Math.max(MIN_SIDEBAR_WIDTH, next), Math.max(MIN_SIDEBAR_WIDTH, window.innerWidth - 420)));

  const treeRef = useRef<HTMLDivElement>(null);
  const tasksGroupRef = useRef<HTMLDivElement>(null);
  const [tasksHeight, setTasksHeight] = useLayoutSize("tasksHeight", 0);
  const tasksHeightAtDragStart = useRef(0);
  const clampTasksHeight = (next: number) => {
    const total = treeRef.current?.clientHeight || window.innerHeight;
    const max = Math.max(MIN_TASKS_HEIGHT, total - MIN_PROJECTS_HEIGHT);
    return Math.round(Math.min(max, Math.max(MIN_TASKS_HEIGHT, next)));
  };
  const canResizeTasks = !searching && tasksOpen && projectsOpen && projects.length > 0;

  const renderSessionRow = (row: SessionRow, level: 1 | 2, parentId: string | null) => (
    <SessionTreeRow
      key={row.id}
      row={row}
      level={level}
      displayTitle={renameOverrides[row.id] ?? (row.title || t("newConversation"))}
      active={!schedulesOpen && !automationsOpen && !pluginsOpen && !assistantOpen && sessionId === row.id}
      focused={effectiveFocusedId === row.id}
      renaming={renamingId === row.id}
      menuOpen={menuOpenId === row.id}
      armedDelete={armedDelete === row.id}
      copied={copiedId === row.id}
      canTouch={canTouch}
      setRef={(node) => {
        if (node) rowRefs.current.set(row.id, node);
        else rowRefs.current.delete(row.id);
      }}
      onFocus={() => setFocusedId(row.id)}
      onSelect={() => openSessionFromTree(row.id)}
      onKeyDown={(event) => handleTreeKeyDown(event, {
        id: row.id, kind: "session", parentId, hasChildren: false,
      })}
      onTogglePin={() => onFlag(row.id, "pinned", !row.pinned)}
      onRenameStart={() => startRenaming(row.id)}
      onRenameCancel={cancelRenaming}
      onRenameCommit={(nextTitle) => commitRename(row.id, row.title || t("newConversation"), nextTitle)}
      onMenuOpenChange={(nextOpen) => {
        setMenuOpenId(nextOpen ? row.id : null);
        if (!nextOpen && renamingIdRef.current !== row.id) focusRow(row.id);
      }}
      onExport={() => onExport(row.id)}
      onCopyId={() => copyId(row.id)}
      onArchive={() => onFlag(row.id, "archived", true)}
      onDeleteArm={() => armDelete(row.id)}
      onDeleteConfirm={() => {
        if (armTimer.current !== null) window.clearTimeout(armTimer.current);
        armTimer.current = null;
        setArmedDelete(null);
        onDelete(row.id);
      }}
    />
  );

  // Top navigation: destinations come from a stable registry, while the layout decides order
  // and which ones sit in the More menu. The draft is what customization edits; while it is
  // open, settings answers never overwrite the arrangement in progress.
  const navItems = useMemo((): Partial<Record<SidebarNavId, NavItem>> => ({
    assistant: { icon: <Origami className="size-icon-s" />, label: t("assistantTitle"), active: assistantOpen, onSelect: onAssistant },
    new: { icon: <SquarePen className="size-icon-s" />, label: t("newTask"), onSelect: () => onNew() },
    schedules: { icon: <CalendarClock className="size-icon-s" />, label: t("scheduledTasks"), active: schedulesOpen, onSelect: onSchedules },
    automations: { icon: <Zap className="size-icon-s" />, label: t("automations"), active: automationsOpen, onSelect: onAutomations },
    plugins: { icon: <LayoutGrid className="size-icon-s" />, label: t("plugins"), active: pluginsOpen, onSelect: onPlugins },
    connectors: { icon: <Plug className="size-icon-s" />, label: t("connectorsNav"), onSelect: onConnectors },
    ...(onCodeReview ? {
      codeReview: { icon: <GitPullRequest className="size-icon-s" />, label: t("codeReview"), active: codeReviewOpen === true, onSelect: onCodeReview },
    } : {}),
  }), [t, assistantOpen, onAssistant, onNew, schedulesOpen, onSchedules, automationsOpen, onAutomations, pluginsOpen, onPlugins, onConnectors, onCodeReview, codeReviewOpen]);

  const [layout, setLayout] = useState<SidebarLayout>(() => fromSavedLayout(savedLayout));
  const [draft, setDraft] = useState<SidebarLayout | null>(null);
  const [rowHover, setRowHover] = useState<string | null>(null);
  const rowHoverValue = useMemo(() => ({ key: rowHover, setKey: setRowHover }), [rowHover]);
  const [layoutSaving, setLayoutSaving] = useState(false);
  const [layoutError, setLayoutError] = useState<string | null>(null);
  const savedLayoutRef = useRef(savedLayout);
  savedLayoutRef.current = savedLayout;
  const savedLayoutKey = JSON.stringify(savedLayout ?? null);
  const dragNavRef = useRef<SidebarNavId | null>(null);

  useEffect(() => {
    if (draft) return;
    setLayout(fromSavedLayout(savedLayoutRef.current));
  }, [savedLayoutKey, draft]);

  const updateDraft = useCallback((mutate: (current: SidebarLayout) => SidebarLayout) => {
    setDraft((current) => (current ? mutate(current) : current));
  }, []);

  const beginCustomize = useCallback(() => {
    setLayoutError(null);
    setDraft(layout);
  }, [layout]);

  const cancelCustomize = useCallback(() => {
    setDraft(null);
    setLayoutError(null);
  }, []);

  const finishCustomize = useCallback(async () => {
    if (!draft || layoutSaving) return;
    setLayoutSaving(true);
    setLayoutError(null);
    try {
      await onLayoutChange?.(toSavedLayout(draft));
      setLayout(draft);
      setDraft(null);
    } catch {
      setLayoutError(t("sidebarLayoutSaveFailed"));
    } finally {
      setLayoutSaving(false);
    }
  }, [draft, layoutSaving, onLayoutChange, t]);

  // Move one destination by one step (arrows) or to an end (Home/End) from its drag handle.
  const moveNavByKey = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>, id: SidebarNavId) => {
    const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    if (delta === 0 && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    updateDraft((current) => {
      const from = current.order.indexOf(id);
      if (from < 0) return current;
      const to = event.key === "Home" ? 0 : event.key === "End" ? current.order.length - 1 : from + delta;
      const order = moveNav(current.order, id, to);
      return order === current.order ? current : { ...current, order };
    });
  }, [updateDraft]);

  const activeLayout = draft ?? layout;
  const availableNav = activeLayout.order.filter((id) => Boolean(navItems[id]));
  const shownNav = availableNav.filter((id) => !isNavHidden(activeLayout, id));
  const moreNavIds = availableNav.filter((id) => isNavHidden(activeLayout, id));

  return (
    <SidebarRowHoverContext.Provider value={rowHoverValue}>
    <AnimatedSidebar
      data-testid="sidebar"
      collapsible="offcanvas"
      className="bg-sidebar shadow-none"
      panelClassName="relative h-full border-sidebar-border bg-sidebar"
      onMouseLeave={() => setRowHover(null)}
    >
      <ResizeHandle
        side="right"
        onDragStart={() => { widthAtDragStart.current = width; }}
        onDrag={(delta) => onWidth(limit(widthAtDragStart.current + delta))}
      />
      <AnimatedSidebarHeader className="gap-2 px-3 pb-2 pt-3">
        {draft ? (
          <div
            className="flex flex-col gap-1"
            data-testid="sidebar-customize"
            onKeyDown={(event) => {
              if (event.key === "Escape" && !layoutSaving) {
                event.stopPropagation();
                cancelCustomize();
              }
            }}
          >
            <div className="flex items-center gap-1 px-1">
              <span className="min-w-0 flex-1 truncate text-caption font-medium text-tertiary">{t("customizeSidebar")}</span>
              <Button
                variant="ghost"
                size="sm"
                data-testid="sidebar-customize-reset"
                disabled={layoutSaving}
                onClick={() => setDraft(defaultSidebarLayout())}
                className="h-6 shrink-0 px-1.5 text-caption"
              >
                {t("sidebarCustomizeReset")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                data-testid="sidebar-customize-cancel"
                disabled={layoutSaving}
                onClick={cancelCustomize}
                className="h-6 shrink-0 px-1.5 text-caption"
              >
                {t("sidebarCustomizeCancel")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                data-testid="sidebar-customize-done"
                disabled={layoutSaving}
                onClick={() => void finishCustomize()}
                className="h-6 shrink-0 px-2 text-caption"
              >
                {t("sidebarCustomizeDone")}
              </Button>
            </div>
            {layoutError ? (
              <p role="alert" data-testid="sidebar-customize-error" className="px-1 text-caption text-pen-pink">{layoutError}</p>
            ) : null}
            <div className="flex flex-col gap-0.5">
              {availableNav.map((id) => {
                const item = navItems[id]!;
                const hidden = activeLayout.hidden.includes(id);
                const label = item.label;
                return (
                  <div
                    key={id}
                    data-testid={`customize-nav-${id}`}
                    data-hidden={hidden ? "true" : undefined}
                    draggable={!layoutSaving}
                    onDragStart={(event) => {
                      dragNavRef.current = id;
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("text/plain", id);
                    }}
                    onDragOver={(event) => {
                      if (!dragNavRef.current || dragNavRef.current === id) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      const from = dragNavRef.current;
                      dragNavRef.current = null;
                      if (!from || from === id) return;
                      updateDraft((current) => {
                        const to = current.order.indexOf(id);
                        if (to < 0) return current;
                        const order = moveNav(current.order, from, to);
                        return order === current.order ? current : { ...current, order };
                      });
                    }}
                    onDragEnd={() => { dragNavRef.current = null; }}
                    className={cn(
                      "flex h-8 items-center gap-1 rounded-md px-1 text-caption",
                      hidden ? "text-tertiary" : "text-foreground",
                    )}
                  >
                    <TooltipButton
                      label={t("sidebarReorderNav", { label })}
                      variant="ghost"
                      size="icon"
                      side="top"
                      data-testid={`customize-nav-handle-${id}`}
                      disabled={layoutSaving}
                      onKeyDown={(event) => moveNavByKey(event, id)}
                      className="size-6 shrink-0 cursor-grab text-tertiary active:cursor-grabbing"
                    >
                      <GripVertical className="size-3" aria-hidden="true" />
                    </TooltipButton>
                    <span aria-hidden="true" className="grid size-5 shrink-0 place-items-center">{item.icon}</span>
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    <TooltipButton
                      label={hidden ? t("sidebarShowNav", { label }) : t("sidebarHideNav", { label })}
                      variant="ghost"
                      size="icon"
                      side="top"
                      data-testid={`customize-nav-toggle-${id}`}
                      aria-pressed={hidden}
                      disabled={layoutSaving}
                      onClick={() => updateDraft((current) => setNavHidden(current, id, !hidden))}
                      className="size-6 shrink-0 text-tertiary"
                    >
                      {hidden
                        ? <EyeOff className="size-3" aria-hidden="true" />
                        : <Eye className="size-3" aria-hidden="true" />}
                    </TooltipButton>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="flex w-full min-w-0 flex-col gap-0.5" data-slot="sidebar-menu">
            {shownNav.map((id) => {
              const item = navItems[id]!;
              return (
                <div
                  key={id}
                  data-testid={`nav-${id}`}
                  className="relative isolate"
                  onMouseEnter={() => setRowHover(`nav:${id}`)}
                >
                  {rowHover === `nav:${id}` && !item.active ? (
                    <motion.span
                      layoutId="sidebar-hover-pill"
                      transition={{ type: "spring", stiffness: 420, damping: 34 }}
                      className="pointer-events-none absolute inset-0 rounded-full bg-foreground/[0.07]"
                      aria-hidden="true"
                    />
                  ) : null}
                  <AnimatedSidebarMenuButton icon={item.icon} isActive={item.active} onSelect={item.onSelect} className="relative hover:bg-transparent">
                    {item.label}
                  </AnimatedSidebarMenuButton>
                </div>
              );
            })}
            <div
              className="relative isolate"
              onMouseEnter={() => setRowHover("nav:more")}
            >
              {rowHover === "nav:more" ? (
                <motion.span
                  layoutId="sidebar-hover-pill"
                  transition={{ type: "spring", stiffness: 420, damping: 34 }}
                  className="pointer-events-none absolute inset-0 rounded-full bg-foreground/[0.07]"
                  aria-hidden="true"
                />
              ) : null}
              <AnimatedSidebarMenuItem data-testid="nav-more" className="relative">
              <DropdownMenu>
                <DropdownMenuTrigger>
                  <Button
                    variant="ghost"
                    data-testid="sidebar-more"
                    className="relative h-9 w-full min-w-0 justify-start gap-2.5 overflow-hidden rounded-full px-3 text-left text-sm font-medium text-muted-foreground hover:bg-transparent hover:text-foreground"
                  >
                    <span aria-hidden="true" className="grid size-5 shrink-0 place-items-center">
                      <MoreHorizontal className="size-icon-s" />
                    </span>
                    <span className="min-w-0 flex-1 truncate">{t("navMore")}</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" sideOffset={6} className="min-w-48">
                  {moreNavIds.map((id) => {
                    const item = navItems[id]!;
                    return (
                      <DropdownMenuItem
                        key={id}
                        data-testid={`more-nav-${id}`}
                        textValue={item.label}
                        onSelect={item.onSelect}
                      >
                        <span className="flex items-center gap-2">{item.icon}{item.label}</span>
                      </DropdownMenuItem>
                    );
                  })}
                  {moreNavIds.length > 0 ? <DropdownMenuSeparator /> : null}
                  <DropdownMenuItem data-testid="sidebar-customize-open" onSelect={beginCustomize}>
                    <span className="flex items-center gap-2">
                      <SlidersHorizontal className="size-icon-s" aria-hidden="true" />
                      {t("customizeSidebar")}
                    </span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              </AnimatedSidebarMenuItem>
            </div>
          </div>
        )}
        <Input
          id="session-search"
          value={search}
          onChange={onSearch}
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchSessions")}
          leftIcon={<Search className="size-icon-xs" />}
          rightIcon={search ? (
            <TooltipButton
              label={t("close")}
              variant="ghost"
              size="icon"
              side="top"
              data-testid="session-search-clear"
              onClick={() => onSearch("")}
              className="size-5 text-tertiary hover:text-foreground"
            >
              <X className="size-3" aria-hidden="true" />
            </TooltipButton>
          ) : undefined}
          onKeyDown={(event) => {
            if (event.key === "Escape" && search) {
              event.stopPropagation();
              onSearch("");
            }
          }}
          classNames={{ field: "h-7", input: cn("text-caption", search && "pr-7"), rightIcon: "pr-1" }}
        />
      </AnimatedSidebarHeader>

      <AnimatedSidebarContent className={cn(searching ? "scrollbar-visible" : "gap-0 overflow-hidden px-0 py-0")}>
        <div
          ref={treeRef}
          role="tree"
          aria-label={t("projects")}
          aria-multiselectable="false"
          className={cn(
            "flex min-w-0 flex-col [overflow-anchor:none] group-data-[state=collapsed]/sidebar:hidden",
            searching ? "gap-2" : "min-h-0 flex-1",
          )}
        >
          <AnimatedSidebarGroup
            className={cn(
              !searching && "px-3 py-2",
              !searching && (projectsOpen && projects.length > 0 ? "scrollbar-visible min-h-0 flex-1 overflow-y-auto overflow-x-hidden" : "shrink-0"),
            )}
          >
            <CategoryHeading
              label={t("projects")}
              open={projectsOpen}
              onToggle={() => {
                if (!searching) {
                  updateFold((current) => ({
                    ...current,
                    categories: { ...current.categories, projects: !current.categories.projects },
                  }));
                }
              }}
              testId="sidebar-category-projects"
            />
            <AnimatedSidebarGroupContent>
              <AgentDisclosure open={projectsOpen}>
                {projects.length === 0 ? (
                  tasks.length === 0 && hits.length === 0 ? (
                    <p className="px-3 py-2 text-body text-tertiary">{searching ? t("searchNoResults") : t("noSessions")}</p>
                  ) : null
                ) : (
                  <div className="flex min-w-0 flex-col gap-0.5">
                    {projects.map(({ id, group, sessions, summary }) => {
                      const hasChildren = sessions.length > 0;
                      const open = isProjectOpen(id, sessions.length);
                      const cwd = group.path;
                      const menuOpen = menuOpenId === id;
                      return (
                        <div key={id} className="relative flex min-w-0 flex-col">
                          <WorkspaceHeaderRow
                            id={id}
                            name={group.name}
                            path={group.path}
                            missing={group.missing}
                            hasChildren={hasChildren}
                            canToggle={hasChildren && !searching}
                            open={open}
                            summary={summary}
                            focused={effectiveFocusedId === id}
                            menuOpen={menuOpen}
                            canTouch={canTouch}
                            setRef={(node) => {
                              if (node) rowRefs.current.set(id, node);
                              else rowRefs.current.delete(id);
                            }}
                            onFocus={() => setFocusedId(id)}
                            onToggle={() => { if (hasChildren && !searching) toggleProject(id); }}
                            onKeyDown={(event) => handleTreeKeyDown(event, {
                              id, kind: "project", parentId: null, hasChildren,
                            })}
                            onCreateIn={() => onCreateIn(cwd)}
                            onMenuOpenChange={(nextOpen) => {
                              setMenuOpenId(nextOpen ? id : null);
                              if (!nextOpen) focusRow(id);
                            }}
                            menuContent={(closeMenu) => (
                              <>
                                <ResourceMenuAction
                                  icon={SquarePen}
                                  onSelect={() => { closeMenu(); onCreateIn(cwd); }}
                                >
                                  {t("newInProject")}
                                </ResourceMenuAction>
                                {cwd !== null ? (
                                  <ResourceMenuAction
                                    icon={FolderMinus}
                                    onSelect={() => {
                                      closeMenu();
                                      onRemoveProject(cwd);
                                    }}
                                  >
                                    {t("removeProject")}
                                  </ResourceMenuAction>
                                ) : null}
                              </>
                            )}
                          />
                          {hasChildren ? (
                            <SidebarSubmenu open={open} className="ml-3 border-l border-border/70 pl-1.5">
                              {sessions.map((row) => (
                                <motion.div key={row.id} variants={SUBMENU_ITEM_VARIANTS} className="min-w-0">
                                  {renderSessionRow(row, 2, id)}
                                </motion.div>
                              ))}
                            </SidebarSubmenu>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </AgentDisclosure>
            </AnimatedSidebarGroupContent>
          </AnimatedSidebarGroup>

          {dispatched.length > 0 ? (
            <AnimatedSidebarGroup
              data-testid="sidebar-dispatched"
              className={cn(
                !searching && "relative shrink-0 border-t border-sidebar-border/80 bg-sidebar px-3 py-1.5",
                !searching && dispatchedOpen && "flex min-h-0 flex-col",
              )}
            >
              <CategoryHeading
                label={t("dispatchedGroup")}
                open={dispatchedOpen}
                onToggle={() => {
                  if (!searching) {
                    updateFold((current) => ({
                      ...current,
                      categories: { ...current.categories, dispatched: !current.categories.dispatched },
                    }));
                  }
                }}
                testId="sidebar-category-dispatched"
              />
              <AnimatedSidebarGroupContent className={cn(!searching && dispatchedOpen && "scrollbar-visible min-h-0 overflow-y-auto overflow-x-hidden")}>
                <AgentDisclosure open={dispatchedOpen}>
                  <div className="flex min-w-0 flex-col gap-0.5">
                    {dispatched.map((row) => renderSessionRow(row, 1, null))}
                  </div>
                </AgentDisclosure>
              </AnimatedSidebarGroupContent>
            </AnimatedSidebarGroup>
          ) : null}

          {(!searching || tasks.length > 0) && (
            <AnimatedSidebarGroup
              ref={tasksGroupRef}
              data-testid="sidebar-tasks"
              style={
                canResizeTasks
                  ? tasksHeight > 0
                    ? { height: `min(${tasksHeight}px, calc(100% - ${MIN_PROJECTS_HEIGHT}px))` }
                    : { maxHeight: "38%" }
                  : undefined
              }
              className={cn(
                !searching && "relative shrink-0 border-t border-sidebar-border/80 bg-sidebar px-3 py-1.5",
                !searching && tasksOpen && "flex min-h-0 flex-col",
                !searching && tasksOpen && !(projectsOpen && projects.length > 0) && "flex-1",
              )}
            >
              {canResizeTasks ? (
                <ResizeHandle
                  side="top"
                  onDragStart={() => {
                    tasksHeightAtDragStart.current = tasksGroupRef.current?.getBoundingClientRect().height ?? (tasksHeight || MIN_TASKS_HEIGHT);
                  }}
                  onDrag={(delta) => {
                    if (Math.abs(delta) < 1) return;
                    setTasksHeight(clampTasksHeight(tasksHeightAtDragStart.current - delta));
                  }}
                  onDoubleClick={() => setTasksHeight(0)}
                />
              ) : null}
              <CategoryHeading
                label={t("tasksGroup")}
                open={tasksOpen}
                onToggle={() => {
                  if (!searching) {
                    updateFold((current) => ({
                      ...current,
                      categories: { ...current.categories, tasks: !current.categories.tasks },
                    }));
                  }
                }}
                testId="sidebar-category-tasks"
                action={(
                  <div className="flex shrink-0 items-center gap-1">
                    {!searching ? (
                      <WorkspaceStatusBadge
                        summary={tasksSummary}
                        open={tasksOpen}
                        hasChildren={tasksSummary.total > 0}
                        testId={(kind) => (kind === "count" ? "tasks-count" : `tasks-status-${kind}`)}
                      />
                    ) : null}
                    <TooltipButton
                      label={t("workWithoutProject")}
                      variant="ghost"
                      size="icon"
                      side="top"
                      data-testid="sidebar-tasks-new"
                      aria-label={t("workWithoutProject")}
                      onClick={() => onNew(null)}
                      className="size-6 shrink-0 rounded-md text-tertiary hover:text-foreground"
                    >
                      <Plus className="size-3.5" aria-hidden="true" />
                    </TooltipButton>
                  </div>
                )}
              />
              <AnimatedSidebarGroupContent className={cn(!searching && tasksOpen && "scrollbar-visible min-h-0 flex-1 overflow-y-auto overflow-x-hidden")}>
                <AgentDisclosure open={tasksOpen}>
                  {tasks.length === 0 ? (
                    <p className="px-2 py-1 text-caption text-tertiary">{t("tasksEmpty")}</p>
                  ) : (
                    <div className="flex min-w-0 flex-col gap-0.5">
                      {tasks.map((row) => renderSessionRow(row, 1, null))}
                    </div>
                  )}
                </AgentDisclosure>
              </AnimatedSidebarGroupContent>
            </AnimatedSidebarGroup>
          )}
        </div>

        {hits.length > 0 && (
          <AnimatedSidebarGroup>
            <AnimatedSidebarGroupLabel className="text-tertiary">{t("searchSessions")}</AnimatedSidebarGroupLabel>
            <AnimatedSidebarGroupContent>
              <CitationList citations={hits.map((hit, index) => ({
                id: `${hit.sessionId}-${index}`,
                title: (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => openSessionFromTree(hit.sessionId)}
                    className="h-auto w-full justify-start px-0 text-left text-caption"
                  >
                    <span className="truncate">{hit.title || t("newConversation")}</span>
                  </Button>
                ),
                domain: hit.snippet,
                icon: <MessageSquare className="size-3.5" />,
              }))} />
            </AnimatedSidebarGroupContent>
          </AnimatedSidebarGroup>
        )}
      </AnimatedSidebarContent>

      <AnimatedSidebarFooter className="px-3 py-2">
        <div className="flex w-full min-w-0 flex-col gap-0.5">
          <div
            data-testid="sidebar-settings"
            className="relative isolate"
            onMouseEnter={() => setRowHover("nav:settings")}
          >
            {rowHover === "nav:settings" ? (
              <motion.span
                layoutId="sidebar-hover-pill"
                transition={{ type: "spring", stiffness: 420, damping: 34 }}
                className="pointer-events-none absolute inset-0 rounded-full bg-foreground/[0.07]"
                aria-hidden="true"
              />
            ) : null}
            <AnimatedSidebarMenuButton icon={<Settings className="size-icon-s" />} onSelect={onSettings} className="relative hover:bg-transparent">
              {t("settingsTitle")}
            </AnimatedSidebarMenuButton>
          </div>
        </div>
      </AnimatedSidebarFooter>
    </AnimatedSidebar>
    </SidebarRowHoverContext.Provider>
  );
}

function WorkspaceHeaderRow({
  id,
  name,
  path,
  missing,
  hasChildren,
  canToggle,
  open,
  summary,
  focused,
  menuOpen,
  canTouch,
  setRef,
  onFocus,
  onToggle,
  onKeyDown,
  onCreateIn,
  onMenuOpenChange,
  menuContent,
}: {
  id: string;
  name: string;
  path: string | null;
  missing: boolean;
  hasChildren: boolean;
  canToggle: boolean;
  open: boolean;
  summary: WorkspaceSummary;
  focused: boolean;
  menuOpen: boolean;
  canTouch: boolean;
  setRef: (node: HTMLDivElement | null) => void;
  onFocus: () => void;
  onToggle: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onCreateIn: () => void;
  onMenuOpenChange: (open: boolean) => void;
  menuContent: (closeMenu: () => void) => React.ReactNode;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const reduce = useReducedMotion() === true;
  const rowHover = useContext(SidebarRowHoverContext);
  const rowHoverKey = `project:${id}`;

  const label = (
    <MarqueeLabel active={hovered || menuOpen}>{name}</MarqueeLabel>
  );

  return (
    <div
      ref={setRef}
      role="treeitem"
      aria-level={1}
      aria-expanded={hasChildren ? open : undefined}
      tabIndex={focused ? 0 : -1}
      data-testid={`project-row-${id}`}
      data-menu-open={menuOpen || undefined}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onClick={(event) => {
        if (event.defaultPrevented) return;
        onToggle();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenuOpenChange(true);
      }}
      onMouseEnter={() => { setHovered(true); rowHover.setKey(rowHoverKey); }}
      onMouseLeave={() => setHovered(false)}
      className={cn(
        "group/resource relative flex min-h-9 min-w-0 items-center gap-1.5 rounded-xl px-2 text-body outline-none transition-colors",
        canToggle ? "cursor-pointer" : "cursor-default",
        "text-foreground/90 hover:text-foreground focus-visible:bg-hover/80 focus-visible:ring-1 focus-visible:ring-ring/60",
        "data-[menu-open=true]:bg-surface-active data-[menu-open=true]:text-foreground",
        missing && "opacity-70",
      )}
    >
      {rowHover.key === rowHoverKey && !menuOpen ? (
        <motion.span
          layoutId="sidebar-hover-pill"
          transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 34 }}
          className="pointer-events-none absolute inset-0 rounded-xl bg-foreground/[0.07]"
          aria-hidden="true"
        />
      ) : null}
      {/* Disclosure chevron + folder icon stay non-button spans so the actions trigger remains the
          first button in DOM order for row automation and keyboard order. */}
      <span aria-hidden="true" className="flex shrink-0 items-center gap-1 text-muted-foreground">
        {hasChildren ? (
          <ChevronRight
            className={cn("size-3 transition-transform duration-150", open && "rotate-90")}
          />
        ) : (
          <span className="size-3 shrink-0" />
        )}
        {open && hasChildren ? (
          <FolderOpen className="size-4" />
        ) : (
          <Folder className="size-4" />
        )}
      </span>

      {path ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="min-w-0 flex-1 truncate">{label}</span>
          </TooltipTrigger>
          <TooltipContent side="right">{path}</TooltipContent>
        </Tooltip>
      ) : label}

      {/* Aggregated workspace state: surfaced whenever the workspace is folded, and kept visible for
          active/pending-approval states even when expanded so urgent turns stay obvious. */}
      <WorkspaceStatusBadge
        summary={summary}
        open={open}
        hasChildren={hasChildren}
        showCounts={false}
        testId={(kind) => (kind === "count" ? `project-count-${id}` : `project-status-${kind}-${id}`)}
      />

      {/* First button in DOM order: the "…" workspace menu, visually ordered last on the right. */}
      <MorphPopover
        open={menuOpen}
        onOpenChange={onMenuOpenChange}
        className={cn(
          "order-2 shrink-0",
          canTouch
            ? "inline-flex"
            : "hidden group-hover/resource:inline-flex group-data-[menu-open=true]/resource:inline-flex",
        )}
      >
        <Tooltip content={menuOpen ? null : t("moreActions")} side="top">
          <MorphPopoverTrigger>
            <Button
              variant="ghost"
              size="icon"
              tabIndex={-1}
              aria-label={t("moreActions")}
              onClick={(event) => event.stopPropagation()}
              className="size-7 rounded-full"
            >
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </Button>
          </MorphPopoverTrigger>
        </Tooltip>
        <MorphPopoverContent side="bottom" align="end" sideOffset={8} className="w-44 p-2">
          <div data-sidebar-resource-menu={id}>{menuContent(() => onMenuOpenChange(false))}</div>
        </MorphPopoverContent>
      </MorphPopover>

      <TooltipButton
        label={t("newTask")}
        variant="ghost"
        size="icon"
        side="top"
        tabIndex={-1}
        data-testid={`project-new-${id}`}
        aria-label={t("newTask")}
        onClick={(event) => { event.stopPropagation(); onCreateIn(); }}
        className={cn(
          "order-1 size-7 shrink-0 text-muted-foreground hover:text-foreground",
          canTouch
            ? "inline-flex"
            : "hidden group-hover/resource:inline-flex group-data-[menu-open=true]/resource:inline-flex",
        )}
      >
        <Plus className="size-4" aria-hidden="true" />
      </TooltipButton>
    </div>
  );
}

function SessionTreeRow({
  row,
  level,
  displayTitle,
  active,
  focused,
  renaming,
  menuOpen,
  armedDelete,
  copied,
  canTouch,
  setRef,
  onFocus,
  onSelect,
  onKeyDown,
  onTogglePin,
  onRenameStart,
  onRenameCancel,
  onRenameCommit,
  onMenuOpenChange,
  onExport,
  onCopyId,
  onArchive,
  onDeleteArm,
  onDeleteConfirm,
}: {
  row: SessionRow;
  level: 1 | 2;
  displayTitle: string;
  active: boolean;
  focused: boolean;
  renaming: boolean;
  menuOpen: boolean;
  armedDelete: boolean;
  copied: boolean;
  canTouch: boolean;
  setRef: (node: HTMLDivElement | null) => void;
  onFocus: () => void;
  onSelect: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onTogglePin: () => void;
  onRenameStart: () => void;
  onRenameCancel: () => void;
  onRenameCommit: (nextTitle: string) => void;
  onMenuOpenChange: (open: boolean) => void;
  onExport: () => void;
  onCopyId: () => void;
  onArchive: () => void;
  onDeleteArm: () => void;
  onDeleteConfirm: () => void;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const rowReduce = useReducedMotion() === true;
  const rowHover = useContext(SidebarRowHoverContext);
  const rowHoverKey = `session:${row.id}`;
  const [draft, setDraft] = useState(displayTitle);
  const inputRef = useRef<HTMLInputElement>(null);
  const skipBlurRef = useRef(false);
  const status = sessionStatusOf(row);

  useEffect(() => {
    if (!renaming) return;
    skipBlurRef.current = false;
    setDraft(displayTitle);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [renaming, displayTitle]);

  const statusIcon = status === "approval" ? (
    <ShieldAlert className="size-4 text-pen-orange" aria-hidden="true" />
  ) : status === "running" ? (
    <LoaderCircle className="size-4 animate-spin text-pen-blue motion-reduce:animate-none" aria-hidden="true" />
  ) : status === "error" ? (
    <CircleAlert className="size-4 text-pen-pink" aria-hidden="true" />
  ) : (
    <MessageSquare className="size-4" aria-hidden="true" />
  );

  const act = (fn: () => void) => () => {
    onMenuOpenChange(false);
    fn();
  };

  return (
    <div
      ref={setRef}
      role="treeitem"
      aria-level={level}
      aria-selected={active}
      tabIndex={focused ? 0 : -1}
      data-testid={`session-row-${row.id}`}
      data-status={status}
      data-team-worker={row.team?.role === "worker" ? "true" : undefined}
      data-menu-open={menuOpen || undefined}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onClick={(event) => {
        if (event.defaultPrevented || renaming) return;
        onSelect();
      }}
      onDoubleClick={(event) => {
        if (renaming) return;
        event.preventDefault();
        onRenameStart();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenuOpenChange(true);
      }}
      onMouseEnter={() => { setHovered(true); rowHover.setKey(rowHoverKey); }}
      onMouseLeave={() => setHovered(false)}
      className={cn(
        "group/resource relative flex min-h-8 min-w-0 cursor-pointer items-center gap-2 rounded-xl px-2 text-body outline-none transition-colors",
        row.team?.role === "worker" && "ml-4 w-[calc(100%-1rem)] text-caption",
        "text-muted-foreground hover:text-foreground focus-visible:bg-hover/80 focus-visible:ring-1 focus-visible:ring-ring/60",
        "data-[menu-open=true]:bg-surface-active data-[menu-open=true]:text-foreground",
        active && "bg-surface-active font-medium text-foreground",
      )}
    >
      {rowHover.key === rowHoverKey && !active && !menuOpen ? (
        <motion.span
          layoutId="sidebar-hover-pill"
          transition={rowReduce ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 34 }}
          className="pointer-events-none absolute inset-0 rounded-xl bg-foreground/[0.07]"
          aria-hidden="true"
        />
      ) : null}
      <span aria-hidden="true" className="grid size-5 shrink-0 place-items-center">
        {statusIcon}
      </span>

      {renaming ? (
        <Input
          ref={inputRef}
          value={draft}
          aria-label={displayTitle}
          onChange={setDraft}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onBlur={() => {
            if (!skipBlurRef.current) onRenameCommit(draft);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Enter") {
              skipBlurRef.current = true;
              onRenameCommit(draft);
            }
            if (event.key === "Escape") {
              skipBlurRef.current = true;
              onRenameCancel();
            }
          }}
          className="min-w-0 flex-1"
          classNames={{ field: "h-7 bg-background", input: "text-body px-2.5" }}
        />
      ) : (
        <MarqueeLabel active={hovered || menuOpen}>{displayTitle}</MarqueeLabel>
      )}

      {!renaming ? (
        <>
          <MorphPopover
            open={menuOpen}
            onOpenChange={onMenuOpenChange}
            className={cn(
              "order-2 shrink-0",
              canTouch
                ? "inline-flex"
                : "hidden group-hover/resource:inline-flex group-data-[menu-open=true]/resource:inline-flex",
            )}
          >
            <Tooltip content={menuOpen ? null : t("moreActions")} side="top">
              <MorphPopoverTrigger>
                <Button
                  variant="ghost"
                  size="icon"
                  tabIndex={-1}
                  aria-label={t("moreActions")}
                  onClick={(event) => event.stopPropagation()}
                  className="size-7 rounded-full"
                >
                  <MoreHorizontal className="size-4" aria-hidden="true" />
                </Button>
              </MorphPopoverTrigger>
            </Tooltip>
            <MorphPopoverContent side="bottom" align="end" sideOffset={8} className="w-44 p-2">
              <div data-sidebar-resource-menu={row.id}>
                <ResourceMenuAction icon={MessageSquare} onSelect={act(onSelect)}>
                  {t("open")}
                </ResourceMenuAction>
                <ResourceMenuAction icon={row.pinned ? PinOff : Pin} onSelect={act(onTogglePin)}>
                  {row.pinned ? t("unpin") : t("pin")}
                </ResourceMenuAction>
                <ResourceMenuAction
                  icon={Pencil}
                  onSelect={() => {
                    onRenameStart();
                    onMenuOpenChange(false);
                  }}
                >
                  {t("rename")}
                </ResourceMenuAction>
                <ResourceMenuAction icon={Download} onSelect={act(onExport)}>
                  {t("exportMarkdown")}
                </ResourceMenuAction>
                <ResourceMenuAction icon={copied ? Check : Copy} testId="session-row-copy-id" onSelect={onCopyId}>
                  {copied ? t("copiedMessage") : t("copySessionId")}
                </ResourceMenuAction>
                <div aria-hidden="true" className="my-1 h-px bg-border" />
                <ResourceMenuAction icon={Archive} onSelect={act(onArchive)}>
                  {t("archive")}
                </ResourceMenuAction>
                <ResourceMenuAction
                  icon={Trash2}
                  onSelect={() => {
                    if (!armedDelete) {
                      onDeleteArm();
                      return;
                    }
                    onMenuOpenChange(false);
                    onDeleteConfirm();
                  }}
                >
                  {armedDelete ? <span className="text-pen-pink">{t("deleteConfirm")}</span> : t("delete")}
                </ResourceMenuAction>
              </div>
            </MorphPopoverContent>
          </MorphPopover>

          <TooltipButton
            label={row.pinned ? t("unpin") : t("pin")}
            variant="ghost"
            size="icon"
            side="top"
            tabIndex={-1}
            data-testid={`session-pin-${row.id}`}
            aria-pressed={row.pinned}
            aria-label={row.pinned ? t("unpin") : t("pin")}
            onClick={(event) => { event.stopPropagation(); onTogglePin(); }}
            className={cn(
              "order-1 size-7 shrink-0 rounded-full",
              row.pinned
                ? "inline-flex text-pen-blue hover:text-pen-blue"
                : cn(
                    "text-muted-foreground hover:text-foreground",
                    canTouch
                      ? "inline-flex"
                      : "hidden group-hover/resource:inline-flex group-data-[menu-open=true]/resource:inline-flex",
                  ),
            )}
          >
            <Pin className="size-3.5" aria-hidden="true" />
          </TooltipButton>
        </>
      ) : null}
    </div>
  );
}
