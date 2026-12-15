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

export function ImagePanel({ source, cwd }: { source: ImagePanelSource | null; cwd: string }) {
  const { t } = usePanelStrings();
  const [src, setSrc] = useState<string | null>(source?.src ?? null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setSrc(source?.src ?? null);
    setFailed(false);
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
  const label = source.path || source.alt;
  const { name, dir } = splitFilePath(label);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="panel-image">
      <div className="flex shrink-0 items-center justify-between gap-2 rounded-lg border border-border bg-card/70 px-2.5 py-1.5">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <FileTypeIcon isImage />
          <span className="shrink-0 truncate text-caption font-medium text-foreground">{name}</span>
          {dir ? <span className="min-w-0 truncate text-caption text-tertiary">{dir}</span> : null}
        </div>
        {cwd && source.path ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void api.openWith(cwd, "system", source.path!)}
            className="h-6 shrink-0 gap-1 px-2 text-caption"
          >
            <ExternalLink className="size-3" aria-hidden="true" />
            <span>{t("filesOpenSystem")}</span>
          </Button>
        ) : null}
      </div>
      <div
        className="flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-lg border border-border p-2"
        style={{ backgroundImage: "repeating-conic-gradient(rgba(127,127,127,0.12) 0% 25%, transparent 0% 50%)", backgroundSize: "16px 16px" }}
      >
        <img src={src} alt={source.alt} className="max-h-full max-w-full object-contain" />
      </div>
    </div>
  );
}
