"use client";

import {
  type CSSProperties,
  Fragment,
  useEffect,
  useState,
} from "react";
import type { HighlighterCore } from "shiki/core";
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
// cache keeps only the most recently used entries within both a count and a source-size budget.
const TOKEN_CACHE_LIMIT = 40;
const TOKEN_CACHE_CHAR_LIMIT = 512_000;
// Long command output changes every streamed frame; tokenizing tens of KB repeatedly allocates
// token trees faster than they can be collected. Past this size plain text is clearer and cheaper.
export const MAX_HIGHLIGHT_CHARS = 40_000;
const tokenCache = new Map<string, AgentCodeTokenLines>();
let tokenCacheChars = 0;

/** Drop cached highlighted lines when leaving a conversation so old ASTs do not accumulate. */
export function clearAgentCodeCache(): void {
  tokenCache.clear();
  tokenCacheChars = 0;
}

function dropTokenEntry(key: string) {
  if (!tokenCache.delete(key)) return;
  tokenCacheChars = Math.max(0, tokenCacheChars - key.length);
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
  dropTokenEntry(key);
  tokenCache.set(key, lines);
  tokenCacheChars += key.length;
  while (tokenCache.size > TOKEN_CACHE_LIMIT || tokenCacheChars > TOKEN_CACHE_CHAR_LIMIT) {
    const oldest = tokenCache.keys().next().value;
    if (oldest === undefined) break;
    dropTokenEntry(oldest);
  }
}

function getAgentCodeHighlighter() {
  if (!agentCodeHighlighter) {
    // Dynamically load only the 5 grammars and 2 themes Nexon actually renders, using the
    // pure-JS RegExp engine (no WASM runtime, and zero initial-bundle cost until code appears).
    agentCodeHighlighter = Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("shiki/langs/bash.mjs"),
      import("shiki/langs/diff.mjs"),
      import("shiki/langs/json.mjs"),
      import("shiki/langs/tsx.mjs"),
      import("shiki/langs/typescript.mjs"),
      import("shiki/themes/github-light-high-contrast.mjs"),
      import("shiki/themes/github-dark-high-contrast.mjs"),
    ]).then(([core, engineModule, bash, diff, json, tsx, typescript, light, dark]) =>
      core.createHighlighterCore({
        themes: [light.default, dark.default],
        langs: [bash.default, diff.default, json.default, tsx.default, typescript.default],
        engine: engineModule.createJavaScriptRegexEngine({ forgiving: true }),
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
  const active = enabled && language !== "text" && code.length <= MAX_HIGHLIGHT_CHARS;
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
  const preClass = "scrollbar-visible m-0 min-w-0 max-w-full overflow-x-auto whitespace-pre font-mono text-xs leading-5 text-foreground/85";
  // Plain and oversized output stays one text node: a log with thousands of lines does not need a
  // React element and token spans per line, and re-rendering it every streamed frame is costly.
  if (!tokens) {
    return (
      <pre className={cn(preClass, className)}>
        <code>{code}</code>
      </pre>
    );
  }
  let offset = 0;
  const lines = code.split("\n").map((content) => {
    const line = { content, offset };
    offset += content.length + 1;
    return line;
  });

  return (
    <pre className={cn(preClass, className)}>
      <code>
        {lines.map((line, index) => (
          <Fragment key={line.offset}>
            <AgentCodeLine code={line.content} tokens={tokens[index]} />
            {index < lines.length - 1 ? "\n" : null}
          </Fragment>
        ))}
      </code>
    </pre>
  );
}
