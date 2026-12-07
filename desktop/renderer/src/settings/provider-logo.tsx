"use client";

/**
 * The marks the built-in catalogue shows, by the `logoKey` the service sends. They are the
 * providers' own marks (see `desktop/NOTICE.md`): coloured bitmaps and vectors, not an icon font,
 * so they are shown as images in a square box and never tinted. Two of them ship a dark variant;
 * the rest are the same picture in both themes.
 *
 * A key with no asset — a custom provider, or a preset the service does not carry — shows the
 * provider's first letter in the same box as the marks.
 */

import { Package } from "lucide-react";
import alibabaModelStudio from "@/assets/provider-icons/model-provider-alibaba-cloud.png";
import anthropic from "@/assets/provider-icons/model-provider-anthropic.png";
import bigmodel from "@/assets/provider-icons/logo-bigmodel.svg";
import deepseek from "@/assets/provider-icons/model-provider-deepseek.png";
import minimax from "@/assets/provider-icons/model-provider-minimax.png";
import moonshotKimi from "@/assets/provider-icons/model-provider-moonshot-kimi.png";
import openai from "@/assets/provider-icons/model-provider-openai.png";
import opencodeDark from "@/assets/provider-icons/model-provider-opencode-dark.svg";
import opencodeLight from "@/assets/provider-icons/model-provider-opencode-light.svg";
import openrouterDark from "@/assets/provider-icons/model-provider-openrouter-dark.svg";
import openrouterLight from "@/assets/provider-icons/model-provider-openrouter-light.svg";
import siliconflow from "@/assets/provider-icons/model-provider-siliconflow.png";
import stepfun from "@/assets/provider-icons/model-provider-stepfun.png";
import tencentCloud from "@/assets/provider-icons/model-provider-tencent-cloud.png";
import volcengine from "@/assets/provider-icons/model-provider-volcengine.png";
import xai from "@/assets/provider-icons/model-provider-xai.png";
import xiaomiMimo from "@/assets/provider-icons/model-provider-xiaomi-mimo.png";
import zai from "@/assets/provider-icons/model-provider-zai-app.png";
import { cn } from "@/lib/utils";

interface ProviderLogoAsset {
  light: string;
  /** Shown instead of `light` in the dark theme. */
  dark?: string;
}

const ASSETS: Record<string, ProviderLogoAsset> = {
  "alibaba-model-studio": { light: alibabaModelStudio },
  anthropic: { light: anthropic },
  bigmodel: { light: bigmodel },
  deepseek: { light: deepseek },
  minimax: { light: minimax },
  "moonshot-kimi": { light: moonshotKimi },
  openai: { light: openai },
  opencode: { light: opencodeLight, dark: opencodeDark },
  openrouter: { light: openrouterLight, dark: openrouterDark },
  siliconflow: { light: siliconflow },
  stepfun: { light: stepfun },
  "tencent-cloud": { light: tencentCloud },
  volcengine: { light: volcengine },
  xai: { light: xai },
  "xiaomi-mimo": { light: xiaomiMimo },
  zai: { light: zai },
};

export function ProviderLogo({ logoKey, name, className }: { logoKey?: string; name?: string; className?: string }) {
  const asset = logoKey ? ASSETS[logoKey] : undefined;
  if (!asset) {
    // A provider the catalogue does not carry: its first letter, in the same box as the marks, so
    // a row of providers reads as one list. No name at all falls back to the neutral package icon.
    // `Array.from` keeps a name that starts with an emoji whole instead of half a surrogate pair.
    const letter = (Array.from((name ?? "").trim())[0] ?? "").toUpperCase();
    return (
      <span
        aria-hidden="true"
        className={cn(
          "grid size-6 shrink-0 place-items-center rounded-md bg-muted text-caption font-medium uppercase text-muted-foreground",
          className,
        )}
      >
        {letter || <Package className="size-icon-xs" />}
      </span>
    );
  }
  const box = cn("size-6 shrink-0 rounded-md object-contain", className);
  return (
    <>
      <img src={asset.light} alt="" aria-hidden="true" className={cn(box, asset.dark && "dark:hidden")} />
      {asset.dark ? <img src={asset.dark} alt="" aria-hidden="true" className={cn(box, "hidden dark:block")} /> : null}
    </>
  );
}
