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
import { motion } from "motion/react";
import {
  Archive,
  ArrowLeft,
  BarChart3,
  Bell,
  BookOpen,
  Bot,
  Brain,
  Briefcase,
  Cpu,
  Database,
  Globe,
  Keyboard,
  MonitorSmartphone,
  Palette,
  Plug,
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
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
import { CodeIndexPage } from "./pages/code-index";
import { PersonalizationPage } from "./pages/personalization";
import { UsagePage } from "./pages/usage";
import { ConnectorsPage } from "./pages/connectors";
import { WorkModePage } from "./pages/work-mode";
import { settingsCommands } from "./entries";
import { findSettingRow, flashSettingRow, type HighlightHandle } from "./locate";
import { useSettingsStrings } from "./use-settings-strings";
import { projectOverrideKeys, settingDisplayLabel } from "./overrides";

export type SettingsPageId =
  | "general"
  | "work-mode"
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
  | "code-index"
  | "connectors"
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
  { id: "work-mode", title: "pageWorkMode", lede: "pageWorkModeLede", icon: Briefcase, section: "sectionBasics" },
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
  { id: "code-index", title: "pageCodeIndex", lede: "pageCodeIndexLede", icon: Database, section: "sectionCapabilities" },

  { id: "tools", title: "pageTools", lede: "pageToolsLede", icon: Wrench, section: "sectionTools" },
  { id: "skills", title: "pageSkills", lede: "pageSkillsLede", icon: BookOpen, section: "sectionTools" },
  { id: "plugins", title: "pagePlugins", lede: "pagePluginsLede", icon: Puzzle, section: "sectionTools" },
  { id: "connectors", title: "pageConnectors", lede: "pageConnectorsLede", icon: Plug, section: "sectionCapabilities" },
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
  /** Re-reads the whole settings snapshot from the service. */
  reloadSettings?: () => Promise<void>;
  session: SessionState | null;
  overview: Overview | null;
  onClose: () => void;
  onOpenSession?: (id: string) => void;
  /** Optional page to open directly (e.g. "updates" from the tray menu). */
  initialPage?: SettingsPageId;
  /** Incremented whenever the shell requests switching to `initialPage` again. */
  initialPageNonce?: number;
  /** Optional inner tab of the initial page (for example "providers" on the models page). */
  initialTab?: string;
  /** Removes one setting from the folder's `.nexon/settings.json`; the reason when it failed. */
  restoreOverride?: (key: string) => Promise<string | null>;
  /** Closes settings and reopens the full-screen work mode onboarding. */
  onReplayOnboarding?: () => void;
}

