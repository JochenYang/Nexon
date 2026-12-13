/**
 * Finding a tool by what it does, when the model does not know its name.
 *
 * A model that has never seen a tool cannot name it, and a list of every tool costs context on
 * every request. The loader therefore answers two ways: exact names, and a short query scored
 * against each deferred tool's name and description. The score is deliberately plain — word
 * overlap, with the name weighted above the description, and Chinese text cut into character
 * pairs because it has no spaces — so the result is explainable and has no model call of its own.
 */

export interface DeferredTool {
  name: string;
  description: string;
}

/** A word of at least two letters, or one character pair of a run of Chinese characters. */
function tokens(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  for (const word of lower.match(/[a-z_][a-z0-9_]{1,}/g) ?? []) out.push(word);
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) out.push(run);
    for (let at = 0; at + 1 < run.length; at += 1) out.push(run.slice(at, at + 2));
  }
  return [...new Set(out)];
}

/** How well one tool answers a query: name hits count three times a description hit. */
export function scoreTool(query: readonly string[], tool: DeferredTool): number {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let score = 0;
  for (const token of query) {
    if (name.includes(token)) score += 3;
    else if (description.includes(token)) score += 1;
  }
  return score;
}

/**
 * The tools that answer `query`, best first, at most `limit`. A tool that shares no word with the
 * query is left out: a short arbitrary list would look like a recommendation it cannot support.
 */
export function rankTools(query: string, tools: readonly DeferredTool[], limit: number): DeferredTool[] {
  const words = tokens(query);
  if (words.length === 0) return [];
  return tools
    .map((tool) => ({ tool, score: scoreTool(words, tool) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
    .slice(0, Math.max(1, limit))
    .map((row) => row.tool);
}
