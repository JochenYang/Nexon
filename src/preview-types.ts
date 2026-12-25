/**
 * The single description of what a file preview may show and how its frame is allowed to act.
 * The service uses this list for the resource allowlist, the HTML document CSP and the
 * `preview` descriptor it sends to the page; the page draws its renderer and header actions
 * from that descriptor instead of keeping a second list of extensions.
 */

export type PreviewRenderer =
  | "none"
  | "text"
  | "markdown"
  | "json"
  | "table"
  | "image"
  | "svg"
  | "html"
  | "pdf"
  | "audio"
  | "video"
  | "binary";

export type PreviewAction =
  | "code"
  | "preview"
  | "refresh"
  | "open-browser"
  | "copy-path"
  | "download"
  | "fullscreen"
  | "ask";

export interface PreviewDescriptor {
  renderer: PreviewRenderer;
  actions: PreviewAction[];
  /** The `sandbox` attribute an embedded frame needs, when this renderer uses one. */
  sandbox?: string;
  /** The `allow` attribute for an embedded frame; empty means no feature is delegated. */
  allow?: string;
  /** The `referrerpolicy` an embedded frame uses. */
  referrerPolicy?: string;
}

/** Static files a previewed page may pull: the types a browser needs to draw or decode them. */
export const PREVIEW_ASSET: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".m4v": "video/mp4",
};
/** Fonts run large; the cap keeps a preview page from pulling an arbitrarily large file into memory. */
export const PREVIEW_ASSET_LIMIT = 64 * 1024 * 1024;

export const PREVIEW_TEXT = new Set([
  ".txt", ".md", ".markdown", ".json", ".jsonl", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".css",
  ".html", ".htm", ".yml", ".yaml", ".toml", ".ini", ".cfg", ".csv", ".tsv", ".log", ".sh", ".bash",
  ".py", ".rb", ".rs", ".go", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".php", ".sql", ".xml", ".svg",
]);
/** A file's first page: text to read, an image to show, or a note that it is neither. */
export const PREVIEW_IMAGE: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp", ".ico": "image/x-icon",
};
export const PREVIEW_AUDIO: Record<string, string> = {
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".ogg": "audio/ogg",
  ".opus": "audio/opus", ".flac": "audio/flac",
};
export const PREVIEW_VIDEO: Record<string, string> = {
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".m4v": "video/mp4",
};

/** A preview frame gets no camera, microphone, location or payment capability. */
export const PREVIEW_PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()";
/** A preview frame and its assets are readable by this page's own origin only. */
export const PREVIEW_CROSS_ORIGIN_RESOURCE_POLICY = "same-origin";
/**
 * Assets are fetched by a sandboxed frame whose origin is opaque, which CORP `same-origin`
 * would refuse; the capability in the URL already limits who can load them.
 */
export const PREVIEW_ASSET_CROSS_ORIGIN_RESOURCE_POLICY = "cross-origin";

const FULL_ACTIONS: PreviewAction[] = ["refresh", "open-browser", "copy-path", "download", "fullscreen", "ask"];
const CODE_PREVIEW: PreviewAction[] = ["code", "preview"];

/**
 * What the page draws for a file and which header actions it offers. `kind` and `media` come
 * from the service's read of the file; the extension only picks a renderer inside that kind.
 */
