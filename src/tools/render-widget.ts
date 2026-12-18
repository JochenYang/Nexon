/** Interactive sandboxed inline HTML widget tool (`render_widget`). */

export interface RenderWidgetPayload {
  title: string;
  html: string;
  height?: number;
}

export interface RenderWidgetOutcome {
  ok: boolean;
  text: string;
  widget?: RenderWidgetPayload;
}

export const MAX_WIDGET_HTML_BYTES = 120 * 1024;
export const MIN_WIDGET_HEIGHT = 120;
export const MAX_WIDGET_HEIGHT = 560;

export const RENDER_WIDGET_TOOL = {
  type: "function",
  function: {
    name: "render_widget",
    description:
      "Render a self-contained interactive HTML/CSS/SVG/JS widget inline inside a sandboxed card in the conversation thread. Use this for interactive explainers, architecture or flow diagrams, calculators, live UI prototypes, or visual comparisons whenever rich UI helps more than static markdown. Do not reference external CDN scripts/stylesheets (they are blocked offline by sandbox CSP). Nexon's theme CSS variables (--background, --card, --border, --foreground, --muted-foreground, --primary, --primary-foreground, --accent, --success, --warning, --destructive, font family, dark/light sync) are injected automatically, plus optional window.nexonWidget?.send(text) to send a choice back to the chat.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short descriptive title shown above the widget card (1-120 chars)." },
        html: {
          type: "string",
          description: "Self-contained HTML fragment or document with inline <style>/<script>/<svg>; max 120 KB.",
        },
        height: {
          type: "integer",
          description: `Optional initial height in pixels (clamped ${MIN_WIDGET_HEIGHT}-${MAX_WIDGET_HEIGHT}; auto-resizes cleanly).`,
        },
      },
      required: ["title", "html"],
      additionalProperties: false,
    },
  },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Validate raw `render_widget` arguments and produce the inline widget outcome. */
export function runRenderWidget(
  args: unknown,
  opts: { enabled?: boolean } = {},
): RenderWidgetOutcome {
  if (opts.enabled === false) {
    return {
      ok: false,
      text: "[render_widget] interactive widgets are unavailable in this session; reply with concise text or markdown instead.",
    };
  }
  if (!isRecord(args)) {
    return { ok: false, text: "[render_widget] arguments must be an object with title and html." };
  }
  const title = typeof args.title === "string" ? args.title.trim() : "";
  if (!title || title.length > 120) {
    return { ok: false, text: "[render_widget] title must be a non-empty string up to 120 characters." };
  }
  const html = typeof args.html === "string" ? args.html.trim() : "";
  if (!html) {
    return { ok: false, text: "[render_widget] html must be a non-empty string." };
  }
  if (Buffer.byteLength(html, "utf8") > MAX_WIDGET_HTML_BYTES) {
    return {
      ok: false,
      text: `[render_widget] html exceeds the ${MAX_WIDGET_HTML_BYTES} byte limit; keep the widget compact and self-contained.`,
    };
  }
  const rawHeight = args.height;
  const height = typeof rawHeight === "number" && Number.isFinite(rawHeight)
    ? Math.min(MAX_WIDGET_HEIGHT, Math.max(MIN_WIDGET_HEIGHT, Math.round(rawHeight)))
    : undefined;
  return {
    ok: true,
    text: `[render_widget] rendered interactive widget "${title}" inline in the conversation thread. Do not repeat its HTML source in your reply.`,
    widget: {
      title,
      html,
      ...(height !== undefined ? { height } : {}),
    },
  };
}
