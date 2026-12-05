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

import type { JSX } from "react";
import { Button } from "@/components/motion/button";
import { cn } from "@/lib/utils";
import type { PanelId, PanelRow } from "./index";
import { PanelShell } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

export interface PanelLauncherProps {
  /** The column's heading, in the app's language. */
  title: string;
  panels: PanelRow[];
  /** The panel showing behind the launcher, marked in the list. */
  active: PanelId | null;
  onOpen: (id: PanelId) => void;
  onClose: () => void;
}

export function PanelLauncher({
  title,
  panels,
  active,
  onOpen,
  onClose,
}: PanelLauncherProps): JSX.Element {
  const { t } = usePanelStrings();
  return (
    <PanelShell title={title} onClose={onClose}>
      <ul id="panel-launcher" data-testid="panel-launcher" className="flex flex-col gap-1">
        {panels.map((row, index) => (
          <li key={row.id}>
            {/* The whole row is the control, so its accessible name is the panel's own; the chip and
                the shortcut are how it looks, not a second thing to reach. */}
            <Button
              variant="ghost"
              data-testid={`panel-open-${row.id}`}
              aria-current={active === row.id ? "true" : undefined}
              onClick={() => onOpen(row.id)}
              className={cn(
                "h-auto w-full items-start justify-start gap-3 rounded-lg px-2 py-2 text-left font-normal text-foreground",
                active === row.id && "bg-sidebar-accent",
              )}
            >
              <span
                aria-hidden="true"
                className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-background text-muted-foreground"
              >
                <row.icon className="size-icon-s" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body font-medium text-foreground">{row.label}</span>
                <span className="block text-caption leading-5 text-tertiary">{row.description}</span>
              </span>
              <span aria-hidden="true" className="flex shrink-0 flex-col items-end gap-1">
                <span className="rounded-md border border-border px-2 py-1 text-caption text-foreground">
                  {t("openPanel")}
                </span>
                <span className="text-caption text-tertiary">Alt+{index + 1}</span>
              </span>
            </Button>
          </li>
        ))}
      </ul>
    </PanelShell>
  );
}
