/**
 * Stall detection for a minimal harness: the model is left to decide everything, so the one thing
 * watched for is a run of turns that get nowhere.
 *
 * The bug it solves: after finishing the real work, a model can spiral into
 * read-only self-inspection (sed/grep/cat/ls/wc ... on its own output) and
 * never emit the final no-tool reply that ends a task.
 *
 * Key design decision (from review): read-only-ness is NOT the right axis.
 * `sed -n '1,40p' a.ts` then `sed -n '41,80p' a.ts` are both read-only yet are
 * genuine progress; `cat out.html` five times is a spiral. What separates them
 * is NOVELTY and workspace change. A turn made no progress iff ALL of:
 *   (a) every command signature was already seen this session
 *   (b) the model did not shrink its transcript (context management = progress)
 *   (c) the workspace (excluding the session dir) did not change
 *
 * Conservative by design: ambiguity counts as progress, so a working agent is
 * never stalled. Threshold 0 disables the guard entirely.
 */

/** Verbatim-normalized command signature (whitespace collapsed). */
export function commandSig(cmd: string): string {
  return cmd.replace(/\s+/g, " ").trim();
}

/**
 * A "shape" signature that additionally normalizes numbers and quoted strings.
 * Used by the stall guard's novelty check so a wrap-up spiral that varies only
 * line ranges (`sed -n '1,10p' f`, `'11,20p'`, `'21,30p'`) or search terms
 * (`grep -n term1 f`, `term2`, `term3`) is recognized as the SAME action rather
 * than novel progress. File names (non-numeric path tokens) are preserved, so
 * reading 20 genuinely different files remains progress.
 */
export function commandShape(cmd: string): string {
  const parts = commandSig(cmd).split(" ");
  // Keep the command name (token 0) and any flag/path tokens intact; normalize
  // bare search words so `grep -n term1 f` and `grep -n term2 f` look alike.
  return parts.map((tok, i) => {
    if (i === 0 || tok.startsWith("-")) return tok;
    // A built-in tool's label carries its arguments as JSON (`read {"path":"a.ts"}`). Its quoted
    // strings are the paths and names the call is about, not the search terms the rule below
    // folds away: folding them would make reading twenty different files one step twenty times.
    if (tok.startsWith("{") || tok.startsWith("[")) return tok;
    if (tok.includes(".") || tok.includes("/")) return tok; // file path
    if (/^[A-Za-z][A-Za-z0-9]*$/.test(tok)) return "W";       // bare word
    return tok.replace(/\b\d+\b/g, "#");
  }).join(" ")
    // A JSON argument object is kept as it is; any other quoted literal becomes Q.
    .replace(/\{[^{}]*\}|\[[^[\]]*\]|'[^']*'|"[^"]*"/g, (match) => (match.startsWith("{") || match.startsWith("[") ? match : "Q"))
    .replace(/\b\d+\b/g, "#");          // any remaining integer
}

export interface TurnObservation {
  /** This turn's bash commands, in order. */
  commands: string[];
  /** True if the model's transcript edit reduced context by >5% (real context management). */
  transcriptShrank: boolean;
  /** True if the workspace fingerprint changed this turn. */
  workspaceChanged: boolean;
}

export type StallVerdict = "ok" | "warn" | "stop";

export interface StallPolicy {
  /** Consecutive no-progress turns before the one-time nudge. */
  threshold: number;
  /** Consecutive no-progress turns before forced wrap-up. */
  hardStop: number;
}

/** Commands that only observe state (kept as a utility / fast-path hint). */
const READ_ONLY = [
  "cat", "sed", "grep", "egrep", "fgrep", "head", "tail", "less", "more",
  "ls", "ll", "pwd", "wc", "stat", "du", "df", "find", "file", "tree",
  "echo", "printf", "true", "false", "test",
  "rsvg-convert", "identify", "xmllint", "jq", "sort", "uniq", "cut", "tr",
  "diff", "cmp", "which", "whoami", "date", "uptime", "env", "printenv",
];

const WRITE_MARKERS = [
  />>?/,
  /\|\s*tee\b/,
  /\bsed\b[^|]*\bi\b/,
  /\b(?:cp|mv|rm|mkdir|touch|chmod|chown|ln|install|dd|truncate)\b/,
  /\b(?:python3?|node|ruby|perl)\b[\s\S]*\b(?:open\s*\([^)]*['\"](?:w|a|x)[b+]?['\"]|writeFileSync|mkdirSync|unlink|rmSync|write_text|write_bytes|writelines)/,
  /\bgit\b\s+(?:add|commit|checkout|reset|mv|rm|stash|apply|am)\b/,
  /\b(?:npm|pip|apt|yarn|pnpm)\b\s+(?:install|i|add|uninstall|remove)\b/,
];

/**
 * Conservative read-only classification. Used as a hint; the primary signal
 * is novelty + workspace change in ProgressTracker.
 */
export function isReadOnlyCommand(command: string): boolean {
  const cmd = command.trim();
  if (!cmd) return false;
  for (const m of WRITE_MARKERS) if (m.test(cmd)) return false;
  const base = cmd
    .replace(/^\s*(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+|sudo|time|command|builtin)\s+/g, "")
    .match(/^([A-Za-z_][A-Za-z0-9_-]*)/)?.[1]?.toLowerCase() ?? "";
  return READ_ONLY.includes(base);
}

export class ProgressTracker {
  private count = 0;
  private warned = false;
  private readonly seen = new Set<string>();

  constructor(private readonly policy: StallPolicy) {}

  get streak(): number { return this.count; }
  get isWarned(): boolean { return this.warned; }
  get seenCount(): number { return this.seen.size; }
  hasSeen(sig: string): boolean { return this.seen.has(sig); }

  private isNoProgress(o: TurnObservation): boolean {
    const novel = o.commands.some((c) => !this.seen.has(commandShape(c)));
    return !novel && !o.transcriptShrank && !o.workspaceChanged;
  }

  observe(o: TurnObservation): StallVerdict {
    if (this.policy.threshold <= 0) return "ok";
    const noProgress = this.isNoProgress(o);
    for (const c of o.commands) this.seen.add(commandShape(c)); // always record
    if (!noProgress) {
      this.count = 0;
      this.warned = false;
      return "ok";
    }
    this.count++;
    if (this.count < this.policy.threshold) return "ok";
    if (this.count < this.policy.hardStop) {
      if (!this.warned) {
        this.warned = true; // NOTE: do NOT reset here; keep counting after warn
        return "warn";
      }
      return "ok";
    }
    return "stop";
  }

  reset(): void {
    this.count = 0;
    this.warned = false;
  }
}

export const STALL_NUDGE = [
  "[harness] You have repeated the same inspection commands without changing any file.",
  "If the task is complete, reply now WITHOUT calling a tool and say what you produced and where.",
  "If it is not complete, take a concrete action (write/edit a file) rather than inspecting further.",
].join(" ");

export const WRAP_UP_INSTRUCTION = [
  "[nexon] You have repeated the same inspection commands without changing any file.",
  "Stop inspecting. Reply now with no tool call, stating what was produced and where.",
  "If the artifact is already correct, do not verify it again.",
].join(" ");
