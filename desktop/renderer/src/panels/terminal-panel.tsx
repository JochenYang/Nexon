"use client";

/**
 * The Terminal panel: real system shells in the session's folder, drawn by xterm.js.
 *
 * - Every tab is one shell. Which one is chosen in settings (the default shell); the shell
 *   profiles keep loading, so a user's own configuration applies as it does in their own terminal.
 * - Output arrives on the server's SSE stream as the shell writes it; the
 *   400 ms poll from a cursor is kept only for when that stream fails.
 * - Keystrokes go out through `terminalInput`; a size change (the panel, the
 *   window, a tab switch) is fitted and then sent with `terminalResize`, so the
 *   shell wraps where the panel wraps.
 * - Copy and paste go through the shell bridge, never the page's own clipboard:
 *   Ctrl+C copies a selection and otherwise interrupts, Ctrl+V pastes.
 * - The colours are read from the app's own semantic variables, so the terminal
 *   follows a light/dark switch without a second palette here.
 *
 * The dock's header reads as the reference terminal's does: the panel's name, the tabs (each the
 * shell it runs and the folder it runs in, with its own close), and at the far end a new tab and
 * the dock's close. A tab's other actions (clear, restart) are in its menu, opened with the right
 * button.
 */

import "@xterm/xterm/css/xterm.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { ClipboardAddon, type IClipboardProvider } from "@xterm/addon-clipboard";
import { Terminal, type ITheme } from "@xterm/xterm";
import { Play, Plus, X } from "lucide-react";
import { Button } from "@/components/motion/button";
import { TooltipButton } from "@/components/tooltip-button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/motion/context-menu";
import { cn } from "@/lib/utils";
import { handleTabListKeyDown } from "@/lib/tabs-keyboard";
import { terminalFontFamily } from "@/lib/fonts";
import { api } from "../api";
import { bridge } from "../TitleBar";
import { PanelError, PanelLoading, errorText } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

/** How often the panel asks for what the shell wrote, when the stream is not available. */
const POLL_MS = 400;
const FONT_SIZE = 12;

/** The page may not read the clipboard itself: both directions go through the shell bridge. */
const bridgeClipboard: IClipboardProvider = {
  readText: () => bridge()?.clipboardReadText?.() ?? Promise.resolve(""),
  writeText: (_selection, text) => bridge()?.clipboardWriteText?.(text) ?? Promise.resolve(),
};

/**
 * xterm's palette from the app's tokens. Only variables that hold a plain
 * colour are read: a translucent token (the ones written as a space-separated
 * rgb triple with an alpha) is not something xterm can parse, so those are left
 * out of the palette.
 */
function readTheme(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string) => style.getPropertyValue(name).trim();
  const foreground = read("--foreground");
  const background = read("--background");
  const muted = read("--muted-foreground");
  return {
    background,
    foreground,
    cursor: read("--ring") || foreground,
    selectionBackground: read("--sidebar-accent"),
    black: foreground,
    red: read("--destructive"),
    green: read("--success"),
    yellow: read("--warning"),
    blue: read("--ring"),
    magenta: read("--color-pen-purple"),
    cyan: read("--ring"),
    white: muted,
    brightBlack: read("--text-tertiary") || muted,
    brightRed: read("--destructive"),
    brightGreen: read("--success"),
    brightYellow: read("--warning"),
    brightBlue: read("--ring"),
    brightMagenta: read("--color-pen-purple"),
    brightCyan: read("--ring"),
    brightWhite: foreground,
  };
}

interface ShellOption {
  id: string;
  label: string;
  kind: string;
}

/** One terminal: its own shell, its own xterm. */
interface Tab {
  key: string;
  /** The profile id this tab runs; empty means the shell chosen in settings. */
  shell: string;
  /** Bumped to restart the shell in place. */
  run: number;
}

let tabCount = 0;

function newTab(): Tab {
  tabCount += 1;
  // The shell is left to the service: it starts the one chosen in settings, which may have changed
  // since this dock opened. The tab is then named after the shell that actually runs.
  return { key: `terminal-${tabCount}`, shell: "", run: 0 };
}

/** A tab's label: the shell it runs, and the folder it runs in. */
function tabLabel(shell: string, cwd: string, shells: ShellOption[]): { shell: string; folder: string } {
  const name = shells.find((row) => row.id === shell)?.label ?? "";
  const folder = cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? cwd;
  return { shell: name, folder };
}

