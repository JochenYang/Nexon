/** The permission modes of a session, and what each does to a bash command. */

import fs from "node:fs";
import path from "node:path";

export type PermissionMode = "plan" | "confirm" | "autonomous" | "full";

export const MODES: PermissionMode[] = ["plan", "confirm", "autonomous", "full"];

export interface Verdict {
  action: "allow" | "ask" | "deny";
  /** A code the page translates, never a sentence. */
  reason?: "plan" | "outside" | "confirm" | "network" | "credential" | "broad";
}

export interface CommandFacts {
  mutating: boolean;
  outside: boolean;
  /** The command reaches the network: a read for the folder, a write for the world. */
  network: boolean;
  /** The command reads a credential store or a private key. */
  credential: boolean;
  /** The command reads more than its text names: a glob, a recursive search, history, the environment. */
  broadRead: boolean;
}

/** Commands that only read when their arguments are harmless too. */
const READ_ONLY = new Set([
  "ls", "ll", "la", "cat", "head", "tail", "less", "more", "grep", "rg", "ag", "pwd", "echo",
  "printf", "wc", "which", "where", "type", "file", "stat", "du", "df", "tree", "printenv", "ps",
  "top", "uname", "whoami", "id", "nl", "od", "md5sum", "shasum",
  "sha256sum", "sort", "uniq", "cut", "tr", "rev", "fold", "paste", "comm", "join", "diff", "cmp",
  "basename", "dirname", "realpath", "readlink", "true", "false", "test", "jq", "yq", "date", "tree",
]);

/** The flags a read-only tool may carry. Anything else is a change: a long option can hide a program or a file. */
const SAFE_FLAGS: Record<string, Set<string>> = {
  sort: new Set(["-n", "-r", "-u", "-k", "-t", "-b", "-f", "-h", "-R", "-V", "-c", "-M", "-S", "-s",
    "--numeric-sort", "--reverse", "--unique", "--key", "--field-separator", "--parallel", "--stable",
    "--human-numeric-sort", "--version-sort", "--check", "--merge", "--ignore-case", "--dictionary-order"]),
  rg: new Set(["-n", "-i", "-l", "-c", "-w", "-x", "-v", "-e", "-g", "-t", "-T", "-j", "-C", "-A", "-B",
    "--line-number", "--ignore-case", "--count", "--files-with-matches", "--glob", "--type", "--max-count",
    "--context", "--after-context", "--before-context", "--color", "--no-heading", "--with-filename",
    "--only-matching", "--quiet", "--json", "--hidden", "--no-ignore", "--fixed-strings", "--word-regexp",
    "--line-regexp", "--invert-match", "--count-matches", "--sort", "--sortr"]),
  fd: new Set(["-H", "-I", "-u", "-t", "-e", "-E", "-g", "-d", "-l", "-a", "-p", "-s", "-X",
    "--hidden", "--no-ignore", "--type", "--extension", "--exclude", "--glob", "--max-depth",
    "--list-details", "--absolute-path", "--type-add", "--size", "--changed-within"]),
};

function unsafeFlag(name: string, args: string[]): boolean {
  const safe = SAFE_FLAGS[name];
  if (!safe) return false;
  return args.some((arg) => {
    if (!arg.startsWith("-")) return false;
    if (safe.has(arg)) return false;
    return !safe.has(arg.split("=")[0]);
  });
}

/** Anything that can run another command is a change, whatever its name suggests. */
const INTERPRETER = new Set([
  "sh", "bash", "zsh", "fish", "cmd", "powershell", "pwsh", "env", "eval", "exec", "source", ".",
  "xargs", "awk", "gawk", "perl", "ruby", "php", "node", "python", "python3", "pip", "uv", "make",
]);

const GIT_READ = new Set(["status", "log", "diff", "show", "branch", "remote", "rev-parse", "ls-files", "describe", "shortlog", "blame"]);

