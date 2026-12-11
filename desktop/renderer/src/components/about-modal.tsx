"use client";

/**
 * About: a centred modal whose whole surface leans toward the pointer. It opens with one line that
 * says what Nexon is for, says a little more about how it works, and signs off centred at the
 * bottom with who made it and which version this is.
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

/** Who makes Nexon, and the year range shown beside the name. */
const MAKER = "Jochen";
const FIRST_YEAR = 2026;

export function AboutModal({ open, onOpenChange, version }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The running service's version, shown at the bottom. Left out when it is not known yet. */
  version?: string;
}) {
  const { t } = useI18n();
  // The panel itself leans: its border, its surface and its text move as one card.
  const tilt = useTilt({ max: 10 });
  const year = new Date().getFullYear();
  const years = year > FIRST_YEAR ? `${FIRST_YEAR}–${year}` : String(FIRST_YEAR);
  return (
    <CenterMorphModal open={open} onOpenChange={onOpenChange}>
      <CenterMorphModalContent
        ariaLabel={t("about")}
        // The library's own words for the close control are English in every language; the
        // page's own word for "close" follows the language the person chose.
        closeButtonLabel={t("close")}
        className="w-full max-w-md border border-border bg-card p-6 shadow-elevation-high"
        panelProps={{
          style: tilt.style,
          onMouseMove: tilt.onMouseMove,
          onMouseLeave: tilt.onMouseLeave,
        }}
      >
        <div className="flex items-center gap-2">
          <BrandMark className="h-5 w-5 text-ink dark:text-paper" />
          <h2 className="font-serif text-subtitle text-foreground">{t("about")}</h2>
        </div>
        {/* The one line Nexon is for: the largest words on the card. */}
        <p data-testid="about-headline" className="mt-5 font-serif text-display leading-tight text-foreground">{t("aboutHeadline")}</p>
        <p className="mt-4 text-body text-muted-foreground">{t("aboutText")}</p>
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
        {/* The sign-off sits on its own at the bottom, centred: who made it, then the name and version. */}
        <div data-testid="about-signoff" className="mt-6 flex flex-col items-center gap-1 border-t border-border pt-4 text-center text-caption text-tertiary">
          <span>{t("aboutMaker", { name: MAKER })}</span>
          <span>© {years} Nexon{version ? ` · v${version}` : ""}</span>
          {/* The MiSans licence asks for a notice inside the software, not only in the repository. */}
          <span data-testid="about-fonts">Fonts: MiSans · MiSans Latin © Xiaomi</span>
        </div>
        {tilt.glare}
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
