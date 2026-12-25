"use client";

/**
 * The marks the built-in catalogue shows, by the `logoKey` the service sends. They are the
 * providers' own marks (see `desktop/NOTICE.md`): coloured bitmaps and vectors, not an icon font,
 * so they are shown as images in a square box and never tinted. Two of them ship a dark variant;
 * the rest are the same picture in both themes.
 *
 * A key with no asset — a custom provider, or a preset the service does not carry — asks the
 * service for the favicon of the provider's own address and falls back to the first letter when
 * there is none.
 */

import { useEffect, useState } from "react";
import { Package } from "lucide-react";
import agnes from "@/assets/provider-icons/model-provider-agnes.png";
import alibabaModelStudio from "@/assets/provider-icons/model-provider-alibaba-cloud.png";
import anthropic from "@/assets/provider-icons/model-provider-anthropic.png";
import baidu from "@/assets/provider-icons/model-provider-baidu.ico";
import bedrock from "@/assets/provider-icons/model-provider-bedrock.svg";
import bigmodel from "@/assets/provider-icons/logo-bigmodel.svg";
import cerebras from "@/assets/provider-icons/model-provider-cerebras.png";
import commandCode from "@/assets/provider-icons/model-provider-command-code.ico";
import deepseek from "@/assets/provider-icons/model-provider-deepseek.png";
import fireworks from "@/assets/provider-icons/model-provider-fireworks.svg";
import gemini from "@/assets/provider-icons/model-provider-gemini.png";
import githubCopilot from "@/assets/provider-icons/model-provider-github-copilot.ico";
import gpustack from "@/assets/provider-icons/model-provider-gpustack.png";
import groq from "@/assets/provider-icons/model-provider-groq.svg";
import hinoki from "@/assets/provider-icons/model-provider-hinoki.ico";
import huaweicloud from "@/assets/provider-icons/model-provider-huaweicloud.svg";
import iflytek from "@/assets/provider-icons/model-provider-iflytek.ico";
import litellm from "@/assets/provider-icons/model-provider-litellm.png";
import llamacpp from "@/assets/provider-icons/model-provider-llamacpp.png";
import lmstudio from "@/assets/provider-icons/model-provider-lmstudio.ico";
import longcat from "@/assets/provider-icons/model-provider-longcat.svg";
import magnitude from "@/assets/provider-icons/model-provider-magnitude.svg";
import magpie from "@/assets/provider-icons/model-provider-magpie.png";
import meta from "@/assets/provider-icons/model-provider-meta.svg";
import minimax from "@/assets/provider-icons/model-provider-minimax.png";
import mistral from "@/assets/provider-icons/model-provider-mistral.ico";
import mlxServe from "@/assets/provider-icons/model-provider-mlx-serve.png";
import moonshotKimi from "@/assets/provider-icons/model-provider-moonshot-kimi.png";
import nous from "@/assets/provider-icons/model-provider-nous.png";
import ollama from "@/assets/provider-icons/model-provider-ollama.png";
import omlx from "@/assets/provider-icons/model-provider-omlx.svg";
import openDesign from "@/assets/provider-icons/model-provider-open-design.png";
import openai from "@/assets/provider-icons/model-provider-openai.png";
import opencodeDark from "@/assets/provider-icons/model-provider-opencode-dark.svg";
import opencodeLight from "@/assets/provider-icons/model-provider-opencode-light.svg";
import openhubs from "@/assets/provider-icons/model-provider-openhubs.ico";
import openrouterDark from "@/assets/provider-icons/model-provider-openrouter-dark.svg";
import openrouterLight from "@/assets/provider-icons/model-provider-openrouter-light.svg";
import perplexity from "@/assets/provider-icons/model-provider-perplexity.ico";
import qwen from "@/assets/provider-icons/model-provider-qwen.svg";
import siliconflow from "@/assets/provider-icons/model-provider-siliconflow.png";
import stepfun from "@/assets/provider-icons/model-provider-stepfun.png";
import strata from "@/assets/provider-icons/model-provider-strata.svg";
import teleai from "@/assets/provider-icons/model-provider-teleai.png";
import tencentCloud from "@/assets/provider-icons/model-provider-tencent-cloud.png";
import together from "@/assets/provider-icons/model-provider-together.png";
import tokenrhythm from "@/assets/provider-icons/model-provider-tokenrhythm.png";
import vercel from "@/assets/provider-icons/model-provider-vercel.ico";
import vllm from "@/assets/provider-icons/model-provider-vllm.ico";
import volcengine from "@/assets/provider-icons/model-provider-volcengine.png";
import xai from "@/assets/provider-icons/model-provider-xai.png";
import xiaomiMimo from "@/assets/provider-icons/model-provider-xiaomi-mimo.png";
import zai from "@/assets/provider-icons/model-provider-zai-app.png";
import { cn } from "@/lib/utils";

