"use client";

/**
 * Shared "Open" menu for a file: the operating system's registered applications (with their real
 * icons and localized names), an overflow "More open with" submenu plus the OS "Open with" dialog,
 * reveal in file manager, Save as, and absolute/relative path copies.
 *
 * One-off application picks in the menu never change the person's Settings default opener; the
 * primary split button always follows that setting. Executable-like files that go through a Shell
 * association ask for confirmation before running.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AppWindow,
  ChevronDown,
  Code2,
  Copy,
  ExternalLink,
  FolderOpen,
  Save,
} from "lucide-react";
import { api } from "../api";
import { Button } from "./motion/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./motion/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./motion/tooltip";
import { ConfirmModal } from "./confirm-modal";
import { ResourceMenuAction } from "./agents/ai-sidebar/resource-menu-action";
import { openFileWithOpener, useFileOpener } from "@/lib/file-opener";
import { requestExecConfirm } from "@/lib/exec-confirm-store";
import {
  groupFileApplications,
  resolvePrimaryOpen,
  type FileApplication,
  type PrimaryOpenSpec,
} from "@/lib/open-file-menu-model";
import {
  currentPlatformId,
  resolveAbsolutePath,
  resolveRelativePathLabel,
  revealMenuLabelKey,
  saveFileWithDialog,
  writeClipboardText,
} from "@/lib/file-open-actions";
import { usePanelStrings } from "../panels/use-panel-strings";

export type OpenMenuNotice = (kind: "error" | "info", message: string) => void;

/** Keyed icon failure state so a failed icon for file A never suppresses file B's icon. */
export function FileApplicationIcon({
  app,
  size = 16,
  fallback: Fallback = AppWindow,
}: {
  app: Pick<FileApplication, "id" | "iconDataUrl">;
  size?: number;
  fallback?: typeof AppWindow;
}) {
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const src = app.iconDataUrl || null;
  const key = `${app.id}\u0000${src ?? ""}`;
  const style = { width: size, height: size };
  if (src && failedKey !== key) {
    return (
      <img
        src={src}
        alt=""
        aria-hidden="true"
        data-testid="file-app-icon"
        style={style}
        className="shrink-0 rounded-[3px] object-contain"
        onError={() => setFailedKey(key)}
      />
    );
  }
  return <Fallback aria-hidden="true" style={style} className="shrink-0 text-muted-foreground" />;
}

/* -------------------------------------------------------------------------- */
/* Shared executable confirmation dialog                                      */
/*                                                                            */
/* A row's popover menu closes on select; if the confirmation lived inside the */
/* menu item it would unmount before the person answered. Requests therefore   */
/* go to a module-level store rendered by exactly one live host at a time.     */
/* -------------------------------------------------------------------------- */

import { clearExecConfirm, getExecConfirm, subscribeExecConfirm, type ExecConfirmRequest } from "@/lib/exec-confirm-store";

/**
 * Mounted once at the application root so the dialog is available from every surface (preview,
 * file-row popover, ChangedFile, Review) even when a menu or tree branch unmounts on select.
 */
export function SharedFileOpenConfirmHost() {
  const { t } = usePanelStrings();
  const [current, setCurrent] = useState<ExecConfirmRequest | null>(getExecConfirm);
  const [busy, setBusy] = useState(false);

  useEffect(() => subscribeExecConfirm(() => setCurrent(getExecConfirm())), []);

  const close = () => clearExecConfirm();
  return (
    <ConfirmModal
      open={current !== null}
      onOpenChange={(open) => { if (!open) close(); }}
      title={t("fileMenuExecTitle")}
      description={current ? t("fileMenuExecBody", { name: current.fileName }) : ""}
      confirmLabel={t("fileMenuExecConfirm")}
      cancelLabel={t("fileMenuCancel")}
      busy={busy}
      testId="open-file-exec-confirm"
      onConfirm={() => {
        const request = getExecConfirm();
        if (!request) return;
        setBusy(true);
        void request.run()
          .catch((error: unknown) => {
            // Confirmation retries run after the original caller returned, so their errors must
            // surface here instead of becoming unhandled rejections.
            const message = error instanceof Error ? error.message : String(error);
            window.dispatchEvent(new CustomEvent("nexon:file-open-notice", {
              detail: { kind: "error", message },
            }));
          })
          .finally(() => {
            setBusy(false);
            clearExecConfirm();
          });
      }}
    />
  );
}

