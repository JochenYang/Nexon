"use client";

/**
 * The pieces every settings page is made of: settings are rows, rows are grouped into cards, and a
 * card says what it holds. A row puts the name and its one-line explanation on the left and the
 * control on the right, so a page reads as a list of choices rather than a form.
 */

import type { ReactNode } from "react";
import { Input as LibraryInput, type InputProps } from "@/components/motion/input";
import { cn } from "@/lib/utils";

/**
 * The library's input at the settings' own size. Its default is a composer's field — 44px tall,
 * 16px text, a two-pixel focus ring — which is out of scale beside a settings row; here a field
 * is as tall as the row's other controls, holds 14px text and its ring is one pixel wide.
 */
export function Input({ classNames, ...props }: InputProps) {
  return (
    <LibraryInput
      classNames={{
        ...classNames,
        field: cn("h-8 rounded-lg ring-0 data-[state=focused]:ring-1 data-[state=focused]:ring-ring/30", classNames?.field),
        input: cn("text-body", classNames?.input),
      }}
      {...props}
    />
  );
}

export function Card({ title, actions, children, className, fill = false }: {
  title?: string;
  /** What the card can do as a whole, shown at the right of its title. */
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  /** The card takes the height its page has left, and its body stretches with it. */
  fill?: boolean;
}) {
  return (
    <section className={cn("rounded-lg border border-border bg-background", fill && "flex min-h-0 flex-1 flex-col", className)}>
      {title ? (
        <div className="flex items-center gap-2 border-b border-border px-4 py-2">
          <h3 className="min-w-0 flex-1 text-caption font-medium text-muted-foreground">{title}</h3>
          {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
        </div>
      ) : null}
      <div className={cn("divide-y divide-border", fill && "flex min-h-0 flex-1 flex-col")}>{children}</div>
    </section>
  );
}

export function Row({ label, hint, children }: {
  label: string;
  hint?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-body text-foreground">{label}</p>
        {hint ? <p className="text-caption text-tertiary">{hint}</p> : null}
      </div>
      {children ? <div className="shrink-0">{children}</div> : null}
    </div>
  );
}

/**
 * A row's last action when it asks before it acts. The plain button and the confirmation pair are
 * stacked in one grid cell and the one not in use stays laid out but unseen, so the slot is as wide
 * as the wider of the two in every state. Swapping one button for two in place would move every
 * button beside it, and the row would jump under the pointer that just clicked.
 */
export function ConfirmSlot({ asking, plain, confirm }: {
  asking: boolean;
  plain: ReactNode;
  confirm: ReactNode;
}) {
  return (
    <span className="grid justify-items-end">
      <span className={cn("col-start-1 row-start-1 flex items-center gap-2", asking && "invisible")}>{plain}</span>
      <span className={cn("col-start-1 row-start-1 flex items-center gap-2", !asking && "invisible")}>{confirm}</span>
    </span>
  );
}

/** A path or another literal the page only shows. */
export function Value({ children }: { children: ReactNode }) {
  return (
    <p className="max-w-72 break-all rounded bg-muted px-2 py-1 font-mono text-caption text-muted-foreground">
      {children}
    </p>
  );
}

/** Keys a shortcut is made of. */
export function Keys({ children }: { children: ReactNode }) {
  return (
    <span className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-caption text-muted-foreground">
      {children}
    </span>
  );
}

/** What a card says when it has nothing to list. */
export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-3 text-caption text-tertiary">{children}</p>;
}

/** A labelled control for a form that stacks instead of putting the control on the right. */
export function Field({ label, hint, children }: {
  label: string;
  /** A line under the control, when what it changes needs saying. */
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block space-y-1">
      <span className="text-caption text-muted-foreground">{label}</span>
      {children}
      {hint ? <span className="block text-caption text-tertiary">{hint}</span> : null}
    </label>
  );
}