/** Built-in tools whose whole job is to reach the network: their label is judged as a network read. */
const NETWORK_TOOLS = new Set(["fetch", "websearch"]);

/**
 * Files that hold credentials or private keys. Reading one is refused in every
 * mode, `full` included: a key that reaches the model can be echoed into a URL
 * on its next call. Matched on the last path segment only, so a project file
 * called `mycredentials.json` is not caught and prose never is.
 */
const CREDENTIAL_FILE = /(?:^|[\\/])(?:credentials\.json|\.git-credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc|\.envrc|id_(?:rsa|dsa|ecdsa|ed25519)|\.env(?:\.[^\\/]*)?|[^\\/]*\.(?:pem|key|p12|pfx|keystore|jks))$|\.aws[\\/]credentials$/i;

/** The command word of one segment and its arguments, with leading `VAR=value` assignments dropped. */
function commandWords(segment: string): { name: string; args: string[] } {
  const list = words(segment);
  while (list.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[0])) list.shift();
  if (!list.length) return { name: "", args: [] };
  return { name: list[0].replace(/\\/g, "").replace(/^.*[\\/]/, "").toLowerCase(), args: list.slice(1) };
}

/** The path an argument points at, or "" when it is not path-shaped. */
function argumentPath(argument: string): string {
  if (argument.startsWith("-")) {
    const at = argument.indexOf("=");
    if (at >= 0) return argument.slice(at + 1);
    const attached = argument.match(/^-[A-Za-z]+(.+)$/);
    return attached && /[\\/]/.test(attached[1]) ? attached[1] : "";
  }
  const at = argument.indexOf("=");
  const named = /^[A-Za-z_][A-Za-z0-9_]*=/.test(argument);
  return named && at >= 0 ? argument.slice(at + 1) : argument;
}

/**
 * Files a command reads through `<`. `<<` and `<<<` are heredocs, not paths, and
 * a `<` inside quotes is text: `echo "see < .env"` reads nothing. An optional
 * descriptor (`0<`, `2<`) is already behind the `<` when the scan reaches it.
 */
function inputTargets(command: string): string[] {
  const targets: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote) {
      if (char === "\\" && quote === '"') i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "\\") { i++; continue; }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (char !== "<") continue;
    if (command[i + 1] === "<") {
      while (command[i + 1] === "<") i++;
      continue;
    }
    let at = i + 1;
    while (at < command.length && /\s/.test(command[at])) at++;
    const open = command[at];
    if (open === "'" || open === '"') {
      const close = command.indexOf(open, at + 1);
      if (close < 0) break;
      targets.push(command.slice(at + 1, close));
      i = close;
      continue;
    }
    let end = at;
    while (end < command.length && !/[\s;&|]/.test(command[end])) end++;
    if (end > at) targets.push(command.slice(at, end));
    i = end - 1;
  }
  return targets;
}

/** Templates that ship with a project: they hold names, not keys. */
const CREDENTIAL_TEMPLATE = /\.env\.(?:example|sample|template|dist)$/i;

/**
 * Whether a path names a file that holds a credential. Shared with the change card, which names
 * such a file but never shows what is in it.
 */
export function isCredentialPath(value: string): boolean {
  // Trailing punctuation belongs to the shell or to the surrounding `$( )`, not to the file name.
  const candidate = value.replace(/[)\]}'",;]+$/, "").trim();
  if (!candidate || CREDENTIAL_TEMPLATE.test(candidate)) return false;
  // The name has to start a path segment, so prose that merely mentions `.env` is not a read.
  return CREDENTIAL_FILE.test(candidate);
}

/** The paths one argument names: the value itself, and git's `rev:path` right-hand side. */
function credentialPaths(argument: string): string[] {
  const value = argumentPath(argument);
  const out = [value];
  const rev = /^[^:\s]+:(.+)$/.exec(value);
  if (rev) out.push(rev[1]);
  return out;
}

