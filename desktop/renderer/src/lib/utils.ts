import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

// Register custom `@theme inline` tokens so `text-caption` / `text-thread-process` never strip color utilities.
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["caption", "body", "subtitle", "title", "display"] }],
      "text-color": [{ text: ["thread-process", "thread-meta"] }],
      shadow: [{ shadow: ["elevation-low", "elevation-high"] }],
    },
  },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

const ANSI_ESCAPE = new RegExp(
  "\\u001b(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)|[@-Z\\\\-_])|\\u001b",
  "g",
);

/** Remove terminal ANSI escape codes so command outputs render cleanly as plain text. */
export function stripAnsi(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(ANSI_ESCAPE, "");
}

/** Normalize provider API base URLs so matching and deduping treat trailing slashes and casing uniformly. */
export function normalizeBase(value: string): string {
  return value.trim().replace(/\/+$/, "").toLowerCase();
}
