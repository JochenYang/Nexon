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
  /** Calls this turn that came back as failures, in order. */
  failures?: readonly TurnFailure[];
}

/** One failed call: what was called, and what came back. */
export interface TurnFailure {
  name: string;
  text: string;
}

export type StallVerdict = "ok" | "warn" | "stop";

/**
 * Which observation asked for the reminder. The wording differs because the fix differs: a repeat
 * wants a different action, an error family wants a changed route, and polling wants a wait.
 */
export type StallSignal = "repeat" | "error" | "polling";

/** Failures of the same kind before one reminder: an error seen once is ordinary. */
const ERROR_THRESHOLD = 3;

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

/**
 * What makes two failures the same family: the same tool and the same message once the parts that
 * change between attempts are folded away — a different URL, a different port, a different file.
 * Those are the same problem seen from another address, and retrying with another address is not a
 * changed route.
 */
export function errorFamily(failure: TurnFailure): string {
  const text = failure.text
    .replace(/https?:\/\/[^\s"')]+/g, "<url>")
    .replace(/\b\d{2,}\b/g, "#")
    .replace(/["'][^"']{0,200}["']/g, "<q>");
  return `${failure.name}: ${text.replace(/\s+/g, " ").trim().slice(0, 160)}`;
}

export class ProgressTracker {
  private count = 0;
  private warned = false;
  private readonly seen = new Set<string>();
  /** Consecutive turns whose failures were all of one family. */
  private errorStreak = 0;
  private lastErrorFamily = "";
  /** The signal the one reminder already went out for this run of trouble. */
  private remindedFor: StallSignal | null = null;
  private signal: StallSignal | null = null;

  constructor(private readonly policy: StallPolicy) {}

  get streak(): number { return this.count; }
  get isWarned(): boolean { return this.warned; }
  get seenCount(): number { return this.seen.size; }
  /** The signal behind the last reminder, for the wording. */
  get lastSignal(): StallSignal | null { return this.signal; }
  hasSeen(sig: string): boolean { return this.seen.has(sig); }

  /**
   * The one file a turn only read, when it read exactly one: a label the read tool writes is
   * `read {"path":…}`. Several files, or none, is not polling.
   */
  private readOnlyPath(commands: readonly string[]): string {
    const paths = new Set<string>();
    for (const label of commands) {
      if (!label.startsWith("read {")) return "";
      try {
        const args = JSON.parse(label.slice("read ".length)) as { path?: unknown };
        if (typeof args.path !== "string" || !args.path) return "";
        paths.add(args.path);
      } catch {
        return "";
      }
    }
    return paths.size === 1 ? [...paths][0] : "";
  }

  private noteFailure(failures: readonly TurnFailure[] | undefined): void {
    const families = new Set((failures ?? []).map(errorFamily));
    if (families.size !== 1) {
      this.errorStreak = 0;
      this.lastErrorFamily = "";
      return;
    }
    const family = [...families][0];
    this.errorStreak = family === this.lastErrorFamily ? this.errorStreak + 1 : 1;
    this.lastErrorFamily = family;
  }

  private isNoProgress(o: TurnObservation): boolean {
    const novel = o.commands.some((c) => !this.seen.has(commandShape(c)));
    return !novel && !o.transcriptShrank && !o.workspaceChanged;
  }

  observe(o: TurnObservation): StallVerdict {
    if (this.policy.threshold <= 0) return "ok";
    this.noteFailure(o.failures);
    const noProgress = this.isNoProgress(o);
    for (const c of o.commands) this.seen.add(commandShape(c)); // always record
    if (!noProgress) {
      this.count = 0;
      this.warned = false;
    } else {
      this.count++;
    }
    // The signals are looked at one at a time, most actionable first, and each reminder goes out
    // once per run of trouble: repeating it on every turn turns steering into noise.
    const signal: StallSignal | null = this.errorStreak >= ERROR_THRESHOLD ? "error"
      : noProgress && this.count >= this.policy.threshold
        ? (this.readOnlyPath(o.commands) ? "polling" : "repeat")
        : null;
    if (signal === null) {
      this.remindedFor = null;
      return "ok";
    }
    // Both a repeated action and a read-only polling spiral count toward the hard stop: a model
    // that only re-reads the same file must be able to be stopped too.
    if (signal === "repeat" || signal === "polling") {
      if (this.count >= this.policy.hardStop) return "stop";
    }
    if (this.remindedFor === signal) return "ok";
    this.remindedFor = signal;
    this.signal = signal;
    if (signal === "repeat") this.warned = true;
    return "warn";
  }

  reset(): void {
    this.count = 0;
    this.warned = false;
    this.errorStreak = 0;
    this.lastErrorFamily = "";
    this.remindedFor = null;
    this.signal = null;
  }
}

export const STALL_NUDGE = [
  "[nexon] you have repeated the same inspection commands without changing any file.",
  "If the task is complete, reply now WITHOUT calling a tool and say what you produced and where.",
  "If it is not complete, take a concrete action (write/edit a file) rather than inspecting further.",
  "This reminder is for this turn only; it is not a standing instruction to keep.",
].join(" ");

export const WRAP_UP_INSTRUCTION = [
  "[nexon] you have repeated the same inspection commands without changing any file.",
  "Stop inspecting. Reply now with no tool call, stating what was produced and where.",
  "If the artifact is already correct, do not verify it again.",
].join(" ");

/** The same failure back again is a route to change, not a reason to retry it unchanged. */
export function errorNudge(seen: number): string {
  return [
    `[nexon] the same tool failure has come back ${seen} turns in a row.`,
    "Retrying the same call with another address, file or argument is not a changed route.",
    "Read what the error says, change one controlled thing, or switch approach.",
    "If it cannot work from here, say what blocks it and stop.",
    "This reminder is for this turn only; it is not a standing instruction to keep.",
  ].join(" ");
}

/** Reading one file again adds nothing; it either finished or it did not. */
export function pollingNudge(seen: number): string {
  return [
    `[nexon] you have read the same file in ${seen} turns in a row.`,
    "Stop polling it. Use what you already read, or finish the work that will change it.",
    "If you are waiting for a background result, wait for its notice instead of reading the file again.",
    "This reminder is for this turn only; it is not a standing instruction to keep.",
  ].join(" ");
}
