import { RotateCcw, Sparkles } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@/components/motion/button";
import { Tooltip } from "@/components/motion/tooltip";
import {
  buildWidgetSrcDoc,
  MAX_WIDGET_FRAME_HEIGHT,
  MIN_WIDGET_FRAME_HEIGHT,
} from "@/lib/widget-doc";

export { buildWidgetSrcDoc };

export interface WidgetFrameLabels {
  interactiveBadge: string;
  reset: string;
}

export interface WidgetFrameProps {
  title: string;
  html: string;
  height?: number;
  onSendPrompt?: (text: string) => void;
  labels: WidgetFrameLabels;
}

const THEME_VAR_NAMES = [
  "--background",
  "--card",
  "--card-foreground",
  "--foreground",
  "--muted",
  "--muted-foreground",
  "--border",
  "--border-strong",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--success",
  "--warning",
  "--radius",
] as const;

function readDocumentThemeVars(): { dark: boolean; vars: Record<string, string> } {
  if (typeof document === "undefined") {
    return {
      dark: false,
      vars: {
        "--background": "#f5f2e8",
        "--card": "#faf8f2",
        "--card-foreground": "#23262d",
        "--foreground": "#23262d",
        "--muted": "#ede8d9",
        "--muted-foreground": "#5c606a",
        "--border": "#ddd7c6",
        "--border-strong": "rgba(35,38,45,0.16)",
        "--primary": "#23262d",
        "--primary-foreground": "#f5f2e8",
        "--secondary": "#ede8d9",
        "--secondary-foreground": "#23262d",
        "--accent": "#f3e37c",
        "--accent-foreground": "#23262d",
        "--destructive": "#b3261e",
        "--success": "#0b8f47",
        "--warning": "#d4560a",
        "--radius": "10px",
      },
    };
  }
  const root = document.documentElement;
  const dark = root.classList.contains("dark");
  const computed = getComputedStyle(root);
  const vars: Record<string, string> = {};
  for (const name of THEME_VAR_NAMES) {
    const val = computed.getPropertyValue(name).trim();
    if (val) vars[name] = val;
  }
  return { dark, vars };
}

/**
 * Sandboxed interactive HTML widget card rendered inline inside the thread.
 * Never sets `allow-same-origin`, isolating scripts cleanly from host DOM and credentials.
 */
export function WidgetFrame({
  title,
  html,
  height,
  onSendPrompt,
  labels,
}: WidgetFrameProps) {
  const channel = useId();
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [resetCount, setResetCount] = useState(0);
  const [frameHeight, setFrameHeight] = useState<number>(() => {
    if (typeof height === "number" && Number.isFinite(height)) {
      return Math.min(MAX_WIDGET_FRAME_HEIGHT, Math.max(MIN_WIDGET_FRAME_HEIGHT, Math.round(height)));
    }
    return 240;
  });

  // Initial theme snapshot stays constant per mount/reset; live theme toggles sync via postMessage.
  const srcDoc = useMemo(() => {
    const initial = readDocumentThemeVars();
    return buildWidgetSrcDoc(html, channel, initial.vars, initial.dark);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, channel, resetCount]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const data = event.data as { type?: unknown; channel?: unknown; height?: unknown; text?: unknown } | null;
      if (!data || data.channel !== channel) return;
      if (data.type === "nexon-widget-height" && typeof data.height === "number" && Number.isFinite(data.height)) {
        const clamped = Math.min(MAX_WIDGET_FRAME_HEIGHT, Math.max(MIN_WIDGET_FRAME_HEIGHT, Math.ceil(data.height)));
        setFrameHeight(clamped);
      } else if (data.type === "nexon-widget-send" && typeof data.text === "string" && data.text.trim()) {
        onSendPrompt?.(data.text.trim().slice(0, 4000));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [channel, onSendPrompt]);

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const syncTheme = () => {
      const target = frameRef.current?.contentWindow;
      if (!target) return;
      const current = readDocumentThemeVars();
      target.postMessage({ type: "nexon-widget-theme", dark: current.dark, vars: current.vars }, "*");
    };
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  return (
    <div
      data-testid="widget-frame-card"
      className="w-full overflow-hidden rounded-2xl border border-border/60 bg-background"
    >
      <div className="flex h-9 items-center justify-between gap-2 border-b border-border/70 bg-muted/35 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles className="size-3.5 shrink-0 text-tertiary" aria-hidden="true" />
          <span className="truncate text-caption font-medium text-foreground">{title}</span>
          <span className="shrink-0 rounded-full border border-border/70 bg-background/70 px-1.5 py-0.5 text-[11px] leading-none text-tertiary">
            {labels.interactiveBadge}
          </span>
        </div>
        <Tooltip content={labels.reset} side="top">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={labels.reset}
            data-testid="widget-frame-reset"
            className="size-6 rounded-md text-tertiary hover:text-foreground"
            onClick={() => setResetCount((c) => c + 1)}
          >
            <RotateCcw className="size-3" aria-hidden="true" />
          </Button>
        </Tooltip>
      </div>
      <iframe
        key={resetCount}
        ref={frameRef}
        title={title}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        style={{ height: `${frameHeight}px` }}
        className="block w-full border-0 bg-transparent transition-[height] duration-150 ease-out"
      />
    </div>
  );
}
