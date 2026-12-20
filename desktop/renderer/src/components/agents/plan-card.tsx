"use client";

import { useState } from "react";
import { Check, ClipboardList, Copy, Maximize2, Pencil, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Button } from "@/components/motion/button";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { Input } from "@/components/motion/input";
import { cn } from "@/lib/utils";

export interface PlanCardLabels {
  badgePending: string;
  badgeApproved: string;
  badgeApprovedLocked: string;
  badgeRevise: string;
  badgeDismissed: string;
  badgeInfo: string;
  stepsLabel: string;
  copy: string;
  copied: string;
  expand: string;
  approve: string;
  revise: string;
  dismiss: string;
  revisePlaceholder: string;
  sendFeedback: string;
  cancel: string;
  approvePrompt: string;
  revisePromptPrefix: string;
}

export interface PlanCardProps {
  id: string;
  title: string;
  summary?: string;
  body: string;
  steps?: string[];
  requestApproval?: boolean;
  /** True when this card is the session's approved, immutable plan snapshot. */
  approvedImmutable?: boolean;
  labels: PlanCardLabels;
  onSendPrompt?: (text: string) => void;
  /** Persists the plan decision server-side before the following turn runs. */
  onPlanAction?: (
    action: "approve" | "dismiss" | "revise",
    plan: { id: string; title: string; summary?: string; body: string; steps?: string[] },
  ) => Promise<void> | void;
}

type PlanStatus = "pending" | "approved" | "revise" | "dismissed";

const PLAN_STATUS_KEY = "nexon.planCardStatus.v1";

function readPlanStatus(id: string): PlanStatus {
  if (!id || typeof localStorage === "undefined") return "pending";
  try {
    const raw = JSON.parse(localStorage.getItem(PLAN_STATUS_KEY) || "{}");
    const val = raw && typeof raw === "object" ? (raw as Record<string, unknown>)[id] : null;
    if (val === "approved" || val === "revise" || val === "dismissed") return val;
  } catch {
    // ignore storage errors
  }
  return "pending";
}

function writePlanStatus(id: string, status: PlanStatus): void {
  if (!id || typeof localStorage === "undefined") return;
  try {
    const raw = JSON.parse(localStorage.getItem(PLAN_STATUS_KEY) || "{}");
    const map = raw && typeof raw === "object" ? { ...(raw as Record<string, PlanStatus>) } : {};
    map[id] = status;
    const keys = Object.keys(map);
    if (keys.length > 200) {
      for (const old of keys.slice(0, keys.length - 200)) delete map[old];
    }
    localStorage.setItem(PLAN_STATUS_KEY, JSON.stringify(map));
  } catch {
    // ignore quota/storage errors
  }
}

function PlanMarkdown({ body }: { body: string }) {
  return (
    <div
      className={cn(
        "prose prose-sm max-w-none break-words [overflow-wrap:anywhere] dark:prose-invert",
        "[&_table]:my-3 [&_table]:w-full [&_table]:border-collapse [&_table]:text-caption",
        "[&_th]:border [&_th]:border-border [&_th]:bg-sidebar [&_th]:px-2.5 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-semibold [&_th]:text-foreground",
        "[&_td]:border [&_td]:border-border [&_td]:px-2.5 [&_td]:py-1.5 [&_td]:align-top [&_td]:text-muted-foreground",
        "[&_h1]:text-subtitle [&_h1]:font-semibold [&_h2]:mt-4 [&_h2]:text-body [&_h2]:font-semibold [&_h3]:mt-3 [&_h3]:text-body [&_h3]:font-medium",
        "[&_ul]:my-1.5 [&_ol]:my-1.5 [&_li]:my-0.5",
      )}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{body}</ReactMarkdown>
    </div>
  );
}

/**
 * Structured inline plan/proposal card rendered on Nexon's paper surface.
 * Supports GFM tables, step checklists, fullscreen reading, copy, and Approve/Revise/Dismiss actions.
 */