/* -------------------------------------------------------------------------- */
/* Application query                                                          */
/* -------------------------------------------------------------------------- */

interface AppsState {
  key: string;
  apps: FileApplication[];
  loading: boolean;
}

interface CacheEntry {
  apps: FileApplication[];
  at: number;
}

// Associated apps and their icons depend on the file extension, never on which specific file it
// is. Keying the cache by extension means opening a second .ts file shows its apps and icons in
// the very first frame with zero network wait.
const appsCache = new Map<string, CacheEntry>();
const inflightByExt = new Map<string, Promise<FileApplication[]>>();
const cacheListeners = new Map<string, Set<() => void>>();
const APPS_CACHE_TTL_MS = 10 * 60_000;

function extensionCacheKey(filePath: string): string {
  const name = filePath.split(/[\\/]/).pop() ?? filePath;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "\u0000no-ext";
}

function subscribeCache(key: string, fn: () => void): () => void {
  let set = cacheListeners.get(key);
  if (!set) { set = new Set(); cacheListeners.set(key, set); }
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) cacheListeners.delete(key);
  };
}

function fetchExtensionApps(cwd: string, path: string, key: string, force: boolean): Promise<FileApplication[]> {
  const cached = appsCache.get(key);
  if (!force && cached && Date.now() - cached.at < APPS_CACHE_TTL_MS) {
    return Promise.resolve(cached.apps);
  }
  const pending = inflightByExt.get(key);
  if (pending && !force) return pending;
  const request = api.fileApps(cwd, path)
    .then((reply) => {
      const apps = Array.isArray(reply.apps) ? reply.apps : [];
      // Cache empty results briefly too, so an unknown extension never spams requests on hover.
      appsCache.set(key, { apps, at: apps.length > 0 ? Date.now() : Date.now() - APPS_CACHE_TTL_MS + 15_000 });
      cacheListeners.get(key)?.forEach((fn) => fn());
      return apps;
    })
    .catch(() => appsCache.get(key)?.apps ?? [])
    .finally(() => {
      if (inflightByExt.get(key) === request) inflightByExt.delete(key);
    });
  inflightByExt.set(key, request);
  return request;
}

/** Queries associated applications immediately on mount (prefetch) and shares them by extension. */
export function useFileApplications(cwd: string, inputPath: string) {
  const path = resolveAbsolutePath(cwd, inputPath);
  const cacheKey = `${cwd}\u0000${extensionCacheKey(path)}`;
  const extKey = cacheKey.split("\u0000")[1]!;
  const [state, setState] = useState<AppsState>(() => ({
    key: cacheKey,
    apps: appsCache.get(extKey)?.apps ?? [],
    loading: !appsCache.has(extKey),
  }));

  if (state.key !== cacheKey) {
    const cached = appsCache.get(extKey);
    setState({ key: cacheKey, apps: cached?.apps ?? [], loading: !cached });
  }

  useEffect(() => {
    const unsub = subscribeCache(extKey, () => {
      setState({ key: cacheKey, apps: appsCache.get(extKey)?.apps ?? [], loading: false });
    });
    // Prefetch as soon as the file preview/menu mounts rather than waiting for the arrow click.
    void fetchExtensionApps(cwd, path, extKey, false).then((apps) => {
      setState((prev) => (prev.key === cacheKey ? { key: cacheKey, apps, loading: false } : prev));
    });
    return unsub;
  }, [cwd, path, extKey, cacheKey]);

  const load = useCallback(async (force = false) => {
    if (!cwd || !path) return;
    setState((prev) => ({ key: cacheKey, apps: prev.key === cacheKey ? prev.apps : [], loading: true }));
    const apps = await fetchExtensionApps(cwd, path, extKey, force);
    setState({ key: cacheKey, apps, loading: false });
  }, [cwd, path, extKey, cacheKey]);

  return { apps: state.apps, loading: state.loading, load };
}

/* -------------------------------------------------------------------------- */
/* Shared actions                                                             */
/* -------------------------------------------------------------------------- */

function fileNameOf(filePath: string): string {
  return filePath.split(/[\\/]/).filter(Boolean).pop() || filePath;
}

