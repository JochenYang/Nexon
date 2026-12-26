import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Copy, Minus, PanelLeftClose, PanelLeftOpen, PanelRight, Square, SquareTerminal, X } from "lucide-react";
import { BrandMark } from "./Brand";
import { useI18n } from "./i18n";
import { panelAccelerator, usePanels } from "./panels";
import { TooltipButton } from "./components/tooltip-button";
import { Button } from "@/components/motion/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import { cn } from "@/lib/utils";

export interface BrowserExtensionStatus {
  port: number;
  extensionId: string;
  source: string;
  browsers: Array<{
    id: "chrome" | "edge";
    name: string;
    installed: boolean;
    executable: string;
    extensionInstalled: boolean;
    extensionPath: string;
    connected: boolean;
    version: string;
    connectedAt: number;
  }>;
}

export interface BrowserExtensionInstallResult {
  ok: boolean;
  note?: string;
  browser?: "chrome" | "edge";
  path?: string;
  extensionId?: string;
  guide?: string;
  /** The browser was started with the unpacked extension flag (Edge only, when it was closed). */
  autoLoad?: boolean;
}

/** What the shell gives the page for its own window chrome. Everything is optional: the browser has none of it. */
export interface DesktopBridge {
  platform?: string;
  minimizeWindow?: () => Promise<void>;
  toggleMaximizeWindow?: () => Promise<void>;
  closeWindow?: () => Promise<void>;
  windowCloseAction?: (action: "minimize" | "quit") => Promise<{ ok: boolean }>;
  syncTray?: () => Promise<{ ok: boolean }>;
  /**
   * The dot on the app's taskbar button: how many conversations wait on the person, failed or replied,
   * and one line describing it. Null clears it.
   */
  taskbarBadge?: (report: { counts: { waiting: number; error: number; done: number }; detail: string } | null) => void;
  isWindowMaximized?: () => Promise<boolean>;
  onWindowMaximized?: (listener: (maximized: boolean) => void) => () => void;
  pageCommand?: (name: string) => Promise<{ ok: boolean }>;
  clipboardReadText?: () => Promise<string>;
  clipboardWriteText?: (text: string) => Promise<void>;
  pickFolder?: () => Promise<string | null>;
  /** A local application chosen through the system file picker, for the custom file opener. */
  pickApplication?: () => Promise<string | null>;
  /** Family names of the fonts installed on this machine, for the appearance font pickers. */
  listFonts?: () => Promise<string[]>;
  browserExtensionStatus?: () => Promise<BrowserExtensionStatus>;
  browserExtensionInstall?: (browser: "chrome" | "edge") => Promise<BrowserExtensionInstallResult>;
  browserExtensionUninstall?: (browser: "chrome" | "edge") => Promise<{ ok: boolean; note?: string }>;
  browserExtensionOpenPage?: (browser: "chrome" | "edge") => Promise<{ ok: boolean; note?: string }>;
  browserExtensionOpenFolder?: (browser: "chrome" | "edge") => Promise<{ ok: boolean; note?: string }>;
  /** The folder the service was started in: where a conversation from the empty page begins. */
  lastFolder?: () => Promise<string | null>;
  onCommand?: (listener: (name: string, value?: unknown) => void) => void;
  notify?: (title: string, body: string, id: string, look?: { ok?: boolean; dark?: boolean; lang?: string; kind?: "reply" | "task"; sound?: boolean }) => void;
  attention?: () => void;
  checkUpdates?: () => Promise<UpdateState>;
  getUpdateState?: () => Promise<UpdateState>;
  onUpdateState?: (listener: (state: UpdateState) => void) => () => void;
  installUpdate?: () => Promise<{ ok: boolean }>;
  /** Raises the quick window; the global shortcut does the same. */
  quickWindow?: () => Promise<{ ok: boolean }>;
  /** The conversation the main window has open, for the quick window to send to. */
  quickTarget?: () => Promise<{ sessionId: string | null }>;
  /** Puts this window away without closing it. */
  hideWindow?: () => Promise<void>;
  /** A file's text in a window whose page may run nothing: the shell injects it under `default-src 'none'`. */
  openFileWindow?: (input: { title: string; text: string; dark?: boolean }) => Promise<{ ok: boolean }>;
  /** Rebuilds the window menu after a keybinding was saved; the menu holds the accelerators. */
  rebuildMenu?: () => Promise<{ ok: boolean }>;
}

