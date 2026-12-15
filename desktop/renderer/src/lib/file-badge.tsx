import { FileCode2, Image as ImageIcon } from "lucide-react";
import { cn } from "@/lib/utils";

const IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

const FILE_BADGE_MAP: Record<string, { label: string; tone: string }> = {
  ts: { label: "TS", tone: "text-sky-600 dark:text-sky-400" },
  mts: { label: "TS", tone: "text-sky-600 dark:text-sky-400" },
  cts: { label: "TS", tone: "text-sky-600 dark:text-sky-400" },
  js: { label: "JS", tone: "text-amber-600 dark:text-amber-400" },
  mjs: { label: "JS", tone: "text-amber-600 dark:text-amber-400" },
  cjs: { label: "JS", tone: "text-amber-600 dark:text-amber-400" },
  json: { label: "{}", tone: "font-mono text-amber-600 dark:text-amber-400" },
  css: { label: "#", tone: "text-indigo-600 dark:text-indigo-400" },
  scss: { label: "#", tone: "text-indigo-600 dark:text-indigo-400" },
  html: { label: "<>", tone: "font-mono text-orange-600 dark:text-orange-400" },
  md: { label: "MD", tone: "text-muted-foreground" },
  mdx: { label: "MD", tone: "text-muted-foreground" },
  py: { label: "PY", tone: "text-sky-600 dark:text-sky-400" },
  rs: { label: "RS", tone: "text-orange-600 dark:text-orange-400" },
  go: { label: "GO", tone: "text-cyan-600 dark:text-cyan-400" },
  sh: { label: ">_", tone: "font-mono text-emerald-600 dark:text-emerald-400" },
  ps1: { label: ">_", tone: "font-mono text-sky-600 dark:text-sky-400" },
};

export function isImageFilePath(filePath: string): boolean {
  return IMAGE_FILE_RE.test(filePath);
}

export function splitFilePath(filePath: string): { name: string; dir: string; ext: string } {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  const name = parts.pop() || filePath;
  const dir = parts.join("/");
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  return { name, dir, ext };
}

export function FileTypeIcon({ path, ext, isImage }: { path?: string; ext?: string; isImage?: boolean }) {
  const resolvedExt = ext ?? (path ? splitFilePath(path).ext : "");
  const image = isImage ?? (path ? isImageFilePath(path) : false);
  if (image) {
    return (
      <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">
        <ImageIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
      </span>
    );
  }
  if (resolvedExt === "tsx" || resolvedExt === "jsx") {
    return (
      <span className="grid size-4 shrink-0 place-items-center text-sky-500" aria-hidden="true">
        <svg viewBox="0 0 24 24" className="size-3.5 fill-none stroke-current" strokeWidth="1.8">
          <circle cx="12" cy="12" r="2.1" className="fill-current stroke-none" />
          <ellipse cx="12" cy="12" rx="10" ry="4.2" />
          <ellipse cx="12" cy="12" rx="10" ry="4.2" transform="rotate(60 12 12)" />
          <ellipse cx="12" cy="12" rx="10" ry="4.2" transform="rotate(120 12 12)" />
        </svg>
      </span>
    );
  }
  const badge = FILE_BADGE_MAP[resolvedExt];
  if (badge) {
    return (
      <span
        className={cn("grid size-4 shrink-0 place-items-center select-none text-[10px] font-bold leading-none tracking-tight", badge.tone)}
        aria-hidden="true"
      >
        {badge.label}
      </span>
    );
  }
  return (
    <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">
      <FileCode2 className="size-3.5 text-muted-foreground" />
    </span>
  );
}