function useMenuActions(cwd: string, inputPath: string, onNoticeProp?: OpenMenuNotice) {
  const path = resolveAbsolutePath(cwd, inputPath);
  const { t } = usePanelStrings();
  // Fall back to a global notice so surfaces without an inline error slot (ChangedFile, Review)
  // never fail silently when an app was uninstalled or a save fails.
  const onNotice = useMemo<OpenMenuNotice>(() => onNoticeProp ?? ((kind, message) => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("nexon:file-open-notice", { detail: { kind, message } }));
    }
  }), [onNoticeProp]);

  const runGuarded = useCallback(async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (error) {
      onNotice?.("error", t("filesOpenFailed", { error: error instanceof Error ? error.message : String(error) }));
    }
  }, [onNotice, t]);

  const openWithApp = useCallback(async (appId: string, name: string, confirmed = false) => {
    await runGuarded(async () => {
      const reply = await api.openFileApp(cwd, path, "open", appId, confirmed || undefined);
      if (reply.needsConfirmation && !confirmed) {
        requestExecConfirm(fileNameOf(path), () => openWithApp(appId, name, true));
        return;
      }
      if (!reply.ok && reply.error) throw new Error(reply.error);
    });
  }, [cwd, path, runGuarded]);

  const openWithEditorChoice = useCallback(async (choice: "system" | "custom"): Promise<void> => {
    await runGuarded(() => openFileWithOpener(cwd, path, choice));
  }, [cwd, path, runGuarded]);

  const runPrimary = useCallback(async (spec: PrimaryOpenSpec) => {
    if (spec.kind === "reveal") {
      await runGuarded(async () => { await api.reveal(cwd, path); });
      return;
    }
    if (spec.kind === "system") {
      await openWithEditorChoice("system");
      return;
    }
    if (spec.editor === "custom") {
      await openWithEditorChoice("custom");
      return;
    }
    await runGuarded(() => openFileWithOpener(cwd, path, spec.editor));
  }, [cwd, path, runGuarded, openWithEditorChoice]);

  const openEditor = useCallback(async (editor: "code" | "cursor" | "windsurf" | "zed") => {
    await runGuarded(() => openFileWithOpener(cwd, path, editor));
  }, [cwd, path, runGuarded]);

  const reveal = useCallback(() => {
    void runGuarded(async () => { await api.reveal(cwd, path); });
  }, [cwd, path, runGuarded]);

  const chooseAnother = useCallback(async (confirmed = false) => {
    await runGuarded(async () => {
      const reply = await api.openFileApp(cwd, path, "choose", undefined, confirmed || undefined);
      if (reply.needsConfirmation && !confirmed) {
        requestExecConfirm(fileNameOf(path), () => chooseAnother(true));
        return;
      }
      if (!reply.ok && !reply.cancelled) throw new Error(reply.error || "Choose-app failed");
    });
  }, [cwd, path, runGuarded]);

  const saveAs = useCallback(() => {
    void (async () => {
      try {
        const outcome = await saveFileWithDialog(cwd, path, fileNameOf(path));
        if (outcome === "saved") onNotice?.("info", t("fileMenuSaved"));
        else if (outcome === "downloaded") onNotice?.("info", t("fileMenuDownloaded"));
      } catch (error) {
        onNotice?.("error", t("fileMenuSaveFailed", { error: error instanceof Error ? error.message : String(error) }));
      }
    })();
  }, [cwd, path, onNotice, t]);

  const copyAbs = useCallback(() => {
    void runGuarded(async () => {
      await writeClipboardText(resolveAbsolutePath(cwd, path));
      onNotice?.("info", t("fileMenuCopied"));
    });
  }, [cwd, path, onNotice, runGuarded, t]);

  const copyRel = useCallback(() => {
    void runGuarded(async () => {
      const abs = resolveAbsolutePath(cwd, path);
      const rel = resolveRelativePathLabel(cwd, abs);
      await writeClipboardText(rel ?? abs);
      onNotice?.("info", t("fileMenuCopied"));
    });
  }, [cwd, path, onNotice, runGuarded, t]);

  return { openWithApp, openEditor, openWithEditorChoice, runPrimary, reveal, chooseAnother, saveAs, copyAbs, copyRel };
}

function PrimaryIcon({ spec }: { spec: PrimaryOpenSpec }) {
  if (spec.kind === "reveal") return <FolderOpen className="size-icon-s shrink-0" aria-hidden="true" />;
  if (spec.kind === "editor") return <Code2 className="size-icon-s shrink-0" aria-hidden="true" />;
  if (spec.iconDataUrl) {
    return <FileApplicationIcon app={{ id: "primary", iconDataUrl: spec.iconDataUrl }} size={16} />;
  }
  return <ExternalLink className="size-icon-s shrink-0" aria-hidden="true" />;
}

