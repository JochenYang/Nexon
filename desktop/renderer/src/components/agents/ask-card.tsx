import { useCallback, useMemo, useState } from "react";
import {
  ApprovalCard,
  type ApprovalCardAnswers,
  type ApprovalCardQuestion,
  type ApprovalCardStatus,
} from "@/components/agents/approval-card";

export interface AskCardOption {
  label: string;
  description?: string;
}

export interface AskCardQuestion {
  id?: string;
  question: string;
  options: AskCardOption[];
  multiSelect?: boolean;
  allowOther?: boolean;
}

export interface AskCardAnswer {
  id?: string;
  question: string;
  selected: string[];
  other?: string;
}

export interface AskCardLabels {
  title: string;
  submit: string;
  dismiss: string;
  otherPlaceholder: string;
  answeredLabel: string;
  dismissedLabel: string;
  skippedLabel: string;
  submittingLabel: string;
  previousQuestion: string;
  nextQuestion: string;
  questionProgress: string;
}

export interface AskCardProps {
  askId: string;
  questions: AskCardQuestion[];
  status: "pending" | "answered" | "dismissed";
  answers?: AskCardAnswer[];
  labels: AskCardLabels;
  onSubmit: (askId: string, answers: AskCardAnswer[]) => Promise<void>;
  onDismiss: (askId: string) => Promise<void>;
}

/**
 * Interactive question prompt rendered with Nexon's built-in beUI `ApprovalCard`
 * so colors, borders, step progression, radio/checkbox controls, and custom input
 * stay 100% consistent with `ToolApproval` and `design.md`.
 */
export function AskCard({
  askId,
  questions,
  status,
  answers,
  labels,
  onSubmit,
  onDismiss,
}: AskCardProps) {
  const [submitting, setSubmitting] = useState(false);

  const mappedQuestions = useMemo<ApprovalCardQuestion[]>(
    () =>
      questions.map((q, index) => ({
        id: q.id ?? `q-${index}`,
        title: q.question,
        multiple: q.multiSelect === true,
        allowCustom: q.allowOther !== false,
        customPlaceholder: labels.otherPlaceholder,
        // Keep radio clicks calm and reversible before advancing or submitting.
        autoAdvance: false,
        options: q.options.map((opt) => ({
          value: opt.label,
          label: opt.label,
          ...(opt.description ? { description: opt.description } : {}),
        })),
      })),
    [questions, labels.otherPlaceholder],
  );

  const handleSubmit = useCallback(
    async (cardAnswers: ApprovalCardAnswers) => {
      if (status !== "pending" || submitting) return;
      setSubmitting(true);
      try {
        const payload: AskCardAnswer[] = questions.map((q, index) => {
          const key = q.id ?? `q-${index}`;
          const row = cardAnswers[key];
          const selected = Array.isArray(row?.selected) ? row.selected : [];
          const other = typeof row?.custom === "string" && row.custom.trim() ? row.custom.trim() : undefined;
          return {
            ...(q.id ? { id: q.id } : {}),
            question: q.question,
            selected,
            ...(other ? { other } : {}),
          };
        });
        await onSubmit(askId, payload);
      } finally {
        setSubmitting(false);
      }
    },
    [askId, onSubmit, questions, status, submitting],
  );

  const handleDismiss = useCallback(async () => {
    if (status !== "pending" || submitting) return;
    setSubmitting(true);
    try {
      await onDismiss(askId);
    } finally {
      setSubmitting(false);
    }
  }, [askId, onDismiss, status, submitting]);

  const cardStatus: ApprovalCardStatus =
    status === "answered"
      ? "answered"
      : status === "dismissed"
        ? "rejected"
        : submitting
          ? "submitting"
          : "pending";

  const resultSummary = useMemo(() => {
    if (status === "dismissed") return labels.dismissedLabel;
    if (status !== "answered") return undefined;
    const rows = answers ?? [];
    if (rows.length === 0) return labels.answeredLabel;
    return (
      <ul className="mt-1 flex flex-col gap-1 text-caption">
        {rows.map((row, index) => {
          const summary = [
            ...row.selected,
            ...(row.other ? [row.other] : []),
          ].join(", ") || labels.skippedLabel;
          return (
            <li key={row.id ?? `${index}-${row.question}`} className="flex flex-wrap items-baseline gap-1.5">
              <span className="text-tertiary">{row.question}:</span>
              <span className="font-medium text-foreground">{summary}</span>
            </li>
          );
        })}
      </ul>
    );
  }, [answers, labels.answeredLabel, labels.dismissedLabel, labels.skippedLabel, status]);

  return (
    <div data-testid="ask-card" data-status={status}>
      <ApprovalCard
        className="w-fit min-w-[min(26rem,100%)] max-w-[min(36rem,100%)]"
        title={labels.title}
        questions={mappedQuestions}
        status={cardStatus}
        submitLabel={labels.submit}
        onSubmit={(nextAnswers) => void handleSubmit(nextAnswers)}
        onDismiss={status === "pending" ? () => void handleDismiss() : undefined}
        result={resultSummary}
        labels={{
          submit: labels.submit,
          dismiss: labels.dismiss,
          customPlaceholder: labels.otherPlaceholder,
          previousQuestion: labels.previousQuestion,
          nextQuestion: labels.nextQuestion,
          questionProgress: labels.questionProgress,
          inputRequired: labels.title,
          submitting: labels.submittingLabel,
          answered: labels.answeredLabel,
          rejected: labels.dismissedLabel,
        }}
      />
    </div>
  );
}
