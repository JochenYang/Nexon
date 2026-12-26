"use client";

/**
 * The Files panel: one folder at a time, and a preview of the file picked.
 *
 * Text is read as text, an image as an image, a delimited file as a table, and
 * anything else is described by its size with a download link — the server
 * decides the kind, this panel only draws it.
 *
 * The listing is the resource tree of beUI's `AISidebar`: the folder is the one
 * container, its entries are the rows. A row is a leaf on purpose, so a click
 * selects it — a folder's own children would need a second request per row, and
 * the panel already walks folders one at a time. The file API only reads, so a
 * drag or a rename is refused and the tree snaps back.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { estimateStringBytes, parseTupleKey, registerSessionCachePruner, storeWithCacheBudget } from "@/lib/cache-budget";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowLeft, Check, ChevronDown, Code2, Copy, Download, ExternalLink, Eye, Folder, FolderOpen, FolderUp, Maximize2, MessageCircleQuestion, Minimize2, RefreshCw } from "lucide-react";
import { AISidebar, type SidebarResource } from "@/components/agents/ai-sidebar";
import { ResourceMenuAction } from "@/components/agents/ai-sidebar/resource-menu-action";
import { CodeBlock } from "@/components/agents/code-block";
import { FileTypeIcon } from "@/lib/file-badge";
import { openFileWithOpener, useFileOpener, type FileOpenerId } from "@/lib/file-opener";
import { createMarkdownComponents } from "@/lib/markdown";
import { languageOf } from "@/lib/patch";
import { Button, ButtonLink } from "@/components/motion/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/motion/dropdown-menu";
import { Table, type TableColumn } from "@/components/motion/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { TooltipButton } from "@/components/tooltip-button";
import { api, type FileEntry, type PreviewDescriptor } from "../api";
import { currentPreviewPath, pushPreviewHistory, stepPreviewHistory, type PreviewHistory } from "@/lib/preview-history";
import {
  IconButton,
  PanelEmpty,
  PanelError,
  PanelLoading,
  useAsync,
  useFilledHeight,
} from "./shared";
import { usePanelStrings } from "./use-panel-strings";

/** How much of a text file the panel reads into the browser. */
const MAX_TEXT_CHARS = 20_000;
/** The service cuts a preview page at this many characters; the frame says so when it does. */
const MAX_PREVIEW_CHARS = 200_000;
/** How much of a delimited file the table draws. */
const MAX_ROWS = 500;
const MAX_COLUMNS = 40;

/** The applications a file can be opened with; the one picked last is the main button's. */
const OPENERS = [
  { id: "system", icon: ExternalLink },
  { id: "explorer", icon: FolderOpen },
  { id: "code", icon: Code2 },
  { id: "cursor", icon: Code2 },
  { id: "windsurf", icon: Code2 },
  { id: "zed", icon: Code2 },
] as const;

type PanelTranslate = ReturnType<typeof usePanelStrings>["t"];

/** The name of one application, in the panel's language. */
function openerLabel(id: string, t: PanelTranslate): string {
  switch (id) {
    case "system": return t("filesOpenSystem");
    case "explorer": return t("filesReveal");
    case "cursor": return "Cursor";
    case "windsurf": return "Windsurf";
    case "zed": return "Zed";
    default: return "VS Code";
  }
}
const ROW_HEIGHT = 32;
const FILES_CACHE_LIMIT = 20;
const FILES_PREVIEW_CACHE_LIMIT = 12;
const FILES_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
const FILES_PREVIEW_SINGLE_LIMIT = 2 * 1024 * 1024;
const COLD_SPINNER_DELAY_MS = 150;

type FilesListing = Awaited<ReturnType<typeof api.files>>;

type Preview = {
  kind: string;
  name: string;
  path: string;
  text?: string;
  dataUrl?: string;
  bytes?: number;
  truncated?: boolean;
  /** A recording's own kind, and the type the element is given. */
  media?: "audio" | "video";
  mime?: string;
  /** The service's descriptor of how to draw this file and which header actions apply. */
  preview?: PreviewDescriptor;
};

