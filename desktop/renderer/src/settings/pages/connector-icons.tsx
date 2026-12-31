"use client";

/**
 * Local brand marks for the connector catalog. Each mark is an inline SVG on its own tinted tile
 * (no remote images, no icon font), so the connectors page works offline and in every theme.
 */

import type { ReactNode } from "react";

interface Mark {
  tile: string;
  art: ReactNode;
}

const MARKS: Record<string, Mark> = {
  feishu: {
    tile: "bg-[#e8f5ff]",
    art: (
      <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
        <path d="M5 6c7 1 13 4 17 10-4 6-10 9-17 10l6-10z" fill="#3370ff" />
        <path d="M11 16l11-4-5 8z" fill="#8ec5ff" />
      </svg>
    ),
  },
  notion: {
    tile: "border border-border bg-card",
    art: (
      <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
        <rect x="5" y="5" width="22" height="22" rx="4" fill="#23262d" />
        <path d="M11 10h9.5a3 3 0 0 1 0 6H11zm0 5h10.5a3 3 0 0 1 0 6H11z" fill="#fff" />
      </svg>
    ),
  },
  linear: {
    tile: "bg-[#f0effb]",
    art: (
      <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
        <path d="M7 23a12 12 0 0 1 18-15z" fill="#5e6ad2" />
        <path d="M5 17a13 13 0 0 1 18 8l-3 3A16 16 0 0 0 5 20z" fill="#8a92ea" />
      </svg>
    ),
  },
  "tencent-docs": {
    tile: "bg-[#2f6bff]",
    art: (
      <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true">
        <path d="M8 9h16v4H18v14h-4V13H8z" fill="#fff" />
      </svg>
    ),
  },
  "qq-mail": {
    tile: "bg-[#e9f4ff]",
    art: (
      <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
        <rect x="4" y="7" width="24" height="18" rx="4" fill="#1f8efb" />
        <path d="M5 9l11 8 11-8" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
      </svg>
    ),
  },
  foxmail: {
    tile: "bg-[#e6f7f6]",
    art: (
      <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
        <rect x="4" y="7" width="24" height="18" rx="4" fill="#0aa89e" />
        <path d="M5 9l11 8 11-8" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
      </svg>
    ),
  },
  "mail-163": {
    tile: "bg-[#fdeeea]",
    art: (
      <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
        <rect x="4" y="7" width="24" height="18" rx="4" fill="#e2573a" />
        <path d="M5 9l11 8 11-8" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
      </svg>
    ),
  },
};

/** One connector's mark; unknown ids fall back to a neutral tile with the first letter. */
export function ConnectorIcon({ id, label }: { id: string; label: string }) {
  const mark = MARKS[id];
  return (
    <span
      className={`flex size-[42px] shrink-0 items-center justify-center rounded-[10px] ${mark?.tile ?? "bg-secondary"}`}
      aria-hidden="true"
    >
      {mark?.art ?? <span className="text-[15px] font-semibold text-muted-foreground">{label.slice(0, 1)}</span>}
    </span>
  );
}