interface ProviderLogoAsset {
  light: string;
  /** Shown instead of `light` in the dark theme. */
  dark?: string;
  /** Invert a dark monochrome mark in dark theme so it stays legible on dark surfaces. */
  invertDark?: boolean;
}

const ASSETS: Record<string, ProviderLogoAsset> = {
  agnes: { light: agnes },
  "alibaba-model-studio": { light: alibabaModelStudio },
  anthropic: { light: anthropic },
  baidu: { light: baidu },
  bedrock: { light: bedrock },
  bigmodel: { light: bigmodel },
  cerebras: { light: cerebras },
  "command-code": { light: commandCode },
  deepseek: { light: deepseek },
  fireworks: { light: fireworks },
  gemini: { light: gemini },
  "github-copilot": { light: githubCopilot, invertDark: true },
  gpustack: { light: gpustack },
  groq: { light: groq },
  hinoki: { light: hinoki, invertDark: true },
  huaweicloud: { light: huaweicloud },
  iflytek: { light: iflytek },
  litellm: { light: litellm },
  llamacpp: { light: llamacpp },
  lmstudio: { light: lmstudio },
  longcat: { light: longcat },
  magnitude: { light: magnitude, invertDark: true },
  magpie: { light: magpie },
  meta: { light: meta },
  minimax: { light: minimax },
  mistral: { light: mistral },
  "mlx-serve": { light: mlxServe },
  "moonshot-kimi": { light: moonshotKimi },
  nous: { light: nous },
  ollama: { light: ollama },
  omlx: { light: omlx, invertDark: true },
  "open-design": { light: openDesign, invertDark: true },
  openai: { light: openai },
  opencode: { light: opencodeLight, dark: opencodeDark },
  openhubs: { light: openhubs },
  openrouter: { light: openrouterLight, dark: openrouterDark },
  perplexity: { light: perplexity },
  qwen: { light: qwen },
  siliconflow: { light: siliconflow },
  stepfun: { light: stepfun },
  strata: { light: strata, invertDark: true },
  teleai: { light: teleai },
  "tencent-cloud": { light: tencentCloud },
  together: { light: together },
  tokenrhythm: { light: tokenrhythm, invertDark: true },
  vercel: { light: vercel },
  vllm: { light: vllm },
  volcengine: { light: volcengine },
  xai: { light: xai },
  "xiaomi-mimo": { light: xiaomiMimo },
  zai: { light: zai },
};

export function ProviderLogo({
  logoKey,
  name,
  providerId,
  apiBase,
  className,
}: {
  logoKey?: string;
  name?: string;
  /** A stored profile's id: the service looks up its own endpoint for the favicon. */
  providerId?: string;
  /** Preset endpoint, used only when no stored profile id is given. */
  apiBase?: string;
  className?: string;
}) {
  const asset = logoKey ? ASSETS[logoKey] : undefined;
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [providerId, apiBase]);

  if (!asset) {
    // A provider the catalogue does not carry: its favicon when the service can fetch one, else
    // its first letter, in the same box as the marks, so a row of providers reads as one list.
    // `Array.from` keeps a name that starts with an emoji whole instead of half a surrogate pair.
    const letter = (Array.from((name ?? "").trim())[0] ?? "").toUpperCase();
    const fallback = (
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
    if ((!providerId && !apiBase) || failed) return fallback;
    return (
      <span
        aria-hidden="true"
        className={cn(
          "relative grid size-6 shrink-0 place-items-center overflow-hidden rounded-md bg-muted text-caption font-medium uppercase text-muted-foreground",
          className,
        )}
      >
        {letter || <Package className="size-icon-xs" />}
        <img
          src={providerId
            ? `/api/providers/favicon?id=${encodeURIComponent(providerId)}`
            : `/api/providers/favicon?url=${encodeURIComponent(apiBase ?? "")}`}
          alt=""
          aria-hidden="true"
          className="absolute inset-0 size-full rounded-md object-contain"
          onError={() => setFailed(true)}
        />
      </span>
    );
  }
  const box = cn("size-6 shrink-0 rounded-md object-contain", className);
  return (
    <>
      <img
        src={asset.light}
        alt=""
        aria-hidden="true"
        className={cn(box, asset.dark && "dark:hidden", asset.invertDark && "dark:invert")}
      />
      {asset.dark ? <img src={asset.dark} alt="" aria-hidden="true" className={cn(box, "hidden dark:block")} /> : null}
    </>
  );
}