export function SettingsWindow({
  settings,
  change,
  reloadSettings,
  session,
  overview,
  onClose,
  onOpenSession,
  initialPage,
  initialPageNonce,
  initialTab,
  restoreOverride,
  onReplayOnboarding,
}: SettingsWindowProps): JSX.Element {
  const { t } = useSettingsStrings();
  const [page, setPage] = useState<SettingsPageId>(initialPage ?? "general");
  /** Hovered settings page row, so one shared pill glides between the rows. */
  const [hoverNav, setHoverNav] = useState<SettingsPageId | null>(null);
  const [deepLinkTab, setDeepLinkTab] = useState<string | undefined>(initialTab);
  /** Where a setting search result points inside the page, for the row scroll/highlight. */
  const [focusRequest, setFocusRequest] = useState<{
    page: SettingsPageId;
    label: string;
    within?: string;
    tab?: string;
    nonce: number;
  } | null>(null);
  useEffect(() => {
    if (initialPage) {
      setFocusRequest(null);
      setDeepLinkTab(initialTab);
      setPage(initialPage);
    }
  }, [initialPage, initialPageNonce, initialTab]);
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
    onSelect: () => {
      setPage(row.page);
      setFocusRequest({
        page: row.page,
        label: t(row.key),
        ...(row.within ? { within: t(row.within) } : {}),
        ...(row.tab ? { tab: row.tab } : {}),
        nonce: Date.now(),
      });
    },
  })), [t]);

  // A trusted folder's `.nexon/settings.json` may override some settings; show that fact and any
  // problems with that file above the pages rather than hiding them.
  const folderSources = settings.settings_sources && typeof settings.settings_sources === "object" && !Array.isArray(settings.settings_sources)
    ? settings.settings_sources as Record<string, unknown>
    : {};
  const overrideKeys = projectOverrideKeys(folderSources);
  const folderOverrides = overrideKeys.length;
  const [overrideFailure, setOverrideFailure] = useState<string | null>(null);
  const [restoringOverride, setRestoringOverride] = useState<string | null>(null);
  const restoreOne = async (key: string) => {
    if (!restoreOverride || restoringOverride) return;
    setRestoringOverride(key);
    setOverrideFailure(null);
    try {
      const reason = await restoreOverride(key);
      if (reason) setOverrideFailure(reason);
    } finally {
      setRestoringOverride(null);
    }
  };
  const folderDiagnostics = Array.isArray(settings.settings_diagnostics)
    ? (settings.settings_diagnostics as unknown[]).filter((value): value is string => typeof value === "string")
    : [];

  const changePage = (next: SettingsPageId) => {
    setFocusRequest(null);
    setDeepLinkTab(undefined);
    setPage(next);
  };
  // A deep link or a search result carrying a tab asks that page to switch to it once it mounts.
  const tabRequest = focusRequest?.page === page && focusRequest.tab
    ? { tab: focusRequest.tab, nonce: focusRequest.nonce }
    : deepLinkTab && page === "models" && !focusRequest
      ? { tab: deepLinkTab, nonce: initialPageNonce ?? 0 }
      : undefined;

  // Keep the active page visible in the sidebar when a search result switches to a page far down.
  useEffect(() => {
    const nav = navScrollRef.current;
    if (!nav) return;
    nav.querySelector<HTMLElement>(`[data-testid="settings-page-${page}"]`)?.scrollIntoView({ block: "nearest" });
  }, [page]);

  // A search result opens its page and then finds the setting on that page; the page may need a
  // frame to mount and switch a tab, so retry a bounded number of frames before giving up.
  useEffect(() => {
    if (!focusRequest || focusRequest.page !== page) return;
    let cancelled = false;
    let timeout: number | undefined;
    let handle: HighlightHandle | null = null;
    let tries = 0;
    const locate = () => {
      if (cancelled) return;
      const root = contentScrollRef.current;
      if (root) {
        const row = findSettingRow(root, { label: focusRequest.label, ...(focusRequest.within ? { within: focusRequest.within } : {}) });
        if (row) {
          handle = flashSettingRow(row);
          row.scrollIntoView({ block: "center", behavior: "smooth" });
          return;
        }
      }
      if (tries < 30) {
        tries += 1;
        timeout = window.setTimeout(locate, 50);
      }
    };
    const frame = requestAnimationFrame(locate);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      if (timeout !== undefined) window.clearTimeout(timeout);
      handle?.cancel();
    };
  }, [focusRequest, page, tabRequest?.nonce]);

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
      <aside className="hidden min-h-0 w-56 shrink-0 flex-col border-r border-border bg-sidebar md:flex">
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
            onMouseLeave={() => setHoverNav(null)}
            className="scrollbar-hide flex h-full flex-col gap-0.5 overflow-y-auto px-2.5 pb-3 pt-1"
          >
            {PAGES.map((row, index) => {
              const previous = index > 0 ? PAGES[index - 1] : null;
              const showSection = previous === null || previous.section !== row.section;
              return (
                <Fragment key={row.id}>
                  {showSection ? (
                    <p
                      className="mt-3 px-2 pb-1 text-caption font-semibold tracking-normal text-muted-foreground first:mt-0"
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
                    onMouseEnter={() => setHoverNav(row.id)}
                    className={cn(
                      "settings-nav-item relative isolate h-8 w-full shrink-0 justify-start gap-2 rounded-md px-2",
                      page === row.id ? "bg-sidebar-accent text-foreground hover:bg-sidebar-accent" : "hover:bg-transparent",
                    )}
                    onClick={() => changePage(row.id)}
                  >
                    {page !== row.id && hoverNav === row.id ? (
                      <motion.span
                        layoutId="settings-nav-hover"
                        transition={{ type: "spring", stiffness: 420, damping: 34 }}
                        className="absolute inset-0 -z-10 rounded-md bg-foreground/[0.07]"
                        aria-hidden="true"
                      />
                    ) : null}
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
        <header className="flex flex-col gap-3 border-b border-border px-5 py-4 md:flex-row md:items-start">
          <div className="flex w-full items-center gap-2 md:hidden">
            <TooltipButton
              label={t("backToWorkspace")}
              variant="ghost"
              size="icon"
              data-testid="settings-back-narrow"
              onClick={onClose}
              className="size-7 shrink-0 rounded-md"
            >
              <ArrowLeft className="size-icon-s" aria-hidden="true" />
            </TooltipButton>
            <Select value={page} onValueChange={(value) => changePage(value as SettingsPageId)}>
              <SelectTrigger compact className="min-w-0 flex-1" aria-label={t("settingsSections")} data-testid="settings-narrow-picker">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PAGES.map((row) => (
                  <SelectItem key={row.id} value={row.id}>{t(row.section)} · {t(row.title)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <TooltipButton
              label={t("settingsSearchPlaceholder")}
              variant="outline"
              size="icon"
              data-testid="settings-search-narrow"
              onClick={() => setSearchOpen(true)}
              className="size-7 shrink-0 rounded-full"
            >
              <Search className="size-3.5" aria-hidden="true" />
            </TooltipButton>
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-serif text-title">{t(current.title)}</h2>
            <p className="text-caption text-muted-foreground">{t(current.lede)}</p>
          </div>
        </header>
        {folderOverrides > 0 || folderDiagnostics.length > 0 ? (
          <div
            data-testid="settings-folder-note"
            className="mx-5 mt-3 rounded-lg border border-border bg-muted/40 px-3 py-2 text-caption text-muted-foreground"
          >
            {folderOverrides > 0 ? (
              <div data-testid="settings-folder-overrides">
                <p>{t("settingsFromFolder", { count: folderOverrides })}</p>
                <ul className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {overrideKeys.map((key) => (
                    <li
                      key={key}
                      className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-caption text-foreground"
                      data-testid={`settings-override-${key}`}
                    >
                      <span className="rounded-full bg-muted px-1.5 text-caption text-muted-foreground">
                        {t("settingsSourceFolder")}
                      </span>
                      <span className="max-w-48 truncate" data-testid={`settings-override-label-${key}`}>
                        {settingDisplayLabel(key, (label) => t(label))}
                      </span>
                      {restoreOverride ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid={`settings-restore-override-${key}`}
                          disabled={restoringOverride !== null}
                          onClick={() => void restoreOne(key)}
                          className="h-5 px-1.5 text-caption"
                        >
                          {t("settingsRestoreInherited")}
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {overrideFailure ? (
                  <p role="alert" data-testid="settings-override-error" className="mt-1 text-pen-pink">{overrideFailure}</p>
                ) : null}
              </div>
            ) : null}
            {folderDiagnostics.length > 0 ? (
              <div data-testid="settings-folder-diagnostics" className="mt-1">
                <p className="font-medium text-pen-orange">{t("settingsDiagnostics")}</p>
                <ul className="mt-0.5 list-disc pl-4">
                  {folderDiagnostics.map((line, index) => (
                    <li key={`${index}-${line}`} className="break-words">{line}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* The providers page is a workspace of its own: it fills the panel and scrolls inside it.
            A window too small for that, narrow or short, scrolls the page as the others do. The
            gutter is kept whether or not the page overflows: a scrollbar that comes and goes with
            the content's height would move every row's right-hand buttons sideways each time an
            editor opens or closes. */}
        <div className="relative min-h-0 flex-1">
          <div
            ref={contentScrollRef}
            className={cn("scrollbar-hide h-full px-5 py-4", page === "models" ? "flex items-start overflow-y-auto" : "overflow-y-auto")}
            // The page's own scroller: an editor that opens or closes puts its position back here.
            data-settings-scroll
          >
            <div className={cn("mx-auto flex w-full flex-col gap-4", page === "models" || page === "personalization" ? "md:min-h-[32rem] md:min-w-0 md:flex-1" : page === "usage" || page === "subagents" ? "max-w-4xl" : "max-w-3xl")}>
              {page === "general" ? <GeneralPage settings={settings} change={change} /> : null}
              {page === "work-mode" ? <WorkModePage settings={settings} change={change} onReplayOnboarding={onReplayOnboarding} /> : null}
              {page === "connectors" ? <ConnectorsPage settings={settings} change={change} /> : null}
              {page === "updates" ? <UpdatesPage settings={settings} change={change} /> : null}
              {page === "notifications" ? <NotificationsPage settings={settings} change={change} /> : null}
              {page === "personalization" ? <PersonalizationPage /> : null}
              {page === "appearance" ? <AppearancePage settings={settings} change={change} /> : null}
              {page === "shortcuts" ? <ShortcutsPage settings={settings} change={change} /> : null}
              {page === "terminal" ? <TerminalPage settings={settings} change={change} /> : null}
              {page === "models" ? <ModelsPage settings={settings} change={change} session={session} tabRequest={tabRequest} /> : null}
              {page === "subagents" ? <SubagentsPage settings={settings} change={change} reloadSettings={reloadSettings} /> : null}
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
              {page === "code-index" ? <CodeIndexPage settings={settings} change={change} session={session} overview={overview} /> : null}
              {page === "computer" ? <ComputerPage settings={settings} change={change} session={session} /> : null}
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
