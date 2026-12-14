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
  Circle,
  CircleAlert,
  Copy,
  Download,
  Folder,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  LoaderCircle,
  MessageSquare,
  MoreHorizontal,
  Origami,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  ShieldAlert,
  SquarePen,
  Trash2,
} from "lucide-react";
import { useReducedMotion } from "motion/react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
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
  AnimatedSidebarMenu,
  AnimatedSidebarMenuButton,
  AnimatedSidebarMenuItem,
} from "@/components/motion/animated-sidebar";
import { TooltipButton } from "@/components/tooltip-button";
import { useTouchCapable } from "@/lib/hooks/use-touch-capable";
import { cn } from "@/lib/utils";
import { type Overview, type ProjectGroup, type SessionRow } from "./api";
import { useI18n } from "./i18n";
import { bridge } from "./TitleBar";

export interface SidebarProps {
  overview: Overview | null;
  /** The open conversation; its row is the tree's selected one. */
  sessionId: string | null;
  /** Whether the scheduled tasks page is showing, so its row reads as the current one. */
  schedulesOpen: boolean;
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
  /** A new task in a project, or in no project when `cwd` is null: the picker chooses. */
  onNew: (cwd: string | null) => void;
  /** Whether the project picker is open; the shortcut opens it as well. */
  newTaskOpen: boolean;
  onNewTaskOpen: (open: boolean) => void;
  /** The folder a new task would start in now, marked in the picker. */
  currentCwd: string;
  onSchedules: () => void;
  onAddProject: () => void;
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
}

/** The sidebar never shrinks below this: the tree's rows need their icon, label and menu to fit. */
const MIN_SIDEBAR_WIDTH = 12 * 16;
const SIDEBAR_FOLD_KEY = "nexon.sidebar.v1";

type SessionVisualStatus = "approval" | "running" | "error" | "idle";

interface SidebarFoldState {
  /** Projects explicitly folded by the user (`true` means collapsed; absent means expanded). */
  collapsedProjects: Record<string, boolean>;
  categories: { projects: boolean; tasks: boolean };
}

function loadFoldState(): SidebarFoldState {
  try {
    const raw = JSON.parse(localStorage.getItem(SIDEBAR_FOLD_KEY) ?? "{}");
    if (raw && typeof raw === "object") {
      const record = raw as Record<string, unknown>;
      const collapsedProjects: Record<string, boolean> = {};
      if (record.collapsedProjects && typeof record.collapsedProjects === "object") {
        for (const [k, v] of Object.entries(record.collapsedProjects as Record<string, unknown>)) {
          if (v === true) collapsedProjects[k] = true;
        }
      }
      const cats = (record.categories && typeof record.categories === "object")
        ? (record.categories as Record<string, unknown>)
        : {};
      return {
        collapsedProjects,
        categories: {
          projects: cats.projects !== false,
          tasks: cats.tasks !== false,
        },
      };
    }
  } catch {
    // Ignore damaged local state and start with everything expanded.
  }
  return { collapsedProjects: {}, categories: { projects: true, tasks: true } };
}

