"use client";

/**
 * One picture, in the right column: what a tool saw (a computer batch's screenshot, or a file the
 * read tool opened). It opens here rather than over the conversation, so the thread keeps its
 * place and the picture can be looked at beside it — the way the reference app shows one.
 */

import { useEffect, useState } from "react";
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
  return (
    <div
      className="flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-md border border-border"
      data-testid="panel-image"
      style={{ backgroundImage: "repeating-conic-gradient(rgba(127,127,127,0.12) 0% 25%, transparent 0% 50%)", backgroundSize: "16px 16px" }}
    >
      <img src={src} alt={source.alt} className="max-h-full max-w-full object-contain" />
    </div>
  );
}
