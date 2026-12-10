"use client";

/**
 * The app's sidebar, put together from beUI's agent sidebar (beui.dev/components/agents/ai-sidebar):
 * the actions on top, then two categories — the projects, each a folder row holding its
 * conversations, and under them the tasks that belong to no project, each a row of its own.
 */

import {
  Archive,
  CalendarClock,
  Check,
  ChevronRight,
  Circle,
  Copy,
  Download,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  MessageSquare,
  Origami,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  SquarePen,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AISidebar,
  type SidebarResource,
  type SidebarResourceMenuControls,
} from "@/components/agents/ai-sidebar";
import { ResourceMenuAction } from "@/components/agents/ai-sidebar/resource-menu-action";
import { CitationList } from "@/components/agents/citations";
import { TooltipButton } from "@/components/tooltip-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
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
import { ResizeHandle } from "@/components/motion/resize-handle";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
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

/** Only a conversation renames: a folder is named after its project, which is a folder on disk. */
const renamable = (item: SidebarResource) => item.kind === "file";

/** The sidebar never shrinks below this: the tree's rows need their icon, label and menu to fit. */
const MIN_SIDEBAR_WIDTH = 12 * 16;

/** A project's row id, from the path the project is. */
const projectKey = (group: ProjectGroup) => `project:${group.path ?? ""}`;

/**
 * A category's heading: its name, and the triangle that folds everything under it. The triangle
 * follows the name, the way the conversation's own rows do, and points along the row while the
 * category is folded and down while it is open.
 */
