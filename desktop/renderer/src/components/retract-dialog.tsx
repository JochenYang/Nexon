"use client";

/**
 * The confirmation for taking a message back.
 *
 * It has a presentation of its own. A decision about the folder is not the kind of question the
 * settings dialogs ask, so this one does not unfold from the centre like they do: it fades in
 * where it will stand, and what it shows is the list of what would change — one row per file,
 * each with what would happen to it and the change it would undo. The answer it exists for is the
 * one ready to hand: once the list is in, the confirm button holds the focus, so Enter takes the
 * message back and Escape keeps it.
 */

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { LoaderCircle, Undo2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { RetractChange } from "@/api";
import { FileDiff } from "@/components/agents/file-diff";
import { Button } from "@/components/motion/button";
import { Switch } from "@/components/motion/switch";
import { EASE_OUT } from "@/lib/ease";
import { useFocusTrap } from "@/lib/hooks/use-focus-trap";
import { useI18n } from "@/i18n";
import { languageOf, patchToLines } from "@/lib/patch";
import { PresenceGate } from "@/lib/presence-gate";
import { useScrollLock } from "@/lib/scroll-lock";
import { cn } from "@/lib/utils";

/** What the page is asking about: which message, and what the service says it would change. */
export interface RetractAsk {
  /** The conversation the ask belongs to, not whichever one happens to be open now. */
  id: string;
  /** The number the service gave the message. */
  n: number;
  phase: "loading" | "ready" | "working";
  changes: RetractChange[];
  /** "restored" when a checkpoint is kept for that message, "none" when the folder would stay as it is. */
  files: string;
  /** The folder changed after the list was shown; this is the list as it is now. */
  changed?: boolean;
}

const ACTION_KEY = {
  create: "retractActionCreate",
  modify: "retractActionModify",
  delete: "retractActionDelete",
} as const;

const ACTION_CLASS = {
  create: "text-emerald-600 dark:text-emerald-400",
  modify: "text-amber-600 dark:text-amber-400",
  delete: "text-rose-600 dark:text-rose-400",
} as const;

/** One file: its path, what would happen to it, and the change that would be undone. */
function ChangeRow({ change }: { change: RetractChange }) {
  const { t } = useI18n();
  const lines = useMemo(() => (change.diff ? patchToLines(change.diff) : []), [change.diff]);
  const head = (
    <span className="flex min-w-0 items-center gap-2">
      <span className="truncate font-mono text-caption text-foreground">{change.path}</span>
      <span className={cn("shrink-0 text-caption", ACTION_CLASS[change.action])}>{t(ACTION_KEY[change.action])}</span>
    </span>
  );
  // A file with no diff — one that would be deleted, a binary file, one past the service's limit —
  // is still named, with what would happen to it.
  if (!lines.length) return <li className="px-1 py-0.5">{head}</li>;
  return (
    <li>
      <FileDiff
        file={head}
        lines={lines}
        status="complete"
        defaultOpen
        language={languageOf(change.path)}
        maxHeight={160}
        copyText={change.diff}
      />
      {change.truncated ? <p className="mt-1 text-caption text-tertiary">{t("retractConfirmDiffCut")}</p> : null}
    </li>
  );
}

export function RetractDialog({ ask, onCancel, onConfirm }: {
  ask: RetractAsk | null;
  onCancel: () => void;
  /** `files` is whether the folder goes back with the conversation. */
  onConfirm: (files: boolean) => void;
}) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const [mounted, setMounted] = useState(false);
  const [keepFiles, setKeepFiles] = useState(true);
  const panelRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const open = Boolean(ask);
  /** The service is already changing things: nothing here may be dismissed or confirmed twice. */
  const working = ask?.phase === "working";

  useEffect(() => setMounted(true), []);
  // Every ask starts with the folder going back too. A list that was made again while the dialog
  // stays open — the folder changed — keeps the choice the person already made.
  useEffect(() => {
    if (open) setKeepFiles(true);
  }, [open]);

  const cancel = useCallback(() => {
    if (!working) onCancel();
  }, [onCancel, working]);
  useFocusTrap(open && mounted, panelRef, { onEscape: working ? undefined : onCancel });
  useScrollLock(open);

  useEffect(() => {
    if (ask?.phase === "ready") confirmRef.current?.focus();
  }, [ask?.phase]);

  // The exit is driven by the frame loop, and a stalled one (an occluded window, a throttled
  // background tab) would leave the panel on screen for ever. Once the exit has had its own
  // budget, the subtree is dropped regardless.
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    if (open) {
      setStalled(false);
      return;
    }
    const timer = window.setTimeout(() => setStalled(true), 900);
    return () => window.clearTimeout(timer);
  }, [open]);

  if (!mounted) return null;
  if (!open && stalled) return null;

  return createPortal(
    <AnimatePresence>
      {ask ? (
        <PresenceGate>
          {({ isPresent, gate }) => (
            <>
              <motion.button
                type="button"
                aria-label={t("retractConfirmDismiss")}
                tabIndex={-1}
                disabled={working}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0, transition: { duration: reduce ? 0.1 : 0.16, ease: EASE_OUT } }}
                {...gate}
                transition={{ duration: reduce ? 0.1 : 0.2, ease: EASE_OUT }}
                onClick={cancel}
                className="pointer-events-auto fixed inset-0 z-[100] h-full w-full cursor-default bg-background/10 backdrop-blur-sm"
              />
              <div
                inert={!isPresent}
                className="pointer-events-none fixed inset-4 z-[100] flex items-center justify-center overflow-y-auto"
              >
                <motion.div
                  ref={panelRef}
                  role="dialog"
                  aria-modal="true"
                  aria-label={t("retractConfirmTitle")}
                  tabIndex={-1}
                  data-testid="retract-dialog"
                  initial={{ opacity: 0, y: reduce ? 0 : 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: reduce ? 0 : 8, transition: { duration: reduce ? 0.1 : 0.14, ease: EASE_OUT } }}
                  {...gate}
                  transition={{ duration: reduce ? 0.12 : 0.2, ease: EASE_OUT }}
                  className="pointer-events-auto relative w-full max-w-lg rounded-2xl border border-border bg-card p-5 shadow-elevation-high"
                >
                  <div className="flex items-start gap-3">
                    <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-full bg-pen-orange/15 text-pen-orange">
                      <Undo2 className="size-icon-m" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h2 className="font-serif text-subtitle text-foreground">{t("retractConfirmTitle")}</h2>
                      <p className="mt-2 text-body text-muted-foreground">{t("retractConfirmBody")}</p>
                      {ask.changed ? (
                        <p data-testid="retract-dialog-changed" className="mt-3 text-caption text-pen-orange">
                          {t("retractConfirmChanged")}
                        </p>
                      ) : null}
                      {ask.phase === "loading" ? (
                        // The dialog is here at once; the folder is being looked at. Nothing can be
                        // confirmed before the list is in, so a file is never deleted unseen.
                        <p data-testid="retract-dialog-loading" className="mt-3 flex items-center gap-2 text-caption text-tertiary">
                          <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                          {t("retractConfirmLoading")}
                        </p>
                      ) : null}
                      {ask.phase !== "loading" && !ask.changes.length ? (
                        <p data-testid="retract-dialog-none" className="mt-3 text-caption text-tertiary">
                          {ask.files === "restored" ? t("retractConfirmNoFiles") : t("retractConfirmNoCheckpoint")}
                        </p>
                      ) : null}
                    </div>
                  </div>

                  {ask.changes.length ? (
                    <>
                      <div className="mt-4" data-testid="retract-keep-files">
                        <Switch
                          checked={keepFiles}
                          onCheckedChange={setKeepFiles}
                          disabled={working}
                          label={t("retractConfirmKeepFiles")}
                        />
                      </div>
                      <p className="mt-1 text-caption text-tertiary">
                        {keepFiles ? t("retractConfirmKeepFilesOn") : t("retractConfirmKeepFilesOff")}
                      </p>
                      {/* The list stays where it is when the files are kept: it dims, so what would
                          have changed is still readable beside the choice that was made. */}
                      <ul
                        data-testid="retract-dialog-changes"
                        className={cn(
                          "scrollbar-visible mt-3 max-h-64 space-y-2 overflow-auto rounded-md border border-border bg-muted/40 p-2 transition-opacity duration-150",
                          !keepFiles && "pointer-events-none opacity-40 grayscale",
                        )}
                      >
                        {ask.changes.map((change) => <ChangeRow key={change.path} change={change} />)}
                      </ul>
                    </>
                  ) : null}

                  {working ? (
                    <p data-testid="retract-dialog-working" className="mt-3 flex items-center gap-2 text-caption text-tertiary">
                      <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                      {t("retractConfirmWorking")}
                    </p>
                  ) : null}

                  <div className="mt-5 flex justify-end gap-2">
                    <Button variant="outline" size="sm" data-testid="retract-cancel" disabled={working} onClick={onCancel}>
                      {t("retractConfirmCancel")}
                    </Button>
                    <Button
                      ref={confirmRef}
                      variant="outline"
                      size="sm"
                      data-testid="retract-confirm"
                      disabled={ask.phase !== "ready"}
                      className="border-pen-orange text-pen-orange hover:bg-pen-orange/10 hover:text-pen-orange"
                      onClick={() => onConfirm(keepFiles)}
                    >
                      {t("retractConfirmGo")}
                    </Button>
                  </div>
                </motion.div>
              </div>
            </>
          )}
        </PresenceGate>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
