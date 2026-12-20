/**
 * Which files a finished shell command printed, and whether it printed each one whole.
 *
 * The read-before-write ledger asks whether the model has seen a file's current content. A shell
 * command that printed a file shows the model that content the way a `read` call does, so a file
 * printed whole counts as read and a file printed in part (a line range, the matching lines)
 * counts as a partial read. Anything this parser cannot read literally — a pipe, a redirection, a
 * second command, a substitution, a variable or a glob in the path — is not a read and is
 * ignored: guessing wrong here would let a write overwrite a file the model never saw.
 */

export interface BashReadSource {
  /** The path as the command spelled it, without quotes. */
  path: string;
  /** True when the command printed the whole file. */
  whole: boolean;
}

/** A word that names one file: no glob, no variable, no substitution, no home shortcut. */
const CONCRETE_PATH = /^[^\s'"`$*?<>|&;()[\]{}~!#\\]+$/;
/** A Windows path spelled with backslashes; a backslash before a space or a quote is an escape. */
const WINDOWS_PATH = /^[A-Za-z]:[\\/][^\s'"`$*?<>|&;()[\]{}~!#]+$/;
/** Anything that composes, redirects or substitutes: the command is then not read literally. */
const COMPOSED = /[|<>;&()`$*?[\]{}~!#\r\n]|\$\(/;

/** Flags of the whole-file viewers that take no separate value. */
const CAT_FLAGS = new Set([
  "-n", "-b", "-A", "-s", "-E", "-T", "-v", "-u",
  "--number", "--number-nonblank", "--show-all", "--squeeze-blank", "--show-ends", "--show-tabs",
  "--show-nonprinting", "--unbuffered",
]);
const GREP_FLAGS = new Set([
  "-i", "-n", "-v", "-c", "-w", "-x", "-s", "-h", "-H", "-E", "-F", "-G", "-P",
  "--ignore-case", "--line-number", "--invert-match", "--count", "--word-regexp", "--line-regexp",
  "--extended-regexp", "--fixed-strings", "--basic-regexp", "--perl-regexp",
  "--no-filename", "--with-filename",
]);
/** `sed`'s print script: `10p` or `1,10p`. */
const SED_PRINT = /^\d+(?:,\d+)?p$/;

/** Split a command into words with quotes removed; a backslash is literal (Windows paths). */
function words(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) out.push(current);
      current = "";
      started = false;
      continue;
    }
    current += char;
    started = true;
  }
  if (started) out.push(current);
  return out;
}

function isConcretePath(word: string | undefined): word is string {
  if (!word || word.startsWith("-")) return false;
  return CONCRETE_PATH.test(word) || WINDOWS_PATH.test(word);
}

/** The positional words of a command whose flags are all in `flags` (none takes a value). */
function positionalAfter(list: readonly string[], flags: ReadonlySet<string>): string[] | null {
  const out: string[] = [];
  for (const word of list) {
    if (word.startsWith("-")) {
      if (!flags.has(word)) return null;
      continue;
    }
    out.push(word);
  }
  return out;
}

function parseWholeViewer(list: readonly string[]): BashReadSource[] | null {
  const head = list[0];
  if (head === "cat" || head === "type") {
    const files = positionalAfter(list.slice(1), CAT_FLAGS);
    if (!files || files.length === 0 || !files.every(isConcretePath)) return null;
    return files.map((path) => ({ path, whole: true }));
  }
  if (head === "nl") {
    // `nl` flags that take a value (`-w 4`, `-s ':'`) are refused rather than guessed; only letter
    // flags such as `-ba` are read as flags.
    const rest = list.slice(1);
    if (rest.some((word) => word.startsWith("-") && !/^-[A-Za-z]+$/.test(word))) return null;
    const files = rest.filter((word) => !word.startsWith("-"));
    if (files.length !== 1 || !isConcretePath(files[0])) return null;
    return [{ path: files[0], whole: true }];
  }
  return null;
}

function parseHeadTail(list: readonly string[]): BashReadSource[] | null {
  const head = list[0];
  if (head !== "head" && head !== "tail") return null;
  let count = false;
  const files: string[] = [];
  for (let at = 1; at < list.length; at += 1) {
    const word = list[at] ?? "";
    if (word === "-n" || word === "--lines") {
      if (count) return null;
      count = true;
      at += 1; // the count itself, whatever it is
      continue;
    }
    if (/^-\d+$/.test(word) || /^--lines=\d+$/.test(word)) {
      if (count) return null;
      count = true;
      continue;
    }
    if (word.startsWith("-")) return null;
    files.push(word);
  }
  if (files.length !== 1 || !isConcretePath(files[0])) return null;
  return [{ path: files[0], whole: false }];
}

function parseSedPrint(list: readonly string[]): BashReadSource[] | null {
  if (list[0] !== "sed") return null;
  let quiet = false;
  let script: string | null = null;
  const files: string[] = [];
  for (let at = 1; at < list.length; at += 1) {
    const word = list[at] ?? "";
    if (word === "-n" || word === "--quiet" || word === "--silent") {
      quiet = true;
      continue;
    }
    if (word === "-e" || word === "--expression") {
      const value = list[at + 1];
      if (script !== null || value === undefined) return null;
      script = value;
      at += 1;
      continue;
    }
    if (word.startsWith("-")) return null;
    if (script === null) script = word;
    else files.push(word);
  }
  if (!quiet || script === null || !SED_PRINT.test(script)) return null;
  if (files.length !== 1 || !isConcretePath(files[0])) return null;
  return [{ path: files[0], whole: false }];
}

function parseGrep(list: readonly string[]): BashReadSource[] | null {
  if (list[0] !== "grep") return null;
  const positional = positionalAfter(list.slice(1), GREP_FLAGS);
  // A pattern and one file: what was printed is the matching lines, never the whole file.
  if (!positional || positional.length !== 2 || !isConcretePath(positional[1])) return null;
  return [{ path: positional[1], whole: false }];
}

/**
 * The files a command printed. One simple command only; an empty list means nothing here can be
 * read as a read.
 */
export function collectBashReadSources(command: string): BashReadSource[] {
  const text = String(command ?? "");
  if (!text.trim() || COMPOSED.test(text) || /\\\s/.test(text)) return [];
  const list = words(text);
  if (list.length < 2) return [];
  return parseWholeViewer(list) ?? parseHeadTail(list) ?? parseSedPrint(list) ?? parseGrep(list) ?? [];
}