function saveFoldState(next: SidebarFoldState): void {
  try {
    localStorage.setItem(SIDEBAR_FOLD_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota / privacy restrictions.
  }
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

/**
 * A category's heading: its name, and the triangle that folds everything under it.
 */
function CategoryHeading({ label, open, onToggle, testId }: {
  label: string;
  open: boolean;
  onToggle: () => void;
  testId: string;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      data-testid={testId}
      aria-expanded={open}
      onClick={onToggle}
      className="mb-1 h-7 w-full justify-start gap-1 rounded-md px-2 text-[11px] font-medium uppercase tracking-[0.14em] text-tertiary hover:bg-transparent hover:text-foreground"
    >
      <span className="min-w-0 truncate">{label}</span>
      <ChevronRight className={cn("size-3 shrink-0 transition-transform duration-150", open && "rotate-90")} aria-hidden="true" />
    </Button>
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
  assistantOpen,
  onAssistant,
  search,
  onSearch,
  hits,
  width,
  onWidth,
  onNew,
  newTaskOpen,
  onNewTaskOpen,
  currentCwd,
  onSchedules,
  onAddProject,
  onOpen,
  onCreateIn,
  onFlag,
  onDelete,
  onExport,
  onRemoveProject,
  onRename,
  onSettings,
}: SidebarProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const canTouch = useTouchCapable();
  const needle = search.trim().toLowerCase();
  const searching = needle.length > 0;

  /** What the new-task picker filters its projects by; cleared whenever the picker opens. */
  const [newTaskFilter, setNewTaskFilter] = useState("");
  const pickerProjects = (overview?.projects ?? [])
    .filter((project) => project.path !== null && !project.missing)
    .filter((project) => {
      const wanted = newTaskFilter.trim().toLowerCase();
      return wanted === "" || project.name.toLowerCase().includes(wanted);
    });

  const { projects, tasks, parentOf, taskIds } = useMemo(() => {
    const parentOf = new Map<string, string>();
    const taskIds = new Set<string>();
    const projects: { id: string; group: ProjectGroup; sessions: SessionRow[]; summary: WorkspaceSummary }[] = [];
    const tasks: SessionRow[] = [];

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
          sessions: filtered,
          summary: summarizeWorkspace(allSessions),
        });
      }
      const heading = t("tasksGroup").toLowerCase();
      for (const row of listed(overview.no_project.sessions)) {
        taskIds.add(row.id);
        if (needle && !row.title.toLowerCase().includes(needle) && !heading.includes(needle)) continue;
        tasks.push(row);
      }
    }
    return { projects, tasks, parentOf, taskIds };
  }, [overview, needle, t]);

  // Persistent fold state across reloads; newly seen workspaces default to expanded.
  const [fold, setFold] = useState<SidebarFoldState>(loadFoldState);
  const updateFold = useCallback((mutate: (current: SidebarFoldState) => SidebarFoldState) => {
    setFold((current) => {
      const next = mutate(current);
      saveFoldState(next);
      return next;
    });
  }, []);

  // Auto-expand the workspace (or tasks section) holding a newly opened session once, without
  // overriding subsequent manual collapses by the user.
  const lastAutoSession = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionId) {
      lastAutoSession.current = null;
      return;
    }
    if (lastAutoSession.current === sessionId) return;
    const parent = parentOf.get(sessionId);
    if (parent) {
      lastAutoSession.current = sessionId;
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
    if (taskIds.has(sessionId)) {
      lastAutoSession.current = sessionId;
      updateFold((current) => (current.categories.tasks
        ? current
        : { ...current, categories: { ...current.categories, tasks: true } }));
    }
  }, [sessionId, parentOf, taskIds, updateFold]);

  const projectsOpen = fold.categories.projects || searching;
  const tasksOpen = fold.categories.tasks || searching;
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
    if (tasksOpen) {
      for (const row of tasks) {
        out.push({ id: row.id, kind: "session", parentId: null, hasChildren: false });
      }
    }
    return out;
  }, [projectsOpen, projects, isProjectOpen, tasksOpen, tasks]);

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
        onOpen(node.id);
      }
      return;
    }
    if (event.key === "F2" && node.kind === "session") {
      event.preventDefault();
      setRenamingId(node.id);
      return;
    }
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      setMenuOpenId(node.id);
    }
  }, [focusRow, isProjectOpen, onOpen, toggleProject, visibleNodes]);

  const widthAtDragStart = useRef(width);
  const limit = (next: number) => Math.round(Math.min(Math.max(MIN_SIDEBAR_WIDTH, next), Math.max(MIN_SIDEBAR_WIDTH, window.innerWidth - 420)));

  return (
    <AnimatedSidebar
      data-testid="sidebar"
      collapsible="offcanvas"
      className="bg-sidebar shadow-none"
      panelClassName="relative h-full border-sidebar-border bg-sidebar"
    >
      <ResizeHandle
        side="right"
        onDragStart={() => { widthAtDragStart.current = width; }}
        onDrag={(delta) => onWidth(limit(widthAtDragStart.current + delta))}
      />
      <AnimatedSidebarHeader className="gap-2 px-3 pb-2 pt-3">
        <AnimatedSidebarMenu>
          <AnimatedSidebarMenuItem data-testid="nav-assistant">
            <AnimatedSidebarMenuButton icon={<Origami className="size-icon-s" />} isActive={assistantOpen} onSelect={onAssistant}>
              {t("assistantTitle")}
            </AnimatedSidebarMenuButton>
          </AnimatedSidebarMenuItem>
          <DropdownMenu
            open={newTaskOpen}
            onOpenChange={(open) => {
              if (open) setNewTaskFilter("");
              onNewTaskOpen(open);
            }}
          >
            <DropdownMenuTrigger>
              <AnimatedSidebarMenuItem data-testid="nav-new">
                <AnimatedSidebarMenuButton icon={<SquarePen className="size-icon-s" />}>
                  {t("newTask")}
                </AnimatedSidebarMenuButton>
              </AnimatedSidebarMenuItem>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-64">
              <div className="px-1 pb-1">
                <Input
                  data-testid="new-task-filter"
                  value={newTaskFilter}
                  onChange={setNewTaskFilter}
                  placeholder={t("searchProjects")}
                  aria-label={t("searchProjects")}
                  leftIcon={<Search className="size-icon-xs" />}
                  classNames={{ field: "h-7", input: "text-caption" }}
                  onKeyDown={(event) => event.stopPropagation()}
                />
              </div>
              <div className="max-h-64 overflow-y-auto" data-testid="new-task-projects">
                {pickerProjects.map((project) => (
                  <DropdownMenuItem
                    key={project.path}
                    data-testid={`new-task-project-${project.name}`}
                    onSelect={() => onNew(project.path)}
                  >
                    <FolderOpen className="size-icon-s shrink-0" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{project.name}</span>
                    {project.path === currentCwd ? <Check className="size-icon-s shrink-0" aria-hidden="true" /> : null}
                  </DropdownMenuItem>
                ))}
                {pickerProjects.length === 0 ? (
                  <p className="px-2 py-1.5 text-caption text-tertiary">{t("projectsNone")}</p>
                ) : null}
              </div>
              <DropdownMenuSeparator />
              <DropdownMenuItem data-testid="new-task-create-project" onSelect={onAddProject}>
                <FolderPlus className="size-icon-s shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{t("createProject")}</span>
              </DropdownMenuItem>
              <DropdownMenuItem data-testid="new-task-no-project" onSelect={() => onNew(null)}>
                <Circle className="size-icon-s shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{t("workWithoutProject")}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <AnimatedSidebarMenuItem data-testid="nav-schedules">
            <AnimatedSidebarMenuButton icon={<CalendarClock className="size-icon-s" />} isActive={schedulesOpen} onSelect={onSchedules}>
              {t("scheduledTasks")}
            </AnimatedSidebarMenuButton>
          </AnimatedSidebarMenuItem>
          <AnimatedSidebarMenuItem data-testid="nav-folder">
            <AnimatedSidebarMenuButton icon={<FolderOpen className="size-icon-s" />} onSelect={onAddProject}>
              {t("openFolder")}
            </AnimatedSidebarMenuButton>
          </AnimatedSidebarMenuItem>
        </AnimatedSidebarMenu>
        <Input
          id="session-search"
          value={search}
          onChange={onSearch}
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchSessions")}
          leftIcon={<Search className="size-icon-xs" />}
          classNames={{ field: "h-7", input: "text-caption" }}
        />
      </AnimatedSidebarHeader>

      <AnimatedSidebarContent>
        <div
          role="tree"
          aria-label={t("projects")}
          aria-multiselectable="false"
          className="flex min-w-0 flex-col gap-2 [overflow-anchor:none] group-data-[state=collapsed]/sidebar:hidden"
        >
          <AnimatedSidebarGroup>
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
                  tasks.length === 0 ? (
                    <p className="px-3 py-2 text-body text-tertiary">{searching ? t("searchNoResults") : t("noSessions")}</p>
                  ) : null
                ) : (
                  <div className="flex min-w-0 flex-col gap-0.5">
                    {projects.map(({ id, group, sessions, summary }) => {
                      const hasChildren = sessions.length > 0;
                      const open = isProjectOpen(id, sessions.length);
                      const cwd = group.path;
                      const menuOpen = menuOpenId === id;
                      const hasAlert = summary.approval > 0 || summary.running > 0 || summary.error > 0;
                      return (
                        <div key={id} className="flex min-w-0 flex-col">
                          <WorkspaceHeaderRow
                            id={id}
                            name={group.name}
                            path={group.path}
                            missing={group.missing}
                            hasChildren={hasChildren}
                            open={open}
                            summary={summary}
                            hasAlert={hasAlert}
                            focused={effectiveFocusedId === id}
                            menuOpen={menuOpen}
                            canTouch={canTouch}
                            reduce={reduce}
                            setRef={(node) => {
                              if (node) rowRefs.current.set(id, node);
                              else rowRefs.current.delete(id);
                            }}
                            onFocus={() => setFocusedId(id)}
                            onToggle={() => { if (hasChildren) toggleProject(id); }}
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
                                      updateFold((current) => {
                                        if (!(id in current.collapsedProjects)) return current;
                                        const nextCollapsed = { ...current.collapsedProjects };
                                        delete nextCollapsed[id];
                                        return { ...current, collapsedProjects: nextCollapsed };
                                      });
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
                            <AgentDisclosure open={open} className="ml-3 border-l border-border/70 pl-1.5">
                              <div className="flex min-w-0 flex-col gap-0.5 py-0.5">
                                {sessions.map((row) => (
                                  <SessionTreeRow
                                    key={row.id}
                                    row={row}
                                    level={2}
                                    displayTitle={renameOverrides[row.id] ?? (row.title || t("newConversation"))}
                                    active={sessionId === row.id}
                                    focused={effectiveFocusedId === row.id}
                                    renaming={renamingId === row.id}
                                    menuOpen={menuOpenId === row.id}
                                    armedDelete={armedDelete === row.id}
                                    copied={copiedId === row.id}
                                    canTouch={canTouch}
                                    reduce={reduce}
                                    setRef={(node) => {
                                      if (node) rowRefs.current.set(row.id, node);
                                      else rowRefs.current.delete(row.id);
                                    }}
                                    onFocus={() => setFocusedId(row.id)}
                                    onSelect={() => onOpen(row.id)}
                                    onKeyDown={(event) => handleTreeKeyDown(event, {
                                      id: row.id, kind: "session", parentId: id, hasChildren: false,
                                    })}
                                    onTogglePin={() => onFlag(row.id, "pinned", !row.pinned)}
                                    onRenameStart={() => setRenamingId(row.id)}
                                    onRenameCancel={() => setRenamingId(null)}
                                    onRenameCommit={(nextTitle) => commitRename(row.id, row.title || t("newConversation"), nextTitle)}
                                    onMenuOpenChange={(nextOpen) => {
                                      setMenuOpenId(nextOpen ? row.id : null);
                                      if (!nextOpen && renamingId !== row.id) focusRow(row.id);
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
                                ))}
                              </div>
                            </AgentDisclosure>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </AgentDisclosure>
            </AnimatedSidebarGroupContent>
          </AnimatedSidebarGroup>

          {tasks.length > 0 && (
            <AnimatedSidebarGroup data-testid="sidebar-tasks">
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
              />
              <AnimatedSidebarGroupContent>
                <AgentDisclosure open={tasksOpen}>
                  <div className="flex min-w-0 flex-col gap-0.5">
                    {tasks.map((row) => (
                      <SessionTreeRow
                        key={row.id}
                        row={row}
                        level={1}
                        displayTitle={renameOverrides[row.id] ?? (row.title || t("newConversation"))}
                        active={sessionId === row.id}
                        focused={effectiveFocusedId === row.id}
                        renaming={renamingId === row.id}
                        menuOpen={menuOpenId === row.id}
                        armedDelete={armedDelete === row.id}
                        copied={copiedId === row.id}
                        canTouch={canTouch}
                        reduce={reduce}
                        setRef={(node) => {
                          if (node) rowRefs.current.set(row.id, node);
                          else rowRefs.current.delete(row.id);
                        }}
                        onFocus={() => setFocusedId(row.id)}
                        onSelect={() => onOpen(row.id)}
                        onKeyDown={(event) => handleTreeKeyDown(event, {
                          id: row.id, kind: "session", parentId: null, hasChildren: false,
                        })}
                        onTogglePin={() => onFlag(row.id, "pinned", !row.pinned)}
                        onRenameStart={() => setRenamingId(row.id)}
                        onRenameCancel={() => setRenamingId(null)}
                        onRenameCommit={(nextTitle) => commitRename(row.id, row.title || t("newConversation"), nextTitle)}
                        onMenuOpenChange={(nextOpen) => {
                          setMenuOpenId(nextOpen ? row.id : null);
                          if (!nextOpen && renamingId !== row.id) focusRow(row.id);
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
                    ))}
                  </div>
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
                    onClick={() => onOpen(hit.sessionId)}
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
        <AnimatedSidebarMenu>
          <AnimatedSidebarMenuItem data-testid="sidebar-settings">
            <AnimatedSidebarMenuButton icon={<Settings className="size-icon-s" />} onSelect={onSettings}>
              {t("settingsTitle")}
            </AnimatedSidebarMenuButton>
          </AnimatedSidebarMenuItem>
        </AnimatedSidebarMenu>
      </AnimatedSidebarFooter>
    </AnimatedSidebar>
  );
}

function WorkspaceHeaderRow({
  id,
  name,
  path,
  missing,
  hasChildren,
  open,
  summary,
  hasAlert,
  focused,
  menuOpen,
  canTouch,
  reduce,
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
  open: boolean;
  summary: WorkspaceSummary;
  hasAlert: boolean;
  focused: boolean;
  menuOpen: boolean;
  canTouch: boolean;
  reduce: boolean;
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
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={cn(
        "group/resource relative flex min-h-9 min-w-0 items-center gap-1.5 rounded-xl px-2 text-body outline-none transition-colors",
        hasChildren ? "cursor-pointer" : "cursor-default",
        "text-foreground/90 hover:bg-hover hover:text-foreground",
        "data-[menu-open=true]:bg-surface-active data-[menu-open=true]:text-foreground",
        missing && "opacity-70",
      )}
    >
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
            <span className="min-w-0 flex-1 overflow-hidden">{label}</span>
          </TooltipTrigger>
          <TooltipContent side="right">{path}</TooltipContent>
        </Tooltip>
      ) : label}

      {/* Aggregated workspace state: surfaced whenever the workspace is folded, and kept visible for
          active/pending-approval states even when expanded so urgent turns stay obvious. */}
      {summary.approval > 0 ? (
        <span
          data-testid={`project-status-approval-${id}`}
          aria-label={t("approvalWaiting")}
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-pen-orange/15 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-pen-orange"
        >
          <ShieldAlert className="size-3" aria-hidden="true" />
          <span>{summary.approval}</span>
        </span>
      ) : summary.running > 0 ? (
        <span
          data-testid={`project-status-running-${id}`}
          aria-label={t("toolRunning")}
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-pen-blue/15 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-pen-blue"
        >
          <LoaderCircle className={cn("size-3", !reduce && "animate-spin")} aria-hidden="true" />
          <span>{summary.running}</span>
        </span>
      ) : summary.error > 0 ? (
        <span
          data-testid={`project-status-error-${id}`}
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-pen-pink/15 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-pen-pink"
        >
          <CircleAlert className="size-3" aria-hidden="true" />
          <span>{summary.error}</span>
        </span>
      ) : !open && hasChildren && !hasAlert ? (
        <span
          data-testid={`project-count-${id}`}
          className="shrink-0 px-1 text-caption tabular-nums text-tertiary group-hover/resource:hidden group-data-[menu-open=true]/resource:hidden"
        >
          {summary.total}
        </span>
      ) : null}

      {/* First button in DOM order: the "…" workspace menu, visually ordered last on the right. */}
      <MorphPopover open={menuOpen} onOpenChange={onMenuOpenChange}>
        <Tooltip content={menuOpen ? null : t("moreActions")} side="top">
          <MorphPopoverTrigger>
            <Button
              variant="ghost"
              size="icon"
              tabIndex={-1}
              aria-label={t("moreActions")}
              onClick={(event) => event.stopPropagation()}
              className={cn(
                "order-2 size-7 shrink-0 rounded-full transition-opacity",
                canTouch ? "opacity-100" : "opacity-0 group-hover/resource:opacity-100 group-data-[menu-open=true]/resource:opacity-100",
              )}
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
          "order-1 size-7 shrink-0 text-muted-foreground transition-opacity hover:text-foreground",
          canTouch ? "opacity-100" : "opacity-0 group-hover/resource:opacity-100 group-data-[menu-open=true]/resource:opacity-100",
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
  reduce,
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
  reduce: boolean;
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
    <LoaderCircle className={cn("size-4 text-pen-blue", !reduce && "animate-spin")} aria-hidden="true" />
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
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={cn(
        "group/resource relative flex min-h-8 min-w-0 cursor-pointer items-center gap-2 rounded-xl px-2 text-body outline-none transition-colors",
        "text-muted-foreground hover:bg-hover hover:text-foreground",
        "data-[menu-open=true]:bg-surface-active data-[menu-open=true]:text-foreground",
        active && "bg-surface-active font-medium text-foreground",
      )}
    >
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
          <MorphPopover open={menuOpen} onOpenChange={onMenuOpenChange}>
            <Tooltip content={menuOpen ? null : t("moreActions")} side="top">
              <MorphPopoverTrigger>
                <Button
                  variant="ghost"
                  size="icon"
                  tabIndex={-1}
                  aria-label={t("moreActions")}
                  onClick={(event) => event.stopPropagation()}
                  className={cn(
                    "order-2 size-7 shrink-0 rounded-full transition-opacity",
                    canTouch ? "opacity-100" : "opacity-0 group-hover/resource:opacity-100 group-data-[menu-open=true]/resource:opacity-100",
                  )}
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
              "order-1 size-7 shrink-0 rounded-full transition-opacity",
              row.pinned
                ? "text-pen-blue opacity-100 hover:text-pen-blue"
                : cn(
                    "text-muted-foreground hover:text-foreground",
                    canTouch ? "opacity-100" : "opacity-0 group-hover/resource:opacity-100 group-data-[menu-open=true]/resource:opacity-100",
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
