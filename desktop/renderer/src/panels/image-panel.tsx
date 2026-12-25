"use client";

/**
 * The conversation's pictures, in the right column: every image the person sent, a tool saw, or
 * a reply carried, drawn as a gallery grid. Pressing a tile opens the centred lightbox; the
 * picture is never handed to a system application from here.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Image as ImageIcon } from "lucide-react";
import { Button } from "@/components/motion/button";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { TooltipButton } from "@/components/tooltip-button";
import { splitFilePath } from "@/lib/file-badge";
import { sameSessionImage, type SessionImage } from "../lib/session-images";
import { api } from "../api";
import { PanelEmpty, PanelLoading, formatBytes } from "./shared";
import { usePanelStrings, type PanelTranslate } from "./use-panel-strings";

export interface ImagePanelSource {
  /** A data URL already in hand (the tool event carried it). */
  src?: string;
  /** Or a file to read from this conversation's folder. */
  path?: string;
  alt: string;
}

export type ImagePanelItem = ImagePanelSource & SessionImage;

function imageName(item: ImagePanelItem, t: PanelTranslate): string {
  if (item.name) return item.name;
  if (item.path) return splitFilePath(item.path).name;
  return item.alt && item.alt !== t("panelImage") ? item.alt : t("panelImage");
}

function sourceLabel(item: ImagePanelItem, t: PanelTranslate): string {
  if (item.source === "user") return t("panelImageSourceUser");
  if (item.source === "tool") return t("panelImageSourceTool");
  return t("panelImageSourceAssistant");
}

function metaLine(item: ImagePanelItem, t: PanelTranslate): string {
  const parts = [sourceLabel(item, t)];
  if (item.bytes && item.bytes > 0) parts.push(formatBytes(item.bytes));
  return parts.join(" · ");
}

