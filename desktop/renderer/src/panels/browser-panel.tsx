"use client";

/**
 * The built-in browser: a real Chromium page in the right-hand column, with its own address bar
 * and the navigation buttons. It keeps a login state of its own in a partition of the shell, so
 * signing in once survives a restart; it is also the page the `browser` tool drives.
 *
 * The page is a `<webview>` element, which only the desktop shell creates. A page opened in a
 * system browser says so instead of drawing an empty frame. The shell tightens every webview it
 * attaches: no preload, no node, its own partition, http and https only, and no popups.
 *
 * Its chrome is one row, the way a browser's is: three bare buttons, the address in a pill, and
 * the page below with nothing around it. The row paints no surface and draws no line of its own,
 * and the buttons carry no box — what marks them is the pointer resting on one.
 */

import { createElement, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Code2, ExternalLink, Globe, RefreshCw } from "lucide-react";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { TooltipButton } from "@/components/tooltip-button";
import { cn } from "@/lib/utils";
import { PanelShell } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

/** The part of a `<webview>` element this panel uses. */
interface WebviewElement extends HTMLElement {
  loadURL: (url: string) => Promise<void>;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  stop: () => void;
  getURL: () => string;
  getTitle: () => string;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  openDevTools: () => void;
  closeDevTools: () => void;
  isDevToolsOpened: () => boolean;
}

interface DesktopBridge {
  openExternal?: (url: string) => Promise<boolean>;
  clearBrowserData?: () => Promise<{ ok: boolean; reason?: string }>;
}

interface RecentSite {
  url: string;
  title: string;
}

const RECENT_SITES_KEY = "nexon.browser.recentSites";
const MAX_RECENT_SITES = 6;

function readRecentSites(): RecentSite[] {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(RECENT_SITES_KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((row): row is RecentSite => Boolean(row && typeof row.url === "string" && typeof row.title === "string"))
      .slice(0, MAX_RECENT_SITES);
  } catch {
    return [];
  }
}

function writeRecentSites(rows: RecentSite[]): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(RECENT_SITES_KEY, JSON.stringify(rows));
  } catch { /* storage disabled */ }
}

function hostOfUrl(raw: string): string {
  try { return new URL(raw).host || raw; } catch { return raw; }
}

/** The shell's bridge, or null when this page is not running inside the desktop app. */
function desktopBridge(): DesktopBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as { nexonDesktop?: DesktopBridge }).nexonDesktop;
  return bridge && typeof bridge === "object" ? bridge : null;
}

/**
 * An address the panel may load: http or https only, with `https://` filled in when the person
 * typed a bare host. `host:port` counts as a bare host, so `localhost:3000` works; a scheme is
 * only a scheme when it is written with `://`, which is what keeps `javascript:` out.
 */
export function targetAddress(raw: string): string | null {
  const text = raw.trim();
  if (text === "") return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname === "") return null;
  return url.toString();
}

/** What a webview event carries, read as the plain object Electron sends. */
function eventData(event: Event): Record<string, unknown> {
  return event as unknown as Record<string, unknown>;
}

