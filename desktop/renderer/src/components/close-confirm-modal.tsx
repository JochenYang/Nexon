"use client";

import { useState } from "react";
import { Button } from "@/components/motion/button";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { Checkbox } from "@/components/motion/checkbox";
import { useI18n } from "../i18n";

export function CloseConfirmModal({
  open,
  onOpenChange,
  onChoose,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChoose: (action: "minimize" | "quit", remember: boolean) => void;
}) {
  const { t } = useI18n();
  const [remember, setRemember] = useState(false);

  const choose = (action: "minimize" | "quit") => {
    const keep = remember;
    setRemember(false);
    onChoose(action, keep);
  };

  return (
    <CenterMorphModal
      open={open}
      onOpenChange={(next) => {
        if (!next) setRemember(false);
        onOpenChange(next);
      }}
    >
      <CenterMorphModalContent
        ariaLabel={t("closeConfirmTitle")}
        closeButtonLabel={t("close")}
        className="w-full max-w-md border border-border bg-card p-6 shadow-elevation-high"
      >
        <h2 data-testid="close-confirm-title" className="font-serif text-title text-foreground">
          {t("closeConfirmTitle")}
        </h2>
        <p className="mt-2 text-body text-muted-foreground">
          {t("closeConfirmBody")}
        </p>
        <div className="mt-4">
          <Checkbox
            checked={remember}
            onCheckedChange={setRemember}
            label={t("closeConfirmRemember")}
            description={t("closeConfirmRememberHint")}
          />
        </div>
        <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            data-testid="close-confirm-cancel"
            onClick={() => {
              setRemember(false);
              onOpenChange(false);
            }}
          >
            {t("closeConfirmCancel")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-testid="close-confirm-quit"
            onClick={() => choose("quit")}
          >
            {t("closeConfirmQuit")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="close-confirm-minimize"
            onClick={() => choose("minimize")}
          >
            {t("closeConfirmMinimize")}
          </Button>
        </div>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
