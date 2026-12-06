"use client";

/**
 * The pieces every settings page is made of: settings are rows, rows are grouped into cards, and a
 * card says what it holds. A row puts the name and its one-line explanation on the left and the
 * control on the right, so a page reads as a list of choices rather than a form.
 */

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function Card({ title, children, className, fill = false }: {
  title?: string;
  children: ReactNode;
  className?: string;
  /** The card takes the height its page has left, and its body stretches with it. */
  fill?: boolean;
}) {
  return (
    <section className={cn("rounded-lg border border-border bg-background", fill && "flex min-h-0 flex-1 flex-col", className)}>
      {title ? (
        <h3 className="border-b border-border px-4 py-2 text-caption font-medium text-muted-foreground">
          {title}
        </h3>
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
