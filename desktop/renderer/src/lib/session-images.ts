/**
 * Every picture the open conversation has shown: the files the person attached, the screenshots
 * and images a tool returned, and the pictures in a reply's Markdown. Kept apart from the page so
 * a plain Node test can check it.
 */

export type SessionImageSource = "user" | "tool" | "assistant";

export interface SessionImage {
  id: string;
  src?: string;
  path?: string;
  name?: string;
  alt: string;
  source: SessionImageSource;
  /** Size in bytes when known: attachments carry it and a data URL is measured from its payload. */
  bytes?: number;
}

interface AttachmentLike {
  id: string;
  name: string;
  kind: string;
  bytes?: number;
  degraded_reason?: string;
}

interface ItemLike {
  id?: string;
  kind?: string;
  text?: string;
  command?: string;
  description?: string;
  target?: string;
  image?: string;
  images?: unknown[];
  attachments?: unknown[];
}

const MARKDOWN_IMAGE = /!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
const ITEM_IMAGES_CACHE = new WeakMap<object, SessionImage[]>();

function usableImageSrc(src: string): boolean {
  return src.startsWith("data:image/")
    || src.startsWith("blob:")
    || src.startsWith("/api/")
    || src.startsWith("http://")
    || src.startsWith("https://");
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function dataUrlBytes(src: string): number | undefined {
  const match = /^data:image\/[^;]+;base64,([\s\S]*)$/i.exec(src);
  if (!match) return undefined;
  const payload = match[1].replace(/\s+/g, "");
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  const bytes = Math.floor((payload.length * 3) / 4) - padding;
  return bytes > 0 ? bytes : undefined;
}

export function collectSessionImages(
  items: readonly unknown[],
  attachments: readonly AttachmentLike[],
  sessionId: string | null,
): SessionImage[] {
  const result: SessionImage[] = [];
  const seen = new Set<string>();
  const add = (image: SessionImage) => {
    const key = image.src ? `src:${image.src}` : image.path ? `path:${image.path}` : "";
    if (!key || seen.has(key)) return;
    seen.add(key);
    result.push(image);
  };

  const byName = new Map<string, AttachmentLike>();
  if (sessionId) {
    for (const row of attachments) {
      if (row.kind === "image" && !row.degraded_reason) byName.set(row.name, row);
    }
  }

  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as ItemLike;
    if (item.kind === "user") {
      if (!sessionId || !Array.isArray(item.attachments)) continue;
      for (const name of item.attachments) {
        if (typeof name !== "string") continue;
        const row = byName.get(name);
        if (!row) continue;
        add({
          id: `user:${row.id}`,
          src: `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(row.id)}`,
          name: row.name,
          alt: row.name,
          source: "user",
          ...(typeof row.bytes === "number" && row.bytes > 0 ? { bytes: row.bytes } : {}),
        });
      }
      continue;
    }
    if (item.kind === "tool") {
      let cached = ITEM_IMAGES_CACHE.get(raw);
      if (!cached) {
        cached = [];
        const sources: string[] = [];
        if (Array.isArray(item.images)) {
          for (const row of item.images) {
            if (typeof row === "string" && row && !sources.includes(row)) sources.push(row);
          }
        }
        if (typeof item.image === "string" && item.image && !sources.includes(item.image)) sources.push(item.image);
        const alt = item.description || item.command || basename(item.target ?? "") || "image";
        sources.forEach((src, index) => {
          if (!usableImageSrc(src)) return;
          const path = index === 0 && item.target ? item.target : undefined;
          const bytes = dataUrlBytes(src);
          cached!.push({
            id: item.id ? `tool:${item.id}:${index}` : "",
            src,
            ...(path ? { path } : {}),
            ...(item.target ? { name: basename(item.target) } : {}),
            alt,
            source: "tool",
            ...(bytes ? { bytes } : {}),
          });
        });
        ITEM_IMAGES_CACHE.set(raw, cached);
      }
      cached.forEach((entry, index) => {
        add(entry.id ? { ...entry } : { ...entry, id: `tool:${result.length}:${index}` });
      });
      continue;
    }
    if (item.kind === "assistant" && typeof item.text === "string" && item.text.includes("![")) {
      let cached = ITEM_IMAGES_CACHE.get(raw);
      if (!cached) {
        cached = [];
        MARKDOWN_IMAGE.lastIndex = 0;
        let match: RegExpExecArray | null;
        let index = 0;
        while ((match = MARKDOWN_IMAGE.exec(item.text)) !== null) {
          const src = match[2];
          if (!usableImageSrc(src)) continue;
          const alt = match[1] || "image";
          const bytes = dataUrlBytes(src);
          cached.push({
            id: item.id ? `assistant:${item.id}:${index++}` : "",
            src,
            alt,
            source: "assistant",
            ...(bytes ? { bytes } : {}),
          });
        }
        ITEM_IMAGES_CACHE.set(raw, cached);
      }
      cached.forEach((entry, index) => {
        add(entry.id ? { ...entry } : { ...entry, id: `assistant:${result.length}:${index}` });
      });
    }
  }
  return result;
}

/** Whether two pictures name the same source, so the panel can mark the one it was opened with. */
export function sameSessionImage(a: { src?: string; path?: string }, b: { src?: string; path?: string }): boolean {
  if (a.src && b.src && a.src === b.src) return true;
  if (a.path && b.path && a.path === b.path) return true;
  return false;
}