export interface UpdateState {
  status?: "idle" | "checking" | "current" | "available" | "downloading" | "downloaded" | "error" | "dev";
  currentVersion?: string;
  version?: string | null;
  percent?: number | null;
  message?: string | null;
  checkedAt?: number | null;
  source?: "mirror" | "github" | "custom" | null;
  channel?: string;
}

/** What an approval window shows: the question, and what the command would change. */
export interface ApprovalWindowPayload {
  approvalId: string;
  sessionId: string;
  command: string;
  description?: string;
  reason?: string;
  stale?: boolean;
  preview?: {
    kind: "write" | "edit";
    path: string;
    truncated?: boolean;
    blocks: { before?: string; after: string }[];
  };
}

export function bridge(): DesktopBridge | undefined {
  return (window as unknown as { nexonDesktop?: DesktopBridge }).nexonDesktop;
}

const isMac = () => bridge()?.platform === "darwin";

/** Insert clipboard text where the caret is; the page may not read the clipboard itself. */
async function pasteFromClipboard(): Promise<void> {
  const text = (await bridge()?.clipboardReadText?.()) ?? "";
  const target = document.activeElement;
  if (!text || !target) return;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    const next = target.value.slice(0, start) + text + target.value.slice(end);
    const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(target, next);
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.setSelectionRange(start + text.length, start + text.length);
    return;
  }
  if (target instanceof HTMLElement && target.isContentEditable) document.execCommand("insertText", false, text);
}

interface MenuItem {
  id: string;
  label: string;
  accelerator?: string;
  run: () => void | Promise<void>;
  separatorBefore?: boolean;
}

interface Menu {
  id: string;
  label: string;
  items: MenuItem[];
}

/** One window control: the caption button the OS would draw, labelled by a tooltip instead of `title`. */
function CaptionButton({ label, onClick, destructive, children }: {
  label: string;
  onClick: () => void;
  destructive?: boolean;
  children: ReactNode;
}) {
  return (
    <TooltipButton
      label={label}
      variant="ghost"
      size="icon"
      data-testid="caption-button"
      onClick={onClick}
      className={cn(
        "h-full w-11 rounded-none text-muted-foreground hover:bg-hover",
        destructive && "hover:bg-destructive hover:text-white",
      )}
    >
      {children}
    </TooltipButton>
  );
}

function displayAccelerator(spec: string, mac: boolean): string {
  return mac
    ? spec.replace(/CmdOrCtrl|CommandOrControl/g, "⌘").replace(/Alt|Option/g, "⌥").replace(/Shift/g, "⇧").replace(/\+/g, "")
    : spec.replace(/CmdOrCtrl|CommandOrControl/g, "Ctrl");
}

