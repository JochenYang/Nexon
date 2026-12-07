import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Nexon's own prompt for the terminals it starts: the folder, the Git branch when there is one,
 * and a marker to type after, each in its own colour. It is given to the shell as it starts, so
 * nothing on the machine is changed: the shell's own profile still loads first, and the prompt
 * goes away with the terminal. A shell that cannot take one (cmd, WSL's own shells) keeps its own.
 *
 * The colours are the app's own (see `--color-pen-orange` and `--color-pen-green` in the page's
 * theme), as true-colour escapes: the folder in orange, the branch in the foreground colour, the
 * marker in green.
 */

const RESET = "\u001b[0m";
/** Foreground, 24-bit: `\e[38;2;r;g;bm`. */
const fg = (hex: string) => {
  const value = hex.replace("#", "");
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  return `\u001b[38;2;${r};${g};${b}m`;
};

export const PROMPT_COLOURS = {
  folder: fg("#d4560a"),
  /** The branch is drawn dimmer than the folder, the way a caption reads under a title. */
  branch: "\u001b[38;5;245m",
  marker: fg("#0b8f47"),
  bold: "\u001b[1m",
  reset: RESET,
} as const;

/** The PowerShell prompt: the function the shell calls before every prompt line. */
export const POWERSHELL_PROMPT = String.raw`
function global:prompt {
  $folder = Split-Path -Leaf (Get-Location).Path
  if ([string]::IsNullOrEmpty($folder)) { $folder = (Get-Location).Path }
  $branch = ""
  if (Get-Command git -ErrorAction SilentlyContinue) {
    # Git writes to stderr when the folder is not a repository. Under a profile that made errors
    # fatal (ErrorActionPreference set to Stop), Windows PowerShell 5.1 turns a native command's
    # stderr into a terminating error, which would make every prompt line fail outside a repository.
    # The preference is relaxed for this one call and put back afterwards.
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $branch = (& git rev-parse --abbrev-ref HEAD 2>$null)
      if ($LASTEXITCODE -ne 0) { $branch = "" }
    } catch { $branch = "" }
    finally { $ErrorActionPreference = $previous }
  }
  $branch = ($branch -join "").Trim()
  $o = [char]27
  $text = "$o[38;2;212;86;10m $folder $o[0m"
  if ($branch -ne "") { $text += " $o[38;5;245m$branch$o[0m" }
  # The marker is a string on purpose: a [char] next to `+` is added as a number, not joined.
  $text + " $o[38;2;11;143;71m" + [string][char]0x276F + "$o[0m "
}
`.trim();

/** The bash prompt: `PROMPT_COMMAND` sets PS1 before every prompt line. The profile files are read
 *  first, because a shell started with `--rcfile` is not a login shell and would skip them.
 *
 *  Two things keep a folder's or a branch's name from running as a command. Bash expands a prompt
 *  string a second time when it shows it (parameter expansion and command substitution, unless
 *  `promptvars` is off), so a folder called `$(...)` would otherwise run that on every prompt. The
 *  option is turned off here, and the name is escaped as well, so either alone is enough.
 *
 *  The script is one line per array entry on purpose. Bash's own braces-and-dollar syntax reads to
 *  TypeScript as a template placeholder, so a template literal cannot hold it unchanged; and a
 *  backtick cannot appear in one at all. */
export const BASH_PROMPT = [
  "for f in /etc/profile \"$HOME/.bash_profile\" \"$HOME/.bash_login\" \"$HOME/.profile\"; do",
  "  [ -r \"$f\" ] && . \"$f\"",
  "done",
  "# The prompt shows names as they are written; it never expands what is in them.",
  "shopt -u promptvars",
  "__nexon_prompt() {",
  "  local folder branch",
  "  folder=\"$(basename \"$PWD\")\"",
  "  branch=\"$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)\"",
  "  # A prompt string is read once more by bash before it is printed. The characters it would act",
  "  # on (a backslash that starts an escape, a dollar that starts an expansion, a backtick that",
  "  # starts a substitution) each get a backslash in front, so they are printed as they are.",
  "  folder=\"$(printf '%s' \"$folder\" | sed -e 's/[\\\\$`]/\\\\&/g')\"",
  "  branch=\"$(printf '%s' \"$branch\" | sed -e 's/[\\\\$`]/\\\\&/g')\"",
  "  PS1='\\[\\e[38;2;212;86;10m\\]'\"$folder\"'\\[\\e[0m\\]'",
  "  if [ -n \"$branch\" ]; then PS1+='\\[\\e[38;5;245m\\]'\"$branch\"'\\[\\e[0m\\] '; fi",
  "  PS1+=' \\[\\e[38;2;11;143;71m\\e[1m\\]❯\\[\\e[0m\\] '",
  "}",
  "PROMPT_COMMAND=__nexon_prompt",
].join("\n");

