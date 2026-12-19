"use client";

import { Button } from "@/components/motion/button";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { cn } from "@/lib/utils";

/**
 * Shared confirmation modal for irreversible or high-impact workspace actions
 * (clearing the assistant conversation, deleting a session, removing a project
 * group, or clearing the active goal).
 */
export function ConfirmModal({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel,
  closeLabel,
  destructive = false,
  busy = false,
  testId = "confirm-modal",
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  closeLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  testId?: string;
  onConfirm: () => void;
}) {
  return (
    <CenterMorphModal
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <CenterMorphModalContent
        ariaLabel={title}
        closeButtonLabel={closeLabel ?? cancelLabel}
        showCloseButton={!busy}
        className="w-full max-w-md border border-border bg-card p-6 shadow-elevation-high"
      >
        <div data-testid={testId}>
          <h2 className="font-serif text-title text-foreground">{title}</h2>
          <p className="mt-2 text-body text-muted-foreground">{description}</p>
          <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              data-testid={`${testId}-cancel`}
              onClick={() => onOpenChange(false)}
            >
              {cancelLabel}
            </Button>
            <Button
              variant={destructive ? "outline" : "primary"}
              size="sm"
              disabled={busy}
              data-testid={`${testId}-confirm`}
              className={cn(
                destructive && "border-destructive text-destructive hover:bg-destructive/10 hover:text-destructive",
              )}
              onClick={onConfirm}
            >
              {confirmLabel}
            </Button>
          </div>
        </div>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
