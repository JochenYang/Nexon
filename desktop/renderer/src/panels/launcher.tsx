"use client";

/**
 * The panel launcher: the right-hand column that lists every panel as an entry
 * before one is open, each with what it is for and an action that opens it.
 *
 * It takes the place of the header's dropdown, so the panels are something you
 * look at rather than something you hunt for. The column is `PanelShell`, the
 * same frame the panels themselves use, so opening one is a swap of the body
 * and never a change of layout.
 */

import { useState, type JSX, type ReactNode } from "react";
import { motion } from "motion/react";
import { Button } from "@/components/motion/button";
import { cn } from "@/lib/utils";
import type { PanelId, PanelRow } from "./index";
import { PanelShell } from "./shared";
import { panelAccelerator } from "./shortcuts";

export interface PanelLauncherProps {
  /** The column's heading, in the app's language. */
  title: string;
  panels: PanelRow[];
  /** The panel showing behind the launcher, marked in the list. */
  active: PanelId | null;
  onOpen: (id: PanelId) => void;
  onClose: () => void;
  /** The column's tab strip, when panels are open as tabs. */
  tabs?: ReactNode;
}

export function PanelLauncher({
  title,
  panels,
  active,
  onOpen,
  onClose,
  tabs,
}: PanelLauncherProps): JSX.Element {
  /** Hovered entry, so one shared pill glides between the launcher rows. */
  const [hoverId, setHoverId] = useState<PanelId | null>(null);
  return (
    <PanelShell title={title} onClose={onClose} tabs={tabs}>
      {/* The list is laid out by the width of this box, so the box has to be its own element: a
          container cannot be queried by itself. */}
      <div className="@container/launcher">
        <ul
          id="panel-launcher"
          data-testid="panel-launcher"
          // One row per panel; two side by side where the column is wide enough for two.
          className="grid grid-cols-1 gap-1 @min-[36rem]/launcher:grid-cols-2"
          onMouseLeave={() => setHoverId(null)}
        >
        {panels.map((row, index) => (
          <li key={row.id}>
            {/* The whole row is the control, so its accessible name is the panel's own; the icon
                and the shortcut are how it looks, not a second thing to reach. */}
            <Button
              variant="ghost"
              data-testid={`panel-open-${row.id}`}
              aria-current={active === row.id ? "true" : undefined}
              onMouseEnter={() => setHoverId(row.id)}
              onClick={() => onOpen(row.id)}
              className={cn(
                "relative isolate h-auto w-full items-center justify-start gap-3 rounded-xl px-2 py-2.5 text-left font-normal text-foreground hover:bg-transparent",
                active === row.id ? "bg-sidebar-accent" : "",
              )}
            >
              {active !== row.id && hoverId === row.id ? (
                <motion.span
                  layoutId="panel-launcher-hover"
                  transition={{ type: "spring", stiffness: 420, damping: 34 }}
                  className="pointer-events-none absolute inset-0 rounded-xl bg-foreground/[0.07]"
                  aria-hidden="true"
                />
              ) : null}
              <span
                aria-hidden="true"
                className="relative z-10 flex size-12 shrink-0 items-center justify-center rounded-xl bg-sidebar-accent text-muted-foreground"
              >
                <row.icon className="size-6" />
              </span>
              <span className="relative z-10 min-w-0 flex-1">
                <span className="block truncate text-body font-semibold text-foreground">{row.label}</span>
                <span className="mt-0.5 block truncate text-caption text-tertiary">{row.description}</span>
              </span>
              <span aria-hidden="true" className="shrink-0 text-caption text-tertiary">{panelAccelerator(index)}</span>
            </Button>
          </li>
        ))}
        </ul>
      </div>
    </PanelShell>
  );
}