/** Tokens that could be a path inside a piece of code: quotes, brackets and operators separate them. */
const CODE_TOKEN = /[^\s"'`=()[\]{};,|&<>]+/g;

/** Whether an argument is the label a built-in tool receives: a JSON plain object, not shell text. */
function isJsonObjectLabel(argument: string): boolean {
  if (!argument.startsWith("{")) return false;
  try {
    const parsed: unknown = JSON.parse(argument);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * The raw label text of a built-in tool. `words()` removes quotes, which would turn valid JSON
 * into non-JSON, so take the text from the first `{` to the end of the segment, minus an optional
 * shell quote that wrapped the whole label.
 */
function rawJsonLabel(segment: string): string {
  const at = segment.indexOf("{");
  if (at < 0) return "";
  return segment.slice(at).trim().replace(/["']\s*$/, "");
}

/** Whether a command reads a credential file, through an argument or a `<` redirect. */
function readsCredential(text: string): boolean {
  if (inputTargets(text).some(isCredentialPath)) return true;
  return segments(text).some((segment) => {
    const { name, args } = commandWords(segment);
    // A built-in tool's argument is a JSON object (its label), not a path: a page that ends in
    // `.env` is not a credential read. A shell command that happens to be named `fetch` is not
    // exempt, and neither is a non-JSON label such as a brace expansion (`{.env,x}`).
    if (NETWORK_TOOLS.has(name) && isJsonObjectLabel(rawJsonLabel(segment))) return false;
    if (args.some((arg) => credentialPaths(arg).some(isCredentialPath))) return true;
    // An interpreter's arguments are code that can read any file, and a substitution hides its own
    // command: there a credential file named anywhere in the text is a read attempt. A network
    // tool whose label is not a JSON object is shell text, so the same scan applies.
    if (!INTERPRETER.has(name) && !NETWORK_TOOLS.has(name) && !/\$\(|`/.test(segment)) return false;
    return (segment.match(CODE_TOKEN) ?? []).some(isCredentialPath);
  });
}

/** Whether a segment is one of the built-in network tools. */
function isNetworkSegment(segment: string): boolean {
  return NETWORK_TOOLS.has(commandWords(segment).name);
}

/** Commands whose output is file content: a glob in their arguments can pull in a file the text never named. */
const CONTENT_READERS = new Set([
  "cat", "head", "tail", "less", "more", "nl", "od", "sort", "uniq", "cut", "tr", "rev", "fold",
  "paste", "comm", "join", "diff", "cmp", "jq", "yq",
]);

/** Searchers: their first positional argument is the pattern, the rest are paths. */
const SEARCHERS = new Set(["grep", "rg", "ag"]);

/** Flags that make a search walk the tree, or reach the files a plain search hides. */
const BROAD_FLAGS: Record<string, Set<string>> = {
  grep: new Set(["-r", "-R", "--recursive", "--dereference-recursive"]),
  rg: new Set(["--hidden", "--no-ignore", "--unrestricted", "-u", "-uu", "-uuu"]),
  ag: new Set(["--hidden", "--no-ignore", "--unrestricted", "-u"]),
};

/** Brace expansion (`{.env,README.md}`) expands exactly like a glob. */
const GLOB_META = /[*?[\]{}]/;

/** A flag that may carry its value attached (`--directories=recurse`). */
function hasFlag(args: string[], flag: string): boolean {
  return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}

/** Whether a resolved path stays inside the session folder, judged without touching the disk. */
function isInsideFolder(value: string, cwd: string): boolean {
  const root = path.resolve(cwd);
  const full = path.resolve(root, value);
  return full.toLowerCase() === root.toLowerCase()
    || full.toLowerCase().startsWith(root.toLowerCase() + path.sep);
}

/** Whether a path argument names a folder: by shape, or by asking the disk when the shape says nothing. */
function isDirectoryish(value: string, cwd?: string): boolean {
  if (value === "." || value === ".." || value === "~" || value.endsWith("/") || value.endsWith("\\")) return true;
  // Only the session folder's own disk is inspected: `statSync` is blocking, and a quoted UNC /
  // network path or a path outside the folder could stall the event loop for a long time. Those
  // are judged by shape alone (and the caller's `outside` check covers the rest).
  if (!cwd) return false;
  if (value.startsWith("\\\\") || value.startsWith("//")) return false;
  if (!isInsideFolder(value, cwd)) return false;
  try {
    return fs.statSync(path.resolve(cwd, value)).isDirectory();
  } catch {
    return false;
  }
}

/** A combined short flag (`-rn`) carries the same letters as `-r -n`. */
function hasShortLetter(argument: string, letters: string): boolean {
  return /^-[A-Za-z]+$/.test(argument) && [...argument.slice(1)].some((letter) => letters.includes(letter));
}

/**
 * Git's own options come before the subcommand: `git --no-pager log -p` is still `log`, and reading
 * `args[0]` as the subcommand would let the whole history through as an unknown command. Options
 * that take a separate value swallow the next argument.
 */
const GIT_GLOBAL_WITH_VALUE = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path",
]);

/**
 * Git's own options that decide what git will run or where it will look: `-c key=value` (a config
 * key such as `core.fsmonitor`, `diff.external`, `core.sshCommand` or an `alias` makes git execute
 * a program), `--config-env` (the same, from the environment), `--exec-path` (a directory of
 * `git-<sub>` programs), and the ones that move the repository or the work tree. The command text
 * cannot say what they will do, so a git call carrying one is a change outside the folder: `plan`
 * refuses it and every other mode asks.
 */
const GIT_UNSAFE_GLOBAL = ["--config-env", "--exec-path", "--git-dir", "--work-tree", "--namespace", "--super-prefix"];

function gitUnsafeGlobal(argument: string): boolean {
  // `-c key=value` and the attached `-ckey=value`.
  if (argument === "-c" || /^-c[^\s-]/.test(argument)) return true;
  return GIT_UNSAFE_GLOBAL.some((flag) => argument === flag || argument.startsWith(`${flag}=`));
}

function gitArgs(args: string[]): { sub: string; rest: string[]; unsafe: boolean } {
  let index = 0;
  let unsafe = false;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "--") { index += 1; break; }
    if (!arg.startsWith("-")) break;
    if (gitUnsafeGlobal(arg)) unsafe = true;
    index += GIT_GLOBAL_WITH_VALUE.has(arg) ? 2 : 1;
  }
  return { sub: args[index] ?? "", rest: args.slice(index + 1), unsafe };
}

/**
 * `stash show` and `notes show` print content without writing; every other subcommand of the two
 * changes something. Both the read and the change are looked for anywhere in the arguments, so
 * `notes --ref=<x> show` is treated the same as `notes show`.
 */
const GIT_SUB_WRITE: Record<string, string[]> = {
  stash: ["apply", "pop", "drop", "push", "branch", "clear", "create", "store", "save", "export", "import"],
  notes: ["add", "copy", "append", "edit", "merge", "prune", "remove", "import", "export", "merge-base"],
};

function gitShowsContent(sub: string, rest: string[]): boolean {
  const writes = GIT_SUB_WRITE[sub];
  if (!writes) return false;
  return rest.includes("show") && !rest.some((arg) => writes.includes(arg));
}

/** `format-patch` options that take a value: `--stdout` after one of them is that value, not a flag. */
const FORMAT_PATCH_VALUED = ["-o", "--output-directory", "--subject-prefix", "--suffix", "--filename-max-length",
  "--reroll-count", "--start-number", "--base", "--signature", "--signature-file", "--to", "--cc", "--from",
  "--description-file", "--add-header", "--in-reply-to", "--range-diff", "--interdiff", "--commit-list-format",
  "--creation-factor"];

/** `format-patch --stdout` prints the series instead of writing it; anything else writes files. */
function formatPatchPrints(rest: string[]): boolean {
  if (!rest.includes("--stdout")) return false;
  return !rest.some((arg) => FORMAT_PATCH_VALUED.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
}

/**
 * Flags that make `git log` print a patch. `-U3` / `--unified` widen the context,
 * `-c` / `-m` / `--diff-merges` print merge diffs, and `--patch-with-*` / `--word-diff`
 * print the same content a plain `-p` would. `-m` / `-M` are not changes: they only
 * change what the patch output contains. `--binary` implies `--patch`, `-L` prints a
 * file's lines across its history, and `--remerge-diff` is `--diff-merges=remerge`.
 */
function isPatchFlag(argument: string): boolean {
  if (/^(?:-p|-u|-c|-m|-M|-U\d*|-W|--patch|--full-diff|--cc|--patch-with-raw|--binary|--remerge-diff|--unified(?:=\d+)?|--diff-merges(?:=.*)?)$/.test(argument)) {
    return true;
  }
  // A short cluster (`-pU3`, `-up`) carries the same letters as `-p -U3`. Only clusters made of the
  // patch letters count, so `-5`, `-n 5` and a pickaxe value such as `-Sapple` stay plain reads.
  if (/^-[pucmMWU0-9]*[pucmMWU][pucmMWU0-9]*$/.test(argument)) return true;
  // `-L1,5:file` and `-L 1,5:file` both dump that file's history.
  if (argument.startsWith("-L")) return true;
  return argument.startsWith("--patch-with-stat") || argument.startsWith("--word-diff");
}

/**
 * Whether a segment reads more than its text names: a glob, a recursive search,
 * a history dump or the whole environment. What such a command returns cannot be
 * judged from the command text, so it has to be approved.
 */
function isBroadSegment(segment: string, cwd?: string): boolean {
  const { name, args } = commandWords(segment);
  if (!name) return false;
  // The inherited environment carries DSNs and URLs whose names hold no KEY/SECRET/TOKEN.
  if (name === "printenv") return true;
  if (name === "git") {
    const { sub, rest } = gitArgs(args);
    // `show` and `diff` dump file content, and a committed `.env` is in there; a patching `log` does too.
    if (sub === "show" || sub === "diff") return true;
    // The same content under another name: a blob's text, a diff against the stash, a patch series,
    // a note. Reading history through one of these must not be easier than reading it through `log`.
    if (sub === "cat-file" || sub === "whatchanged" || sub === "format-patch" || gitShowsContent(sub, rest)) return true;
    if (sub !== "log") return false;
    return rest.some(isPatchFlag);
  }
  if (SEARCHERS.has(name)) {
    const broad = BROAD_FLAGS[name] ?? new Set<string>();
    if (args.some((arg) => broad.has(arg) || hasShortLetter(arg, name === "grep" ? "rRd" : "u"))) return true;
    // `grep -d` chooses what a directory argument means; `recurse` walks it.
    if (hasFlag(args, "--directories")) return true;
    // A name selector picks the files by pattern, which the text cannot enumerate.
    if (args.some((arg) => /^--(?:include|exclude|glob|iglob)=/.test(arg) || /^-g/.test(arg))) return true;
    const paths = args.filter((arg) => !arg.startsWith("-")).slice(1);
    if (paths.some((arg) => GLOB_META.test(arg))) return true;
    // `grep` reads stdin without a path; `rg` and `ag` walk the current folder instead.
    return name === "grep"
      ? paths.some((arg) => isDirectoryish(arg, cwd))
      : paths.length === 0 || paths.some((arg) => isDirectoryish(arg, cwd));
  }
  if (CONTENT_READERS.has(name)) return args.filter((arg) => !arg.startsWith("-")).some((arg) => GLOB_META.test(arg));
  return false;
}

/** Split on shell operators, respecting quotes and escapes. */
function segments(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\\") {
      current += char + (command[i + 1] ?? "");
      i++;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "#" && current.trim() === "") {
      while (i < command.length && command[i] !== "\n") i++;
      continue;
    }
    if (char === "\n" || char === ";") {
      out.push(current);
      current = "";
      continue;
    }
    if ((char === "&" || char === "|") && command[i + 1] === char) {
      out.push(current);
      current = "";
      i++;
      continue;
    }
    if (char === "|" && command[i - 1] !== ">") {
      out.push(current);
      current = "";
      continue;
    }
    if (char === "&" && command[i - 1] !== ">" && command[i - 1] !== "<"
      && command[i + 1] !== ">" && command[i + 1] !== "&") {
      out.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  out.push(current);
  return out.map((part) => part.trim()).filter(Boolean);
}

/** Words of one segment, with quotes removed. */
function words(segment: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i];
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "\\" && i + 1 < segment.length) {
      current += segment[++i];
      continue;
    }
    if (/\s/.test(char)) {
      if (current) out.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) out.push(current);
  return out;
}

function redirectTargets(command: string): string[] {
  const targets: string[] = [];
  const pattern = /(?:^|[^>])>{1,2}\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g;
  for (const match of command.matchAll(pattern)) {
    const target = match[1] ?? match[2] ?? match[3] ?? "";
    if (target && !target.startsWith("&")) targets.push(target);
  }
  // `>&word` duplicates a stream into a file; `>&2` only picks a descriptor.
  for (const match of command.matchAll(/>&\s*([^\s;&|]+)/g)) {
    const target = match[1] ?? "";
    if (target && !/^\d+$/.test(target)) targets.push(target);
  }
  // `>|word` is a clobbering redirect, not a pipe.
  for (const match of command.matchAll(/>\|\s*([^\s;&|]+)/g)) {
    const target = match[1] ?? "";
    if (target) targets.push(target);
  }
  return targets;
}

/** A path argument may be `--opt=path` or `of=path`; judge the value after the `=` only for options. */
function argumentOutside(argument: string, cwd?: string): boolean {
  if (argument.startsWith("-")) {
    const at = argument.indexOf("=");
    if (at >= 0) return pathIsOutside(argument.slice(at + 1), cwd);
    // An attached path: `-tDIR`, `-oDIR/x`, `-dDIR`, `-CDIR`.
    const attached = argument.match(/^-[A-Za-z]+(.+)$/);
    if (attached && /[\\/]/.test(attached[1])) return pathIsOutside(attached[1], cwd);
    return false;
  }
  const at = argument.indexOf("=");
  const named = /^[A-Za-z_][A-Za-z0-9_]*=/.test(argument);
  return pathIsOutside(named && at >= 0 ? argument.slice(at + 1) : argument, cwd);
}

function pathIsOutside(target: string, cwd?: string): boolean {
  if (!target) return false;
  if (target.startsWith("~") || target.startsWith("$") || target.includes("`")) return true;
  const absolute = path.isAbsolute(target) || /^[A-Za-z]:[\\/]/.test(target) || /^\/(?!\/)/.test(target);
  if (absolute) {
    if (!cwd) return true;
    const root = path.resolve(cwd).toLowerCase();
    const full = path.resolve(target).toLowerCase();
    return full !== root && !full.startsWith(root + path.sep);
  }
  return /(^|[\\/])\.\.([\\/]|$)/.test(target);
}

/** What one segment would change; network and credential reads are judged on the whole command. */
interface SegmentFacts {
  mutating: boolean;
  outside: boolean;
}

/** What one segment would change, from its words. */
function segmentFacts(segment: string, cwd: string | undefined): SegmentFacts {
  const raw = segment;
  if (/\$\(|`|<\(|>\(/.test(raw)) return { mutating: true, outside: true };
  const { name, args } = commandWords(segment);
  if (!name) return { mutating: false, outside: false };

  // A variable or ANSI-C quote can hide any flag or path; the text cannot be trusted.
  if (args.some((arg) => arg.includes("$") || arg.includes("`"))) {
    return { mutating: true, outside: true };
  }
  if (INTERPRETER.has(name)) return { mutating: true, outside: true };
  const argOutside = args.some((arg) => argumentOutside(arg, cwd));
  if (unsafeFlag(name, args)) return { mutating: true, outside: argOutside };
  if (name === "find" || name === "fd") {
    const teeth = args.some((arg) => /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)/.test(arg)
      || arg === "-exec" || arg === "-execdir" || arg === "-ok"
      || (name === "fd" && (arg === "-x" || arg === "-X" || /^-[xX]/.test(arg) || arg.startsWith("--exec"))));
    return { mutating: teeth, outside: argOutside };
  }
  if (name === "sed") return { mutating: true, outside: argOutside };
  if (name === "git") {
    const { sub, rest, unsafe } = gitArgs(args);
    // A git option that chooses a program to run, or moves the repository, is not something the
    // command text can be judged by: the call is a change outside the folder.
    if (unsafe) return { mutating: true, outside: true };
    const safeBranch = new Set(["-a", "-r", "-v", "-vv", "--list", "--show-current", "--format", "--contains",
      "--merged", "--no-merged", "--column", "--sort", "--points-at", "--verbose"]);
    if (sub === "branch") {
      const unsafeBranch = rest.some((arg) => arg.startsWith("-") && !safeBranch.has(arg) && !safeBranch.has(arg.split("=")[0]));
      return { mutating: unsafeBranch || rest.some((arg) => !arg.startsWith("-")), outside: argOutside };
    }
    if (sub === "remote") {
      return { mutating: rest.some((arg) => arg !== "-v" && arg !== "--verbose"), outside: argOutside };
    }
    // `-m` / `-M` are patch-output options for `log` / `show` (rename detection, merge diffs), not
    // changes: a change is still judged by the subcommand and the flags that write.
    const writes = ["-D", "-d", "--delete", "--move", "--force"].some((flag) => rest.includes(flag))
      || rest.some((arg) => arg.startsWith("--output"));
    // Printing history is not a change, whichever subcommand does it; `isBroadSegment` is what makes
    // such a read ask. Without this, `cat-file` would be a "change" and `autonomous` would allow it.
    const reads = GIT_READ.has(sub)
      || sub === "cat-file" || sub === "whatchanged"
      || gitShowsContent(sub, rest)
      || (sub === "format-patch" && formatPatchPrints(rest));
    // `git config` writes a file git reads later: `--global` / `--system` are outside the folder, and
    // a local `core.fsmonitor` is the same channel one command later.
    return { mutating: !reads || writes, outside: argOutside || sub === "config" };
  }
  if (name === "date") {
    return { mutating: args.some((arg) => arg === "-s" || /^-s./.test(arg) || arg.startsWith("--set")), outside: false };
  }
  if (name === "sort" || name === "tree") {
    return {
      mutating: args.some((arg) => arg === "-o" || /^-o./.test(arg) || arg.startsWith("--output")
        || arg.startsWith("--compress-program")),
      outside: argOutside,
    };
  }
  if (name === "yq") return { mutating: args.includes("-i") || args.includes("--inplace"), outside: argOutside };
  if (name === "uniq") {
    return { mutating: args.filter((arg) => !arg.startsWith("-")).length > 1, outside: argOutside };
  }
  if (name === "cd" || name === "pushd") {
    const operands = args.filter((arg) => arg !== "--");
    const target = operands.find((arg) => !arg.startsWith("-")) ?? "";
    return { mutating: false, outside: operands.includes("-") || pathIsOutside(target, cwd) };
  }
  if (name === "popd") return { mutating: false, outside: false };

  if (!READ_ONLY.has(name)) return { mutating: true, outside: argOutside };
  return { mutating: false, outside: argOutside };
}

/** What a command would change. Unknown commands count as changes. */
export function inspectCommand(command: string, cwd?: string): CommandFacts {
  const text = String(command ?? "").trim();
  if (!text) return { mutating: false, outside: false, network: false, credential: false, broadRead: false };
  // Judged on the raw text, before any early return: a credential read hidden inside `$( )` counts.
  const credential = readsCredential(text);
  const parts = segments(text);
  const network = parts.some(isNetworkSegment);
  const broadRead = parts.some((part) => isBroadSegment(part, cwd));
  if (/\$\(|`|<\(|>\(/.test(text)) return { mutating: true, outside: true, network, credential, broadRead };
  // An inline `GIT_*=value` assignment is git's own configuration channel: `GIT_CONFIG_COUNT`,
  // `GIT_CONFIG_PARAMETERS`, `GIT_EXEC_PATH`, `GIT_DIR` and their kind make git run a program or look
  // somewhere else. `commandWords` drops the assignments before a segment is classified, a wrapper
  // (`( … )`, `!`, `time`, `nice`) hides the command word, and Windows environment names are not
  // case-sensitive — so the whole command is scanned, wherever the assignment sits.
  if (/(?:^|[^\w])git_[a-z0-9_]*=/i.test(text)) return { mutating: true, outside: true, network, credential, broadRead };
  const redirects = redirectTargets(text);
  const inputs = inputTargets(text);
  let mutating = false;
  // A file read through `<` is a read like any other: `cat </etc/passwd` reaches outside the folder.
  let outside = [...redirects, ...inputs].some((target) => pathIsOutside(target, cwd));
  if (redirects.length) mutating = true;
  for (const segment of parts) {
    const facts = segmentFacts(segment, cwd);
    if (facts.mutating) mutating = true;
    if (facts.outside) outside = true;
  }
  return { mutating, outside, network, credential, broadRead };
}

/** What the mode does with a command. */
export function decide(command: string, mode: PermissionMode, cwd?: string): Verdict {
  const facts = inspectCommand(command, cwd);
  // A credential store is never handed to the model, whatever the mode.
  if (facts.credential) return { action: "deny", reason: "credential" };
  if (mode === "full") return { action: "allow" };
  // A network read is a read for the folder and a write for the world: plan and confirm ask.
  if (facts.network && (mode === "plan" || mode === "confirm")) return { action: "ask", reason: "network" };
  if (!facts.mutating) {
    // A glob, a recursive search or a history dump returns whatever it finds, so what it read cannot
    // be judged from the command text.
    if (facts.broadRead) return { action: "ask", reason: "broad" };
    // A read that leaves the folder can carry the folder's contents out with it.
    return facts.outside ? { action: "ask", reason: "outside" } : { action: "allow" };
  }
  if (mode === "plan") return { action: "deny", reason: "plan" };
  if (mode === "autonomous") return facts.outside ? { action: "ask", reason: "outside" } : { action: "allow" };
  return { action: "ask", reason: "confirm" };
}

/**
 * What the mode does with one built-in tool call. The read-only three never
 * change anything, so they run in every mode except when their `path` names a
 * credential file; `write` and `edit` follow the mode's own rule for a change.
 * An unknown name is refused: the caller only reaches this with a built-in, so
 * a name outside the set is a bug or a hallucination, not something to allow.
 */
export function decideBuiltinTool(
  name: string,
  args: unknown,
  mode: PermissionMode,
  cwd?: string,
): Verdict {
  void cwd;
  const row = args && typeof args === "object" && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {};
  if (name === "read" || name === "grep" || name === "find" || name === "session_search") {
    const target = typeof row.path === "string" ? row.path : "";
    if (target && isCredentialPath(target)) return { action: "deny", reason: "credential" };
    return { action: "allow" };
  }
  if (name === "write" || name === "edit" || name === "schedule") {
    if (mode === "plan") return { action: "deny", reason: "plan" };
    if (mode === "confirm") return { action: "ask", reason: "confirm" };
    return { action: "allow" };
  }
  return { action: "deny" };
}
