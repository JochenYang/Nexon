"use client";

// beUI ships no standalone multi-line field (its `input` is single-line and `prompt-input` is a
// composer), so this mirrors `Input`'s chrome — label, border, focus ring, error ring — for text
// that needs more than one line.
// design-exception: local component, because the registry has no textarea / 触发条件：beUI 新增独立 textarea 时 / 何时回来：换回 registry 版本

import { forwardRef, useId, type TextareaHTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export interface TextareaProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  "value" | "defaultValue" | "onChange"
> {
  /** Text shown above the field and tied to it as its label. */
  label?: string;
  /** The field text, for controlled use. */
  value?: string;
  /** The initial field text when uncontrolled. */
  defaultValue?: string;
  /** Called with the new text on every edit. */
  onChange?: (value: string) => void;
  /** Truthy error marks the field invalid and (if a string) shows the message under it. */
  error?: string | boolean;
  /** Classes merged onto the root element. */
  className?: string;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { label, value, defaultValue, onChange, error, className, id: idProp, ...rest },
  ref,
) {
  const reactId = useId();
  const id = idProp ?? reactId;
  const hasError = Boolean(error);
  const message = typeof error === "string" ? error : null;

  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {label ? (
        <label htmlFor={id} className="px-1 text-sm font-medium text-foreground">
          {label}
        </label>
      ) : null}

      <textarea
        ref={ref}
        id={id}
        value={value}
        defaultValue={defaultValue}
        aria-invalid={hasError || undefined}
        aria-describedby={message ? `${id}-error` : undefined}
        className={cn(
          "min-h-24 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none transition-colors",
          "hover:border-(--color-border-strong) focus-visible:ring-2 focus-visible:ring-foreground/20",
          hasError && "border-destructive ring-2 ring-destructive/25",
          "disabled:pointer-events-none disabled:opacity-50",
        )}
        {...rest}
        onChange={(event) => onChange?.(event.target.value)}
      />

      {message ? (
        <p id={`${id}-error`} className="px-1 text-caption text-pen-pink">
          {message}
        </p>
      ) : null}
    </div>
  );
});
