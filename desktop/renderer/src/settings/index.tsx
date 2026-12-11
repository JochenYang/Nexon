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

import { useRef, useState, type JSX } from "react";
import {
  ArrowLeft,
  Bot,
  Brain,
  Cpu,
  Database,
  Keyboard,
  Palette,
  Puzzle,
  Settings2,
  SquareTerminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/motion/button";
import { TooltipButton } from "@/components/tooltip-button";
import { useFocusReturn } from "@/lib/hooks/use-focus-return";
import { cn } from "@/lib/utils";
import type { Overview, SessionState } from "../api";
import { GeneralPage, AppearancePage, ShortcutsPage } from "./pages/general";
import { ExtensionsPage } from "./pages/extensions";
import { MemoryPage } from "./pages/memory";
import { ModelsPage } from "./pages/models";
import { SubagentsPage } from "./pages/subagents";
import { TerminalPage } from "./pages/terminal";
import { DataPage, ToolsPage } from "./pages/tools";
import { useSettingsStrings } from "./use-settings-strings";

export type SettingsPageId =
  | "general"
  | "appearance"
  | "shortcuts"
  | "terminal"
  | "models"
  | "subagents"
  | "memory"
  | "tools"
  | "extensions"
  | "data";

/** The pages, in the order the sidebar shows them. */
const PAGES: { id: SettingsPageId; title: string; lede: string; icon: LucideIcon }[] = [
  { id: "general", title: "pageGeneral", lede: "pageGeneralLede", icon: Settings2 },
  { id: "appearance", title: "pageAppearance", lede: "pageAppearanceLede", icon: Palette },
  { id: "shortcuts", title: "pageShortcuts", lede: "pageShortcutsLede", icon: Keyboard },
  { id: "terminal", title: "pageTerminal", lede: "pageTerminalLede", icon: SquareTerminal },
  { id: "models", title: "pageModels", lede: "pageModelsLede", icon: Cpu },
  { id: "subagents", title: "pageSubagents", lede: "pageSubagentsLede", icon: Bot },
  { id: "memory", title: "pageMemory", lede: "pageMemoryLede", icon: Brain },
  { id: "tools", title: "pageTools", lede: "pageToolsLede", icon: Wrench },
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
        className="flex w-56 shrink-0 flex-col gap-1 border-r border-border bg-sidebar p-3"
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
          <div className={cn("mx-auto flex w-full flex-col gap-4", page === "models" ? "md:min-h-[32rem] md:min-w-0 md:flex-1" : "max-w-3xl")}>
            {page === "general" ? <GeneralPage settings={settings} change={change} /> : null}
            {page === "appearance" ? <AppearancePage settings={settings} change={change} /> : null}
            {page === "shortcuts" ? <ShortcutsPage settings={settings} change={change} /> : null}
            {page === "terminal" ? <TerminalPage settings={settings} change={change} /> : null}
            {page === "models" ? <ModelsPage settings={settings} change={change} session={session} /> : null}
            {page === "subagents" ? <SubagentsPage settings={settings} change={change} /> : null}
            {page === "memory" ? (
              <MemoryPage projects={overview?.projects ?? []} current={session?.cwd ?? overview?.cwd ?? ""} />
            ) : null}
            {page === "tools" ? <ToolsPage session={session} settings={settings} change={change} /> : null}
            {page === "extensions" ? <ExtensionsPage /> : null}
            {page === "data" ? <DataPage overview={overview} settings={settings} /> : null}
          </div>
        </div>
      </div>
    </div>
  );
}