/** The menu rows shared by both dropdown surfaces so item sets and order never diverge. */
const NON_WIN_EDITORS: { id: string; name: string }[] = [
  { id: "code", name: "VS Code" },
  { id: "cursor", name: "Cursor" },
  { id: "windsurf", name: "Windsurf" },
  { id: "zed", name: "Zed" },
];

function OpenMenuEntries({
  apps,
  loading,
  actions,
}: {
  apps: FileApplication[];
  loading: boolean;
  actions: ReturnType<typeof useMenuActions>;
}) {
  const { t } = usePanelStrings();
  const platformId = currentPlatformId();
  const supportsNativeApps = platformId === "win32" || platformId === "darwin";
  const effectiveApps = useMemo(() => (
    apps.length > 0 || supportsNativeApps
      ? apps
      : NON_WIN_EDITORS.map((row) => ({ ...row, iconDataUrl: null, isDefault: false }))
  ), [apps, supportsNativeApps]);
  const { direct, overflow } = useMemo(() => groupFileApplications(effectiveApps), [effectiveApps]);
  const revealLabel = t(revealMenuLabelKey());
  const isEditorId = (id: string): id is "code" | "cursor" | "windsurf" | "zed" =>
    NON_WIN_EDITORS.some((row) => row.id === id);
  const pickApp = (app: FileApplication) => {
    if (isEditorId(app.id)) {
      void actions.openEditor(app.id);
      return;
    }
    void actions.openWithApp(app.id, app.name);
  };

  return (
    <>
      {loading && apps.length === 0 ? (
        // Invisible reserved height: the menu never flashes grey skeleton bars and the fixed
        // items below keep their exact position until the final app rows arrive all at once.
        <div className="h-[102px]" aria-hidden="true" />
      ) : null}
      {direct.map((app) => (
        <DropdownMenuItem
          key={app.id}
          data-testid={`file-app-${app.id}`}
          onSelect={() => pickApp(app)}
          textValue={t("fileMenuOpenWithApp", { name: app.name })}
          className="gap-2.5 py-1.5"
        >
          <FileApplicationIcon app={app} size={16} />
          <span className="min-w-0 flex-1 truncate text-foreground">
            {t("fileMenuOpenWithApp", { name: app.name })}
          </span>
          {app.isDefault ? (
            <span className="shrink-0 text-caption text-tertiary">{t("fileMenuDefaultBadge")}</span>
          ) : null}
        </DropdownMenuItem>
      ))}
      {!loading && effectiveApps.length === 0 ? (
        <DropdownMenuItem
          data-testid="file-app-default-fallback"
          onSelect={() => { void actions.openWithEditorChoice("system"); }}
          className="gap-2.5 py-1.5"
        >
          <ExternalLink className="size-4 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{t("fileMenuOpenWithDefault")}</span>
        </DropdownMenuItem>
      ) : null}
      {overflow.length > 0 || supportsNativeApps ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2.5 py-1.5">
            <AppWindow className="size-4 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{t("fileMenuMoreApps")}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-64 min-w-0 max-w-[calc(100vw-1rem)]">
            {overflow.length > 0 ? (
              <div className="flex max-h-[178px] min-h-0 flex-col gap-0.5 overflow-y-auto overscroll-contain pr-1 [scrollbar-width:thin]">
                {overflow.map((app) => (
                  <DropdownMenuItem
                    key={app.id}
                    data-testid={`file-app-sub-${app.id}`}
                    onSelect={() => pickApp(app)}
                    textValue={app.name}
                    className="h-7 min-h-7 shrink-0 gap-2"
                  >
                    <FileApplicationIcon app={app} size={16} />
                    <span className="min-w-0 flex-1 truncate">{app.name}</span>
                    {app.isDefault ? (
                      <span className="shrink-0 text-caption text-tertiary">{t("fileMenuDefaultBadge")}</span>
                    ) : null}
                  </DropdownMenuItem>
                ))}
              </div>
            ) : null}
            {overflow.length > 0 ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem
              data-testid="file-open-choose-another"
              onSelect={() => { void actions.chooseAnother(); }}
              className="gap-2"
            >
              <AppWindow className="size-4 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{t("fileMenuChooseApp")}</span>
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : null}

      <DropdownMenuSeparator />
      <DropdownMenuItem data-testid="file-open-reveal" onSelect={actions.reveal} className="gap-2.5 py-1.5">
        <FolderOpen className="size-4 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{revealLabel}</span>
      </DropdownMenuItem>
      <DropdownMenuItem data-testid="file-open-save-as" onSelect={actions.saveAs} className="gap-2.5 py-1.5">
        <Save className="size-4 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{t("fileMenuSaveAs")}</span>
      </DropdownMenuItem>
      <DropdownMenuItem data-testid="file-open-copy-abs" onSelect={actions.copyAbs} className="gap-2.5 py-1.5">
        <Copy className="size-4 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{t("fileMenuCopyAbs")}</span>
      </DropdownMenuItem>
      <DropdownMenuItem data-testid="file-open-copy-rel" onSelect={actions.copyRel} className="gap-2.5 py-1.5">
        <Copy className="size-4 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{t("fileMenuCopyRel")}</span>
      </DropdownMenuItem>
    </>
  );
}

/**
 * The screenshot-style split button: left half opens with the Settings preference, right half
 * opens the application and file-actions menu.
 */
export function OpenFileSplitButton({
  cwd,
  path,
  onNotice,
  testIdPrefix = "files-open-with",
}: {
  cwd: string;
  path: string;
  onNotice?: OpenMenuNotice;
  testIdPrefix?: string;
}) {
  const { t } = usePanelStrings();
  const [opener] = useFileOpener();
  const [menuOpen, setMenuOpen] = useState(false);
  const { apps, loading, load } = useFileApplications(cwd, path);
  const actions = useMenuActions(cwd, path, onNotice);
  const primary = useMemo(() => resolvePrimaryOpen(opener, apps, path, null), [opener, apps, path]);

  useEffect(() => {
    void load(false);
  }, [load]);

  const primaryTitle = primary.kind === "system"
    ? (primary.appName ? t("fileMenuOpenWithApp", { name: primary.appName }) : t("fileMenuOpenWithDefault"))
    : t("fileMenuOpen");

  return (
    <>
      <div className="flex shrink-0 items-center" onMouseEnter={() => { void load(false); }}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              data-testid={testIdPrefix}
              aria-label={primaryTitle}
              onClick={() => { void actions.runPrimary(primary); }}
              className="min-w-0 gap-1.5 whitespace-nowrap rounded-r-none px-2 pr-1 text-caption text-foreground"
            >
              <PrimaryIcon spec={primary} />
              <span className="truncate">{primary.kind === "reveal" ? t("fileMenuRevealShort") : t("fileMenuOpen")}</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" interactive={false}>{primaryTitle}</TooltipContent>
        </Tooltip>
        <DropdownMenu open={menuOpen} onOpenChange={(open) => { setMenuOpen(open); if (open) void load(false); }}>
          <DropdownMenuTrigger>
            <Button
              variant="ghost"
              size="sm"
              data-testid={`${testIdPrefix}-menu`}
              aria-label={t("filesOpenWith")}
              className="shrink-0 rounded-l-none px-1 text-caption text-foreground"
            >
              <ChevronDown className="size-icon-s text-tertiary" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={6} className="min-w-56 w-64 max-w-[calc(100vw-1rem)]">
            <OpenMenuEntries apps={apps} loading={loading} actions={actions} />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </>
  );
}

/**
 * Compact split icon button for ChangedFile / Review rows: clicking the icon opens with the
 * person's default opener, clicking the small arrow opens the shared dropdown menu.
 */
export function OpenFileMenuButton({
  cwd,
  path,
  onNotice,
  onPrimaryClick,
  testId = "open-file-menu",
  iconButton = false,
  label,
}: {
  cwd: string;
  path: string;
  onNotice?: OpenMenuNotice;
  /** When given, the primary half runs this callback instead of the default opener. */
  onPrimaryClick?: () => void;
  testId?: string;
  /** Renders an external-link icon on the primary half, matching the review row's visual language. */
  iconButton?: boolean;
  label?: string;
}) {
  const { t } = usePanelStrings();
  const [opener] = useFileOpener();
  const [menuOpen, setMenuOpen] = useState(false);
  const { apps, loading, load } = useFileApplications(cwd, path);
  const actions = useMenuActions(cwd, path, onNotice);
  const primary = useMemo(() => resolvePrimaryOpen(opener, apps, path, null), [opener, apps, path]);

  return (
    <>
      <span className="inline-flex shrink-0 items-center" onMouseEnter={() => { void load(false); }}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={label ?? t("filesOpenPreferred")}
              data-testid={testId}
              onClick={() => { if (onPrimaryClick) onPrimaryClick(); else void actions.runPrimary(primary); }}
              className={iconButton
                ? "size-6 rounded-r-none px-0 text-tertiary hover:text-foreground"
                : "size-6 rounded-r-none px-0 text-tertiary hover:text-foreground"}
            >
              {iconButton ? <ExternalLink className="size-icon-xs" aria-hidden="true" /> : <PrimaryIcon spec={primary} />}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" interactive={false}>{label ?? t("filesOpenPreferred")}</TooltipContent>
        </Tooltip>
        <DropdownMenu open={menuOpen} onOpenChange={(open) => { setMenuOpen(open); if (open) void load(false); }}>
          <DropdownMenuTrigger>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("filesOpenWith")}
              data-testid={`${testId}-arrow`}
              className="size-6 w-4 rounded-l-none px-0 text-tertiary hover:text-foreground"
            >
              <ChevronDown className="size-3" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={6} className="min-w-56 w-64 max-w-[calc(100vw-1rem)]">
            <OpenMenuEntries apps={apps} loading={loading} actions={actions} />
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </>
  );
}

