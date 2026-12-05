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
  useRef,
  useState,
  type DependencyList,
  type ReactNode,
} from "react";
import { AlertTriangle, Inbox, X } from "lucide-react";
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

  useEffect(() => {
    let alive = true;
    setState({ data: null, error: null, loading: true });
    runRef.current().then(
      (data) => { if (alive) setState({ data, error: null, loading: false }); },
      (error: unknown) => { if (alive) setState({ data: null, error: errorText(error), loading: false }); },
    );
    return () => { alive = false; };
  }, [depKey, nonce]);

  const reload = useCallback(() => setNonce((value) => value + 1), []);
  return { ...state, reload };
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

/** The panel frame: a title (an `h2`, so the thread's `h1` keeps the top), the close action and the body. */
export function PanelShell({ title, onClose, actions, children }: {
  title: string;
  onClose: () => void;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { t } = usePanelStrings();
  return (
    <aside
      aria-label={title}
      // The column is as wide as the person dragged it to; the panel fills it.
      className="flex h-full min-w-0 shrink-0 flex-col border-l border-border bg-sidebar"
    >
      <header className="flex items-center gap-1 border-b border-border px-4 py-3">
        <h2 className="min-w-0 flex-1 truncate text-subtitle font-medium text-foreground">{title}</h2>
        {actions}
        <IconButton label={t("closePanel")} onClick={onClose}>
          <X className="size-icon-s" aria-hidden="true" />
        </IconButton>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-3 text-body">{children}</div>
    </aside>
  );
}

/**
 * An icon-only button. The label is the accessible name and the tooltip, so a
 * pointer user and a screen reader get the same words; `title` is never used.
 */
export function IconButton({ label, onClick, disabled, className, children }: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <TooltipButton
      label={label}
      variant="ghost"
      size="icon"
      onClick={onClick}
      disabled={disabled}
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
