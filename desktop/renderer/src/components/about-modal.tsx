"use client";

/**
 * About: a centred modal whose whole surface leans toward the pointer. It opens with one line that
 * says what Nexon is for, says a little more about how it works, and signs off centred at the
 * bottom with who made it and which version this is.
 */

import { BrandMark } from "../Brand";
import { useI18n } from "../i18n";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import { Tooltip } from "@/components/motion/tooltip";
import { useTilt } from "@/components/motion/tilt-card";

/** Where the source lives; the row is left out while this is empty. */
export const REPOSITORY_URL = "https://github.com/JochenYang/Nexon";

/** GitHub's mark: the icon set no longer ships brand icons. */
function GitHubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M12 .5C5.73.5.5 5.73.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.53-1.34-1.3-1.7-1.3-1.7-1.06-.72.08-.71.08-.71 1.17.08 1.79 1.2 1.79 1.2 1.04 1.78 2.73 1.27 3.4.97.1-.75.41-1.27.75-1.56-2.55-.29-5.23-1.28-5.23-5.7 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .98-.31 3.2 1.18a11.1 11.1 0 0 1 5.82 0c2.22-1.49 3.2-1.18 3.2-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.43-2.69 5.4-5.25 5.69.42.36.79 1.08.79 2.18v3.23c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.73 18.27.5 12 .5Z" />
    </svg>
  );
}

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
        {/* The sign-off sits on its own at the bottom, centred: who made it, then the name, version and repository mark. */}
        <div data-testid="about-signoff" className="mt-6 flex flex-col items-center gap-1 border-t border-border pt-4 text-center text-caption text-tertiary">
          <span>{t("aboutMaker", { name: MAKER })}</span>
          <span className="inline-flex items-center gap-1.5">
            <span>© {years} Nexon{version ? ` · v${version}` : ""}</span>
            {REPOSITORY_URL ? (
              <>
                <span aria-hidden="true">·</span>
                <Tooltip content="GitHub" side="top">
                  <a
                    href={REPOSITORY_URL}
                    target="_blank"
                    rel="noreferrer"
                    aria-label="GitHub"
                    data-testid="about-repository"
                    className="inline-flex items-center text-tertiary transition-colors hover:text-foreground"
                  >
                    <GitHubMark className="size-3.5" />
                  </a>
                </Tooltip>
              </>
            ) : null}
          </span>
          {/* The MiSans licence asks for a notice inside the software, not only in the repository. */}
          <span data-testid="about-fonts">Fonts: MiSans · MiSans Latin © Xiaomi</span>
        </div>
        {tilt.glare}
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
