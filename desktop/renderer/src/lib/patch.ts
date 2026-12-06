/**
 * A unified patch into the lines `FileDiff` draws. Only the hunk bodies are read: headers
 * (`diff --git`, `index`, `---`, `+++`) and the "\ No newline" marker are skipped, and anything
 * that is not a hunk line ends the hunk, so a second file in the same patch starts clean.
 *
 * Shared by the Git panel and by the conversation's file-change card: both draw a patch with the
 * same component, so they read it the same way.
 */
import type { FileDiffLine } from "@/components/agents/file-diff";
import type { AgentCodeLanguage } from "@/components/agents/agent-code";

/** The extensions the diff's code highlighter knows, mapped to its language. */
const EXTENDED: Record<string, AgentCodeLanguage> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  js: "typescript", jsx: "tsx", mjs: "typescript", cjs: "typescript",
  sh: "bash", bash: "bash", zsh: "bash",
  json: "json",
};

/**
 * The language the diff highlights a path with. The highlighter knows six languages; a file of any
 * other kind is shown as plain text, which is what it would be anyway.
 */
export function languageOf(path: string): AgentCodeLanguage {
  return EXTENDED[path.split(".").pop()?.toLowerCase() ?? ""] ?? "text";
}

/** The names a fenced Markdown block can carry, mapped to the highlighter's language. */
const NAMED: Record<string, AgentCodeLanguage> = {
  ts: "typescript", typescript: "typescript", mts: "typescript", cts: "typescript",
  js: "typescript", javascript: "typescript", mjs: "typescript", cjs: "typescript",
  jsx: "tsx", tsx: "tsx",
  sh: "bash", bash: "bash", shell: "bash", zsh: "bash",
  json: "json", diff: "diff", patch: "diff",
};

/**
 * The language a fenced block's name stands for. The highlighter knows six languages; a block in
 * any other language is shown as plain text.
 */
export function codeLanguageOf(name: string): AgentCodeLanguage {
  return NAMED[name.toLowerCase()] ?? "text";
}

export function patchToLines(patch: string): FileDiffLine[] {
  const lines: FileDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  patch.split("\n").forEach((raw, at) => {
    if (raw.startsWith("@@")) {
      const header = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (header) {
        oldLine = Number(header[1]);
        newLine = Number(header[2]);
        inHunk = true;
      }
      return;
    }
    if (!inHunk || raw.startsWith("\\")) return;
    if (raw.startsWith("+")) {
      lines.push({ id: `line-${at}`, type: "added", newLine, content: raw.slice(1) });
      newLine += 1;
      return;
    }
    if (raw.startsWith("-")) {
      lines.push({ id: `line-${at}`, type: "removed", oldLine, content: raw.slice(1) });
      oldLine += 1;
      return;
    }
    if (raw.startsWith(" ")) {
      lines.push({ id: `line-${at}`, type: "context", oldLine, newLine, content: raw.slice(1) });
      oldLine += 1;
      newLine += 1;
      return;
    }
    inHunk = false;
  });
  return lines;
}
