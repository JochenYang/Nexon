"use client";

/**
 * The approval question in a window of its own, for a request that arrives while the person is
 * somewhere else. It draws the same card the conversation draws, and holds the answer back until
 * the explanation has been opened: a window that appears over another application is the easiest
 * place to press Allow without having read what the command does.
 *
 * Closing the window answers nothing. The request stays pending and the conversation's own card
 * still has it, so nothing is allowed by walking away from the question.
 */

import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { ToolApproval, ToolApprovalCode } from "@/components/agents/tool-approval";
import { Button } from "@/components/motion/button";
import { api } from "@/api";
import { useI18n } from "@/i18n";
import { bridge, type ApprovalWindowPayload } from "@/TitleBar";
import { cn } from "@/lib/utils";

export function ApprovalWindow() {
  const { t } = useI18n();
  /** Null until the window has asked the shell what it is showing; then null when there is nothing. */
  const [payload, setPayload] = useState<ApprovalWindowPayload | null>(null);
  const [asked, setAsked] = useState(false);
  /** Whether the explanation has been opened: Allow stays off until it has. */
  const [read, setRead] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const next = (await bridge()?.approvalPayload?.()) ?? null;
      if (!alive) return;
      setPayload(next);
      setAsked(true);
    })();
    return () => { alive = false; };
  }, []);

  // A window with nothing to answer has no reason to stay: the request was answered in the
  // conversation, or the shell opened it without one.
  useEffect(() => {
    if (asked && !payload) void bridge()?.closeWindow?.();
  }, [asked, payload]);

  const answer = (allow: boolean) => {
    if (!payload || answering) return;
    // A second gate behind the disabled button: nothing is allowed before the explanation is open,
    // whatever reaches this function.
    if (allow && !read) return;
    setAnswering(true);
    void api.approve(payload.sessionId, payload.approvalId, allow).then(
      () => { void bridge()?.closeWindow?.(); },
      (error: unknown) => {
        setAnswering(false);
        setFailure(error instanceof Error ? error.message : String(error));
      },
    );
  };

  if (!payload) return null;

  const reason = payload.reason === "plan" ? t("approvalReasonPlan")
    : payload.reason === "outside" ? t("approvalReasonOutside")
      : payload.reason === "network" ? t("approvalReasonNetwork")
        : payload.reason === "broad" ? t("approvalReasonBroad")
          : payload.reason === "opaque" ? t("approvalReasonOpaque") : t("approvalReasonConfirm");

  return (
    <div className="flex h-dvh flex-col gap-3 bg-background p-4 text-foreground" data-testid="approval-window">
      <ToolApproval
        className="w-full"
        tool={payload.command}
        title={payload.stale ? t("approvalStaleTitle") : t("approvalTitle")}
        description={
          <div className="grid gap-0.5">
            {payload.stale ? (
              <span data-testid="approval-window-stale" className="text-foreground">{t("approvalStale")}</span>
            ) : null}
            <span>{reason}</span>
          </div>
        }
        status="pending"
      />

      {/* What the command would do, folded away until the person opens it. The triangle sits after
          the words and points along the row when closed, down when open. */}
      <div className="grid gap-2">
        <button
          type="button"
          data-testid="approval-window-explain"
          aria-expanded={read}
          onClick={() => setRead(!read)}
          className="inline-flex w-fit items-center gap-1 rounded-full text-caption font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t("approvalWindowExplain")}
          <ChevronRight className={cn("size-icon-xs transition-transform", read && "rotate-90")} aria-hidden="true" />
        </button>
        <AgentDisclosure open={read} className="grid gap-2">
          <ToolApprovalCode code={payload.command} />
          {payload.preview ? (
            <div className="grid gap-2" data-testid="approval-window-preview">
              <div className="text-caption font-medium text-foreground">
                {payload.preview.kind === "write" ? t("approvalPreviewWrite") : t("approvalPreviewEdit")}
              </div>
              {payload.preview.blocks.map((block, at) => (
                <div key={at} className="grid gap-1">
                  {block.before !== undefined ? (
                    <div className="grid gap-1">
                      <span className="text-caption text-muted-foreground">{t("approvalPreviewBefore")}</span>
                      <ToolApprovalCode code={block.before} language="text" />
                    </div>
                  ) : null}
                  <div className="grid gap-1">
                    <span className="text-caption text-muted-foreground">{t("approvalPreviewAfter")}</span>
                    <ToolApprovalCode code={block.after} language="text" />
                  </div>
                </div>
              ))}
              {payload.preview.truncated ? (
                <div className="text-caption text-muted-foreground">{t("approvalPreviewTruncated")}</div>
              ) : null}
            </div>
          ) : null}
        </AgentDisclosure>
      </div>

      <div className="mt-auto grid gap-2">
        {failure ? (
          <p className="text-caption text-destructive" role="alert" data-testid="approval-window-failure">{failure}</p>
        ) : null}
        {!read ? (
          <p className="text-caption text-tertiary" data-testid="approval-window-hint">{t("approvalWindowHint")}</p>
        ) : null}
        <div className="flex items-center justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            data-testid="approval-window-deny"
            disabled={answering}
            onClick={() => answer(false)}
          >
            {t("approvalWindowDeny")}
          </Button>
          <Button
            size="sm"
            data-testid="approval-window-allow"
            disabled={!read || answering}
            onClick={() => answer(true)}
          >
            {t("approvalWindowAllow")}
          </Button>
        </div>
      </div>
    </div>
  );
}