function TerminalView({
  sessionId,
  cwd,
  shell,
  run,
  font,
  onStarted,
  onReady,
  onRestart,
  onExit,
}: {
  sessionId: string;
  cwd: string;
  shell: string;
  run: number;
  /** The terminal face chosen in Appearance (jetbrains, cascadia or system; "code" is resolved by the app). */
  font?: string;
  /** Tells the dock which shell the service started, so the tab is named after it. */
  onStarted: (shell: string, folder: string) => void;
  /** Hands the dock this terminal's clear action; `null` once the terminal is gone. */
  onReady: (clear: (() => void) | null) => void;
  onRestart: () => void;
  /** The shell ended on its own. A clean exit closes the tab; a failure keeps its reason on screen. */
  onExit: (code: number) => void;
}) {
  const { t } = usePanelStrings();
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exit, setExit] = useState<number | null>(null);
  /** Why output stopped arriving: the link is down, or the service no longer has this shell. */
  const [linkLost, setLinkLost] = useState<"offline" | "gone" | null>(null);
  const reconnectRef = useRef<(() => void) | null>(null);
  /** The shell's ending is reported to the dock once, whichever path sees it first. */
  const exitReported = useRef(false);
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const reportExit = (code: number) => {
    setExit(code);
    if (exitReported.current) return;
    exitReported.current = true;
    onExitRef.current?.(code);
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let alive = true;
    let id = "";
    let cursor = 0;
    let reading = false;
    let stream: EventSource | null = null;
    let timer: number | null = null;
    exitReported.current = false;

    // A fresh surface per run: xterm owns the DOM inside it, and a restart must
    // not inherit the previous shell's screen.
    const surface = document.createElement("div");
    surface.className = "h-full w-full";
    host.appendChild(surface);

    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontSize: FONT_SIZE,
      fontFamily: terminalFontFamily(font),
      theme: readTheme(),
    });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    // OSC 52 (a program writing or asking for the clipboard) also goes through the bridge.
    term.loadAddon(new ClipboardAddon(undefined, bridgeClipboard));
    term.open(surface);
    let themeDirty = false;
    let fitRaf: number | null = null;
    const fitNow = () => {
      // A hidden tab has no box; fitting it would size the shell to nothing.
      if (surface.clientWidth > 0 && surface.clientHeight > 0) {
        if (themeDirty) {
          themeDirty = false;
          term.options.theme = readTheme();
        }
        fit.fit();
      }
    };
    const scheduleFit = () => {
      if (fitRaf !== null) return;
      fitRaf = window.requestAnimationFrame(() => {
        fitRaf = null;
        if (alive) fitNow();
      });
    };
    fitRef.current = fitNow;
    fitNow();
    term.textarea?.setAttribute("aria-label", t("terminal"));
    onReady(() => term.clear());

    // Ctrl+C copies a selection and otherwise interrupts, Ctrl+V pastes; on macOS
    // the Command key does both, so Ctrl+C stays the interrupt there.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || event.altKey || event.shiftKey) return true;
      const primary = bridge()?.platform === "darwin" ? event.metaKey : event.ctrlKey;
      if (!primary) return true;
      const key = event.key.toLowerCase();
      if (key === "c") {
        const selection = term.getSelection();
        if (!selection) return true;
        void bridge()?.clipboardWriteText?.(selection);
        return false;
      }
      if (key === "v") {
        void (async () => {
          const text = (await bridge()?.clipboardReadText?.()) ?? "";
          if (alive && text) term.paste(text);
        })();
        return false;
      }
      return true;
    });

    const onData = term.onData((data) => {
      if (id) void api.terminalInput(sessionId, id, data);
    });
    const onResize = term.onResize(({ cols, rows }) => {
      if (id) void api.terminalResize(sessionId, id, cols, rows);
    });

    // The panel is a flex child, so its box changes with the window, with the
    // panels around it and with a tab switch; xterm only knows a size it is told.
    const box = new ResizeObserver(scheduleFit);
    box.observe(surface);

    // The app switches theme by toggling a class on <html>; follow it when visible.
    const theme = new MutationObserver(() => {
      if (surface.clientWidth === 0 || surface.clientHeight === 0) {
        themeDirty = true;
        return;
      }
      themeDirty = false;
      term.options.theme = readTheme();
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });

    setStarting(true);
    setError(null);
    setExit(null);
    setLinkLost(null);
    reconnectRef.current = null;

    // The fallback for when the stream fails: the same read the panel used to poll for.
    let misses = 0;
    let reads = 0;
    const stopPolling = () => {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
    };
    const applyRead = (item: { output: string; cursor: number; exit: number | null; reset?: boolean } | undefined) => {
      if (!item || !alive) return;
      // The server trimmed its ring buffer and answered with everything it still holds:
      // start from a clean screen, so the history is not written a second time.
      if (item.reset) term.clear();
      if (item.output) term.write(item.output);
      cursor = item.cursor;
      if (item.exit !== null) {
        reportExit(item.exit);
        stopPolling();
      }
    };
    const shellGone = (failure: unknown): boolean =>
      (failure as { status?: unknown } | null)?.status === 404
      || /no such terminal/i.test(failure instanceof Error ? failure.message : String(failure));
    const startPolling = () => {
      if (!alive || timer !== null) return;
      timer = window.setInterval(async () => {
        if (!id || reading) return;
        reading = true;
        try {
          const data = await api.terminalRead(sessionId, id, cursor);
          misses = 0;
          applyRead(data.items[0]);
          // A stream that dropped once may come back; ask again after a few reads.
          if (alive && stream === null && ++reads % 10 === 0) {
            stopPolling();
            openStream();
          }
        } catch (failure) {
          // Three misses in a row mean the link or the shell is gone; say which instead of
          // polling forever in silence, and let the person reconnect from the same shell.
          if (++misses >= 3) {
            stopPolling();
            setLinkLost(shellGone(failure) ? "gone" : "offline");
          }
        } finally {
          reading = false;
        }
      }, POLL_MS);
    };

    const openStream = () => {
      if (!alive || !id) return;
      const source = new EventSource(api.terminalStreamUrl(sessionId, id, cursor));
      stream = source;
      source.onmessage = (message) => {
        try {
          const data = JSON.parse(message.data) as { cursor: number; output: string; exit?: number; reset?: boolean };
          if (!alive) return;
          if (data.reset) term.clear();
          if (data.output) term.write(data.output);
          cursor = data.cursor;
          if (typeof data.exit === "number") {
            reportExit(data.exit);
            source.close();
            if (stream === source) stream = null;
          }
        } catch {
          // A partial frame is dropped; the next one carries the rest.
        }
      };
      source.onerror = () => {
        source.close();
        if (stream === source) stream = null;
        startPolling();
      };
    };

    // Reconnect after a disconnect: read what was missed from the same shell and listen again; a
    // shell the service no longer has says so, so the panel can offer a fresh start instead.
    const resume = () => {
      if (!alive || !id || reading) return;
      reading = true;
      void api.terminalRead(sessionId, id, cursor).then((data) => {
        reading = false;
        if (!alive) return;
        misses = 0;
        reads = 0;
        setLinkLost(null);
        applyRead(data.items[0]);
        if (data.items[0]?.exit === null && stream === null) openStream();
      }, (failure: unknown) => {
        reading = false;
        if (!alive) return;
        setLinkLost(shellGone(failure) ? "gone" : "offline");
      });
    };
    reconnectRef.current = resume;

    api.terminalStart(sessionId, cwd, shell || undefined).then(
      (made) => {
        if (!alive) {
          void api.terminalClose(sessionId, made.id);
          return;
        }
        id = made.id;
        cursor = made.cursor;
        if (made.output) term.write(made.output);
        // The service names the shell it started, which is the one chosen in settings when the tab
        // asked for none; the tab is named after it.
        onStarted(made.shell ?? shell, made.cwd ?? cwd);
        setStarting(false);
        void api.terminalResize(sessionId, id, term.cols, term.rows);
        openStream();
      },
      (failure: unknown) => {
        if (!alive) return;
        setError(errorText(failure));
        setStarting(false);
      },
    );

    return () => {
      alive = false;
      reconnectRef.current = null;
      if (fitRaf !== null) window.cancelAnimationFrame(fitRaf);
      stream?.close();
      if (timer !== null) window.clearInterval(timer);
      box.disconnect();
      theme.disconnect();
      onData.dispose();
      onResize.dispose();
      termRef.current = null;
      fitRef.current = null;
      term.dispose();
      surface.remove();
      onReady(null);
      if (id) void api.terminalClose(sessionId, id);
    };
    // `t` only labels the terminal's own input box, and the dock's callbacks are stable: a language
    // switch or a re-render of the dock must not restart the shell, so they stay out of the
    // dependencies.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, cwd, shell, run]);

  // A font picked in Appearance changes the running terminal without restarting its shell.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = terminalFontFamily(font);
    fitRef.current?.();
  }, [font]);

  // The shell's own surface fills the tab. Only what the person must act on shows above it: a
  // shell that failed to start, one that is still starting, and one that has ended and can be
  // started again.
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {error ? <PanelError message={error} onRetry={onRestart} /> : null}
      {starting ? <PanelLoading label={t("terminalStart")} /> : null}
      {exit !== null ? (
        <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-caption text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{t("terminalExited", { code: exit })}</span>
          <Button variant="secondary" size="sm" onClick={onRestart} className="gap-1" data-testid="terminal-restart">
            <Play className="size-icon-xs" aria-hidden="true" />
            {t("terminalStart")}
          </Button>
        </div>
      ) : linkLost === "offline" ? (
        <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-caption text-muted-foreground" data-testid="terminal-disconnected">
          <span className="min-w-0 flex-1 truncate">{t("terminalDisconnected")}</span>
          <Button variant="secondary" size="sm" onClick={() => reconnectRef.current?.()} className="gap-1" data-testid="terminal-reconnect">
            {t("terminalReconnect")}
          </Button>
        </div>
      ) : linkLost === "gone" ? (
        <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-caption text-muted-foreground" data-testid="terminal-gone">
          <span className="min-w-0 flex-1 truncate">{t("terminalGone")}</span>
          <Button variant="secondary" size="sm" onClick={onRestart} className="gap-1" data-testid="terminal-restart">
            <Play className="size-icon-xs" aria-hidden="true" />
            {t("terminalStart")}
          </Button>
        </div>
      ) : null}

      <div
        ref={hostRef}
        role="group"
        aria-label={t("terminal")}
        className="min-h-0 flex-1 overflow-hidden bg-background px-1"
      />
    </div>
  );
}