export function PlanCard({
  id,
  title,
  summary,
  body,
  steps,
  requestApproval = true,
  approvedImmutable = false,
  labels,
  onSendPrompt,
  onPlanAction,
}: PlanCardProps) {
  const [status, setStatusState] = useState<PlanStatus>(() => readPlanStatus(id));
  const setStatus = (next: PlanStatus) => {
    setStatusState(next);
    writePlanStatus(id, next);
  };
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [revising, setRevising] = useState(false);
  const [feedback, setFeedback] = useState("");
  const effectiveStatus: PlanStatus = approvedImmutable ? "approved" : status;
  const planPayload = {
    id,
    title,
    ...(summary ? { summary } : {}),
    body,
    ...(steps && steps.length > 0 ? { steps } : {}),
  };

  const copyMarkdown = () => {
    const full = `# ${title}\n\n${summary ? `${summary}\n\n` : ""}${body}`;
    void navigator.clipboard?.writeText(full).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  };

  const badgeText = !requestApproval
    ? labels.badgeInfo
    : effectiveStatus === "approved"
      ? (approvedImmutable ? labels.badgeApprovedLocked : labels.badgeApproved)
      : effectiveStatus === "revise"
        ? labels.badgeRevise
        : effectiveStatus === "dismissed"
          ? labels.badgeDismissed
          : labels.badgePending;

  const badgeClass = !requestApproval
    ? "border-border bg-sidebar text-muted-foreground"
    : effectiveStatus === "approved"
      ? "border-pen-green/40 bg-pen-green/10 text-pen-green"
      : effectiveStatus === "revise"
        ? "border-pen-orange/40 bg-pen-orange/10 text-pen-orange"
        : effectiveStatus === "dismissed"
          ? "border-border bg-muted text-tertiary"
          : "border-pen-blue/35 bg-pen-blue/10 text-pen-blue";

  const handleApprove = async () => {
    try {
      await onPlanAction?.("approve", planPayload);
    } catch {
      return;
    }
    setStatus("approved");
    setRevising(false);
    setExpanded(false);
    onSendPrompt?.(labels.approvePrompt.replace("{title}", title));
  };

  const handleDismiss = () => {
    setStatus("dismissed");
    void Promise.resolve(onPlanAction?.("dismiss", planPayload)).catch(() => {});
  };

  const handleSendRevision = () => {
    const trimmed = feedback.trim();
    if (!trimmed) return;
    setStatus("revise");
    setRevising(false);
    setExpanded(false);
    setFeedback("");
    void Promise.resolve(onPlanAction?.("revise", planPayload)).catch(() => {});
    onSendPrompt?.(`${labels.revisePromptPrefix.replace("{title}", title)}${trimmed}`);
  };

  const renderContent = (inModal: boolean) => (
    <>
      {summary ? (
        <p className="rounded-md border border-border bg-sidebar/70 px-3 py-2 text-caption text-muted-foreground">
          {summary}
        </p>
      ) : null}
      {steps && steps.length > 0 ? (
        <div className="rounded-md border border-border bg-background px-3 py-2.5">
          <p className="mb-1.5 text-caption font-semibold text-foreground">{labels.stepsLabel}</p>
          <ol className="space-y-1 text-caption text-muted-foreground">
            {steps.map((step, index) => (
              <li key={`${index}-${step}`} className="flex items-start gap-2">
                <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full border border-border bg-sidebar text-[10px] font-medium tabular-nums text-foreground">
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1">{step}</span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      <div className={cn("overflow-x-auto", !inModal && "max-h-[32rem] overflow-y-auto pr-1")}>
        <PlanMarkdown body={body} />
      </div>
    </>
  );

  const renderActions = () => {
    if (!requestApproval || effectiveStatus !== "pending") return null;
    if (revising) {
      return (
        <div className="flex flex-col gap-2 border-t border-border bg-sidebar/40 px-4 py-3">
          <Input
            value={feedback}
            onChange={setFeedback}
            placeholder={labels.revisePlaceholder}
            aria-label={labels.revisePlaceholder}
            data-testid="plan-card-revise-input"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                handleSendRevision();
              } else if (event.key === "Escape") {
                setRevising(false);
              }
            }}
            classNames={{ field: "h-9 rounded-lg ring-0", input: "text-body" }}
          />
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setRevising(false)}>
              {labels.cancel}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!feedback.trim()}
              data-testid="plan-card-revise-send"
              onClick={handleSendRevision}
            >
              {labels.sendFeedback}
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-sidebar/40 px-4 py-2.5">
        <Button
          variant="ghost"
          size="sm"
          data-testid="plan-card-dismiss"
          onClick={handleDismiss}
        >
          <X className="size-3.5" aria-hidden="true" />
          <span>{labels.dismiss}</span>
        </Button>
        <Button
          variant="outline"
          size="sm"
          data-testid="plan-card-revise"
          onClick={() => setRevising(true)}
        >
          <Pencil className="size-3.5" aria-hidden="true" />
          <span>{labels.revise}</span>
        </Button>
        <Button
          variant="primary"
          size="sm"
          data-testid="plan-card-approve"
          onClick={() => { void handleApprove(); }}
        >
          <Check className="size-3.5" aria-hidden="true" />
          <span>{labels.approve}</span>
        </Button>
      </div>
    );
  };

  return (
    <>
      <section
        data-testid="plan-card"
        data-status={effectiveStatus}
        className="w-full overflow-hidden rounded-lg border border-border-strong bg-card"
      >
        <header className="flex items-center gap-2 border-b border-border bg-sidebar/60 px-4 py-2.5">
          <ClipboardList className="size-icon-s shrink-0 text-foreground" aria-hidden="true" />
          <h3 className="min-w-0 flex-1 truncate text-body font-semibold text-foreground">{title}</h3>
          <span
            data-testid="plan-card-status"
            className={cn("shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none", badgeClass)}
          >
            {badgeText}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="size-7 rounded-md"
            aria-label={copied ? labels.copied : labels.copy}
            onClick={copyMarkdown}
          >
            {copied ? <Check className="size-3.5 text-pen-green" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-7 rounded-md"
            aria-label={labels.expand}
            data-testid="plan-card-expand"
            onClick={() => setExpanded(true)}
          >
            <Maximize2 className="size-3.5" aria-hidden="true" />
          </Button>
        </header>
        <div className="flex flex-col gap-3 px-4 py-3.5">{renderContent(false)}</div>
        {renderActions()}
      </section>

      <CenterMorphModal open={expanded} onOpenChange={setExpanded}>
        <CenterMorphModalContent
          ariaLabel={title}
          showCloseButton={false}
          className="flex max-h-[86vh] w-[min(92vw,58rem)] max-w-[min(92vw,58rem)] flex-col overflow-hidden border border-border bg-card p-0 shadow-elevation-high"
        >
          <div className="flex items-center gap-2 border-b border-border bg-sidebar/60 px-5 py-3">
            <ClipboardList className="size-icon-s shrink-0 text-foreground" aria-hidden="true" />
            <h2 className="min-w-0 flex-1 truncate font-serif text-subtitle font-semibold text-foreground">{title}</h2>
            <span className={cn("shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none", badgeClass)}>
              {badgeText}
            </span>
            <Button
              variant="ghost"
              size="icon"
              className="size-7 rounded-md"
              aria-label={copied ? labels.copied : labels.copy}
              onClick={copyMarkdown}
            >
              {copied ? <Check className="size-3.5 text-pen-green" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-7 rounded-md"
              aria-label={labels.cancel}
              onClick={() => setExpanded(false)}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6 py-4">
            {renderContent(true)}
          </div>
          {renderActions()}
        </CenterMorphModalContent>
      </CenterMorphModal>
    </>
  );
}
