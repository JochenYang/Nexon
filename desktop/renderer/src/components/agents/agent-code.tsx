"use client";

import {
  type CSSProperties,
  Fragment,
  useEffect,
  useState,
} from "react";
import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { cn } from "@/lib/utils";

export type AgentCodeLanguage =
  | "bash"
  | "diff"
  | "json"
  | "text"
  | "tsx"
  | "typescript";

export interface AgentCodeToken {
  content: string;
  offset: number;
  light?: string;
  dark?: string;
}

export type AgentCodeTokenLines = AgentCodeToken[][];

export interface AgentCodeProps {
  code: string;
  language?: AgentCodeLanguage;
  className?: string;
}

export interface AgentCodeLineProps {
  code: string;
  tokens?: AgentCodeToken[];
  className?: string;
}

const LIGHT_THEME = "github-light-high-contrast";
const DARK_THEME = "github-dark-high-contrast";
let agentCodeHighlighter: Promise<HighlighterCore> | null = null;

// Streamed code changes on every chunk, and each version is a new key, so the
// cache keeps only the most recently used entries.
const TOKEN_CACHE_LIMIT = 40;
const tokenCache = new Map<string, AgentCodeTokenLines>();

/** Drop cached highlighted lines when leaving a conversation so old ASTs do not accumulate. */
export function clearAgentCodeCache(): void {
  tokenCache.clear();
}

function readTokens(key: string) {
  const lines = tokenCache.get(key);
  if (lines) {
    tokenCache.delete(key);
    tokenCache.set(key, lines);
  }
  return lines;
}

function storeTokens(key: string, lines: AgentCodeTokenLines) {
  tokenCache.delete(key);
  tokenCache.set(key, lines);
  while (tokenCache.size > TOKEN_CACHE_LIMIT) {
    const oldest = tokenCache.keys().next().value;
    if (oldest === undefined) break;
    tokenCache.delete(oldest);
  }
}

function getAgentCodeHighlighter() {
  if (!agentCodeHighlighter) {
    // Dynamically load only the 5 grammars and 2 themes Nexon actually renders, using the
    // pure-JS RegExp engine (no WASM runtime, and zero initial-bundle cost until code appears).
    agentCodeHighlighter = Promise.all([
      import("shiki/langs/bash.mjs"),
      import("shiki/langs/diff.mjs"),
      import("shiki/langs/json.mjs"),
      import("shiki/langs/tsx.mjs"),
      import("shiki/langs/typescript.mjs"),
      import("shiki/themes/github-light-high-contrast.mjs"),
      import("shiki/themes/github-dark-high-contrast.mjs"),
    ]).then(([bash, diff, json, tsx, typescript, light, dark]) =>
      createHighlighterCore({
        themes: [light.default, dark.default],
        langs: [bash.default, diff.default, json.default, tsx.default, typescript.default],
        engine: createJavaScriptRegexEngine({ forgiving: true }),
      }),
    );
    // A failed load is not kept, so the next block tries again.
    agentCodeHighlighter.catch(() => {
      agentCodeHighlighter = null;
    });
  }
  return agentCodeHighlighter;
}

/**
 * Nexon addition: start loading the highlighter before the first code block asks for it. The
 * grammars and the engine are fetched and compiled on first use, which stalls a frame in the
 * middle of a streaming reply; the page calls this while it is idle. A registry sync would drop
 * it, so it is kept here with the reason.
 */
export function warmAgentCode(): void {
  void getAgentCodeHighlighter();
}

function tokenCacheKey(code: string, language: AgentCodeLanguage) {
  return `${language}\u0000${code}`;
}

export function useAgentCodeTokens(
  code: string,
  language: AgentCodeLanguage,
  enabled = true,
) {
  const active = enabled && language !== "text";
  const key = tokenCacheKey(code, language);
  const cached = active ? tokenCache.get(key) : undefined;
  const [result, setResult] = useState<{
    key: string;
    code: string;
    language: AgentCodeLanguage;
    lines: AgentCodeTokenLines;
  } | null>(cached ? { key, code, language, lines: cached } : null);

  useEffect(() => {
    if (!active) return;
    const current = readTokens(key);
    if (current) {
      setResult({ key, code, language, lines: current });
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      getAgentCodeHighlighter().then((highlighter) => {
        if (cancelled) return;
        const lines = highlighter
          .codeToTokensWithThemes(code, {
            lang: language,
            themes: {
              light: LIGHT_THEME,
              dark: DARK_THEME,
            },
          })
          .map((line) =>
            line.map((token) => ({
              content: token.content,
              offset: token.offset,
              light: token.variants.light?.color,
              dark: token.variants.dark?.color,
            })),
        );
        storeTokens(key, lines);
        setResult({ key, code, language, lines });
      }, () => {
        // Highlighting is decoration: the code still renders as plain text.
      });
    }, 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [active, code, key, language]);

  if (!active) return null;
  if (result?.key === key) return result.lines;
  if (result?.language === language && code.startsWith(result.code)) {
    return result.lines;
  }
  return null;
}

export function AgentCodeLine({
  code,
  tokens,
  className,
}: AgentCodeLineProps) {
  // While code streams, the tokens can lag a few characters behind the line.
  // Keep the coloured part and show the new characters plain after it: the
  // text is always current, and nothing already coloured flashes back to plain.
  const tokenText = tokens?.map((token) => token.content).join("") ?? "";
  const usable = tokens && code.startsWith(tokenText) ? tokens : undefined;
  const rest = usable ? code.slice(tokenText.length) : "";
  return (
    <span className={className}>
      {usable
        ? usable.map((token) => (
            <span
              key={`${token.offset}-${token.content}`}
              style={
                {
                  "--agent-code-light": token.light ?? "currentColor",
                  "--agent-code-dark": token.dark ?? token.light ?? "currentColor",
                } as CSSProperties
              }
              className="text-[var(--agent-code-light)] dark:text-[var(--agent-code-dark)]"
            >
              {token.content}
            </span>
          ))
        : code}
      {rest}
    </span>
  );
}

export function AgentCode({
  code,
  language = "bash",
  className,
}: AgentCodeProps) {
  const tokens = useAgentCodeTokens(code, language);
  let offset = 0;
  const lines = code.split("\n").map((content) => {
    const line = { content, offset };
    offset += content.length + 1;
    return line;
  });

  return (
    <pre
      className={cn(
        "scrollbar-visible m-0 min-w-0 max-w-full overflow-x-auto whitespace-pre font-mono text-xs leading-5 text-foreground/85",
        className,
      )}
    >
      <code>
        {lines.map((line, index) => (
          <Fragment key={line.offset}>
            <AgentCodeLine code={line.content} tokens={tokens?.[index]} />
            {index < lines.length - 1 ? "\n" : null}
          </Fragment>
        ))}
      </code>
    </pre>
  );
}