const filesListingCache = new Map<string, FilesListing>();
const filesNavCache = new Map<string, { stack: string[]; previewPath: string | null; history: PreviewHistory }>();
const filesPreviewCache = new Map<string, Preview>();

function previewBytes(preview: Preview): number {
  return estimateStringBytes(preview.text) + estimateStringBytes(preview.dataUrl) + 128;
}

registerSessionCachePruner((keepSessionId, keepCwd, mode = "keep") => {
  if (mode === "drop" || !keepSessionId) return;
  for (const key of [...filesPreviewCache.keys()]) {
    const tuple = parseTupleKey(key);
    if (tuple && keepCwd && tuple[0] === keepCwd) continue;
    filesPreviewCache.delete(key);
  }
});

function storePreviewCache(key: string, value: Preview): void {
  storeWithCacheBudget(filesPreviewCache, key, value, {
    maxEntries: FILES_PREVIEW_CACHE_LIMIT,
    maxBytes: FILES_PREVIEW_MAX_BYTES,
    maxEntryBytes: FILES_PREVIEW_SINGLE_LIMIT,
    measureBytes: previewBytes,
  });
}

function cacheSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > FILES_CACHE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function filesCacheKey(cwd: string, folder: string): string {
  return JSON.stringify([cwd, folder]);
}

type DelimitedRow = { id: string; cells: string[] };

/** The file API only reads, so a drag or a rename is refused and the tree snaps back. */
function readOnly(): Promise<never> {
  return Promise.reject(new Error("This folder is read-only."));
}

/** `folder` as the reader sees it: relative to the root the listing came from. */
function relativeFolder(root: string, folder: string): string {
  if (!folder.startsWith(root)) return folder;
  const rest = folder.slice(root.length).replace(/^[\\/]+/, "");
  return rest || ".";
}

/**
 * One delimited line into cells. Quotes protect a delimiter and a doubled quote
 * is a literal one; a newline inside quotes is not handled, because this is a
 * preview: the file is one download away and the table says when it cut rows.
 */