export function previewDescriptor(nameOrPath: string, kind: string, media?: "audio" | "video"): PreviewDescriptor {
  const extension = nameOrPath.includes(".") ? nameOrPath.slice(nameOrPath.lastIndexOf(".")).toLowerCase() : "";
  if (kind === "missing" || kind === "directory") return { renderer: "none", actions: [] };
  if (kind === "image") {
    return { renderer: "image", actions: [...FULL_ACTIONS] };
  }
  if (kind === "pdf") {
    return {
      renderer: "pdf",
      actions: [...FULL_ACTIONS],
      allow: "",
      referrerPolicy: "no-referrer",
    };
  }
  if (kind === "media") {
    if (media === "audio") return { renderer: "audio", actions: [...FULL_ACTIONS] };
    return { renderer: "video", actions: [...FULL_ACTIONS] };
  }
  if (kind === "large" || kind === "binary") {
    return { renderer: "binary", actions: ["refresh", "open-browser", "copy-path", "download", "ask"] };
  }
  if (kind === "text") {
    if (extension === ".html" || extension === ".htm") {
      return {
        renderer: "html",
        actions: [...CODE_PREVIEW, ...FULL_ACTIONS],
        sandbox: "allow-scripts",
        allow: "",
        referrerPolicy: "no-referrer",
      };
    }
    if (extension === ".svg") {
      return {
        renderer: "svg",
        actions: [...CODE_PREVIEW, ...FULL_ACTIONS],
        sandbox: "",
        allow: "",
        referrerPolicy: "no-referrer",
      };
    }
    if (extension === ".md" || extension === ".markdown") {
      return { renderer: "markdown", actions: [...CODE_PREVIEW, ...FULL_ACTIONS] };
    }
    if (extension === ".json") {
      return { renderer: "json", actions: [...CODE_PREVIEW, ...FULL_ACTIONS] };
    }
    if (extension === ".csv" || extension === ".tsv") {
      return { renderer: "table", actions: [...FULL_ACTIONS] };
    }
    return { renderer: "text", actions: [...FULL_ACTIONS] };
  }
  return { renderer: "binary", actions: ["refresh", "open-browser", "copy-path", "download", "ask"] };
}

/** The CSP of an HTML preview document: only this folder's capability route and inline code. */
export function previewDocumentCsp(source: string): string {
  return [
    "default-src 'none'",
    "sandbox allow-scripts",
    `base-uri ${source}`,
    `style-src ${source} 'unsafe-inline'`,
    `script-src ${source} 'unsafe-inline'`,
    `img-src ${source} data: blob:`,
    `font-src ${source} data:`,
    `media-src ${source} data:`,
    "connect-src 'none'", "frame-src 'none'", "object-src 'none'", "form-action 'none'",
  ].join("; ");
}

/** Puts the folder URL into an HTML page as its base, after an existing head or a new one. */
export function injectPreviewBase(html: string, base: string): string {
  const tag = `<base href="${base.replace(/"/g, "&quot;")}">`;
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, (match) => `${match}${tag}`);
  if (/<html\b[^>]*>/i.test(html)) return html.replace(/<html\b[^>]*>/i, (match) => `${match}<head>${tag}</head>`);
  if (/<!doctype\b[^>]*>/i.test(html)) return html.replace(/<!doctype\b[^>]*>/i, (match) => `${match}<head>${tag}</head>`);
  return `<head>${tag}</head>${html}`;
}

/**
 * Stops a previewed page from navigating itself through links or forms. The frame sandbox keeps
 * top navigation and popups closed already; this keeps the frame's own document in place too, so
 * clicking an anchor does not replace the preview with an error page or an external site.
 */
export const PREVIEW_NAVIGATION_GUARD = `<script>(function(){function block(e){var t=e.target;if(t&&t.closest&&(t.closest("a[href]")||t.closest("form")))e.preventDefault();}document.addEventListener("click",block,true);document.addEventListener("submit",function(e){e.preventDefault();},true);})();</script>`;

/** Inserts the navigation guard at the end of the preview document's head. */
export function injectPreviewGuard(html: string, guard: string = PREVIEW_NAVIGATION_GUARD): string {
  if (/<\/head\s*>/i.test(html)) return html.replace(/<\/head\s*>/i, (match) => `${guard}${match}`);
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, (match) => `${match}${guard}`);
  if (/<html\b[^>]*>/i.test(html)) return html.replace(/<html\b[^>]*>/i, (match) => `${match}<head>${guard}</head>`);
  return `${guard}${html}`;
}
