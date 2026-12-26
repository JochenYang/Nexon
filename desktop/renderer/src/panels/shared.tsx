"use client";

/**
 * What every panel shares: the shell, the loading / empty / error rows, the
 * two confirmation shapes, and the small formatters.
 *
 * Nothing here paints a colour of its own: surfaces and text come from the
 * semantic utilities (`bg-sidebar`, `text-muted-foreground`, `border-border`,
 * `text-tertiary`…), so a theme switch needs no change in the panels.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DependencyList,
  type ReactNode,
  type RefObject,
} from "react";
import { AlertTriangle, Inbox, PanelRightClose } from "lucide-react";
import { ApprovalCard } from "@/components/agents/approval-card";
import { Button, type ButtonSize, type ButtonVariant } from "@/components/motion/button";
import { Loader } from "@/components/motion/loader";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { TooltipButton } from "@/components/tooltip-button";
import { cn } from "@/lib/utils";
import { usePanelStrings } from "./use-panel-strings";

/** How long an armed destructive button stays armed before it cools off. */
const ARM_MS = 3000;

export interface AsyncState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  /** Runs the loader again; the panel shows its loading row meanwhile. */
  reload: () => void;
}

/**
 * One load with its own loading / error / data, re-run when `deps` change.
 * A late answer from a superseded load is dropped, so switching folders or
 * sessions never lets an old response paint over the new one.
 *
 * A reload keeps what is on screen: only a run for something else starts empty. Clearing it made
 * the panel collapse to a loading row and jump its scrollbar on every refresh.
 */
export function useAsync<T>(run: () => Promise<T>, deps: DependencyList): AsyncState<T> {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({
    data: null,
    error: null,
    loading: true,
  });
  const [nonce, setNonce] = useState(0);
  const runRef = useRef(run);
  runRef.current = run;
  // The dependency list is a list of primitives in every caller, so a string
  // key is a faithful identity for it and keeps the effect dependency stable.
  const depKey = JSON.stringify(deps);
  // What the last run was for: the same key means this run is a reload, not a different thing.
  const lastKey = useRef(depKey);

  useEffect(() => {
    let alive = true;
    const reload = lastKey.current === depKey;
    lastKey.current = depKey;
    setState((current) => ({
      data: reload ? current.data : null,
      error: null,
      loading: reload ? current.data === null : true,
    }));
    runRef.current().then(
      (data) => { if (alive) setState({ data, error: null, loading: false }); },
      (error: unknown) => { if (alive) setState({ data: null, error: errorText(error), loading: false }); },
    );
    return () => { alive = false; };
  }, [depKey, nonce]);

  const reload = useCallback(() => setNonce((value) => value + 1), []);
  // Never expose the previous key's data for a render frame before the effect resets it.
  const stale = lastKey.current !== depKey;
  return {
    data: stale ? null : state.data,
    error: stale ? null : state.error,
    loading: stale ? true : state.loading,
    reload,
  };
}

/** What a failed request says, without the stack. */
export function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? "");
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0";
  if (bytes < 1024) return String(Math.round(bytes));
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatTime(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return "—";
  return new Date(at).toLocaleString();
}

/**
 * The panel frame: a strip at the top — the column's tabs when panels are open, otherwise the
 * panel's own name as an `h2`, so the thread's `h1` keeps the top — the actions, the control that
 * folds the column away, and the body.
 */
export function PanelShell({ title, onClose, actions, tabs, bodyClassName, children }: {
  title: string;
  onClose: () => void;
  actions?: ReactNode;
  /** The column's tab strip, when panels are open as tabs; it takes the title's place in the header. */
  tabs?: ReactNode;
  /** The body's own classes; a panel that fills the column (the browser) brings its own. */
  bodyClassName?: string;
  children: ReactNode;
}) {
  const { t } = usePanelStrings();
  return (
    <aside
      aria-label={title}
      // The column is as wide as the person dragged it to; the panel fills it. The card around it
      // (`RightColumn`) brings the border and the surface, so the frame paints neither.
      className="flex h-full min-w-0 shrink-0 flex-col"
    >
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-2">
        {tabs ?? (
          <h2 className="min-w-0 flex-1 truncate px-2 text-body font-medium text-foreground">{title}</h2>
        )}
        {actions}
        <IconButton label={t("closePanel")} onClick={onClose} testId="panel-close" className="size-7">
          <PanelRightClose className="size-icon-s" aria-hidden="true" />
        </IconButton>
      </header>
      <div className={bodyClassName ?? "min-h-0 flex-1 overflow-y-auto p-3 text-body"}>{children}</div>
    </aside>
  );
}

/**
 * An icon-only button. The label is the accessible name and the tooltip, so a
 * pointer user and a screen reader get the same words; `title` is never used.
 */
