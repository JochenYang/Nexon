"use client";

/**
 * The settings window: one window with a sidebar of pages, each page a title, a line on what it is
 * for, and its settings as rows grouped into cards. A narrow window swaps the sidebar for a section
 * picker above the content.
 *
 * It is a page, not a dialog: it fills the window under the title bar and leaves the title bar in
 * use, so the window's own controls keep working while settings are open. Nothing is trapped: Tab
 * walks out of the page into the title bar and back in, as it does across any two regions.
 */

import { Fragment, useEffect, useMemo, useRef, useState, type JSX } from "react";
import {
  Archive,
  ArrowLeft,
  BarChart3,
  Bell,
  BookOpen,
  Bot,
  Brain,
  Cpu,
  Globe,
  Keyboard,
  MonitorSmartphone,
  Palette,
  Puzzle,
  RefreshCw,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  SquareTerminal,
  Upload,
  UserRound,
  UsersRound,
  Webhook,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/motion/button";
import { CommandPalette, type CommandItem } from "@/components/motion/command-palette";
import { TooltipButton } from "@/components/tooltip-button";
import { OverlayScrollbar } from "@/components/overlay-scrollbar";
import { useFocusReturn } from "@/lib/hooks/use-focus-return";
import { cn } from "@/lib/utils";
import type { Overview, SessionState } from "../api";
import { GeneralPage, UpdatesPage, AppearancePage, ShortcutsPage } from "./pages/general";
import { NotificationsPage } from "./pages/notifications";
import { ExtensionsPage, WebNetworkPage } from "./pages/extensions";
import { MemoryPage } from "./pages/memory";
import { ModelsPage } from "./pages/models";
import { SubagentsPage } from "./pages/subagents";
import { TeamPage } from "./pages/team";
import { TerminalPage } from "./pages/terminal";
import { DataPage, ToolsPage } from "./pages/tools";
import { RemotePage } from "./pages/remote";
import { ComputerPage } from "./pages/computer";
import { BrowserPage } from "./pages/browser";
import { PersonalizationPage } from "./pages/personalization";
import { UsagePage } from "./pages/usage";
import { settingsCommands } from "./entries";
import { useSettingsStrings } from "./use-settings-strings";

export type SettingsPageId =
  | "general"
  | "appearance"
  | "shortcuts"
  | "terminal"
  | "updates"
  | "notifications"
  | "models"
  | "subagents"
  | "team"
  | "personalization"
  | "memory"
  | "browser"
  | "computer"
  | "remote"
  | "mcp"
  | "tools"
  | "skills"
  | "hooks"
  | "permissions"
  | "web"
  | "plugins"
  | "usage"
  | "sessions"
  | "import"
  | "advanced";

/** The pages, in the order the sidebar shows them, grouped under section titles. */
const PAGES: { id: SettingsPageId; title: string; lede: string; icon: LucideIcon; section: string }[] = [
  { id: "general", title: "pageGeneral", lede: "pageGeneralLede", icon: Settings2, section: "sectionBasics" },
  { id: "appearance", title: "pageAppearance", lede: "pageAppearanceLede", icon: Palette, section: "sectionBasics" },
  { id: "notifications", title: "pageNotifications", lede: "pageNotificationsLede", icon: Bell, section: "sectionBasics" },
  { id: "shortcuts", title: "pageShortcuts", lede: "pageShortcutsLede", icon: Keyboard, section: "sectionBasics" },
  { id: "terminal", title: "pageTerminal", lede: "pageTerminalLede", icon: SquareTerminal, section: "sectionBasics" },
  { id: "updates", title: "pageUpdates", lede: "pageUpdatesLede", icon: RefreshCw, section: "sectionBasics" },

  { id: "models", title: "pageModels", lede: "pageModelsLede", icon: Cpu, section: "sectionModels" },
  { id: "subagents", title: "pageSubagents", lede: "pageSubagentsLede", icon: Bot, section: "sectionModels" },
  { id: "team", title: "pageTeam", lede: "pageTeamLede", icon: UsersRound, section: "sectionModels" },

  { id: "personalization", title: "pagePersonalization", lede: "pagePersonalizationLede", icon: UserRound, section: "sectionContext" },
  { id: "memory", title: "pageMemory", lede: "pageMemoryLede", icon: Brain, section: "sectionContext" },

  { id: "browser", title: "pageBrowser", lede: "pageBrowserLede", icon: Globe, section: "sectionCapabilities" },
  { id: "computer", title: "pageComputer", lede: "pageComputerLede", icon: MonitorSmartphone, section: "sectionCapabilities" },
  { id: "remote", title: "pageRemote", lede: "pageRemoteLede", icon: Server, section: "sectionCapabilities" },

  { id: "tools", title: "pageTools", lede: "pageToolsLede", icon: Wrench, section: "sectionTools" },
  { id: "skills", title: "pageSkills", lede: "pageSkillsLede", icon: BookOpen, section: "sectionTools" },
  { id: "plugins", title: "pagePlugins", lede: "pagePluginsLede", icon: Puzzle, section: "sectionTools" },
  { id: "mcp", title: "pageMcp", lede: "pageMcpLede", icon: Server, section: "sectionTools" },
  { id: "hooks", title: "pageHooks", lede: "pageHooksLede", icon: Webhook, section: "sectionTools" },
  { id: "web", title: "pageWeb", lede: "pageWebLede", icon: Globe, section: "sectionTools" },
  { id: "permissions", title: "pagePermissions", lede: "pagePermissionsLede", icon: ShieldCheck, section: "sectionTools" },

  { id: "usage", title: "pageUsage", lede: "pageUsageLede", icon: BarChart3, section: "sectionData" },
  { id: "sessions", title: "pageSessions", lede: "pageSessionsLede", icon: Archive, section: "sectionData" },
  { id: "import", title: "pageImport", lede: "pageImportLede", icon: Upload, section: "sectionData" },
  { id: "advanced", title: "pageAdvanced", lede: "pageAdvancedLede", icon: SlidersHorizontal, section: "sectionData" },
];

export interface SettingsWindowProps {
  settings: Record<string, unknown>;
  /** Saves one key; the reason when the service refused it, null when it was saved. */
  change: (key: string, value: unknown, quiet?: boolean) => Promise<string | null>;
  session: SessionState | null;
  overview: Overview | null;
  onClose: () => void;
  onSessionPatch?: (patch: Partial<SessionState>) => void;
  onOpenSession?: (id: string) => void;
  /** Optional page to open directly (e.g. "updates" from the tray menu). */
  initialPage?: SettingsPageId;
  /** Incremented whenever the shell requests switching to `initialPage` again. */
  initialPageNonce?: number;
}

export function SettingsWindow({
  settings,
  change,
  session,
  overview,
  onClose,
  onSessionPatch,
  onOpenSession,
  initialPage,
  initialPageNonce,
}: SettingsWindowProps): JSX.Element {
  const { t } = useSettingsStrings();
  const [page, setPage] = useState<SettingsPageId>(initialPage ?? "general");
  useEffect(() => {
    if (initialPage) setPage(initialPage);
  }, [initialPage, initialPageNonce]);
  const current = PAGES.find((row) => row.id === page) ?? PAGES[0];
  const panel = useRef<HTMLDivElement>(null);
  const navScrollRef = useRef<HTMLElement>(null);
  const contentScrollRef = useRef<HTMLDivElement>(null);
  /** Whether the search over every setting is open; its own shortcut and this button open it. */
  const [searchOpen, setSearchOpen] = useState(false);
  // Every setting of every page as one command, grouped under its page. A setting on a page that
  // is not open is found the same as one that is.
  const searchItems = useMemo<CommandItem[]>(() => settingsCommands(t).map((row) => ({
    id: `${row.page}:${row.key}`,
    label: row.label,
    group: row.group,
    keywords: row.keywords,
    icon: PAGES.find((rowOfPage) => rowOfPage.id === row.page)?.icon,
    onSelect: () => setPage(row.page),
  })), [t]);

  // The page takes focus when it opens, so typing at once works, and hands it back to what held it
  // before. It is one region of the window, not a layer above it, so it registers no trap and takes
  // no Escape of its own: a menu or a select opened from here still closes first, and the page's
  // shortcut (Ctrl+,) or its back button closes the page.
  useFocusReturn(panel);

  return (
    <div
      ref={panel}
      tabIndex={-1}
      data-testid="settings-page"
      // Laid over the workspace from edge to edge of the area under the title bar.
      className="absolute inset-0 z-20 flex min-h-0 min-w-0 overflow-hidden bg-card outline-none"
      aria-label={t("settingsTitle")}
    >
      <aside className="flex min-h-0 w-56 shrink-0 flex-col border-r border-border bg-sidebar">
        <div className="shrink-0 space-y-2 p-3 pb-2.5">
          <div className="flex items-center gap-1 px-0.5">
            <TooltipButton
              label={t("backToWorkspace")}
              variant="ghost"
              size="icon"
              data-testid="settings-back"
              onClick={onClose}
              className="size-7 rounded-md"
            >
              <ArrowLeft className="size-icon-s" aria-hidden="true" />
            </TooltipButton>
            <p className="min-w-0 truncate text-body font-medium text-foreground">{t("settingsTitle")}</p>
          </div>
          <Button
            variant="outline"
            size="sm"
            data-testid="settings-search"
            aria-label={t("settingsSearchPlaceholder")}
            onClick={() => setSearchOpen(true)}
            className="h-8 w-full shrink-0 justify-start gap-2 rounded-full bg-background px-3 text-caption font-normal text-tertiary hover:bg-hover"
          >
            <Search className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t("settingsSearchPlaceholder")}</span>
          </Button>
        </div>
        <div className="relative min-h-0 flex-1">
          <nav
            ref={navScrollRef}
            aria-label={t("settingsSections")}
            className="scrollbar-hide flex h-full flex-col gap-0.5 overflow-y-auto px-2.5 pb-3 pt-1"
          >
            {PAGES.map((row, index) => {
              const previous = index > 0 ? PAGES[index - 1] : null;
              const showSection = previous === null || previous.section !== row.section;
              return (
                <Fragment key={row.id}>
                  {showSection ? (
                    <p
                      className="mt-3 px-2 pb-1 text-body font-semibold tracking-normal text-foreground first:mt-0"
                      data-testid={`settings-section-${row.section}`}
                    >
                      {t(row.section)}
                    </p>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid={`settings-page-${row.id}`}
                    aria-current={page === row.id ? "page" : undefined}
                    className={cn("h-7 w-full shrink-0 justify-start gap-2 rounded-md px-2", page === row.id && "bg-sidebar-accent text-foreground")}
                    onClick={() => setPage(row.id)}
                  >
                    <row.icon className="size-icon-s" aria-hidden="true" />
                    <span className="truncate">{t(row.title)}</span>
                  </Button>
                </Fragment>
              );
            })}
          </nav>
          <OverlayScrollbar targetRef={navScrollRef} />
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-start gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 className="font-serif text-title">{t(current.title)}</h2>
            <p className="text-caption text-muted-foreground">{t(current.lede)}</p>
          </div>
        </header>

        {/* The providers page is a workspace of its own: it fills the panel and scrolls inside it.
            A window too small for that, narrow or short, scrolls the page as the others do. The
            gutter is kept whether or not the page overflows: a scrollbar that comes and goes with
            the content's height would move every row's right-hand buttons sideways each time an
            editor opens or closes. */}
        <div className="relative min-h-0 flex-1">
          <div
            ref={contentScrollRef}
            className={cn("scrollbar-hide h-full px-5 py-4", page === "models" ? "flex overflow-y-auto" : "overflow-y-auto")}
            // The page's own scroller: an editor that opens or closes puts its position back here.
            data-settings-scroll
          >
            <div className={cn("mx-auto flex w-full flex-col gap-4", page === "models" || page === "personalization" ? "md:min-h-[32rem] md:min-w-0 md:flex-1" : page === "usage" ? "max-w-4xl" : "max-w-3xl")}>
              {page === "general" ? <GeneralPage settings={settings} change={change} /> : null}
              {page === "updates" ? <UpdatesPage settings={settings} change={change} /> : null}
              {page === "notifications" ? <NotificationsPage settings={settings} change={change} /> : null}
              {page === "personalization" ? <PersonalizationPage /> : null}
              {page === "appearance" ? <AppearancePage settings={settings} change={change} /> : null}
              {page === "shortcuts" ? <ShortcutsPage settings={settings} change={change} /> : null}
              {page === "terminal" ? <TerminalPage settings={settings} change={change} /> : null}
              {page === "models" ? <ModelsPage settings={settings} change={change} session={session} onSessionPatch={onSessionPatch} /> : null}
              {page === "subagents" ? <SubagentsPage settings={settings} change={change} /> : null}
              {page === "team" ? <TeamPage /> : null}
              {page === "memory" ? (
                <MemoryPage
                  projects={overview?.projects ?? []}
                  current={session?.cwd ?? overview?.cwd ?? ""}
                  settings={settings}
                  change={change}
                />
              ) : null}
              {page === "mcp" ? <ToolsPage session={session} settings={settings} change={change} section="mcp" /> : null}
              {page === "tools" ? <ToolsPage session={session} settings={settings} change={change} section="tools" /> : null}
              {page === "skills" ? <ToolsPage session={session} settings={settings} change={change} section="skills" /> : null}
              {page === "hooks" ? <ToolsPage session={session} settings={settings} change={change} section="hooks" /> : null}
              {page === "permissions" ? <ToolsPage session={session} settings={settings} change={change} section="permissions" /> : null}
              {page === "remote" ? <RemotePage /> : null}
              {page === "computer" ? <ComputerPage settings={settings} change={change} /> : null}
              {page === "browser" ? <BrowserPage settings={settings} change={change} /> : null}
              {page === "web" ? <WebNetworkPage /> : null}
              {page === "plugins" ? <ExtensionsPage /> : null}
              {page === "usage" ? <UsagePage onOpenSession={onOpenSession} /> : null}
              {page === "sessions" ? <DataPage overview={overview} settings={settings} session={session} change={change} section="sessions" /> : null}
              {page === "import" ? <DataPage overview={overview} settings={settings} session={session} change={change} section="import" /> : null}
              {page === "advanced" ? <DataPage overview={overview} settings={settings} session={session} change={change} section="advanced" /> : null}
            </div>
          </div>
          <OverlayScrollbar targetRef={contentScrollRef} />
        </div>
      </div>
      {/* The search is a palette of its own, so it can list a setting from any page and open that
          page; `f` is find-in-settings, and the page's own Ctrl+, keeps closing the page. */}
      <CommandPalette
        items={searchItems}
        shortcut="f"
        open={searchOpen}
        onOpenChange={setSearchOpen}
        labels={{ placeholder: t("settingsSearchPlaceholder"), empty: t("settingsSearchEmpty"), dialog: t("settingsTitle") }}
      />
    </div>
  );
}
