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

import { useMemo, useState } from "react";
import { ArrowLeft, Download, ExternalLink, Eye, FileText, Folder, FolderOpen, FolderUp, RefreshCw } from "lucide-react";
import { AISidebar, type SidebarResource } from "@/components/agents/ai-sidebar";
import { ResourceMenuAction } from "@/components/agents/ai-sidebar/resource-menu-action";
import { CodeBlock } from "@/components/agents/code-block";
import { Button, ButtonLink } from "@/components/motion/button";
import { Table, type TableColumn } from "@/components/motion/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { api, type FileEntry } from "../api";
import { bridge } from "@/TitleBar";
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
/** How much of a delimited file the table draws. */
const MAX_ROWS = 500;
const MAX_COLUMNS = 40;
const ROW_HEIGHT = 32;

type Preview = {
  kind: string;
  name: string;
  path: string;
  text?: string;
  dataUrl?: string;
  bytes?: number;
  truncated?: boolean;
};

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

export function FilesPanel({ cwd }: { cwd: string }) {
  const { t } = usePanelStrings();
  const [scope, setScope] = useState(cwd);
  const [stack, setStack] = useState<string[]>(["."]);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const current = stack[stack.length - 1] ?? ".";

  // A new project starts at its root again. Adjusting during render (rather
  // than in an effect) means the listing never runs once against the previous
  // project's path, which the server would refuse.
  if (scope !== cwd) {
    setScope(cwd);
    setStack(["."]);
    setPreviewPath(null);
  }

  const listing = useAsync(() => api.files(cwd, current), [cwd, current]);
  const folder = listing.data ? relativeFolder(listing.data.root, listing.data.folder) : current;
  const listed = listing.data?.items;
  const entries = useMemo(() => listed ?? [], [listed]);
  const byPath = useMemo(() => new Map(entries.map((entry) => [entry.path, entry])), [entries]);
  const tree = useMemo<SidebarResource[]>(() => [{
    id: `folder:${folder}`,
    label: folder,
    kind: "folder",
    children: entries.map((entry) => ({ id: entry.path, label: entry.name, kind: "file" })),
  }], [folder, entries]);

  const open = (entry: FileEntry) => {
    if (entry.directory) {
      setStack((visited) => [...visited, entry.path]);
      return;
    }
    setPreviewPath(entry.path);
  };

  if (previewPath) {
    return (
      <FilePreview cwd={cwd} path={previewPath} onBack={() => setPreviewPath(null)} />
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

      {listing.loading ? <PanelLoading /> : null}
      {listing.error ? <PanelError message={listing.error} onRetry={listing.reload} /> : null}
      {!listing.loading && !listing.error && entries.length === 0 ? (
        <PanelEmpty>{t("filesEmpty")}</PanelEmpty>
      ) : null}

      {entries.length > 0 ? (
        <AISidebar
          key={current}
          items={tree}
          defaultExpandedIds={[`folder:${folder}`]}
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
              <FileText className="size-4 text-tertiary" aria-hidden="true" />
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

function FilePreview({ cwd, path, onBack }: { cwd: string; path: string; onBack: () => void }) {
  const { t } = usePanelStrings();
  const state = useAsync<Preview>(() => api.file(cwd, path), [cwd, path]);
  const file = state.data;
  const download = api.downloadUrl(cwd, path);
  /** Why the file could not be shown in a window of its own; the shell refuses what it cannot serve. */
  const [windowFailure, setWindowFailure] = useState<string | null>(null);

  const delimited = useMemo(() => {
    if (!file || file.kind !== "text" || !file.text) return null;
    if (!/\.csv$/i.test(file.name)) return /\.tsv$/i.test(file.name) ? delimitedRows(file.text, "\t") : null;
    return delimitedRows(file.text, ",");
  }, [file]);

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="flex shrink-0 items-center gap-1">
        <Button variant="ghost" size="sm" onClick={onBack} className="gap-1 rounded-md px-2">
          <ArrowLeft className="size-icon-s" aria-hidden="true" />
          {t("filesBack")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto gap-1 rounded-md px-2"
          // A text file can be read in a window of its own, where the page may run nothing at all:
          // the shell injects the text under `default-src 'none'`, so nothing in the file can run.
          disabled={file?.kind !== "text" || !file.text}
          onClick={() => {
            if (file?.kind !== "text" || !file.text) return;
            setWindowFailure(null);
            // The shell answers whether it opened the window: a file past its text limit is
            // refused, and a click that opens nothing must say so.
            void Promise.resolve(bridge()?.openFileWindow?.({ title: file.name, text: file.text })).then(
              (result) => {
                if (result && result.ok === false) setWindowFailure(t("filesOpenWindowFailed"));
              },
              () => setWindowFailure(t("filesOpenWindowFailed")),
            );
          }}
        >
          <ExternalLink className="size-icon-s" aria-hidden="true" />
          {t("filesOpenWindow")}
        </Button>
        <ButtonLink
          href={download}
          download={file?.name}
          variant="ghost"
          size="sm"
          className="gap-1 rounded-md px-2"
        >
          <Download className="size-icon-s" aria-hidden="true" />
          {t("download")}
        </ButtonLink>
      </div>
      {windowFailure ? (
        <p className="shrink-0 text-caption text-destructive" role="alert" data-testid="files-window-failure">
          {windowFailure}
        </p>
      ) : null}

      {state.loading ? <PanelLoading /> : null}
      {state.error ? <PanelError message={state.error} onRetry={state.reload} /> : null}

      {file ? (
        <>
          <Tooltip>
            <TooltipTrigger asChild>
              <p className="shrink-0 truncate font-medium text-foreground">{file.name}</p>
            </TooltipTrigger>
            <TooltipContent side="top">{file.name}</TooltipContent>
          </Tooltip>
          {/* The picture is shown as large as the panel's remaining height allows and never
              stretched past its own size; the area itself reaches the bottom of the panel. */}
          {file.kind === "image" && file.dataUrl ? (
            <div className="flex min-h-0 flex-1 items-center justify-center">
              <img
                src={file.dataUrl}
                alt={file.name}
                className="max-h-full max-w-full rounded-md border border-border bg-card object-contain"
              />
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
            <>
              <div className="min-h-0 flex-1">
                <CodeBlock
                  code={truncateText(file.text ?? "")}
                  language="text"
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
