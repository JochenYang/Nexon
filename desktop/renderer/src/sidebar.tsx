"use client";

/**
 * The app's sidebar, put together from beUI's agent sidebar (beui.dev/components/agents/ai-sidebar):
 * the actions on top, then one tree in which a folder row is a project and a file row a conversation.
 */

import {
  Archive,
  CalendarClock,
  Download,
  FolderMinus,
  FolderOpen,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  SquarePen,
  Trash2,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  AISidebar,
  type SidebarResource,
  type SidebarResourceMenuControls,
} from "@/components/agents/ai-sidebar";
import { ResourceMenuAction } from "@/components/agents/ai-sidebar/resource-menu-action";
import { CitationList } from "@/components/agents/citations";
import { TooltipButton } from "@/components/tooltip-button";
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
import { type Overview, type ProjectGroup, type SessionRow } from "./api";
import { useI18n } from "./i18n";

export interface SidebarProps {
  overview: Overview | null;
  /** The open conversation; its row is the tree's selected one. */
  sessionId: string | null;
  /** Whether the scheduled tasks page is showing, so its row reads as the current one. */
  schedulesOpen: boolean;
  search: string;
  onSearch: (value: string) => void;
  /** Full-text hits for the search, listed under the tree. */
  hits: { sessionId: string; title: string; snippet: string; kind: string }[];
  /** The width the sidebar was last dragged to, and where a new one goes. */
  width: number;
  onWidth: (next: number) => void;
  onNew: () => void;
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

export function Sidebar({
  overview,
  sessionId,
  schedulesOpen,
  search,
  onSearch,
  hits,
  width,
  onWidth,
  onNew,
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

  const { tree, rows, folders, parentOf } = useMemo(() => {
    const rows = new Map<string, SessionRow>();
    const folders = new Map<string, string | null>();
    const parentOf = new Map<string, string>();
    const tree: SidebarResource[] = [];
    if (overview) {
      // The conversations that belong to no project come first: that is the folder a new
      // conversation starts in. A project stays listed while it has no conversation, so one can be
      // started in it from its row; a search hides every folder without a hit.
      // A project with a pinned conversation moves to the front: pinning is the one way to keep
      // something at hand, and it lifts the whole project with it.
      const groups = [overview.no_project, ...overview.projects].sort((a, b) =>
        Number(b.sessions.some((row) => row.pinned)) - Number(a.sessions.some((row) => row.pinned)));
      for (const group of groups) {
        const name = group.path === null ? t("noProject") : group.name;
        const id = projectKey(group);
        for (const row of group.sessions) {
          rows.set(row.id, row);
          parentOf.set(row.id, id);
        }
        const children = group.sessions
          .filter((row) => !needle || row.title.toLowerCase().includes(needle) || name.toLowerCase().includes(needle))
          .map((row): SidebarResource => ({ id: row.id, label: row.title || t("newConversation"), kind: "file" }));
        if (children.length === 0 && (needle || group.path === null)) continue;
        folders.set(id, group.path);
        tree.push({ id, label: name, kind: "project", children });
      }
    }
    return { tree, rows, folders, parentOf };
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

  /** A project row's own button, beside its menu: a new conversation in that project. */
  const renderAction = useCallback((item: SidebarResource) => {
    const cwd = folders.get(item.id);
    if (cwd === undefined) return null;
    return (
      <TooltipButton label={t("newInProject")} variant="ghost" size="icon" side="top"
        data-testid={`project-new-${item.id}`} aria-label={t("newInProject")}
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
            {/* The conversations are not listed without a project, so leaving is offered apart. */}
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
    [armedDelete, armDelete, folders, onCreateIn, onDelete, onExport, onFlag, onOpen, onRemoveProject, rows, t],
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
          <AnimatedSidebarMenuItem data-testid="nav-new">
            <AnimatedSidebarMenuButton icon={<SquarePen className="size-icon-s" />} onSelect={onNew}>
              {t("newConversation")}
            </AnimatedSidebarMenuButton>
          </AnimatedSidebarMenuItem>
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
          leftIcon={<Search className="size-icon-s" />}
          classNames={{ field: "h-8" }}
        />
      </AnimatedSidebarHeader>
      <AnimatedSidebarContent>
        <AnimatedSidebarGroup>
          <AnimatedSidebarGroupLabel className="text-tertiary">{t("projects")}</AnimatedSidebarGroupLabel>
          <AnimatedSidebarGroupContent>
            {tree.length === 0 ? (
              <p className="px-3 py-2 text-body text-tertiary">{searching ? t("searchNoResults") : t("noSessions")}</p>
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
