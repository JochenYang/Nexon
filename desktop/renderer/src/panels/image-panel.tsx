"use client";

/**
 * One picture, in the right column: what a tool saw (a computer batch's screenshot, or a file the
 * read tool opened). It opens here rather than over the conversation, so the thread keeps its
 * place and the picture can be looked at beside it — the way the reference app shows one.
 */

import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/motion/button";
import { FileTypeIcon, splitFilePath } from "@/lib/file-badge";
import { openFileWithOpener } from "@/lib/file-opener";
import { api } from "../api";
import { PanelEmpty, PanelLoading } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

export interface ImagePanelSource {
  /** A data URL already in hand (the tool event carried it). */
  src?: string;
  /** Or a file to read from this conversation's folder. */
  path?: string;
  alt: string;
}

function desktopBridge(): { openImageSystem?: (payload: { dataUrl: string; name?: string }) => Promise<{ ok: boolean; note?: string }> } | null {
  if (typeof window === "undefined") return null;
  const found = (window as { nexonDesktop?: { openImageSystem?: (payload: { dataUrl: string; name?: string }) => Promise<{ ok: boolean; note?: string }> } }).nexonDesktop;
  return found && typeof found === "object" ? found : null;
}

async function toDataUrl(src: string): Promise<string | null> {
  if (src.startsWith("data:image/")) return src;
  const res = await fetch(src);
  if (!res.ok) return null;
  const blob = await res.blob();
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(blob);
  });
}

export function ImagePanel({ source, cwd }: { source: ImagePanelSource | null; cwd: string }) {
  const { t } = usePanelStrings();
  const [src, setSrc] = useState<string | null>(source?.src ?? null);
  const [failed, setFailed] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  useEffect(() => {
    setSrc(source?.src ?? null);
    setFailed(false);
    setOpenError(null);
    if (!source || source.src || !source.path || !cwd) return;
    let alive = true;
    void api.file(cwd, source.path)
      .then((file) => { if (alive) { if (file.dataUrl) setSrc(file.dataUrl); else setFailed(true); } })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [source, cwd]);
  if (!source) return <PanelEmpty>{t("panelImageEmpty")}</PanelEmpty>;
  if (failed) return <PanelEmpty>{t("panelImageMissing")}</PanelEmpty>;
  if (!src) return <PanelLoading />;
  const label = source.path || (source.alt && source.alt !== t("panelImage") ? source.alt : t("panelImage"));
  const { name, dir } = splitFilePath(label);
  const canOpenSystem = Boolean((cwd && source.path) || src);
  const openInSystem = async () => {
    setOpenError(null);
    try {
      if (cwd && source.path) {
        await openFileWithOpener(cwd, source.path);
        return;
      }
      const bridge = desktopBridge();
      if (bridge?.openImageSystem && src) {
        const dataUrl = await toDataUrl(src);
        if (dataUrl) {
          const res = await bridge.openImageSystem({ dataUrl, name });
          if (res?.ok) return;
          if (res?.note) { setOpenError(res.note); return; }
        }
      }
      if (src) window.open(src, "_blank", "noopener,noreferrer");
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="panel-image">
      <div className="flex shrink-0 items-center justify-between gap-2 rounded-lg border border-border bg-card/70 px-2.5 py-1.5">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <FileTypeIcon isImage />
          <span className="shrink-0 truncate text-caption font-medium text-foreground">{name}</span>
          {dir ? <span className="min-w-0 truncate text-caption text-tertiary">{dir}</span> : null}
        </div>
        {canOpenSystem ? (
          <Button
            variant="ghost"
            size="sm"
            data-testid="image-open-system"
            onClick={() => void openInSystem()}
            className="h-6 shrink-0 gap-1 px-2 text-caption"
          >
            <ExternalLink className="size-3" aria-hidden="true" />
            <span>{t("filesOpenPreferred")}</span>
          </Button>
        ) : null}
      </div>
      {openError ? <p className="px-1 text-caption text-destructive">{openError}</p> : null}
      <div
        className="flex min-w-0 flex-1 items-center justify-center overflow-auto rounded-lg border border-border p-2"
        style={{ backgroundImage: "repeating-conic-gradient(rgba(127,127,127,0.12) 0% 25%, transparent 0% 50%)", backgroundSize: "16px 16px" }}
      >
        <img
          src={src}
          alt={source.alt}
          onDoubleClick={() => void openInSystem()}
          className="max-h-full max-w-full object-contain"
        />
      </div>
    </div>
  );
}
