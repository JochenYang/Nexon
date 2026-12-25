"use client";

/**
 * The conversation's pictures, in the right column: every image the person sent, a tool saw, or
 * a reply carried, with a strip of thumbnails so earlier ones stay one press away.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, ExternalLink } from "lucide-react";
import { Button } from "@/components/motion/button";
import { cn } from "@/lib/utils";
import { FileTypeIcon, splitFilePath } from "@/lib/file-badge";
import { openFileWithOpener } from "@/lib/file-opener";
import { sameSessionImage, type SessionImage } from "../lib/session-images";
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

export type ImagePanelItem = ImagePanelSource & SessionImage;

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

export function ImagePanel({ source, images = [], cwd }: {
  source: ImagePanelSource | null;
  images?: readonly ImagePanelItem[];
  cwd: string;
}) {
  const { t } = usePanelStrings();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);

  // The opened picture joins the history when it is not already one of its rows (a changed file
  // opened from the change card, for instance).
  const history = useMemo<readonly ImagePanelItem[]>(() => {
    const list = images.filter((item) => Boolean(item.src || item.path));
    if (source && (source.src || source.path) && !list.some((item) => sameSessionImage(item, source))) {
      return [...list, { id: "__current__", ...source, source: "tool" }];
    }
    return list;
  }, [images, source]);
  // A newly opened picture becomes the active one; a thumbnail press keeps its choice.
  useEffect(() => { setSelectedId(null); }, [source]);
  const activeId = useMemo(() => {
    if (selectedId && history.some((item) => item.id === selectedId)) return selectedId;
    if (source) {
      const hit = history.find((item) => sameSessionImage(item, source));
      if (hit) return hit.id;
    }
    return history[history.length - 1]?.id ?? null;
  }, [history, selectedId, source]);
  const active = history.find((item) => item.id === activeId) ?? null;
  const activeIndex = active ? history.findIndex((item) => item.id === active.id) : -1;
  // Stepping with the arrows keeps the active thumbnail in the strip's view.
  useEffect(() => {
    const strip = stripRef.current;
    const thumb = strip?.querySelector<HTMLElement>('[data-active="true"]');
    if (!strip || !thumb) return;
    const stripBox = strip.getBoundingClientRect();
    const thumbBox = thumb.getBoundingClientRect();
    if (thumbBox.left < stripBox.left) strip.scrollLeft -= stripBox.left - thumbBox.left;
    else if (thumbBox.right > stripBox.right) strip.scrollLeft += thumbBox.right - stripBox.right;
  }, [activeId]);

  useEffect(() => {
    setSrc(active?.src ?? null);
    setFailed(false);
    setOpenError(null);
    if (!active || active.src || !active.path || !cwd) return;
    let alive = true;
    void api.file(cwd, active.path)
      .then((file) => { if (alive) { if (file.dataUrl) setSrc(file.dataUrl); else setFailed(true); } })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [active, cwd]);

  if (!active) return <PanelEmpty>{t("panelImageEmpty")}</PanelEmpty>;
  if (failed) return <PanelEmpty>{t("panelImageMissing")}</PanelEmpty>;
  if (!src) return <PanelLoading />;
  const label = active.path || (active.alt && active.alt !== t("panelImage") ? active.alt : active.name || t("panelImage"));
  const { name, dir } = splitFilePath(label);
  const canOpenSystem = Boolean((cwd && active.path) || src);
  const selectRelative = (delta: number) => {
    if (history.length < 2) return;
    const next = history[(activeIndex + delta + history.length) % history.length];
    if (next) setSelectedId(next.id);
  };
  const openInSystem = async () => {
    setOpenError(null);
    try {
      if (cwd && active.path) {
        await openFileWithOpener(cwd, active.path);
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
        <div className="flex shrink-0 items-center gap-0.5">
          {history.length > 1 ? (
            <>
              <Button
                variant="ghost"
                size="icon"
                data-testid="image-history-prev"
                aria-label={t("panelImagePrevious")}
                onClick={() => selectRelative(-1)}
                className="size-6"
              >
                <ChevronLeft className="size-3.5" aria-hidden="true" />
              </Button>
              <span className="min-w-8 text-center text-caption tabular-nums text-tertiary" data-testid="image-history-count">
                {activeIndex + 1}/{history.length}
              </span>
              <Button
                variant="ghost"
                size="icon"
                data-testid="image-history-next"
                aria-label={t("panelImageNext")}
                onClick={() => selectRelative(1)}
                className="size-6"
              >
                <ChevronRight className="size-3.5" aria-hidden="true" />
              </Button>
            </>
          ) : null}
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
      </div>
      {history.length > 1 ? (
        <div
          ref={stripRef}
          className="scrollbar-visible flex shrink-0 items-center gap-1.5 overflow-x-auto pb-0.5"
          data-testid="image-panel-history"
          aria-label={t("panelImageHistory", { count: history.length })}
        >
          {history.map((item, index) => (
            <button
              key={item.id}
              type="button"
              data-testid="image-history-item"
              data-active={item.id === active.id ? "true" : "false"}
              aria-label={item.name || item.alt || t("panelImage")}
              aria-pressed={item.id === active.id}
              onClick={() => setSelectedId(item.id)}
              className={cn(
                "relative size-11 shrink-0 overflow-hidden rounded-md border bg-background outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                item.id === active.id ? "border-primary ring-2 ring-primary/30" : "border-border hover:border-foreground/40",
              )}
            >
              {item.src ? (
                <img
                  src={item.src}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  className="size-full object-cover"
                />
              ) : (
                <span className="grid size-full place-items-center text-caption text-tertiary">{index + 1}</span>
              )}
            </button>
          ))}
        </div>
      ) : null}
      {openError ? <p className="px-1 text-caption text-destructive">{openError}</p> : null}
      <div
        className="flex min-w-0 flex-1 items-center justify-center overflow-auto rounded-lg border border-border p-2"
        style={{ backgroundImage: "repeating-conic-gradient(rgba(127,127,127,0.12) 0% 25%, transparent 0% 50%)", backgroundSize: "16px 16px" }}
      >
        <img
          src={src}
          alt={active.alt}
          onDoubleClick={() => void openInSystem()}
          className="max-h-full max-w-full object-contain"
        />
      </div>
    </div>
  );
}