/** The picture, centred over the page with its details beside it; arrows step through the list. */
function ImageLightbox({ items, activeId, srcOf, onSelect, onClose, t }: {
  items: readonly ImagePanelItem[];
  activeId: string | null;
  srcOf: (item: ImagePanelItem) => string | null;
  onSelect: (id: string) => void;
  onClose: () => void;
  t: PanelTranslate;
}) {
  const activeIndex = activeId ? items.findIndex((item) => item.id === activeId) : -1;
  const active = activeIndex >= 0 ? items[activeIndex] : null;
  const step = (delta: number) => {
    if (items.length < 2 || activeIndex < 0) return;
    const next = items[(activeIndex + delta + items.length) % items.length];
    if (next) onSelect(next.id);
  };
  const name = active ? imageName(active, t) : "";
  const where = active?.path || active?.alt || t("panelImage");
  const parts = splitFilePath(where);
  const src = active ? srcOf(active) : null;
  return (
    <CenterMorphModal
      open={Boolean(active)}
      onOpenChange={(open) => { if (!open) onClose(); }}
    >
      <CenterMorphModalContent
        ariaLabel={t("panelImagePreview", { name })}
        closeButtonLabel={t("panelImageClose")}
        className="w-[min(92vw,68rem)] max-w-none border-0 bg-transparent p-0 shadow-none"
      >
        {active ? (
          <div
            data-testid="image-lightbox"
            className="flex max-h-[84vh] flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl sm:flex-row"
          >
            <div className="relative flex min-h-[36vh] min-w-0 flex-1 items-center justify-center bg-black/95 p-3">
              {src ? (
                <img
                  data-testid="image-lightbox-image"
                  src={src}
                  alt={name}
                  referrerPolicy="no-referrer"
                  className="max-h-[76vh] max-w-full rounded-lg object-contain"
                />
              ) : (
                <PanelLoading />
              )}
              {items.length > 1 ? (
                <>
                  <TooltipButton
                    label={t("panelImagePrevious")}
                    data-testid="image-lightbox-prev"
                    variant="secondary"
                    size="icon"
                    onClick={() => step(-1)}
                    className="absolute left-2 top-1/2 -translate-y-1/2 border-border bg-card text-foreground shadow-md hover:border-border-hover hover:bg-muted hover:text-foreground"
                  >
                    <ChevronLeft className="size-4" aria-hidden="true" />
                  </TooltipButton>
                  <TooltipButton
                    label={t("panelImageNext")}
                    data-testid="image-lightbox-next"
                    variant="secondary"
                    size="icon"
                    onClick={() => step(1)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 border-border bg-card text-foreground shadow-md hover:border-border-hover hover:bg-muted hover:text-foreground"
                  >
                    <ChevronRight className="size-4" aria-hidden="true" />
                  </TooltipButton>
                </>
              ) : null}
            </div>
            <aside className="flex w-full shrink-0 flex-col gap-2 border-t border-border bg-card p-4 sm:w-64 sm:border-l sm:border-t-0">
              <div className="min-w-0 pr-8">
                <p className="truncate text-subtitle font-semibold text-foreground" data-testid="image-lightbox-name">{name}</p>
                <p className="mt-0.5 text-caption text-tertiary" data-testid="image-lightbox-meta">{metaLine(active, t)}</p>
              </div>
              {parts.dir ? (
                <p className="break-all text-caption text-tertiary" data-testid="image-lightbox-dir">{parts.dir}</p>
              ) : null}
              <div className="mt-auto flex items-center justify-between gap-2 pt-2 text-caption tabular-nums text-tertiary">
                {items.length > 1 ? (
                  <span data-testid="image-lightbox-count">{activeIndex + 1}/{items.length}</span>
                ) : <span />}
              </div>
            </aside>
          </div>
        ) : null}
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}

export function ImagePanel({ source, images = [], cwd }: {
  source: ImagePanelSource | null;
  images?: readonly ImagePanelItem[];
  cwd: string;
}) {
  const { t } = usePanelStrings();
  const [lightboxId, setLightboxId] = useState<string | null>(null);
  const [resolved, setResolved] = useState<Record<string, string>>({});
  const requested = useRef<Set<string>>(new Set());

  // The opened picture joins the gallery when it is not already one of its rows (a changed file
  // opened from the change card, for instance).
  const history = useMemo<readonly ImagePanelItem[]>(() => {
    const list = images.filter((item) => Boolean(item.src || item.path));
    if (source && (source.src || source.path) && !list.some((item) => sameSessionImage(item, source))) {
      return [...list, { id: "__current__", ...source, source: "tool" }];
    }
    return list;
  }, [images, source]);

  // A path-only picture is read from the conversation folder the first time the gallery sees it.
  useEffect(() => {
    let alive = true;
    for (const item of history) {
      if (item.src || !item.path || !cwd || requested.current.has(item.path)) continue;
      requested.current.add(item.path);
      void api.file(cwd, item.path)
        .then((file) => {
          if (alive && file.dataUrl) setResolved((current) => ({ ...current, [item.id]: file.dataUrl! }));
        })
        .catch(() => undefined);
    }
    return () => { alive = false; };
  }, [history, cwd]);

  const srcOf = (item: ImagePanelItem): string | null => item.src ?? resolved[item.id] ?? null;

  // A new source from the thread closes any older lightbox and resets the loaded paths.
  useEffect(() => { setLightboxId(null); }, [source]);

  // Arrow keys step through the gallery while the lightbox is open.
  useEffect(() => {
    if (!lightboxId) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const index = history.findIndex((item) => item.id === lightboxId);
      if (index < 0 || history.length < 2) return;
      event.preventDefault();
      const next = history[(index + (event.key === "ArrowRight" ? 1 : -1) + history.length) % history.length];
      if (next) setLightboxId(next.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightboxId, history]);

  if (history.length === 0) return <PanelEmpty>{t("panelImageEmpty")}</PanelEmpty>;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="panel-image">
      <div className="flex shrink-0 items-center justify-between gap-2 px-0.5">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-caption font-medium text-secondary">
          <ImageIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          <span className="truncate" data-testid="image-panel-count">{t("panelImageHistory", { count: history.length })}</span>
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="image-panel-gallery">
        <div className="grid grid-cols-[repeat(auto-fill,minmax(104px,1fr))] gap-2.5 pb-1">
          {history.map((item) => {
            const name = imageName(item, t);
            const src = srcOf(item);
            return (
              <Button
                key={item.id}
                type="button"
                variant="ghost"
                size="sm"
                data-testid="image-tile"
                data-image-source={item.source}
                aria-label={t("panelImageOpen", { name })}
                onClick={() => setLightboxId(item.id)}
                className="group h-auto min-w-0 w-full flex-col items-stretch justify-start gap-1.5 rounded-xl p-0 text-start font-normal text-foreground hover:bg-transparent"
              >
                <span className="block aspect-[4/3] w-full overflow-hidden rounded-lg border border-border bg-muted">
                  {src ? (
                    <img
                      src={src}
                      alt={name}
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                      className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.02] motion-reduce:transform-none"
                    />
                  ) : (
                    <span className="grid size-full place-items-center text-tertiary">
                      <ImageIcon className="size-5" aria-hidden="true" />
                    </span>
                  )}
                </span>
                <span className="block min-w-0 px-0.5">
                  <span className="block truncate text-caption font-medium text-foreground">{name}</span>
                  <span className="block truncate text-caption text-tertiary">{metaLine(item, t)}</span>
                </span>
              </Button>
            );
          })}
        </div>
      </div>
      <ImageLightbox
        items={history}
        activeId={lightboxId}
        srcOf={srcOf}
        onSelect={setLightboxId}
        onClose={() => setLightboxId(null)}
        t={t}
      />
    </div>
  );
}