function CategoryHeading({ label, open, onToggle, testId }: {
  label: string;
  open: boolean;
  onToggle: () => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-expanded={open}
      onClick={onToggle}
      className="mb-1 flex h-7 w-full items-center gap-1 px-2 text-[11px] font-medium uppercase tracking-[0.14em] text-tertiary outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="min-w-0 truncate">{label}</span>
      <ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} aria-hidden="true" />
    </button>
  );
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
  const needle = search.trim().toLowerCase();
  /** What the new-task picker filters its projects by; cleared whenever the picker opens. */
  const [newTaskFilter, setNewTaskFilter] = useState("");
  const pickerProjects = (overview?.projects ?? [])
    .filter((project) => project.path !== null && !project.missing)
    .filter((project) => {
      const wanted = newTaskFilter.trim().toLowerCase();
      return wanted === "" || project.name.toLowerCase().includes(wanted);
    });

  const { tree, tasks, rows, folders, parentOf } = useMemo(() => {
    const rows = new Map<string, SessionRow>();
    const folders = new Map<string, string | null>();
    const parentOf = new Map<string, string>();
    const tree: SidebarResource[] = [];
    const tasks: SidebarResource[] = [];
    if (overview) {
      // Two categories, not one tree. A project is a folder row holding its conversations; a task
      // that belongs to no project is a row of its own, listed under the tasks heading below the
      // projects, so it is plain at a glance which is which. A project with a pinned conversation
      // moves to the front, since pinning is the one way to keep something at hand and it lifts
      // the whole project with it. A project stays listed while it has no conversation, so one can
      // be started in it from its row; a search hides every folder without a hit. The assistant is
      // in none of them: it has its own fixed entry above, and is never a row that could be
      // renamed, pinned, archived or deleted.
      const listed = (list: SessionRow[]) => list.filter((row) => row.kind !== "assistant");
      const groups = [...overview.projects].sort((a, b) =>
        Number(b.sessions.some((row) => row.pinned)) - Number(a.sessions.some((row) => row.pinned)));
      for (const group of groups) {
        const id = projectKey(group);
        const sessions = listed(group.sessions);
        for (const row of sessions) {
          rows.set(row.id, row);
          parentOf.set(row.id, id);
        }
        const children = sessions
          .filter((row) => !needle || row.title.toLowerCase().includes(needle) || group.name.toLowerCase().includes(needle))
          .map((row): SidebarResource => ({ id: row.id, label: row.title || t("newConversation"), kind: "file" }));
        if (children.length === 0 && needle) continue;
        folders.set(id, group.path);
        tree.push({ id, label: group.name, kind: "project", children });
      }
      const heading = t("tasksGroup").toLowerCase();
      for (const row of listed(overview.no_project.sessions)) {
        rows.set(row.id, row);
        if (needle && !row.title.toLowerCase().includes(needle) && !heading.includes(needle)) continue;
        tasks.push({ id: row.id, label: row.title || t("newConversation"), kind: "file" });
      }
    }
    return { tree, tasks, rows, folders, parentOf };
  }, [overview, needle, t]);

  // Which folders are open is the user's choice, kept across searches. The folder of the
  // conversation just opened joins them (resolved during render, so it is open in the same frame
  // as its row), and a search opens every folder that has a hit.
  const [opened, setOpened] = useState<string[]>([]);
  const folder = sessionId ? parentOf.get(sessionId) ?? null : null;
  const lastFolder = useRef<string | null>(null);
  if (folder !== lastFolder.current) {
    lastFolder.current = folder;
    if (folder && !opened.includes(folder)) setOpened([...opened, folder]);
  }
  const searching = needle.length > 0;
  const expandedIds = useMemo(
    () => (searching ? tree.map((item) => item.id) : opened),
    [opened, searching, tree],
  );
  const onExpandedChange = useCallback(
    (ids: string[]) => { if (!searching) setOpened(ids); },
    [searching],
  );

  // Which of the two categories are folded is the person's choice too. A search opens both: a hit
  // hidden in a folded category would read as no hit at all.
  const [openCategories, setOpenCategories] = useState({ projects: true, tasks: true });
  const projectsOpen = openCategories.projects || searching;
  const tasksOpen = openCategories.tasks || searching;

  const renderIcon = useCallback((item: SidebarResource) => {
    // Folders keep the library's own icon, closed or open.
    if (item.kind !== "file") return undefined;
    const row = rows.get(item.id);
    // A running conversation shows that instead of its icon.
    if (row?.busy) return <span className="size-2 rounded-full bg-pen-green" />;
    // A pinned conversation keeps its pin in view; the pin appears for the others when the row is
    // pointed at, so pinning is one click on the row itself.
    if (row?.pinned) {
      return (
        <button type="button" data-testid={`session-pin-${row.id}`} aria-pressed="true" aria-label={t("unpin")}
          onClick={(event) => { event.stopPropagation(); onFlag(row.id, "pinned", false); }}
          className="grid size-4 place-items-center text-pen-blue hover:text-foreground">
          <Pin className="size-4" />
        </button>
      );
    }
    if (!row) return <MessageSquare className="size-4" />;
    return (
      <span className="relative grid size-4 place-items-center">
        <MessageSquare className="size-4 group-hover/resource:hidden" />
        <button type="button" data-testid={`session-pin-${row.id}`} aria-pressed="false" aria-label={t("pin")}
          onClick={(event) => { event.stopPropagation(); onFlag(row.id, "pinned", true); }}
          className="hidden size-4 place-items-center text-muted-foreground hover:text-foreground focus-visible:grid group-hover/resource:grid">
          <Pin className="size-4" />
        </button>
      </span>
    );
  }, [onFlag, rows, t]);

  /** A project row's own button, beside its menu: a new task in that project. */
  const renderAction = useCallback((item: SidebarResource) => {
    const cwd = folders.get(item.id);
    if (cwd === undefined) return null;
    return (
      <TooltipButton label={t("newTask")} variant="ghost" size="icon" side="top"
        data-testid={`project-new-${item.id}`} aria-label={t("newTask")}
        onClick={(event) => { event.stopPropagation(); onCreateIn(cwd); }}
        className="size-7 text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover/resource:opacity-100">
        <Plus className="size-4" aria-hidden="true" />
      </TooltipButton>
    );
  }, [folders, onCreateIn, t]);

  // Deleting from a menu is one slip away from losing a conversation, so the first click only arms
  // it and the menu stays open for the second.
  const [armedDelete, setArmedDelete] = useState<string | null>(null);
  const armTimer = useRef<number | null>(null);
  const armDelete = useCallback((id: string) => {
    if (armTimer.current !== null) window.clearTimeout(armTimer.current);
    setArmedDelete(id);
    armTimer.current = window.setTimeout(() => {
      setArmedDelete((current) => (current === id ? null : current));
      armTimer.current = null;
    }, 3000);
  }, []);

  // Copying a row's id keeps the menu open: the label says whether the id is on the clipboard, and
  // it says so only once the write has worked.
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

  const renderMenu = useCallback(
    (item: SidebarResource, controls: SidebarResourceMenuControls) => {
      const act = (action: () => void) => () => {
        controls.close();
        action();
      };
      if (folders.has(item.id)) {
        const cwd = folders.get(item.id) ?? null;
        return (
          <>
            <ResourceMenuAction icon={SquarePen} onSelect={act(() => onCreateIn(cwd))}>
              {t("newInProject")}
            </ResourceMenuAction>
            {/* A task outside a project has no folder row to hold a menu, so leaving a project is
                offered here and nowhere else. */}
            {cwd !== null ? (
              <ResourceMenuAction icon={FolderMinus} onSelect={act(() => onRemoveProject(cwd))}>
                {t("removeProject")}
              </ResourceMenuAction>
            ) : null}
          </>
        );
      }
      const row = rows.get(item.id);
      if (!row) return null;
      const armed = armedDelete === row.id;
      return (
        <>
          <ResourceMenuAction icon={MessageSquare} onSelect={act(() => onOpen(row.id))}>
            {t("open")}
          </ResourceMenuAction>
          <ResourceMenuAction icon={row.pinned ? PinOff : Pin} onSelect={act(() => onFlag(row.id, "pinned", !row.pinned))}>
            {row.pinned ? t("unpin") : t("pin")}
          </ResourceMenuAction>
          <ResourceMenuAction icon={Pencil} onSelect={controls.rename}>
            {t("rename")}
          </ResourceMenuAction>
          <ResourceMenuAction icon={Download} onSelect={act(() => onExport(row.id))}>
            {t("exportMarkdown")}
          </ResourceMenuAction>
          <ResourceMenuAction icon={copiedId === row.id ? Check : Copy} testId="session-row-copy-id" onSelect={() => copyId(row.id)}>
            {copiedId === row.id ? t("copiedMessage") : t("copySessionId")}
          </ResourceMenuAction>
          <div aria-hidden="true" className="my-1 h-px bg-border" />
          <ResourceMenuAction icon={Archive} onSelect={act(() => onFlag(row.id, "archived", true))}>
            {t("archive")}
          </ResourceMenuAction>
          <ResourceMenuAction
            icon={Trash2}
            onSelect={() => {
              if (!armed) {
                armDelete(row.id);
                return;
              }
              if (armTimer.current !== null) window.clearTimeout(armTimer.current);
              armTimer.current = null;
              setArmedDelete(null);
              controls.close();
              onDelete(row.id);
            }}
          >
            {armed ? <span className="text-pen-pink">{t("deleteConfirm")}</span> : t("delete")}
          </ResourceMenuAction>
        </>
      );
    },
    [armedDelete, armDelete, copiedId, copyId, folders, onCreateIn, onDelete, onExport, onFlag, onOpen, onRemoveProject, rows, t],
  );

  // Offcanvas, not the icon rail: the collapsed state stays the one the shell already had. The
  // sidebar leaves the layout entirely and the thread keeps its full width.
  const widthAtDragStart = useRef(width);
  // The conversation keeps at least 420 px, whatever the sidebar is dragged to.
  const limit = (next: number) => Math.round(Math.min(Math.max(MIN_SIDEBAR_WIDTH, next), Math.max(MIN_SIDEBAR_WIDTH, window.innerWidth - 420)));
  return (
    <AnimatedSidebar
      data-testid="sidebar"
      collapsible="offcanvas"
      className="bg-sidebar shadow-none"
      // The panel is the handle's reference: the edge sits on the panel's right, over its border.
      panelClassName="relative h-full border-sidebar-border bg-sidebar"
    >
      {/* The edge that sets the width: dragging it right makes the sidebar wider. */}
      <ResizeHandle
        side="right"
        onDragStart={() => { widthAtDragStart.current = width; }}
        onDrag={(delta) => onWidth(limit(widthAtDragStart.current + delta))}
      />
      <AnimatedSidebarHeader className="gap-2 px-3 pb-2 pt-3">
        {/* No brand here: the title bar already carries the logo, and two of them in one window read as a mistake. */}
        <AnimatedSidebarMenu>
          {/* The assistant is the one entry that is always there: it belongs to no project, keeps
              its conversation across everything else, and is never put away. */}
          <AnimatedSidebarMenuItem data-testid="nav-assistant">
            <AnimatedSidebarMenuButton icon={<Origami className="size-icon-s" />} isActive={assistantOpen} onSelect={onAssistant}>
              {t("assistantTitle")}
            </AnimatedSidebarMenuButton>
          </AnimatedSidebarMenuItem>
          {/* A new task asks where it runs: one of the projects, or no project at all. The list is
              the picker, so the button itself only opens it. */}
          <DropdownMenu
            open={newTaskOpen}
            onOpenChange={(open) => {
              // The list starts whole each time it opens, whatever was typed into it before.
              if (open) setNewTaskFilter("");
              onNewTaskOpen(open);
            }}
          >
            {/* The whole item opens the picker: the button inside it does not take the trigger's own
                props, and a press anywhere on the row should open it. */}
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
                  // A field in a menu is a row's height, not a composer's: the library's own field
                  // is 44px tall and 16px, which is out of scale beside the rows under it.
                  classNames={{ field: "h-7", input: "text-caption" }}
                  // The menu's own keys would take the letters and the arrows away from the field.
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
        <AnimatedSidebarGroup>
          <CategoryHeading
            label={t("projects")}
            open={projectsOpen}
            onToggle={() => setOpenCategories((current) => ({ ...current, projects: !current.projects }))}
            testId="sidebar-category-projects"
          />
          <AnimatedSidebarGroupContent>
            {!projectsOpen ? null : tree.length === 0 ? (
              tasks.length === 0 ? (
                <p className="px-3 py-2 text-body text-tertiary">{searching ? t("searchNoResults") : t("noSessions")}</p>
              ) : null
            ) : (
              <AISidebar
                items={tree}
                expandedIds={expandedIds}
                onExpandedChange={onExpandedChange}
                movable={false}
                renamable={renamable}
                activeId={sessionId}
                onActiveChange={onOpen}
                onRename={(item, title) => onRename(item.id, title)}
                renderIcon={renderIcon}
                renderAction={renderAction}
                renderMenu={renderMenu}
                ariaLabel={t("projects")}
              />
            )}
          </AnimatedSidebarGroupContent>
        </AnimatedSidebarGroup>
        {/* The tasks that belong to no project: their own category under the projects, each a row of
            its own rather than a folder's child, so they read as a category below the projects. */}
        {tasks.length > 0 && (
          <AnimatedSidebarGroup data-testid="sidebar-tasks">
            <CategoryHeading
              label={t("tasksGroup")}
              open={tasksOpen}
              onToggle={() => setOpenCategories((current) => ({ ...current, tasks: !current.tasks }))}
              testId="sidebar-category-tasks"
            />
            <AnimatedSidebarGroupContent>
              {tasksOpen ? (
                <AISidebar
                  items={tasks}
                  expandedIds={[]}
                  onExpandedChange={() => undefined}
                  movable={false}
                  renamable={renamable}
                  activeId={sessionId}
                  onActiveChange={onOpen}
                  onRename={(item, title) => onRename(item.id, title)}
                  renderIcon={renderIcon}
                  renderAction={renderAction}
                  renderMenu={renderMenu}
                  ariaLabel={t("tasksGroup")}
                />
              ) : null}
            </AnimatedSidebarGroupContent>
          </AnimatedSidebarGroup>
        )}
        {hits.length > 0 && (
          <AnimatedSidebarGroup>
            <AnimatedSidebarGroupLabel className="text-tertiary">{t("searchSessions")}</AnimatedSidebarGroupLabel>
            <AnimatedSidebarGroupContent>
              {/* A search hit is a source of the answer it was found in: the citation row carries the
                  title, the kind of hit and the way into that session. */}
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