export function IconButton({ label, onClick, disabled, className, children, testId, pressed }: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
  /** How a test finds this control; it says nothing to a reader. */
  testId?: string;
  /** For a control that toggles: whether it is on. */
  pressed?: boolean;
}) {
  return (
    <TooltipButton
      label={label}
      variant="ghost"
      size="icon"
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      aria-pressed={pressed}
      className={cn("text-muted-foreground", className)}
    >
      {children}
    </TooltipButton>
  );
}

export function PanelLoading({ label }: { label?: string }) {
  const { t } = usePanelStrings();
  const text = label ?? t("loading");
  return (
    <div className="flex items-center gap-2 py-6 text-caption text-muted-foreground">
      <Loader variant="dots" size={16} label={text} />
      <span>{text}</span>
    </div>
  );
}

/** One line of explanation, with an icon so an empty list never reads as a broken one. */
export function PanelEmpty({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 py-6 text-caption text-tertiary">
      <Inbox className="size-icon-s shrink-0" aria-hidden="true" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

/** An error in place: icon, the server's own words, and the way out. */
export function PanelError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const { t } = usePanelStrings();
  return (
    <div role="alert" className="flex items-start gap-2 py-4 text-caption text-destructive">
      <AlertTriangle className="size-icon-s shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {onRetry ? (
        <Button variant="ghost" size="sm" onClick={onRetry} className="shrink-0 text-foreground">
          {t("retry")}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Destructive confirmation, shape one — for a row action that has to stay
 * small: the first click arms the button and swaps its text for "click again
 * to confirm"; a second click within three seconds runs the action, and the
 * armed state expires by itself, so a click the user forgot about can never
 * fire later.
 */
export function ConfirmButton({ label, confirmLabel, onConfirm, disabled, variant = "ghost", size = "sm", className }: {
  label: string;
  confirmLabel: string;
  onConfirm: () => void;
  disabled?: boolean;
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), ARM_MS);
    return () => window.clearTimeout(timer);
  }, [armed]);
  return (
    <Button
      variant={armed ? "primary" : variant}
      size={size}
      disabled={disabled}
      aria-label={label}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
          return;
        }
        setArmed(true);
      }}
      className={className}
    >
      {armed ? confirmLabel : label}
    </Button>
  );
}

/**
 * The icon-only form of the same rule: the tooltip and the accessible name say
 * "click again to confirm" while it is armed.
 */
export function ConfirmIconButton({ label, confirmLabel, onConfirm, disabled, className, children }: {
  label: string;
  confirmLabel: string;
  onConfirm: () => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), ARM_MS);
    return () => window.clearTimeout(timer);
  }, [armed]);
  const text = armed ? confirmLabel : label;
  return (
    // `asLabel`: the tooltip's words are the button's accessible name, read once.
    <Tooltip asLabel>
      <TooltipTrigger asChild>
        <Button
          variant={armed ? "primary" : "ghost"}
          size="icon"
          disabled={disabled}
          onClick={() => {
            if (armed) {
              setArmed(false);
              onConfirm();
              return;
            }
            setArmed(true);
          }}
          className={cn("text-muted-foreground", className)}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{text}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Destructive confirmation, shape two — for an action that destroys a whole
 * set of files or rewrites history: the beUI approval card states what will be
 * lost and asks for an explicit answer, so the decision is never a second
 * click on a button that looks the same.
 */
export function ConfirmCard({ title, description, confirmLabel, busy, onConfirm, onCancel }: {
  title: string;
  description?: string;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = usePanelStrings();
  return (
    <ApprovalCard
      title={title}
      description={description}
      status={busy ? "submitting" : "pending"}
      approveLabel={confirmLabel}
      onApprove={onConfirm}
      onReject={onCancel}
      labels={{ approve: confirmLabel, reject: t("cancel") }}
      className="border border-border bg-card"
    />
  );
}

/** A small heading inside a panel; the panel title stays the only `h2`. */
export function SectionTitle({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <h3 className={cn("text-caption font-medium uppercase tracking-wide text-tertiary", className)}>
      {children}
    </h3>
  );
}

/**
 * The height of a box that grows to fill what the panel has left, for the
 * virtualized `Table`, which needs a number rather than "however tall this is".
 *
 * The box itself is a flex child (`min-h-0 flex-1`), so its height comes from
 * the panel's layout and never from what is drawn inside it — the observer
 * follows a drag of the column or a resize of the window, and there is no
 * feedback loop. `minimum` is what a short list still gets, so a group with two
 * files keeps its rows instead of collapsing.
 */
export function useFilledHeight(minimum: number): { ref: RefObject<HTMLDivElement | null>; height: number } {
  const ref = useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(minimum);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => {
      const next = Math.round(node.getBoundingClientRect().height);
      // A box that is not laid out yet measures 0; the minimum is a better guess than that.
      if (next > 0) setHeight(Math.max(minimum, next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [minimum]);
  return { ref, height };
}
