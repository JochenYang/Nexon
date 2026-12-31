"use client";

/**
 * The tab strip at the top of the right-hand column: one pill per open panel, and a "+" that
 * brings the launcher back.
 *
 * The pills share the strip's width up to a maximum and scroll sideways when the column is
 * narrower than they are; what is cut off fades out instead of showing a scrollbar, and the "+"
 * stays at the right end where it can always be reached. The close button belongs to the pill that
 * is showing and appears on the others only while the pointer or the keyboard is on them, so the
 * strip is not a row of crosses; a middle click closes a pill too. Tabs are not dragged and not
 * torn out — both cost far more to keep working than they give.
 */

import { useEffect, useRef, useState, type JSX } from "react";
import { motion } from "motion/react";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/motion/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { handleTabListKeyDown } from "@/lib/tabs-keyboard";
import { cn } from "@/lib/utils";
import type { PanelId, PanelRow } from "./index";
import { IconButton } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

export interface PanelTabsProps {
  /** The open panels, in the order they were opened. */
  panels: PanelRow[];
  /** The panel showing; none while the launcher is showing. */
  active: PanelId | null;
  /** Whether the launcher is showing: the "+" then reads as the current tab. */
  launcher: boolean;
  onSelect: (id: PanelId) => void;
  onCloseTab: (id: PanelId) => void;
  onShowLauncher: () => void;
}

/** Which sides of the strip have more pills than they show. */
function edges(node: HTMLDivElement | null): { left: boolean; right: boolean } {
  if (!node) return { left: false, right: false };
  return {
    left: node.scrollLeft > 1,
    right: node.scrollLeft + node.clientWidth < node.scrollWidth - 1,
  };
}

export function PanelTabs({
  panels,
  active,
  launcher,
  onSelect,
  onCloseTab,
  onShowLauncher,
}: PanelTabsProps): JSX.Element {
  const { t } = usePanelStrings();
  const viewport = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState({ left: false, right: false });
  /** Hovered tab, so one shared pill glides between the tabs of the strip. */
  const [hoverTab, setHoverTab] = useState<PanelId | null>(null);

  // The fade follows what the strip can scroll to, on its own size and on every scroll.
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const measure = () => setFade(edges(node));
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(node);
    node.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer?.disconnect();
      node.removeEventListener("scroll", measure);
    };
  }, [panels.length]);

  // The pill that is showing is brought into view when the strip is narrower than its pills.
  useEffect(() => {
    const node = viewport.current;
    const pill = active ? node?.querySelector<HTMLElement>(`[data-testid="panel-tab-${active}"]`) : null;
    pill?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, panels.length]);

  const mask = fade.left && fade.right
    ? "linear-gradient(to right, transparent 0, black 8px, black calc(100% - 8px), transparent 100%)"
    : fade.left ? "linear-gradient(to right, transparent 0, black 8px, black 100%)"
      : fade.right ? "linear-gradient(to right, black 0, black calc(100% - 8px), transparent 100%)"
        : undefined;

  return (
    <div
      role="tablist"
      aria-label={t("panelTabs")}
      data-testid="panel-tabs"
      className="flex min-w-0 flex-1 items-center gap-1"
      onKeyDown={handleTabListKeyDown}
    >
      <div
        ref={viewport}
        data-testid="panel-tabs-viewport"
        className="scrollbar-hide flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        onMouseLeave={() => setHoverTab(null)}
        style={{ maskImage: mask, WebkitMaskImage: mask }}
      >
        {panels.map((row) => {
          const selected = active === row.id && !launcher;
          return (
            <div
              key={row.id}
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              data-testid={`panel-tab-${row.id}`}
              onClick={() => onSelect(row.id)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                onSelect(row.id);
              }}
              // A middle click closes the pill; without this the browser would start its own
              // autoscroll on the press.
              onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
              onMouseEnter={() => setHoverTab(row.id)}
              onAuxClick={(event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                onCloseTab(row.id);
              }}
              className={cn(
                "group relative isolate flex h-7 min-w-[4rem] max-w-[9.75rem] flex-1 basis-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 outline-none transition-colors",
                selected
                  ? "bg-sidebar-accent text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {!selected && hoverTab === row.id ? (
                <motion.span
                  layoutId="panel-tab-hover"
                  transition={{ type: "spring", stiffness: 420, damping: 34 }}
                  className="pointer-events-none absolute inset-0 rounded-lg bg-foreground/[0.07]"
                  aria-hidden="true"
                />
              ) : null}
              <row.icon className="size-icon-s shrink-0" aria-hidden="true" />
              {/* The size sits here, not on the pill: the pill's own classes carry a text colour, and
                  merging the two would drop one of them. */}
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className={cn("min-w-0 flex-1 truncate text-caption", selected && "pr-5")}>{row.label}</span>
                </TooltipTrigger>
                <TooltipContent side="bottom" interactive={false}>{row.label}</TooltipContent>
              </Tooltip>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("closeTab", { title: row.label })}
                data-testid={`panel-tab-close-${row.id}`}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => { event.stopPropagation(); onCloseTab(row.id); }}
                className={cn(
                  "absolute right-1 top-1/2 size-5 -translate-y-1/2 rounded-md text-muted-foreground",
                  "hover:bg-background hover:text-foreground",
                  selected
                    ? "opacity-100"
                    : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus:pointer-events-auto focus:opacity-100",
                )}
              >
                <X className="size-3" aria-hidden="true" />
              </Button>
            </div>
          );
        })}
      </div>
      <IconButton
        label={t("openPanelList")}
        testId="panel-tabs-launcher"
        pressed={launcher}
        onClick={onShowLauncher}
        className="size-7 shrink-0"
      >
        <Plus className="size-icon-s" aria-hidden="true" />
      </IconButton>
    </div>
  );
}