function splitRow(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (quoted) {
      if (char !== '"') {
        current += char;
      } else if (line[at + 1] === '"') {
        current += '"';
        at += 1;
      } else {
        quoted = false;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === delimiter) {
      cells.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  cells.push(current);
  return cells;
}

function delimitedRows(text: string, delimiter: string): { header: string[]; rows: DelimitedRow[]; cut: boolean } {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return { header: [], rows: [], cut: false };
  const header = splitRow(lines[0], delimiter).slice(0, MAX_COLUMNS);
  const body = lines.slice(1);
  const rows = body.slice(0, MAX_ROWS).map((line, index) => ({
    id: String(index),
    cells: splitRow(line, delimiter).slice(0, MAX_COLUMNS),
  }));
  const cut = body.length > MAX_ROWS || lines.some((line) => splitRow(line, delimiter).length > MAX_COLUMNS);
  return { header, rows, cut };
}

export function FilesPanel({ cwd, refreshKey = 0 }: { cwd: string; refreshKey?: number }) {
  const { t } = usePanelStrings();
  const [scope, setScope] = useState(cwd);
  const [stack, setStack] = useState<string[]>(() => filesNavCache.get(cwd)?.stack ?? ["."]);
  const [previewPath, setPreviewPath] = useState<string | null>(() => filesNavCache.get(cwd)?.previewPath ?? null);
  const [history, setHistory] = useState<PreviewHistory>(() => filesNavCache.get(cwd)?.history ?? { paths: [], index: -1 });
  const [keptListing, setKeptListing] = useState<{ cwd: string; data: FilesListing | null }>({
    cwd,
    data: null,
  });
  const current = stack[stack.length - 1] ?? ".";

  // A new project starts at its own saved folder (or root). Adjusting during render
  // (rather than in an effect) means the listing never runs once against the previous
  // project's path, which the server would refuse.
  if (scope !== cwd) {
    const saved = filesNavCache.get(cwd);
    setScope(cwd);
    setStack(saved?.stack ?? ["."]);
    setPreviewPath(saved?.previewPath ?? null);
    setHistory(saved?.history ?? { paths: [], index: -1 });
    setKeptListing({ cwd, data: null });
  }

  useEffect(() => {
    cacheSet(filesNavCache, cwd, { stack, previewPath, history });
  }, [cwd, stack, previewPath, history]);

  const showPreview = (path: string) => {
    setHistory((previous) => pushPreviewHistory(previous, path));
    setPreviewPath(path);
  };
  const historyStep = (delta: -1 | 1) => {
    const next = stepPreviewHistory(history, delta);
    if (next === history) return;
    const path = currentPreviewPath(next);
    setHistory(next);
    if (path) setPreviewPath(path);
  };

  const cacheKey = filesCacheKey(cwd, current);
  const cachedListing = filesListingCache.get(cacheKey) ?? null;
  const listing = useAsync(() => api.files(cwd, current), [cwd, current]);
  const seenRefresh = useRef(refreshKey);
  const { reload: reloadListing } = listing;
  const [opener] = useFileOpener();
  const [menuError, setMenuError] = useState<string | null>(null);
  const openMenuEntry = (entryPath: string, choice: FileOpenerId) => {
    setMenuError(null);
    void openFileWithOpener(cwd, entryPath, choice).catch((error) => {
      setMenuError(t("filesOpenFailed", { error: error instanceof Error ? error.message : String(error) }));
    });
  };
  useEffect(() => {
    if (seenRefresh.current === refreshKey) return;
    seenRefresh.current = refreshKey;
    reloadListing();
  }, [refreshKey, reloadListing]);
  useEffect(() => {
    if (listing.data) {
      cacheSet(filesListingCache, filesCacheKey(cwd, current), listing.data);
      setKeptListing({ cwd, data: listing.data });
    }
  }, [cwd, current, listing.data]);
  // Keep showing cached/previous rows while revalidating so tab switches and folder navigation
  // never flash to a loading spinner and remount the tree.
  const shownListing = listing.data ?? cachedListing ?? (keptListing.cwd === cwd ? keptListing.data : null);
  const [showColdLoading, setShowColdLoading] = useState(false);
  useEffect(() => {
    if (!listing.loading || shownListing) {
      setShowColdLoading(false);
      return;
    }
    const timer = window.setTimeout(() => setShowColdLoading(true), COLD_SPINNER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [listing.loading, shownListing]);
  const folder = shownListing ? relativeFolder(shownListing.root, shownListing.folder) : current;
  const listed = shownListing?.items;
  const entries = useMemo(() => listed ?? [], [listed]);
  const byPath = useMemo(() => new Map(entries.map((entry) => [entry.path, entry])), [entries]);
  const rootId = `folder:${folder}`;
  const tree = useMemo<SidebarResource[]>(() => [{
    id: rootId,
    label: folder,
    kind: "folder",
    children: entries.map((entry) => ({ id: entry.path, label: entry.name, kind: "file" })),
  }], [rootId, folder, entries]);

  const open = (entry: FileEntry) => {
    if (entry.directory) {
      setStack((visited) => [...visited, entry.path]);
      return;
    }
    showPreview(entry.path);
  };

  if (previewPath) {
    return (
      <FilePreview
        cwd={cwd}
        path={previewPath}
        onBack={() => setPreviewPath(null)}
        history={history}
        onHistoryStep={historyStep}
      />
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1">
        <IconButton
          label={t("up")}
          disabled={stack.length <= 1}
          onClick={() => setStack((visited) => visited.slice(0, -1))}
        >
          <FolderUp className="size-icon-s" aria-hidden="true" />
        </IconButton>
        <IconButton label={t("refresh")} onClick={listing.reload}>
          <RefreshCw className="size-icon-s" aria-hidden="true" />
        </IconButton>
        <Tooltip>
          <TooltipTrigger asChild>
            <p className="min-w-0 flex-1 truncate font-mono text-caption text-tertiary">
              {folder}
            </p>
          </TooltipTrigger>
          <TooltipContent side="top">{folder}</TooltipContent>
        </Tooltip>
      </div>

      {menuError ? <p className="px-1 text-caption text-destructive" data-testid="files-menu-error">{menuError}</p> : null}
      {listing.loading && !shownListing && showColdLoading ? <PanelLoading /> : null}
      {listing.error && !shownListing ? <PanelError message={listing.error} onRetry={listing.reload} /> : null}
      {!listing.loading && !listing.error && entries.length === 0 ? (
        <PanelEmpty>{t("filesEmpty")}</PanelEmpty>
      ) : null}

      {entries.length > 0 ? (
        <AISidebar
          key={cwd}
          items={tree}
          expandedIds={[rootId]}
          onExpandedChange={() => {}}
          animate={false}
          ariaLabel={t("filesTree")}
          onActiveChange={(id) => {
            const entry = byPath.get(id);
            if (entry) open(entry);
          }}
          onMove={readOnly}
          onRename={readOnly}
          renderIcon={(item) => {
            const entry = byPath.get(item.id);
            // The folder row keeps the component's own icon, which follows its expanded state.
            if (!entry) return undefined;
            return entry.directory ? (
              <Folder className="size-4 text-pen-blue" aria-hidden="true" />
            ) : (
              <FileTypeIcon path={entry.path} />
            );
          }}
          renderMenu={(item, controls) => {
            const entry = byPath.get(item.id);
            if (!entry) {
              return (
                <>
                  <ResourceMenuAction icon={FolderUp} onSelect={() => {
                    controls.close();
                    setStack((visited) => (visited.length > 1 ? visited.slice(0, -1) : visited));
                  }}>{t("up")}</ResourceMenuAction>
                  <ResourceMenuAction icon={RefreshCw} onSelect={() => {
                    controls.close();
                    listing.reload();
                  }}>{t("refresh")}</ResourceMenuAction>
                </>
              );
            }
            return (
              <>
                <ResourceMenuAction icon={entry.directory ? FolderOpen : Eye} onSelect={() => {
                  controls.close();
                  open(entry);
                }}>{entry.directory ? t("filesOpen") : t("filesPreview")}</ResourceMenuAction>
                {entry.directory ? null : (
                  <ResourceMenuAction
                    icon={opener === "explorer" ? FolderOpen : opener === "system" ? ExternalLink : Code2}
                    onSelect={() => {
                      controls.close();
                      openMenuEntry(entry.path, opener);
                    }}
                  >
                    {openerLabel(opener, t)}
                  </ResourceMenuAction>
                )}
                {entry.directory || opener !== "explorer" ? (
                  <ResourceMenuAction icon={FolderOpen} onSelect={() => {
                    controls.close();
                    openMenuEntry(entry.path, "explorer");
                  }}>
                    {t("filesReveal")}
                  </ResourceMenuAction>
                ) : null}
                {entry.directory ? null : (
                  <ButtonLink
                    href={api.downloadUrl(cwd, entry.path)}
                    download={entry.name}
                    variant="ghost"
                    size="sm"
                    onClick={() => controls.close()}
                    className="h-8 w-full justify-start gap-2 rounded-lg px-3 text-xs"
                  >
                    <Download className="size-3.5" aria-hidden="true" />
                    {t("download")}
                  </ButtonLink>
                )}
              </>
            );
          }}
        />
      ) : null}
    </div>
  );
}

function FilePreview({ cwd, path, onBack, history, onHistoryStep }: {
  cwd: string;
  path: string;
  onBack: () => void;
  history: PreviewHistory;
  onHistoryStep: (delta: -1 | 1) => void;
}) {
  const { t } = usePanelStrings();
  const previewKey = filesCacheKey(cwd, path);
  const state = useAsync<Preview>(() => api.file(cwd, path), [cwd, path]);
  useEffect(() => {
    if (state.data) storePreviewCache(previewKey, state.data);
  }, [previewKey, state.data]);
  const file = state.data ?? filesPreviewCache.get(previewKey) ?? null;
  const [showLoading, setShowLoading] = useState(false);
  useEffect(() => {
    if (!state.loading || file) {
      setShowLoading(false);
      return;
    }
    const timer = window.setTimeout(() => setShowLoading(true), COLD_SPINNER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [state.loading, file]);
  const download = api.downloadUrl(cwd, path);
  /** The file as a drawing element reads it; a page or an image is never served this way. */
  const inline = api.fileUrl(cwd, path);
  /** Why the file could not be opened in another application. */
  const [openFailure, setOpenFailure] = useState<string | null>(null);
  /** Copies of the path, with a short confirmation beside the name. */
  const [copied, setCopied] = useState(false);
  /** Whether the preview fills the window instead of the right column. */
  const [fullscreen, setFullscreen] = useState(false);
  /** The tool a file opens with by default: shared with Settings → General and other panels. */
  const [opener, setOpener] = useFileOpener();
  useEffect(() => { setFullscreen(false); setCopied(false); }, [path]);
  const openExternally = async (choice: FileOpenerId): Promise<void> => {
    setOpenFailure(null);
    try {
      await openFileWithOpener(cwd, path, choice);
    } catch (error) {
      setOpenFailure(t("filesOpenFailed", { error: error instanceof Error ? error.message : String(error) }));
    }
  };
  const refresh = (): void => {
    filesPreviewCache.delete(previewKey);
    state.reload();
  };
  const copyPath = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // A clipboard the page may not write needs no error line; the path is still visible above.
    }
  };
  /**
   * The code the file was written as, or the page it makes. The service's descriptor says which
   * renderer and actions apply; a review reads the code, a preview shows what a browser draws.
   */
  const descriptor: PreviewDescriptor = file?.preview ?? { renderer: "none", actions: [] };
  const [view, setView] = useState<"code" | "preview">("preview");
  useEffect(() => { setView("preview"); }, [path]);
  const askNexon = (): void => {
    window.dispatchEvent(new CustomEvent("nexon:composer-fill", {
      detail: { prompt: t("filesAskPrompt", { path, cwd }) },
    }));
  };
  const prettyJson = useMemo(() => {
    if (!file || file.kind !== "text" || !/\.json$/i.test(file.name) || !file.text) return null;
    try {
      return JSON.stringify(JSON.parse(file.text), null, 2);
    } catch {
      return null;
    }
  }, [file]);
  const isJsonFormatted = prettyJson !== null;
  const canCodePreview = descriptor.actions.includes("code") && descriptor.actions.includes("preview");
  const previewable = canCodePreview;
  const drawsHtmlFrame = previewable && view === "preview" && descriptor.renderer === "html";
  const drawsSvgFrame = previewable && view === "preview" && descriptor.renderer === "svg";
  const drawsMarkdown = previewable && view === "preview" && descriptor.renderer === "markdown";
  const markdownComponents = useMemo(() => createMarkdownComponents(), []);
  /** The blob a sandboxed frame reads; revoked when the file changes or the panel closes. */
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  /** A picture's own size, when its name says it is drawn at a multiple. */
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => { setImageSize(null); }, [path]);
  useEffect(() => {
    if (!drawsSvgFrame || !file?.text) {
      setFrameUrl(null);
      return;
    }
    const url = URL.createObjectURL(new Blob([file.text], { type: "image/svg+xml" }));
    setFrameUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [drawsSvgFrame, file?.text]);

  const delimited = useMemo(() => {
    if (!file || file.kind !== "text" || !file.text) return null;
    if (!/\.csv$/i.test(file.name)) return /\.tsv$/i.test(file.name) ? delimitedRows(file.text, "\t") : null;
    return delimitedRows(file.text, ",");
  }, [file]);

  return (
    <div className={fullscreen
      ? "fixed inset-0 z-50 flex min-h-0 flex-col gap-2 bg-background p-3"
      : "flex h-full min-h-0 flex-col gap-2"}>
      <div className="flex shrink-0 items-center gap-1">
        <TooltipButton label={t("filesBack")} data-testid="files-back" variant="ghost" size="sm"
          onClick={onBack} className="size-7 shrink-0 rounded-md px-0">
          <ArrowLeft className="size-icon-s" aria-hidden="true" />
        </TooltipButton>
        <TooltipButton label={t("filesHistoryBack")} data-testid="files-history-back" variant="ghost" size="sm"
          disabled={history.index <= 0}
          onClick={() => onHistoryStep(-1)} className="size-7 shrink-0 rounded-md px-0">
          <ChevronDown className="size-icon-s rotate-90" aria-hidden="true" />
        </TooltipButton>
        <TooltipButton label={t("filesHistoryForward")} data-testid="files-history-forward" variant="ghost" size="sm"
          disabled={history.index < 0 || history.index >= history.paths.length - 1}
          onClick={() => onHistoryStep(1)} className="size-7 shrink-0 rounded-md px-0">
          <ChevronDown className="size-icon-s -rotate-90" aria-hidden="true" />
        </TooltipButton>
        {/* The name reads first, as the reference does; the actions sit together at the end. */}
        <Tooltip>
          <TooltipTrigger asChild>
            <span data-testid="files-name" className="flex min-w-0 flex-1 items-center gap-1.5 font-medium text-foreground">
              {file ? <FileTypeIcon path={file.path} /> : null}
              <span className="truncate">{file?.name ?? ""}</span>
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom" interactive={false}>{file?.name ?? ""}</TooltipContent>
        </Tooltip>
        {copied ? (
          <span data-testid="files-path-copied" className="shrink-0 text-caption text-tertiary">{t("filesPathCopied")}</span>
        ) : null}
        {/* Code or the page it makes. Only a file the browser would draw gets the choice. */}
        {previewable ? (
          <div className="ml-1 flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5" role="group" aria-label={t("filesView")}>
            <Button
              variant="ghost" size="sm" aria-pressed={view === "code"} data-testid="files-view-code"
              onClick={() => setView("code")}
              className={view === "code" ? "h-6 whitespace-nowrap px-2 text-caption bg-background text-foreground" : "h-6 whitespace-nowrap px-2 text-caption"}
            >
              {t("filesViewCode")}
            </Button>
            <Button
              variant="ghost" size="sm" aria-pressed={view === "preview"} data-testid="files-view-preview"
              onClick={() => setView("preview")}
              className={view === "preview" ? "h-6 whitespace-nowrap px-2 text-caption bg-background text-foreground" : "h-6 whitespace-nowrap px-2 text-caption"}
            >
              {isJsonFormatted ? t("filesViewFormatted") : t("filesViewPreview")}
            </Button>
          </div>
        ) : null}
        {descriptor.actions.includes("open-browser") ? (
          <DropdownMenu>
            <div className="flex shrink-0 items-center">
              {/* The main button opens with the tool chosen last; the arrow offers the others. */}
              <Button
                variant="ghost" size="sm" data-testid="files-open-with"
                onClick={() => void openExternally(opener)}
                className="min-w-0 gap-1 whitespace-nowrap rounded-r-none px-2 pr-1 text-caption"
              >
                {opener === "explorer" ? <FolderOpen className="size-icon-s shrink-0" aria-hidden="true" />
                  : opener === "system" ? <ExternalLink className="size-icon-s shrink-0" aria-hidden="true" />
                    : <Code2 className="size-icon-s shrink-0" aria-hidden="true" />}
                <span className="truncate">{openerLabel(opener, t)}</span>
              </Button>
              <DropdownMenuTrigger>
                <Button variant="ghost" size="sm" data-testid="files-open-with-menu" aria-label={t("filesOpenWith")} className="shrink-0 rounded-l-none px-1 text-caption">
                  <ChevronDown className="size-icon-s text-tertiary" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
            </div>
            <DropdownMenuContent align="end" sideOffset={6} className="min-w-44">
              {OPENERS.map((row) => (
                <DropdownMenuItem
                  key={row.id}
                  onSelect={() => { setOpener(row.id); void openExternally(row.id); }}
                  textValue={openerLabel(row.id, t)}
                  data-testid={`files-open-with-${row.id}`}
                  className="gap-2"
                >
                  <row.icon className="size-3.5 text-tertiary" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{openerLabel(row.id, t)}</span>
                  {opener === row.id ? <Check className="size-3 text-muted-foreground" aria-hidden="true" /> : null}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {descriptor.actions.includes("download") ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <ButtonLink
                href={download}
                download={file?.name}
                data-testid="files-download"
                variant="ghost"
                size="sm"
                aria-label={t("download")}
                className="size-7 shrink-0 rounded-md px-0"
              >
                <Download className="size-icon-s" aria-hidden="true" />
              </ButtonLink>
            </TooltipTrigger>
            <TooltipContent side="bottom" interactive={false}>{t("download")}</TooltipContent>
          </Tooltip>
        ) : null}
        {descriptor.actions.includes("refresh") ? (
          <TooltipButton label={t("filesRefresh")} data-testid="files-refresh" variant="ghost" size="sm"
            onClick={refresh} className="size-7 shrink-0 rounded-md px-0">
            <RefreshCw className="size-icon-s" aria-hidden="true" />
          </TooltipButton>
        ) : null}
        {descriptor.actions.includes("copy-path") ? (
          <TooltipButton label={t("filesCopyPath")} data-testid="files-copy-path" variant="ghost" size="sm"
            onClick={() => void copyPath()} className="size-7 shrink-0 rounded-md px-0">
            <Copy className="size-icon-s" aria-hidden="true" />
          </TooltipButton>
        ) : null}
        {descriptor.actions.includes("ask") ? (
          <TooltipButton label={t("filesAsk")} data-testid="files-ask" variant="ghost" size="sm"
            onClick={askNexon} className="size-7 shrink-0 rounded-md px-0">
            <MessageCircleQuestion className="size-icon-s" aria-hidden="true" />
          </TooltipButton>
        ) : null}
        {descriptor.actions.includes("fullscreen") ? (
          <TooltipButton
            label={fullscreen ? t("filesExitFullscreen") : t("filesFullscreen")}
            data-testid="files-fullscreen"
            variant="ghost" size="sm"
            onClick={() => setFullscreen((value) => !value)}
            className="size-7 shrink-0 rounded-md px-0"
          >
            {fullscreen
              ? <Minimize2 className="size-icon-s" aria-hidden="true" />
              : <Maximize2 className="size-icon-s" aria-hidden="true" />}
          </TooltipButton>
        ) : null}
      </div>
      {openFailure ? (
        <p className="shrink-0 text-caption text-destructive" role="alert" data-testid="files-open-failure">
          {openFailure}
        </p>
      ) : null}

      {state.loading && showLoading ? <PanelLoading /> : null}
      {state.error ? <PanelError message={state.error} onRetry={state.reload} /> : null}

      {file ? (
        <>
          {/* The picture is shown as large as the panel's remaining height allows and never
              stretched past its own size; the area itself reaches the bottom of the panel. */}
          {file.kind === "image" && file.dataUrl ? (
            <div
              className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-md border border-border"
              // A transparent picture reads against a checkerboard, the way every image tool shows it.
              style={{ backgroundImage: "repeating-conic-gradient(rgba(127,127,127,0.12) 0% 25%, transparent 0% 50%)", backgroundSize: "16px 16px" }}
            >
              <img
                src={file.dataUrl}
                alt={file.name}
                onLoad={(event) => {
                  // A file drawn at 2× is shown at the size it was meant to be seen, not twice it.
                  const scale = Number(/@([0-9.]+)x/i.exec(file.name)?.[1] ?? 1);
                  const node = event.currentTarget;
                  setImageSize(scale > 0 && scale !== 1
                    ? { width: node.naturalWidth / scale, height: node.naturalHeight / scale }
                    : null);
                }}
                style={imageSize ?? undefined}
                className="max-h-full max-w-full object-contain"
              />
            </div>
          ) : null}

          {file.kind === "pdf" ? (
            <iframe
              title={file.name}
              data-testid="files-pdf"
              allow=""
              referrerPolicy="no-referrer"
              src={`${inline}#view=FitH`}
              className="min-h-0 flex-1 rounded-md border border-border bg-card"
            />
          ) : null}

          {file.kind === "media" && file.media === "video" ? (
            <div className="flex min-h-0 flex-1 items-center justify-center">
              <video data-testid="files-video" controls src={inline} className="max-h-full max-w-full rounded-md border border-border" />
            </div>
          ) : null}
          {file.kind === "media" && file.media === "audio" ? (
            <div className="flex min-h-0 flex-1 items-center justify-center">
              <audio data-testid="files-audio" controls src={inline} className="w-full" />
            </div>
          ) : null}

          {file.kind === "text" && delimited ? (
            <div className="flex min-h-0 flex-1 flex-col gap-2">
              {delimited.header.length === 0 ? (
                <PanelEmpty>{t("filesEmpty")}</PanelEmpty>
              ) : (
                <DelimitedTable header={delimited.header} rows={delimited.rows} />
              )}
              {delimited.cut ? (
                <p className="shrink-0 text-caption text-tertiary">
                  {t("filesRowsCut", { rows: MAX_ROWS, cols: MAX_COLUMNS })}
                </p>
              ) : null}
            </div>
          ) : null}

          {file.kind === "text" && !delimited ? (
            drawsHtmlFrame ? (
              // The page is served by the service as its own document with a CSP that only allows
              // this folder's asset route; the frame stays sandboxed with scripts and no
              // same-origin, so it can draw and run its own scripts but never touch this app.
              <>
                <iframe
                  title={file.name}
                  data-testid="files-preview-frame"
                  sandbox="allow-scripts"
                  allow=""
                  referrerPolicy="no-referrer"
                  src={api.htmlPreviewUrl(cwd, path)}
                  className="min-h-0 flex-1 rounded-md border border-border bg-card"
                />
                {file.truncated ? (
                  <p className="shrink-0 text-caption text-tertiary" data-testid="files-preview-truncated">
                    {t("filesTruncated", { count: MAX_PREVIEW_CHARS })}
                  </p>
                ) : null}
              </>
            ) : drawsSvgFrame && frameUrl ? (
              // No same-origin, no scripts: an SVG preview stays a static drawing.
              <>
                <iframe
                  title={file.name}
                  data-testid="files-preview-frame"
                  sandbox=""
                  allow=""
                  referrerPolicy="no-referrer"
                  src={frameUrl}
                  className="min-h-0 flex-1 rounded-md border border-border bg-card"
                />
                {file.truncated ? (
                  <p className="shrink-0 text-caption text-tertiary" data-testid="files-preview-truncated">
                    {t("filesTruncated", { count: MAX_PREVIEW_CHARS })}
                  </p>
                ) : null}
              </>
            ) : drawsMarkdown ? (
              <div
                data-testid="files-preview-markdown"
                className="prose prose-sm min-h-0 flex-1 max-w-none overflow-auto rounded-lg border border-border bg-card/50 px-4 py-3 break-words [overflow-wrap:anywhere] dark:prose-invert"
              >
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                  {file.text ?? ""}
                </ReactMarkdown>
              </div>
            ) : (
            <>
              <div className="min-h-0 flex-1">
                <CodeBlock
                  code={truncateText(isJsonFormatted && view === "preview" && prettyJson ? prettyJson : (file.text ?? ""))}
                  language={languageOf(file.name)}
                  filename={file.name}
                  showLineNumbers={false}
                  wrap
                  fill
                />
              </div>
              {(file.text ?? "").length > MAX_TEXT_CHARS ? (
                <p className="shrink-0 text-caption text-tertiary">
                  {t("filesTruncated", { count: MAX_TEXT_CHARS })}
                </p>
              ) : null}
            </>
            )
          ) : null}

          {file.kind === "large" || file.kind === "binary" ? (
            <p className="text-caption text-muted-foreground">
              {t("filesBinary")} {t("filesSize", { bytes: file.bytes ?? 0 })}
            </p>
          ) : null}
          {file.kind === "missing" ? <PanelEmpty>{t("filesMissing")}</PanelEmpty> : null}
          {file.kind === "directory" ? <PanelEmpty>{t("filesDirectory")}</PanelEmpty> : null}
        </>
      ) : null}
    </div>
  );
}

function truncateText(text: string): string {
  return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
}

function DelimitedTable({ header, rows }: { header: string[]; rows: DelimitedRow[] }) {
  const columns: TableColumn<DelimitedRow>[] = header.map((title, at) => ({
    key: `column-${at}`,
    header: title || `#${at + 1}`,
    cell: (row) => row.cells[at] ?? "",
    sortValue: (row) => row.cells[at] ?? "",
  }));
  // The table takes the height the panel has left, down to a header and three rows.
  const { ref, height } = useFilledHeight(ROW_HEIGHT * 4);
  return (
    <div ref={ref} className="min-h-0 flex-1">
      <Table
        data={rows}
        columns={columns}
        getRowId={(row) => row.id}
        rowHeight={ROW_HEIGHT}
        height={height}
        className="rounded-md"
      />
    </div>
  );
}
