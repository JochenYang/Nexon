/**
 * Pull the two brief sections the Spaces panel shows above the editor out of a space's
 * context.md. The brief itself stays plain Markdown owned by the person and the assistant:
 * anything outside the two recognized headings is ignored here and stays visible in the editor.
 *
 * Recognized headings (any level, optional trailing colon, case-insensitive):
 *   progress: 最新进展 | 进展 | Latest progress | Progress
 *   advice:   推进建议 | 建议 | Next steps | Suggested next steps | Recommended next steps
 */

export interface SpaceBrief {
  progress: string;
  advice: string;
}

const PROGRESS = new Set(["最新进展", "进展", "latest progress", "progress", "recent progress"]);
const ADVICE = new Set(["推进建议", "建议", "next steps", "next step", "suggested next steps", "recommended next steps"]);

function sectionKey(heading: string): keyof SpaceBrief | null {
  const clean = heading.replace(/[：:]\s*$/, "").replace(/\s+/g, " ").trim().toLowerCase();
  if (PROGRESS.has(clean)) return "progress";
  if (ADVICE.has(clean)) return "advice";
  return null;
}

export function parseSpaceBrief(content: string): SpaceBrief {
  const out: SpaceBrief = { progress: "", advice: "" };
  const lines = String(content ?? "").split(/\r?\n/);
  let current: keyof SpaceBrief | null = null;
  let currentLevel = 0;
  let buffer: string[] = [];
  const flush = () => {
    if (current === null) return;
    const text = buffer.join("\n").replace(/^\s+|\s+$/g, "");
    if (text && !out[current]) out[current] = text;
  };
  for (const line of lines) {
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const key = sectionKey(heading[2]);
      if (key !== null) {
        flush();
        buffer = [];
        current = key;
        currentLevel = level;
      } else if (current !== null && level <= currentLevel) {
        flush();
        buffer = [];
        current = null;
      } else if (current !== null) {
        // A deeper subheading belongs to the section's content.
        buffer.push(line);
      }
      continue;
    }
    if (current !== null) buffer.push(line);
  }
  flush();
  return out;
}
