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

import { useMemo, useRef, useState, type JSX } from "react";
import {
  ArrowLeft,
  Bot,
  Brain,
  Cpu,
  Database,
  Globe,
  Keyboard,
  MonitorSmartphone,
  Palette,
  Puzzle,
  Search,
  Server,
  Settings2,
  SquareTerminal,
  UserRound,
  UsersRound,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/motion/button";
import { CommandPalette, type CommandItem } from "@/components/motion/command-palette";
import { TooltipButton } from "@/components/tooltip-button";
import { useFocusReturn } from "@/lib/hooks/use-focus-return";
import { cn } from "@/lib/utils";
import type { Overview, SessionState } from "../api";
import { GeneralPage, AppearancePage, ShortcutsPage } from "./pages/general";
import { ExtensionsPage } from "./pages/extensions";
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
import { settingsCommands } from "./entries";
import { useSettingsStrings } from "./use-settings-strings";

export type SettingsPageId =
  | "general"
  | "personalization"
  | "appearance"
  | "shortcuts"
  | "terminal"
  | "models"
  | "subagents"
  | "team"
  | "memory"
  | "tools"
  | "remote"
  | "computer"
  | "browser"
  | "extensions"
  | "data";

/** The pages, in the order the sidebar shows them. */
const PAGES: { id: SettingsPageId; title: string; lede: string; icon: LucideIcon }[] = [  { id: "general", title: "pageGeneral", lede: "pageGeneralLede", icon: Settings2 },
  { id: "personalization", title: "pagePersonalization", lede: "pagePersonalizationLede", icon: UserRound },
  { id: "appearance", title: "pageAppearance", lede: "pageAppearanceLede", icon: Palette },
  { id: "shortcuts", title: "pageShortcuts", lede: "pageShortcutsLede", icon: Keyboard },
  { id: "terminal", title: "pageTerminal", lede: "pageTerminalLede", icon: SquareTerminal },
  { id: "models", title: "pageModels", lede: "pageModelsLede", icon: Cpu },
  { id: "subagents", title: "pageSubagents", lede: "pageSubagentsLede", icon: Bot },
  { id: "team", title: "pageTeam", lede: "pageTeamLede", icon: UsersRound },
  { id: "memory", title: "pageMemory", lede: "pageMemoryLede", icon: Brain },
  { id: "tools", title: "pageTools", lede: "pageToolsLede", icon: Wrench },
  { id: "remote", title: "pageRemote", lede: "pageRemoteLede", icon: Server },
  { id: "computer", title: "pageComputer", lede: "pageComputerLede", icon: MonitorSmartphone },
  { id: "browser", title: "pageBrowser", lede: "pageBrowserLede", icon: Globe },
  { id: "extensions", title: "pageExtensions", lede: "pageExtensionsLede", icon: Puzzle },
  { id: "data", title: "pageData", lede: "pageDataLede", icon: Database },
];

export interface SettingsWindowProps {
  settings: Record<string, unknown>;
  /** Saves one key; the reason when the service refused it, null when it was saved. */
  change: (key: string, value: unknown, quiet?: boolean) => Promise<string | null>;
  session: SessionState | null;
  overview: Overview | null;
  onClose: () => void;
}

export function SettingsWindow({
  settings,
  change,
  session,
  overview,
  onClose,
}: SettingsWindowProps): JSX.Element {
  const { t } = useSettingsStrings();
  const [page, setPage] = useState<SettingsPageId>("general");
  const current = PAGES.find((row) => row.id === page) ?? PAGES[0];
  const panel = useRef<HTMLDivElement>(null);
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
      <nav
        aria-label={t("settingsSections")}
        className="flex min-h-0 w-56 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border bg-sidebar p-3"
      >
        <div className="mb-1 flex items-center gap-1 px-1">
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
          className="mb-2 w-full justify-start gap-2 font-normal text-tertiary"
        >
          <Search className="size-icon-s" aria-hidden="true" />
          <span className="truncate">{t("settingsSearchPlaceholder")}</span>
        </Button>
        {PAGES.map((row) => (
          <Button
            key={row.id}
            variant="ghost"
            size="sm"
            data-testid={`settings-page-${row.id}`}
            aria-current={page === row.id ? "page" : undefined}
            className={cn("w-full justify-start gap-2", page === row.id && "bg-sidebar-accent text-foreground")}
            onClick={() => setPage(row.id)}
          >
            <row.icon className="size-icon-s" aria-hidden="true" />
            <span className="truncate">{t(row.title)}</span>
          </Button>
        ))}
      </nav>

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
        <div
          className={cn("min-h-0 flex-1 px-5 py-4", page === "models" ? "flex overflow-y-auto" : "overflow-y-auto")}
          // The page's own scroller: an editor that opens or closes puts its position back here.
          data-settings-scroll
          style={{ scrollbarGutter: "stable" }}
        >
          <div className={cn("mx-auto flex w-full flex-col gap-4", page === "models" || page === "personalization" ? "md:min-h-[32rem] md:min-w-0 md:flex-1" : "max-w-3xl")}>
            {page === "general" ? <GeneralPage settings={settings} change={change} /> : null}
            {page === "personalization" ? <PersonalizationPage /> : null}
            {page === "appearance" ? <AppearancePage settings={settings} change={change} /> : null}
            {page === "shortcuts" ? <ShortcutsPage settings={settings} change={change} /> : null}
            {page === "terminal" ? <TerminalPage settings={settings} change={change} /> : null}
            {page === "models" ? <ModelsPage settings={settings} change={change} session={session} /> : null}
            {page === "subagents" ? <SubagentsPage settings={settings} change={change} /> : null}
            {page === "team" ? <TeamPage /> : null}
            {page === "memory" ? (
              <MemoryPage projects={overview?.projects ?? []} current={session?.cwd ?? overview?.cwd ?? ""} />
            ) : null}
            {page === "tools" ? <ToolsPage session={session} settings={settings} change={change} /> : null}
            {page === "remote" ? <RemotePage /> : null}
            {page === "computer" ? <ComputerPage settings={settings} change={change} /> : null}
            {page === "browser" ? <BrowserPage settings={settings} change={change} /> : null}
            {page === "extensions" ? <ExtensionsPage /> : null}
            {page === "data" ? <DataPage overview={overview} settings={settings} session={session} /> : null}
          </div>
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
