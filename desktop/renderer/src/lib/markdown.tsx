import { isValidElement, type ReactNode } from "react";
import type { Components } from "react-markdown";
import { CodeBlock } from "@/components/agents/code-block";
import { codeLanguageOf } from "@/lib/patch";

export function markdownCodeText(children: unknown): string {
  const flat = Array.isArray(children)
    ? children.map((part) => (typeof part === "string" ? part : "")).join("")
    : children;
  return String(flat ?? "").replace(/\n$/, "");
}

/**
 * Shared ReactMarkdown component overrides for fenced code blocks, tables, and horizontal rules.
 * Accepts optional wrappers for streaming growth, clipboard copy, and custom image rendering.
 */
export function createMarkdownComponents(opts: {
  wrapBlock?: (node: ReactNode) => ReactNode;
  isBlockElement?: (node: ReactNode) => boolean;
  onCopy?: (text: string) => void | Promise<void>;
  renderImage?: Components["img"];
} = {}): Components {
  const block = opts.wrapBlock ?? ((node: ReactNode) => <>{node}</>);
  const copyHandler = (text: string) => {
    if (opts.onCopy) return () => opts.onCopy!(text);
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      return () => navigator.clipboard.writeText(text);
    }
    return undefined;
  };
  return {
    ...(opts.renderImage ? { img: opts.renderImage } : {}),
    pre: ({ children }) => {
      const only = Array.isArray(children) ? children[0] : children;
      const childProps = isValidElement(only) ? (only.props as { className?: string }) : undefined;
      if (isValidElement(only) && (only.type === CodeBlock || opts.isBlockElement?.(only)
        || (typeof only.type === "function" && /(?:^|\s)language-/.test(childProps?.className ?? "")))) {
        // ReactMarkdown passes the element built from the custom `code` override into `pre`: when
        // it carries a `language-` class the `code` override renders CodeBlock with that language.
        // Language-less blocks still fall through below to a plain <pre><code> container.
        return <>{children}</>;
      }
      if (isValidElement(only)) {
        const text = markdownCodeText((only.props as { children?: unknown }).children);
        if (typeof only.type === "function" || typeof only.type === "string") {
          // A language-less block element produced by `code` override: keep a real <pre> surface
          // instead of nesting <pre> inside <pre> or forcing CodeBlock language="text".
          return block(
            <pre className="scrollbar-visible my-1 w-full overflow-x-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-caption">
              <code>{text}</code>
            </pre>,
          );
        }
      }
      return (
        <pre className="scrollbar-visible w-full overflow-x-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-caption">
          {children}
        </pre>
      );
    },
    code: ({ className, children }) => {
      const named = /language-([\w+#.-]+)/.exec(className ?? "")?.[1];
      if (!named) return <code className={className}>{children}</code>;
      const text = markdownCodeText(children);
      return block(
        <CodeBlock
          className="my-1"
          code={text}
          language={codeLanguageOf(named)}
          onCopy={copyHandler(text)}
        />,
      );
    },
    table: ({ children }) => (
      <div className="scrollbar-visible my-2 w-full overflow-x-auto">
        {/* The table keeps at least each column's readable width and scrolls sideways instead of
            squeezing Chinese cells into one character per line in a narrow column. */}
        <table className="w-max min-w-full border-collapse text-caption">{children}</table>
      </div>
    ),
    thead: ({ children }) => <thead className="border-b border-border">{children}</thead>,
    tr: ({ children }) => <tr className="border-b border-border/60 last:border-b-0">{children}</tr>,
    th: ({ children, style }) => (
      <th style={style} className="whitespace-nowrap px-2.5 py-1.5 text-left align-top font-medium text-foreground">
        {children}
      </th>
    ),
    td: ({ children, style }) => (
      <td style={style} className="min-w-24 max-w-72 break-words px-2.5 py-1.5 align-top text-foreground/90">
        {children}
      </td>
    ),
    hr: () => <hr className="my-3 border-border" />,
  };
}