export function TerminalPanel({ sessionId, cwd, open = true, onClose, font }: {
  sessionId: string;
  cwd: string;
  /** Whether the dock is showing; a hidden dock starts no shell in a folder it has not opened one for. */
  open?: boolean;
  /** Hides the dock the terminal sits in; the shells keep running. */
  onClose?: () => void;
  /** The terminal face chosen in Appearance. */
  font?: string;
}) {
  const { t } = usePanelStrings();
  const [shells, setShells] = useState<ShellOption[]>([]);
  const [ready, setReady] = useState(false);
  const [tabs, setTabs] = useState<Tab[]>([]);
  /** The tabs as they are now, for a terminal that ends between renders. */
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const [active, setActive] = useState("");
  /** What each tab's terminal reported starting: the shell's id and the folder it runs in. */
  const [started, setStarted] = useState<Record<string, { shell: string; cwd: string }>>({});
  // Each tab's clear action, by tab, as its terminal reports it. A ref, not state: these are
  // functions to call, and handing a function to a state setter makes React run it as an updater
  // and store what it returns (which is nothing), so the menu would have nothing to call.
  const clears = useRef<Record<string, () => void>>({});

  // The tab labels need the machine's shells. A failure only costs the names: the server still
  // starts its own default.
  useEffect(() => {
    let alive = true;
    api.terminalShells().then(
      (data) => {
        if (!alive) return;
        setShells(data.shells);
        setReady(true);
      },
      () => { if (alive) setReady(true); },
    );
    return () => { alive = false; };
  }, []);

  /** The session folder the tabs belong to, so a shell is started once per folder the dock shows. */
  const owner = useRef("");
  // One tab per session folder: the previous session's tabs close with their views. A hidden dock
  // starts nothing, or every session the person visits after opening a terminal once would get a
  // shell of its own.
  useEffect(() => {
    if (!ready || !open || !cwd) return;
    const key = `${sessionId}\u0000${cwd}`;
    if (owner.current === key) return;
    owner.current = key;
    const first = newTab();
    setTabs([first]);
    setActive(first.key);
    // The shell list is read once per session on purpose: reloading it later
    // must not restart the tabs that are already running.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, cwd, ready, open]);

  const addTab = useCallback(() => {
    const made = newTab();
    setTabs((list) => [...list, made]);
    setActive(made.key);
  }, []);

  const closeTab = useCallback((key: string) => {
    const list = tabsRef.current;
    const at = list.findIndex((tab) => tab.key === key);
    if (at < 0) return;
    const next = list.filter((tab) => tab.key !== key);
    delete clears.current[key];
    // Closing the last terminal closes the dock; there is no empty panel to leave behind. The
    // owner is cleared with it, so opening the terminal again starts a fresh shell.
    if (next.length === 0) {
      owner.current = "";
      setTabs([]);
      setActive("");
      onClose?.();
      return;
    }
    setTabs(next);
    // Closing the shown tab moves the selection to its neighbour.
    setActive((current) => (current === key ? next[Math.min(at, next.length - 1)]?.key ?? "" : current));
  }, [onClose]);

  const restartTab = useCallback((key: string) => {
    setTabs((list) => list.map((tab) => (tab.key === key ? { ...tab, run: tab.run + 1 } : tab)));
  }, []);

  /** What one tab is called: the shell that runs in it and the folder it runs in. */
  const textOfTab = (tab: Tab, index: number): { shell: string; folder: string } => {
    const report = started[tab.key];
    // A tab whose shell has not answered yet is named by its number.
    return report ? tabLabel(report.shell, report.cwd, shells) : { shell: t("terminalTab", { n: index + 1 }), folder: "" };
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="terminal-panel">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border pr-1 pl-2" data-testid="terminal-header">
        <span className="flex h-full shrink-0 items-center px-1 text-caption text-tertiary">{t("terminal")}</span>
        <div role="tablist" aria-label={t("terminal")} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto" onKeyDown={handleTabListKeyDown}>
          {tabs.map((tab, index) => {
            const { shell, folder } = textOfTab(tab, index);
            const selected = tab.key === active;
            return (
              <ContextMenu key={tab.key}>
                {/* The trigger clones its one child and attaches the right-button handling to it. */}
                <ContextMenuTrigger>
                  <div
                    role="tab"
                    aria-selected={selected}
                    aria-controls={`terminal-tabpanel-${tab.key}`}
                    tabIndex={selected ? 0 : -1}
                    data-testid="terminal-tab"
                    data-shell={shell}
                    data-folder={folder}
                    data-active={selected ? "true" : "false"}
                    onClick={() => setActive(tab.key)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      setActive(tab.key);
                    }}
                    className={cn(
                      "group/tab flex h-7 max-w-56 shrink-0 cursor-default items-center gap-1.5 rounded-md px-2 text-caption outline-none transition-colors",
                      "hover:bg-hover  ",
                      selected ? "bg-sidebar-accent text-foreground" : "text-muted-foreground",
                    )}
                  >
                    <span className="min-w-0 truncate">{shell}</span>
                    {folder ? <span className="min-w-0 truncate text-tertiary">{folder}</span> : null}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={t("terminalCloseTab")}
                      data-testid="terminal-tab-close"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => { event.stopPropagation(); closeTab(tab.key); }}
                      className="ml-0.5 size-4 shrink-0 rounded-sm opacity-0 transition-opacity hover:bg-foreground/10 focus-visible:opacity-100 group-hover/tab:opacity-100"
                    >
                      <X className="size-3" aria-hidden="true" />
                    </Button>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent ariaLabel={t("terminalTabActions")}>
                  <ContextMenuItem onSelect={() => { setActive(tab.key); clears.current[tab.key]?.(); }}>{t("terminalClear")}</ContextMenuItem>
                  <ContextMenuItem onSelect={() => restartTab(tab.key)}>{t("terminalRestart")}</ContextMenuItem>
                  <ContextMenuItem tone="destructive" onSelect={() => closeTab(tab.key)}>{t("terminalCloseTab")}</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </div>
        <TooltipButton label={t("terminalNew")} variant="ghost" size="icon" onClick={addTab} data-testid="terminal-new">
          <Plus className="size-icon-s" aria-hidden="true" />
        </TooltipButton>
        {onClose ? (
          <TooltipButton label={t("closePanel")} variant="ghost" size="icon" onClick={onClose} data-testid="terminal-close">
            <X className="size-icon-s" aria-hidden="true" />
          </TooltipButton>
        ) : null}
      </div>

      {tabs.map((tab) => (
        <div key={tab.key} id={`terminal-tabpanel-${tab.key}`} role="tabpanel" hidden={tab.key !== active} className="flex min-h-0 flex-1 flex-col">
          <TerminalView
            sessionId={sessionId}
            cwd={cwd}
            shell={tab.shell}
            run={tab.run}
            font={font}
            onStarted={(shellId, folder) => setStarted((current) => ({ ...current, [tab.key]: { shell: shellId, cwd: folder } }))}
            onReady={(clear) => {
              // Every tab keeps its own clear action, so the menu clears the tab it was opened on.
              if (clear) clears.current[tab.key] = clear;
              else delete clears.current[tab.key];
            }}
            onRestart={() => restartTab(tab.key)}
            onExit={(code) => {
              // A clean exit (the person typed `exit`, or closed the shell's input) ends the
              // terminal: its tab goes, and the last one closes the dock with it. A shell that
              // died with an error keeps its tab and the reason on screen.
              if (code !== 0) return;
              closeTab(tab.key);
            }}
          />
        </div>
      ))}
    </div>
  );
}
