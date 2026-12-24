"use client";

/**
 * The short "check for updates" dialog opened from Help: it asks the shell for a check and shows
 * the result, following a download in progress when the shell starts one, and offers the install
 * button once the package is ready.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, LoaderCircle } from "lucide-react";
import { Button } from "@/components/motion/button";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { useI18n } from "../i18n";
import { bridge, type UpdateState } from "../TitleBar";
import { cn } from "@/lib/utils";
import { hideUpdateSurface, showUpdateSurface } from "@/lib/update-surface";

export function UpdateCheckModal({ open, onOpenChange }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const [checking, setChecking] = useState(false);
  const [state, setState] = useState<UpdateState | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  /** Each run owns its answer: a closed or restarted dialog ignores the answer of an earlier one. */
  const runRef = useRef(0);

  const check = useCallback(async () => {
    const run = ++runRef.current;
    setChecking(true);
    setFailure(null);
    const shell = bridge();
    if (!shell?.checkUpdates) {
      if (run !== runRef.current) return;
      setChecking(false);
      setFailure(t("updateCheckUnsupported"));
      return;
    }
    try {
      const answer = await shell.checkUpdates();
      if (run !== runRef.current) return;
      if (answer) {
        setState((previous) => {
          // A progress event that landed first may already say more than the check's snapshot.
          if (previous?.status === "downloaded" && answer.status !== "downloaded") return previous;
          if (previous?.status === "downloading" && (answer.status === "available" || answer.status === "checking")
            && previous.version === answer.version) return previous;
          return answer;
        });
        if (answer.status === "error") setFailure(String(answer.message || t("updateCheckFailed")));
        else setFailure(null);
      }
    } catch (error) {
      if (run !== runRef.current) return;
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      if (run === runRef.current) setChecking(false);
    }
  }, [t]);

  useEffect(() => {
    if (!open) {
      runRef.current += 1;
      setChecking(false);
      setInstalling(false);
      return;
    }
    // While this dialog is on screen it carries the ready state and its install button, so the
    // page's top toast has nothing to add.
    showUpdateSurface();
    const shell = bridge();
    setState(null);
    setFailure(null);
    setInstalling(false);
    const off = shell?.onUpdateState?.((next) => setState(next));
    void check();
    return () => {
      hideUpdateSurface();
      off?.();
      runRef.current += 1;
    };
  }, [open, check]);

  const close = () => onOpenChange(false);
  const status = state?.status;
  const version = String(state?.version ?? "");
  const downloaded = status === "downloaded";
  const failed = !checking && (Boolean(failure) || status === "error" || status === "dev");
  const current = !checking && status === "current";
  const downloading = !checking && (status === "available" || status === "downloading");
  const percent = Math.max(0, Math.min(100, Math.round(Number(state?.percent ?? 0))));
  const currentVersion = String(state?.currentVersion ?? version ?? "");

  let icon = <LoaderCircle className="mt-0.5 size-4 shrink-0 animate-spin text-primary" aria-hidden="true" />;
  let tone = "text-foreground";
  let message: string;
  if (downloaded) {
    icon = <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-pen-green" aria-hidden="true" />;
    message = t("updateDownloadedDetail", { version });
  } else if (failed) {
    icon = <AlertCircle className="mt-0.5 size-4 shrink-0 text-pen-pink" aria-hidden="true" />;
    tone = "text-pen-pink";
    message = failure || String(state?.message || t("updateCheckFailed"));
  } else if (current) {
    icon = <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-pen-green" aria-hidden="true" />;
    message = t("updateUpToDate", { version: currentVersion || "—" });
  } else if (downloading) {
    message = status === "downloading"
      ? t("updateDownloadingPercent", { version, percent })
      : t("updateFoundDownloading", { version });
  } else if (checking) {
    message = t("updateCheckingNow");
  } else {
    message = t("updateCheckFailed");
    icon = <AlertCircle className="mt-0.5 size-4 shrink-0 text-pen-pink" aria-hidden="true" />;
    tone = "text-pen-pink";
  }

  return (
    <CenterMorphModal open={open} onOpenChange={onOpenChange}>
      <CenterMorphModalContent
        ariaLabel={t("checkUpdates")}
        closeButtonLabel={t("close")}
        className="w-full max-w-sm border border-border bg-card p-6 shadow-elevation-high"
      >
        <div data-testid="update-check-dialog">
          <h2 className="font-serif text-title text-foreground">{t("checkUpdates")}</h2>
          <div data-testid="update-check-body" className="mt-4 flex items-start gap-2.5">
            {icon}
            <div className="min-w-0 flex-1">
              <p data-testid="update-check-message" className={cn("text-body break-words", tone)}>
                {message}
              </p>
              {status === "downloading" ? (
                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-sidebar" data-testid="update-check-progress">
                  <div
                    className="h-full rounded-full bg-pen-blue transition-[width] duration-150"
                    style={{ width: `${Math.max(2, percent)}%` }}
                  />
                </div>
              ) : null}
            </div>
          </div>
          <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
            {downloaded ? (
              <>
                <Button variant="ghost" size="sm" data-testid="update-check-later" onClick={close}>
                  {t("updateLater")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="update-check-install"
                  disabled={installing}
                  onClick={() => {
                    const shell = bridge();
                    if (!shell?.installUpdate || installing) return;
                    setInstalling(true);
                    void shell.installUpdate().finally(() => setInstalling(false));
                  }}
                >
                  {t("updateInstall")}
                </Button>
              </>
            ) : failed ? (
              <>
                <Button variant="ghost" size="sm" data-testid="update-check-close" onClick={close}>
                  {t("close")}
                </Button>
                <Button variant="primary" size="sm" data-testid="update-check-retry" onClick={() => void check()}>
                  {t("updateRetry")}
                </Button>
              </>
            ) : checking ? (
              <Button variant="ghost" size="sm" data-testid="update-check-close" onClick={close}>
                {t("close")}
              </Button>
            ) : (
              <Button variant="primary" size="sm" data-testid="update-check-close" onClick={close}>
                {t("close")}
              </Button>
            )}
          </div>
        </div>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
