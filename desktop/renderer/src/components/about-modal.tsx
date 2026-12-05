"use client";

/**
 * About: a centred modal whose whole surface leans toward the pointer. It says what Nexon is and the
 * idea behind it, links to the source when there is one, and signs off with a name and a year.
 */

import { ExternalLink } from "lucide-react";
import { BrandMark } from "../Brand";
import { useI18n } from "../i18n";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import { useTilt } from "@/components/motion/tilt-card";

/** Where the source lives; the row is left out while this is empty. */
export const REPOSITORY_URL = "";

export function AboutModal({ open, onOpenChange }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  // The panel itself leans: its border, its surface and its text move as one card.
  const tilt = useTilt({ max: 10 });
  return (
    <CenterMorphModal open={open} onOpenChange={onOpenChange}>
      <CenterMorphModalContent
        ariaLabel={t("about")}
        className="w-full max-w-md border border-border bg-card p-6 shadow-elevation-high"
        panelProps={{
          style: tilt.style,
          onMouseMove: tilt.onMouseMove,
          onMouseLeave: tilt.onMouseLeave,
        }}
      >
        <div className="flex items-center gap-2">
          <BrandMark className="h-5 w-5 text-ink dark:text-paper" />
          <h2 className="font-serif text-title">{t("about")}</h2>
        </div>
        <p className="mt-3 text-body text-muted-foreground">{t("aboutText")}</p>
        <p className="mt-2 text-body text-muted-foreground">{t("aboutIdea")}</p>
        {REPOSITORY_URL ? (
          <a
            href={REPOSITORY_URL}
            target="_blank"
            rel="noreferrer"
            className="mt-4 inline-flex items-center gap-1.5 text-caption text-tertiary underline-offset-2 hover:text-foreground hover:underline"
          >
            <span>{t("repository")}</span>
            <ExternalLink className="size-icon-s" aria-hidden="true" />
          </a>
        ) : null}
        <p className="mt-4 text-caption text-tertiary">Jochen · {new Date().getFullYear()}</p>
        {tilt.glare}
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
