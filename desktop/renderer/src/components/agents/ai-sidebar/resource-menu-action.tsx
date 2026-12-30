"use client";

import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export function ResourceMenuAction({
  icon: Icon,
  iconNode,
  onSelect,
  children,
  testId,
}: {
  icon: LucideIcon;
  /** Custom icon content (e.g. an application's real icon); falls back to `icon` when absent or failed. */
  iconNode?: ReactNode;
  onSelect: () => void;
  children: ReactNode;
  /** Added by this app: a hook for probes, which otherwise have only the label to find a row by. */
  testId?: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={(event) => {
        // The menu is drawn in a portal, and React events travel the component tree rather than
        // the document: without this the row the menu belongs to takes the press as its own and
        // opens what the menu is about. A double press must not start the row's rename either.
        event.stopPropagation();
        onSelect();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      // The same row shape as every library menu: rounded-lg inside the
      // panel's p-2 (16 − 8), and a foreground tint for hover and focus.
      className="flex h-8 w-full items-center gap-2 rounded-lg px-3 text-left text-xs text-foreground outline-none transition-colors hover:bg-foreground/[0.1] focus-visible:bg-foreground/[0.1]  "
    >
      {iconNode ?? <Icon aria-hidden="true" className="size-3.5 shrink-0" />}
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  );
}