/** Where the temporary folders for the prompt's start-up file are kept, and how their names begin.
 *  The prefix is specific on purpose: anything else in the temp directory that happens to start
 *  with "nexon-prompt" (another tool's, a test's) must not be swept up with the stale ones. */
const PROMPT_DIR_PREFIX = "nexon-prompt-rc-";

/**
 * Removes the start-up files earlier runs left behind. The desktop stops the service with a kill
 * that runs no exit handlers, so a run that used a bash terminal leaves its folder in the temp
 * directory; the next run that needs one takes them away first. A folder whose owner is still
 * running is left alone: its shell may not have read the file yet, and bash holds no claim on the
 * file once it has, so "in use" cannot be told from the file itself — only from who owns the
 * folder. A failure to remove is not an error here.
 */
function sweepOldPromptDirs(keep: string): void {
  const root = os.tmpdir();
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(PROMPT_DIR_PREFIX)) continue;
    const folder = path.join(root, name);
    if (path.resolve(folder) === path.resolve(keep)) continue;
    if (ownerIsRunning(name)) continue;
    try {
      fs.rmSync(folder, { recursive: true, force: true });
    } catch {
      // In use by another run, or already going: nothing more to do about it here.
    }
  }
}

/**
 * Whether the folder's name names a process that is still running. A folder of the older shape
 * (the six random characters alone) names nobody, so it counts as left behind.
 */
function ownerIsRunning(name: string): boolean {
  const owner = Number.parseInt(name.slice(PROMPT_DIR_PREFIX.length), 10);
  if (!Number.isInteger(owner) || owner <= 0) return false;
  if (owner === process.pid) return true;
  try {
    process.kill(owner, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and belongs to another account.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The folder for the file bash reads at start-up; one per process, removed when it ends. */
let rcFile: string | null = null;

function bashRc(): string {
  if (rcFile) return rcFile;
  // The folder carries this process's id, so another Nexon can tell a file still in use from one
  // an earlier run left behind.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${PROMPT_DIR_PREFIX}${process.pid}-`));
  rcFile = path.join(dir, "prompt.sh");
  fs.writeFileSync(rcFile, BASH_PROMPT, { encoding: "utf8", mode: 0o600 });
  sweepOldPromptDirs(dir);
  process.once("exit", () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // A temp folder that is already gone needs no removing.
    }
  });
  return rcFile;
}

/**
 * How a shell is started so that it shows Nexon's prompt: the same executable, with the prompt
 * added the way that shell takes one. A shell that takes none, or when `on` is false, is returned
 * as it is.
 */
export function withPrompt(shell: { file: string; args: string[]; kind: string }, on = true): { file: string; args: string[] } {
  if (!on) return shell;
  if (shell.kind === "powershell") {
    // -NoExit keeps the session interactive once the command that defines the prompt has run; the
    // profile has loaded by then, so the user's own prompt theme is replaced, not merged.
    return { file: shell.file, args: [...shell.args, "-NoExit", "-Command", POWERSHELL_PROMPT] };
  }
  if (shell.kind === "bash") {
    // bash reads `--rcfile` only when it is started without `-l`: a login shell would read the
    // profile files and skip it. The rc file reads the profile files by hand first, so the user's
    // own settings still apply, and only the prompt is replaced afterwards.
    return { file: shell.file, args: ["--rcfile", bashRc()] };
  }
  return shell;
}
