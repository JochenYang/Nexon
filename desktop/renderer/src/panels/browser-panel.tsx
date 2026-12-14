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
import { ChevronLeft, ChevronRight, ExternalLink, Globe, RefreshCw, Trash2 } from "lucide-react";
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
}

interface DesktopBridge {
  openExternal?: (url: string) => Promise<boolean>;
  importBrowserCookies?: () => Promise<{
    ok: boolean;
    results?: Array<{ browser: string; imported: number; skipped: number; reason?: string | null }>;
    reason?: string;
  }>;
  clearBrowserData?: () => Promise<{ ok: boolean; reason?: string }>;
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

export function BrowserPanel({ onClose, tabs }: { onClose: () => void; tabs?: ReactNode }) {
  const { t } = usePanelStrings();
  const bridge = desktopBridge();
  const viewRef = useRef<WebviewElement | null>(null);
  const [address, setAddress] = useState("");
  const [loading, setLoading] = useState(false);
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [canBack, setCanBack] = useState(false);
  const [canForward, setCanForward] = useState(false);
  const [importNote, setImportNote] = useState<string | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [clearArmed, setClearArmed] = useState(false);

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
  }, [bridge, sync, t]);

  const goBack = () => viewRef.current?.goBack();
  const goForward = () => viewRef.current?.goForward();
  const reload = () => {
    if (loading) viewRef.current?.stop();
    else viewRef.current?.reload();
  };
  const openOutside = () => {
    if (address === "") return;
    void bridge?.openExternal?.(address);
  };

  return (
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
        <ToolButton label={loading ? t("browserStop") : t("browserReload")} onClick={reload} testId="browser-reload">
          <RefreshCw className={cn("size-icon-s", loading && "animate-spin")} aria-hidden="true" />
        </ToolButton>
        <Input
          data-testid="browser-address"
          aria-label={t("browserAddress")}
          placeholder={t("browserAddressPlaceholder")}
          value={address}
          onChange={setAddress}
          spellCheck={false}
          onKeyDown={(event) => {
            if (event.key === "Enter") navigate(address);
            if (event.key === "Escape") {
              const view = viewRef.current;
              setAddress(view ? view.getURL() : "");
            }
          }}
          className="min-w-0 flex-1"
          classNames={{ field: "h-8 bg-card", input: "text-body" }}
        />
        <ToolButton label={t("browserOpenExternal")} onClick={openOutside} disabled={address === ""} testId="browser-external">
          <ExternalLink className="size-icon-s" aria-hidden="true" />
        </ToolButton>
        {/* Clearing is two presses and never moves the row: the first arms it in place, the
            second does it. What goes is this browser's own cookies, cache and stored site data. */}
        <button
          type="button"
          data-testid="browser-clear"
          aria-label={clearArmed ? t("browserClearConfirm") : t("browserClear")}
          onClick={() => {
            if (!clearArmed) {
              setClearArmed(true);
              return;
            }
            setClearArmed(false);
            void bridge?.clearBrowserData?.()
              .then((answer) => {
                setImportNote(answer?.ok ? t("browserClearDone") : t("browserImportFailed", { browser: "", reason: answer?.reason ?? "" }));
              })
              .catch((error: unknown) => {
                setImportNote(t("browserImportFailed", { browser: "", reason: error instanceof Error ? error.message : String(error) }));
              });
          }}
          className={cn(
            "shrink-0 rounded-md px-2 py-1 text-caption",
            clearArmed ? "bg-destructive font-medium text-destructive-foreground" : "text-muted-foreground hover:text-foreground",
          )}
        >
          <span className="inline-flex items-center gap-1">
            <Trash2 className="size-icon-s" aria-hidden="true" />
            {clearArmed ? t("browserClearConfirm") : t("browserClear")}
          </span>
        </button>
      </div>

      {failure !== null ? (
        <p data-testid="browser-failure" role="alert" className="shrink-0 px-3 pb-2 text-caption text-pen-pink">
          {failure}
        </p>
      ) : null}

      {/* The system browsers' sign-in state, offered once: importing copies the cookie store
          and decrypts it into this browser's own partition; nothing is asked again after. */}
      {bridge !== null ? (
        <div data-testid="browser-import" className="flex shrink-0 items-center gap-2 border-y border-border px-3 py-2">
          <p className="min-w-0 flex-1 text-caption text-tertiary">
            {importNote ?? t("browserImportHint")}
          </p>
          <button
            type="button"
            data-testid="browser-import-button"
            disabled={importBusy}
            onClick={() => {
              setImportBusy(true);
              void bridge.importBrowserCookies?.()
                .then((answer) => {
                  if (!answer?.ok || !answer.results?.length) {
                    setImportNote(answer?.reason ?? t("browserImportNone"));
                    return;
                  }
                  const parts = answer.results.map((row) => row.reason
                    ? t("browserImportFailed", { browser: row.browser, reason: row.reason })
                    : t("browserImportDone", { browser: row.browser, imported: row.imported, skipped: row.skipped }));
                  setImportNote(parts.join(" "));
                })
                .catch((error: unknown) => {
                  setImportNote(t("browserImportFailed", { browser: "", reason: error instanceof Error ? error.message : String(error) }));
                })
                .finally(() => setImportBusy(false));
            }}
            className="shrink-0 rounded-md bg-foreground px-2.5 py-1 text-caption font-medium text-background disabled:opacity-50"
          >
            {t("browserImport")}
          </button>
        </div>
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
            <div className="flex max-w-sm flex-col items-center pb-10 text-center">
              <Globe className="mb-6 size-16 text-foreground opacity-30" aria-hidden="true" />
              <h3 className="text-body font-medium text-foreground">{t("browser")}</h3>
              <p className="mt-2 text-caption text-tertiary">{t("browserEmpty")}</p>
            </div>
          </div>
        ) : null}
      </div>
    </PanelShell>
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
