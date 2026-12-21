"use client";

/**
 * The pieces every settings page is made of: settings are rows, rows are grouped into cards, and a
 * card says what it holds. A row puts the name and its one-line explanation on the left and the
 * control on the right, so a page reads as a list of choices rather than a form.
 */

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, StatefulButton, type ButtonProps, type ButtonState } from "@/components/motion/button";
import { Loader } from "@/components/motion/loader";
import { Input as LibraryInput, type InputProps } from "@/components/motion/input";
import { cn } from "@/lib/utils";
import { useSettingsStrings } from "./use-settings-strings";

/**
 * A settings button whose action runs asynchronously. The press shows the library's loading state
 * and disables the button; the outcome then shows success or failure for a moment before the
 * label returns. `onAction` returns false (or throws) when the action failed, so callers that
 * already report their own error keep that report and still mark the button.
 */
export function ActionButton({
  onAction,
  children,
  disabled,
  resetMs,
  loadingText,
  successText,
  errorText,
  ...props
}: Omit<ButtonProps, "onClick" | "children"> & {
  onAction: () => Promise<boolean | void> | boolean | void;
  children: ReactNode;
  /** How long the success state stays before the label returns. */
  resetMs?: number;
  loadingText?: ReactNode;
  successText?: ReactNode;
  errorText?: ReactNode;
}) {
  const { t } = useSettingsStrings();
  const [state, setState] = useState<ButtonState>("idle");
  const timer = useRef<number | null>(null);
  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  const click = async () => {
    if (state === "loading") return;
    if (timer.current !== null) window.clearTimeout(timer.current);
    setState("loading");
    let ok = true;
    try {
      ok = (await onAction()) !== false;
    } catch (error) {
      // The caller's own catch reports user-facing failures; keep the original error observable.
      ok = false;
      console.error(error);
    }
    if (!alive.current) return;
    setState(ok ? "success" : "error");
    timer.current = window.setTimeout(() => {
      if (alive.current) setState("idle");
    }, ok ? (resetMs ?? 1400) : 2400);
  };
  return (
    <StatefulButton
      {...props}
      disabled={disabled}
      state={state}
      loadingText={loadingText ?? t("actionLoading")}
      successText={successText ?? t("actionDone")}
      errorText={errorText ?? t("actionFailed")}
      labels={{ loading: t("actionLoading"), success: t("actionDone"), error: t("actionFailed") }}
      onClick={() => void click()}
    >
      {children}
    </StatefulButton>
  );
}

/**
 * Puts the page's scroll back where it was when an editor opened, when that editor closes again.
 *
 * An editor opens at one end of its card while the row a person pressed Edit on may be at the
 * other: they scroll to it, and leaving the editor then leaves the row somewhere else — the switch
 * and the buttons they were about to use are no longer under the pointer. The position is taken
 * when `open` turns true and put back when it turns false; `marker` selects the editor, whose
 * nearest scrolling ancestor is the page.
 */
export function useScrollRestore(open: boolean, marker: string): void {
  const scroller = useRef<HTMLElement | null>(null);
  const before = useRef<number | null>(null);
  useEffect(() => {
    if (open) {
      const node = document.querySelector(marker)?.closest("[data-settings-scroll]");
      scroller.current = node instanceof HTMLElement ? node : null;
      before.current = scroller.current ? scroller.current.scrollTop : null;
      return;
    }
    const node = scroller.current;
    if (node && before.current !== null) node.scrollTop = before.current;
    scroller.current = null;
    before.current = null;
  }, [open, marker]);
}

/**
 * The library's input at the settings' own size. Its default is a composer's field — 44px tall and
 * 16px text — which is out of scale beside a settings row; here a field is as tall as the row's
 * other controls and holds 14px text.
 */
export function Input({ classNames, ...props }: InputProps) {
  return (
    <LibraryInput
      classNames={{
        ...classNames,
        field: cn("h-8 rounded-lg ring-0", classNames?.field),
        input: cn("text-body", classNames?.input),
        rightIcon: cn("pr-1 [&_button]:size-7", classNames?.rightIcon),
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
        <div className="flex items-center gap-2 border-b border-border px-4 py-2.5">
          <h3 className="min-w-0 flex-1 text-body font-semibold text-foreground">{title}</h3>
          {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
        </div>
      ) : null}
      <div className={cn("divide-y divide-border", fill && "flex min-h-0 flex-1 flex-col")}>{children}</div>
    </section>
  );
}

export function Row({ label, hint, error, children }: {
  /** The row's name; a node, so an identifier can be shown in a monospace face. */
  label: ReactNode;
  /** The row's second line; a node, so a status can carry its own colour. */
  hint?: ReactNode;
  /** A field-level error under the hint; announced when it appears. */
  error?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-body text-foreground">{label}</p>
        {hint ? <p className="text-caption text-tertiary">{hint}</p> : null}
        {error ? <p className="text-caption text-pen-pink" role="alert">{error}</p> : null}
      </div>
      {children ? <div className="shrink-0">{children}</div> : null}
    </div>
  );
}

/**
 * A row's last action when it asks before it acts: one button that arms on the first press and
 * confirms on the second. Two buttons are wider than one, and a row whose last slot changes width
 * moves every button beside it — under the pointer that just clicked, and again when the question
 * is dismissed. A label that changes inside a button of one width moves nothing. Moving the
 * pointer off the button, or Escape, puts the first label back.
 */
export function ConfirmButton({ armed, label, confirmLabel, onArm, onConfirm, onDisarm, testId, confirmTestId, disabled }: {
  armed: boolean;
  label: string;
  confirmLabel: string;
  onArm: () => void;
  onConfirm: () => void | Promise<unknown>;
  onDisarm: () => void;
  testId: string;
  confirmTestId: string;
  disabled?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const confirm = () => {
    if (pending) return;
    const result = onConfirm();
    if (result && typeof (result as Promise<unknown>).then === "function") {
      setPending(true);
      void Promise.resolve(result)
        .catch((error: unknown) => { console.error(error); })
        .finally(() => setPending(false));
    }
  };
  return (
    <Button
      // One variant in both states: the armed state is a colour, not another variant. A variant
      // without a border is two pixels narrower, and the row's buttons would move by that.
      variant="outline"
      size="sm"
      className={cn("justify-center", armed && "border-pen-pink text-pen-pink hover:text-pen-pink")}
      data-testid={armed ? confirmTestId : testId}
      disabled={disabled || pending}
      aria-busy={pending}
      onClick={() => (armed ? confirm() : onArm())}
      onPointerLeave={() => { if (armed && !pending) onDisarm(); }}
      onKeyDown={(event) => {
        if (armed && event.key === "Escape") {
          event.stopPropagation();
          onDisarm();
        }
      }}
    >
      {/* Both labels share one cell, so the button is as wide as the longer of the two in any
          language: arming changes the label and nothing else, and no fixed width has to guess it. */}
      <span className="grid">
        <span className={cn("col-start-1 row-start-1 inline-flex items-center justify-center", (!armed || pending) && "invisible")}>{confirmLabel}</span>
        <span className={cn("col-start-1 row-start-1", armed && "invisible")}>{label}</span>
        {pending ? (
          <span className="col-start-1 row-start-1 inline-flex items-center justify-center">
            <Loader variant="spinner" size={12} label={confirmLabel} />
          </span>
        ) : null}
      </span>
    </Button>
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
  /** A line under the control, when what it changes needs saying (plain or a coloured status). */
  hint?: ReactNode;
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