export function BrowserPanel({ onClose, tabs, hidden = false }: { onClose: () => void; tabs?: ReactNode; hidden?: boolean }) {
  const { t } = usePanelStrings();
  const bridge = desktopBridge();
  const viewRef = useRef<WebviewElement | null>(null);
  const [address, setAddress] = useState("");
  const [loading, setLoading] = useState(false);
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [canBack, setCanBack] = useState(false);
  const [canForward, setCanForward] = useState(false);
  const [recentSites, setRecentSites] = useState<RecentSite[]>(readRecentSites);

  const rememberSite = useCallback((url: string, title: string) => {
    const clean = targetAddress(url);
    if (!clean) return;
    const label = title.trim() || hostOfUrl(clean);
    setRecentSites((current) => {
      const origin = (() => { try { return new URL(clean).origin; } catch { return clean; } })();
      const next = [
        { url: clean, title: label },
        ...current.filter((row) => {
          try { return new URL(row.url).origin !== origin; } catch { return row.url !== clean; }
        }),
      ].slice(0, MAX_RECENT_SITES);
      writeRecentSites(next);
      return next;
    });
  }, []);

  const sync = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    try {
      setCanBack(view.canGoBack());
      setCanForward(view.canGoForward());
    } catch {
      // A view that is not attached yet has no history: the buttons stay as they were.
    }
  }, []);

  const navigate = useCallback((raw: string) => {
    const next = targetAddress(raw);
    if (next === null) {
      setFailure(t("browserBadAddress"));
      return;
    }
    setAddress(next);
    setFailure(null);
    const view = viewRef.current;
    if (!view) return;
    void view.loadURL(next).catch(() => {
      setFailure(t("browserFailed"));
      setLoading(false);
    });
  }, [t]);

  // Webview events do not come through React's props: they are listened to on the element.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const onStart = () => {
      setLoading(true);
      setFailure(null);
    };
    const onStop = () => {
      setLoading(false);
      sync();
      const view = viewRef.current;
      if (view) {
        try {
          const url = view.getURL();
          if (url && url !== "about:blank") rememberSite(url, view.getTitle());
        } catch { /* view not attached yet */ }
      }
    };
    const onNavigate = (event: Event) => {
      const url = eventData(event).url;
      // The panel starts on about:blank; that is no page the person opened, so the address stays
      // empty and the panel keeps saying how to begin.
      if (typeof url === "string" && url !== "" && url !== "about:blank") setAddress(url);
      sync();
    };
    const onFail = (event: Event) => {
      const data = eventData(event);
      // -3 is ERR_ABORTED: a navigation the person replaced, not a page that failed.
      if (data.isMainFrame !== true || data.errorCode === -3) return;
      setLoading(false);
      setFailure(`${t("browserFailed")} ${String(data.errorDescription ?? "")}`.trim());
    };
    const onReady = () => setReady(true);
    view.addEventListener("did-start-loading", onStart);
    view.addEventListener("did-stop-loading", onStop);
    view.addEventListener("did-navigate", onNavigate);
    view.addEventListener("did-navigate-in-page", onNavigate);
    view.addEventListener("did-fail-load", onFail);
    view.addEventListener("dom-ready", onReady);
    return () => {
      view.removeEventListener("did-start-loading", onStart);
      view.removeEventListener("did-stop-loading", onStop);
      view.removeEventListener("did-navigate", onNavigate);
      view.removeEventListener("did-navigate-in-page", onNavigate);
      view.removeEventListener("did-fail-load", onFail);
      view.removeEventListener("dom-ready", onReady);
    };
  }, [bridge, rememberSite, sync, t]);

  const goBack = () => viewRef.current?.goBack();
  const goForward = () => viewRef.current?.goForward();
  const reload = () => {
    if (loading) viewRef.current?.stop();
    else viewRef.current?.reload();
  };
  const toggleDevTools = () => {
    const view = viewRef.current;
    if (!view || !ready) return;
    try {
      if (view.isDevToolsOpened()) view.closeDevTools();
      else view.openDevTools();
    } catch { /* devTools unavailable before load */ }
  };
  const openOutside = () => {
    if (address === "") return;
    void bridge?.openExternal?.(address);
  };

  return (
    <div className={hidden ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
    <PanelShell
      title={t("browser")}
      onClose={onClose}
      tabs={tabs}
      bodyClassName="flex min-h-0 flex-1 flex-col p-0"
    >
      <div className="flex h-12 shrink-0 items-center gap-2 px-3">
        <ToolButton label={t("browserBack")} onClick={goBack} disabled={!canBack} testId="browser-back">
          <ChevronLeft className="size-icon-s" aria-hidden="true" />
        </ToolButton>
        <ToolButton label={t("browserForward")} onClick={goForward} disabled={!canForward} testId="browser-forward">
          <ChevronRight className="size-icon-s" aria-hidden="true" />
        </ToolButton>
        {/* While the page loads the same button turns, and a press stops the load. */}
        <ToolButton label={loading ? t("browserStop") : t("browserReload")} onClick={reload} disabled={!loading && address === ""} testId="browser-reload">
          <RefreshCw className={cn("size-icon-s", loading && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
        </ToolButton>
        <Input
          data-testid="browser-address"
          aria-label={t("browserAddress")}
          placeholder={t("browserAddressPlaceholder")}
          value={address}
          onChange={setAddress}
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.key === "Enter") navigate(address);
            if (event.key === "Escape") {
              const url = viewRef.current?.getURL() ?? "";
              setAddress(url && url !== "about:blank" ? url : "");
            }
          }}
          className="min-w-0 flex-1"
          classNames={{ field: "h-8 bg-card", input: "text-body" }}
        />
        {bridge !== null ? (
          <ToolButton label={t("browserDevtools")} onClick={toggleDevTools} disabled={!ready || address === ""} testId="browser-devtools">
            <Code2 className="size-icon-s" aria-hidden="true" />
          </ToolButton>
        ) : null}
        <ToolButton label={t("browserOpenExternal")} onClick={openOutside} disabled={address === ""} testId="browser-external">
          <ExternalLink className="size-icon-s" aria-hidden="true" />
        </ToolButton>
      </div>

      {failure !== null ? (
        <p data-testid="browser-failure" role="alert" className="shrink-0 px-3 pb-2 text-caption text-pen-pink">
          {failure}
        </p>
      ) : null}

      <div className="relative min-h-0 flex-1 bg-white">
        {bridge === null ? (
          <div data-testid="browser-desktop-only" className="flex h-full flex-col items-center justify-center gap-3 bg-card p-8 text-center">
            <Globe className="size-16 text-foreground opacity-30" aria-hidden="true" />
            <p className="max-w-64 text-caption text-tertiary">{t("browserDesktopOnly")}</p>
          </div>
        ) : (
          createElement("webview", {
            ref: (node: WebviewElement | null) => { viewRef.current = node; },
            "data-testid": "browser-view",
            partition: "persist:nexon-browser",
            src: "about:blank",
            className: cn("h-full w-full bg-white", !ready && "opacity-0"),
          })
        )}
        {bridge !== null && address === "" ? (
          <div data-testid="browser-empty" className="absolute inset-0 z-10 flex items-center justify-center bg-card px-6">
            <div className="flex w-full max-w-sm flex-col items-center pb-8 text-center">
              <Globe className="mb-5 size-14 text-foreground opacity-30" aria-hidden="true" />
              <h3 className="text-body font-medium text-foreground">{t("browser")}</h3>
              <p className="mt-2 text-caption leading-relaxed text-tertiary">{t("browserEmpty")}</p>
              {recentSites.length > 0 ? (
                <div className="mt-6 w-full text-left" data-testid="browser-recent">
                  <div className="mb-2 flex items-center justify-between px-1">
                    <span className="text-caption font-medium text-muted-foreground">{t("browserRecent")}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-[11px] text-tertiary"
                      onClick={() => { setRecentSites([]); writeRecentSites([]); }}
                    >
                      {t("browserRecentClear")}
                    </Button>
                  </div>
                  <ul className="divide-y divide-border rounded-lg border border-border bg-background/70">
                    {recentSites.map((site) => (
                      <li key={site.url}>
                        <Button
                          variant="ghost"
                          className="h-auto w-full justify-between gap-2 rounded-none px-3 py-2 text-left font-normal"
                          onClick={() => navigate(site.url)}
                        >
                          <span className="min-w-0 flex-1 truncate text-caption text-foreground">{site.title}</span>
                          <span className="shrink-0 truncate font-mono text-[11px] text-tertiary">{hostOfUrl(site.url)}</span>
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </PanelShell>
    </div>
  );
}

/**
 * One button of the browser's row. It is the app's own ghost icon button — no box, the icon in
 * the text's colour — with its hint above it, over the row rather than over the page.
 */
function ToolButton({ label, onClick, disabled, testId, children }: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  testId: string;
  children: ReactNode;
}) {
  return (
    <TooltipButton
      label={label}
      side="top"
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      variant="ghost"
      size="icon"
      className="size-7 text-foreground"
    >
      {children}
    </TooltipButton>
  );
}