/**
 * Flat menu actions for a file row's popover menu (which renders `ResourceMenuAction` buttons and
 * cannot host `DropdownMenuSub`). Mount this only while that row's menu is open so associated
 * applications are queried on demand, never for every row in the tree.
 */
export function OpenFileRowMenuItems({
  cwd,
  path,
  onClose,
  onNotice,
  includeReveal = true,
  includeSystemFallback = false,
}: {
  cwd: string;
  path: string;
  onClose: () => void;
  onNotice?: OpenMenuNotice;
  includeReveal?: boolean;
  /** When the caller hid its own "system default" row to avoid duplicating the default candidate, supply a fallback while apps load. */
  includeSystemFallback?: boolean;
}) {
  const { t } = usePanelStrings();
  const { apps, loading, load } = useFileApplications(cwd, path);
  const actions = useMenuActions(cwd, path, onNotice);
  const isWindows = currentPlatformId() === "win32";
  const shownApps = useMemo(() => {
    if (!isWindows && apps.length === 0) {
      return NON_WIN_EDITORS.map((row) => ({ ...row, iconDataUrl: null, isDefault: false }));
    }
    const grouped = groupFileApplications(apps);
    return [...grouped.direct, ...grouped.overflow].slice(0, 5);
  }, [apps, isWindows]);
  const revealLabel = t(revealMenuLabelKey());

  useEffect(() => {
    void load(false);
  }, [load]);

  const wrap = (fn: () => void) => () => {
    onClose();
    fn();
  };
  const pickRowApp = (app: FileApplication) => {
    if (NON_WIN_EDITORS.some((row) => row.id === app.id)) {
      void actions.openEditor(app.id as "code" | "cursor" | "windsurf" | "zed");
      return;
    }
    void actions.openWithApp(app.id, app.name);
  };

  return (
    <>
      {shownApps.map((app) => (
        <ResourceMenuAction
          key={app.id}
          icon={AppWindow}
          iconNode={<FileApplicationIcon app={app} size={14} />}
          onSelect={wrap(() => pickRowApp(app))}
          testId={`file-row-app-${app.id}`}
        >
          {t("fileMenuOpenWithApp", { name: app.name })}
        </ResourceMenuAction>
      ))}
      {includeSystemFallback && (loading || shownApps.every((app) => !app.isDefault)) ? (
        <ResourceMenuAction icon={ExternalLink} onSelect={wrap(() => { void actions.openWithEditorChoice("system"); })} testId="file-row-open-system">
          {t("fileMenuOpenWithDefault")}
        </ResourceMenuAction>
      ) : null}
      {includeReveal ? (
        <ResourceMenuAction icon={FolderOpen} onSelect={wrap(actions.reveal)} testId="file-row-reveal">
          {revealLabel}
        </ResourceMenuAction>
      ) : null}
      <ResourceMenuAction icon={Save} onSelect={wrap(actions.saveAs)} testId="file-row-save-as">
        {t("fileMenuSaveAs")}
      </ResourceMenuAction>
      <ResourceMenuAction icon={Copy} onSelect={wrap(actions.copyAbs)} testId="file-row-copy-abs">
        {t("fileMenuCopyAbs")}
      </ResourceMenuAction>
      <ResourceMenuAction icon={Copy} onSelect={wrap(actions.copyRel)} testId="file-row-copy-rel">
        {t("fileMenuCopyRel")}
      </ResourceMenuAction>
    </>
  );
}