/** The page's title bar: our own menus and caption buttons where the OS would draw them. */
export function TitleBar({ onCommand, sidebarOpen, panelOpen, terminalOpen, keybindings }: {
  onCommand: (name: string, value?: unknown) => void;
  /** Whether the left sidebar is expanded; the logo's hover icon and its label follow it. */
  sidebarOpen: boolean;
  /** Whether the right-hand panel column is open. */
  panelOpen: boolean;
  /** Whether the terminal dock is open. */
  terminalOpen: boolean;
  /** Custom accelerators saved in settings, keyed by action. */
  keybindings?: Record<string, string>;
}) {
  const { t } = useI18n();
  const panels = usePanels();
  /** The menu that is unfolded, if any; the menus are controlled so hovering another one switches. */
  const [open, setOpen] = useState<string | null>(null);
  const [maximized, setMaximized] = useState(false);
  const shell = bridge();
  const mac = isMac();

  useEffect(() => {
    if (!shell?.onWindowMaximized) return;
    void shell.isWindowMaximized?.().then(setMaximized).catch(() => {});
    return shell.onWindowMaximized(setMaximized);
  }, [shell]);

  const accel = useCallback(
    (action: string, fallback: string) => displayAccelerator(keybindings?.[action] || fallback, mac),
    [keybindings, mac],
  );

  const menus = useMemo<Menu[]>(() => [
    {
      id: "file", label: t("menuFile"), items: [
        { id: "new", label: t("newTask"), accelerator: accel("new", "Ctrl+N"), run: () => onCommand("new") },
        { id: "open-folder", label: t("openFolder"), accelerator: accel("folder", "Ctrl+O"), run: () => onCommand("open-folder") },
        { id: "settings", label: t("settingsTitle"), accelerator: accel("settings", "Ctrl+,"), run: () => onCommand("settings"),
          separatorBefore: true },
        { id: "quit", label: t("quit"), accelerator: "Ctrl+Q", run: () => void shell?.pageCommand?.("quit"),
          separatorBefore: true },
      ],
    },
    {
      id: "edit", label: t("menuEdit"), items: [
        { id: "undo", label: t("undo"), accelerator: "Ctrl+Z", run: () => document.execCommand("undo") },
        { id: "redo", label: t("redo"), accelerator: "Ctrl+Shift+Z", run: () => document.execCommand("redo") },
        { id: "cut", label: t("cut"), accelerator: "Ctrl+X", run: () => document.execCommand("cut"),
          separatorBefore: true },
        { id: "copy", label: t("copy"), accelerator: "Ctrl+C", run: () => document.execCommand("copy") },
        { id: "paste", label: t("paste"), accelerator: "Ctrl+V", run: () => void pasteFromClipboard() },
        { id: "select-all", label: t("selectAll"), accelerator: "Ctrl+A",
          run: () => document.execCommand("selectAll"), separatorBefore: true },
      ],
    },
    {
      id: "view", label: t("menuView"), items: [
        // The panels in the launcher's order, so the keys named here are the keys that open them.
        ...panels.map((row, index) => ({
          id: `panel-${row.id}`, label: row.label, accelerator: panelAccelerator(index) ?? undefined,
          run: () => onCommand("workbench", row.id),
        })),
        { id: "sidebar", label: t("toggleSidebar"), accelerator: accel("sidebar", "Ctrl+B"), run: () => onCommand("sidebar"),
          separatorBefore: true },
        { id: "panel-toggle", label: t("panels"), accelerator: accel("panel", "Ctrl+Shift+B"), run: () => onCommand("panel") },
        { id: "zoom-in", label: t("zoomIn"), accelerator: "Ctrl+=", run: () => void shell?.pageCommand?.("zoom-in"),
          separatorBefore: true },
        { id: "zoom-out", label: t("zoomOut"), accelerator: "Ctrl+-", run: () => void shell?.pageCommand?.("zoom-out") },
        { id: "zoom-reset", label: t("zoomReset"), accelerator: "Ctrl+0",
          run: () => void shell?.pageCommand?.("zoom-reset") },
        { id: "fullscreen", label: t("fullscreen"), accelerator: "F11",
          run: () => void shell?.pageCommand?.("fullscreen"), separatorBefore: true },
      ],
    },
    {
      id: "help", label: t("menuHelp"), items: [
        { id: "about", label: t("about"), run: () => onCommand("about") },
        { id: "usage-help", label: t("usageHelp"), run: () => onCommand("help") },
        { id: "check-updates", label: t("checkUpdates"), run: () => onCommand("check-updates") },
      ],
    },
  ], [t, onCommand, shell, panels, accel]);

  const run = useCallback((item: MenuItem) => {
    setOpen(null);
    void item.run();
  }, []);

  return (
    <header
      data-testid="title-bar"
      onDoubleClick={(event) => {
        if ((event.target as HTMLElement).closest("button")) return;
        void shell?.toggleMaximizeWindow?.();
      }}
      className={cn(
        "flex h-9 shrink-0 items-center gap-1 border-b border-border bg-sidebar px-2 select-none",
        "",
        // Everything that is not a control drags the window, as a native title bar does.
        "[app-region:drag]",
      )}
    >
      {mac && <span className="w-[70px] shrink-0" aria-hidden="true" />}
      <span className="flex items-center gap-1.5 px-1">
        {/* The logo is the sidebar's control: the mark rests in place and fades out on hover while
            the panel icon fades in, so the window keeps one brand and the affordance is still where
            the sidebar is. The mark sits in a
            flex-centred layer and the icon is centred by its own auto margins. The button is taken out
            of the title bar's drag region: inside it, a real pointer neither hovers nor clicks. */}
        <TooltipButton
          label={sidebarOpen ? t("collapseSidebar") : t("expandSidebar")}
          side="right"
          variant="ghost"
          size="icon"
          data-testid="titlebar-sidebar-toggle"
          aria-expanded={sidebarOpen}
          onClick={() => onCommand("sidebar")}
          className="group relative size-7 overflow-hidden rounded-md text-ink transition-colors hover:bg-hover [app-region:no-drag] dark:text-paper"
        >
          <span
            aria-hidden="true"
            className="absolute inset-0 flex items-center justify-center transition-opacity duration-150 group-hover:opacity-0 group-focus-visible:opacity-0"
          >
            <BrandMark className="h-4 w-4" />
          </span>
          {sidebarOpen ? (
            <PanelLeftClose className="absolute inset-0 m-auto size-icon-s text-muted-foreground opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100" aria-hidden="true" />
          ) : (
            <PanelLeftOpen className="absolute inset-0 m-auto size-icon-s text-muted-foreground opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100" aria-hidden="true" />
          )}
        </TooltipButton>
        <span className="font-sans text-sm font-semibold leading-none tracking-[-0.047em] text-ink dark:text-paper">Nexon</span>
      </span>

      {!mac && (
        <nav className="flex items-center gap-0.5 [app-region:no-drag]">
          {menus.map((menu) => (
            // Each menu is the library's dropdown, controlled so that hovering another title while one
            // is open switches to it, the way a menu bar does.
            <DropdownMenu
              key={menu.id}
              open={open === menu.id}
              onOpenChange={(next) => setOpen(next ? menu.id : null)}
            >
              <DropdownMenuTrigger>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="menu-trigger"
                  onMouseEnter={() => { if (open) setOpen(menu.id); }}
                  className={cn(
                    "rounded-md px-2 py-1 text-xs text-muted-foreground",
                    open === menu.id && "bg-muted text-foreground",
                  )}
                >
                  {menu.label}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" sideOffset={4} className="min-w-52">
                {menu.items.map((item) => (
                  <Fragment key={item.id}>
                    {item.separatorBefore ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuItem onSelect={() => run(item)} textValue={item.label}>
                      {item.label}
                      {item.accelerator ? <DropdownMenuShortcut>{item.accelerator}</DropdownMenuShortcut> : null}
                    </DropdownMenuItem>
                  </Fragment>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ))}
        </nav>
      )}

      <div className="flex-1" />

      {/* The app's own column controls sit with the window's, where the eye already is: the terminal
          dock first, then the panel column. */}
      <div className="flex h-full items-center gap-0.5 pr-1 [app-region:no-drag]">
        <TooltipButton label={t("terminal")} variant="ghost" size="icon" data-testid="titlebar-terminal"
          aria-pressed={terminalOpen} onClick={() => onCommand("terminal")} className="size-7 text-muted-foreground">
          <SquareTerminal className="size-icon-s" />
        </TooltipButton>
        <TooltipButton label={t("panels")} variant="ghost" size="icon" data-testid="titlebar-panels"
          aria-pressed={panelOpen} onClick={() => onCommand("panel")} className="size-7 text-muted-foreground">
          <PanelRight className="size-icon-s" />
        </TooltipButton>
      </div>

      {!mac && (
        <div className="flex h-full items-stretch [app-region:no-drag]">
          <CaptionButton label={t("windowMinimize")} onClick={() => void shell?.minimizeWindow?.()}>
            <Minus className="size-3.5" />
          </CaptionButton>
          <CaptionButton label={maximized ? t("windowRestore") : t("windowMaximize")}
            onClick={() => void shell?.toggleMaximizeWindow?.()}>
            {maximized ? <Copy className="size-3" /> : <Square className="size-3.5" />}
          </CaptionButton>
          <CaptionButton label={t("windowClose")} onClick={() => void shell?.closeWindow?.()} destructive>
            <X className="size-3.5" />
          </CaptionButton>
        </div>
      )}
    </header>
  );
}
