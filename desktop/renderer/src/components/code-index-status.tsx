"use client";

/**
 * The status-line chip for the project's code index: its state while it builds (a percentage),
 * when ready (file count), or when it failed. Hidden whenever there is nothing to say — the code
 * index is off, the folder is not indexed, or it has no status yet. Pressing it opens the code
 * index settings page.
 */

import { useEffect, useState } from "react";
import { ChevronRight, Database, LoaderCircle } from "lucide-react";
import { api, type CodeIndexPayload } from "../api";
import { useI18n } from "../i18n";
import { Button } from "@/components/motion/button";

export function CodeIndexStatusChip({ cwd, enabled, onOpen }: { cwd: string | null; enabled: boolean; onOpen: () => void }) {
  const { t } = useI18n();
  const [data, setData] = useState<Pick<CodeIndexPayload, "enabled" | "capability" | "view"> | null>(null);

  useEffect(() => {
    if (!enabled || !cwd) { setData(null); return; }
    let alive = true;
    const poll = () => {
      if (document.hidden) return;
      api.codeIndexLite(cwd)
        .then((next) => { if (alive) setData(next); })
        .catch(() => {});
    };
    poll();
    const onVisible = () => { if (!document.hidden) poll(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [cwd, enabled]);

  // While building, poll quickly so the percentage moves; otherwise slowly.
  const building = data?.view?.status?.state === "building";
  useEffect(() => {
    if (!enabled || !cwd) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      api.codeIndexLite(cwd).then((next) => setData(next)).catch(() => {});
    }, building ? 1500 : 45000);
    return () => window.clearInterval(timer);
  }, [cwd, enabled, building]);

  const status = data?.view?.status;
  if (!enabled || !data?.capability.ok || !data.view?.indexed || !status) return null;
  if (status.state !== "building" && status.state !== "ready" && status.state !== "error") return null;
  const percent = status.filesTotal > 0 ? Math.min(100, Math.round((status.filesDone / status.filesTotal) * 100)) : 0;
  const label = status.state === "building"
    ? t("codeIndexChipBuilding", { percent })
    : status.state === "error"
      ? t("codeIndexChipError")
      : t("codeIndexChipReady", { count: status.filesTotal });
  return (
    <li>
      <Button
        size="sm"
        variant="ghost"
        data-testid="code-index-chip"
        data-state={status.state}
        onClick={onOpen}
        className="h-6 gap-1.5 rounded-full bg-muted pl-1.5 pr-2 text-caption text-foreground hover:bg-hover"
      >
        {status.state === "building" ? (
          <LoaderCircle className="size-3.5 animate-spin text-tertiary motion-reduce:animate-none" aria-hidden="true" />
        ) : (
          <Database className="size-3.5 text-tertiary" aria-hidden="true" />
        )}
        <span>{label}</span>
        <ChevronRight className="size-3 text-tertiary" aria-hidden="true" />
      </Button>
    </li>
  );
}
