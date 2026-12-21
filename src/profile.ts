import os from "node:os";
import path from "node:path";

/**
 * Named state profiles.
 *
 * A profile isolates every file Nexon keeps under its home folder (`sessions`, `settings.json`,
 * `memory`, ...). The base folder stays `NEXON_HOME` (or `~/.nexon`) exactly as before, so a run
 * without a profile is byte-for-byte compatible with older builds. With a profile, the home is
 * `<base>/profiles/<profile-key>`; the key is lowercased so `Test` and `test` name the same
 * profile on every file system (Windows and macOS fold case; Linux would otherwise split them).
 *
 * Validation is deliberately strict because the value becomes a path segment: slashes, traversal
 * segments, absolute paths, control/Windows-forbidden characters, trailing dots/spaces and
 * Windows device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9 — also with an extension such as
 * `CON.txt`) are refused. An invalid value never falls back to the default profile: `nexonHome()`
 * and `resolveNexonHome()` throw `ProfileError`, so a mistyped `NEXON_PROFILE` cannot silently
 * read or write the default state.
 */

export const PROFILE_ENV = "NEXON_PROFILE";
export const PROFILE_FLAG = "--profile";
export const PROFILE_DIR = "profiles";
export const PROFILE_NAME_MAX_LENGTH = 64;

export class ProfileError extends Error {
  readonly code: string;

  constructor(message: string, code = "invalid-profile") {
    super(message);
    this.name = "ProfileError";
    this.code = code;
  }
}

export type ProfileNameCheck =
  | { ok: true; name: string; key: string }
  | { ok: false; error: string };

/** Windows reserves these device names case-insensitively, with or without an extension. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
/** One safe path segment: starts with a letter/digit, then letters, digits, dot, dash, underscore. */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function fail(error: string): ProfileNameCheck {
  return { ok: false, error };
}

/**
 * Validate and normalise a profile name. Leading/trailing whitespace is trimmed; the accepted
 * `name` is the trimmed original and `key` is its case-folded directory name.
 */
export function validateProfileName(raw: unknown): ProfileNameCheck {
  if (typeof raw !== "string") return fail("A profile name must be a string.");
  const name = raw.trim();
  if (name === "") return fail("A profile name must not be empty.");
  if (name.length > PROFILE_NAME_MAX_LENGTH) {
    return fail(`A profile name may be at most ${PROFILE_NAME_MAX_LENGTH} characters.`);
  }
  if (name === "." || name === "..") return fail("A profile name must not be \".\" or \"..\".");
  if (/[\\/]/.test(name)) return fail("A profile name must be a single path segment without slashes.");
  if (path.isAbsolute(name) || /^[A-Za-z]:/.test(name)) {
    return fail("A profile name must not be an absolute path or drive name.");
  }
  if (name.endsWith(".")) return fail("A profile name must not end with a dot.");
  if (!SAFE_SEGMENT.test(name)) {
    return fail(
      "A profile name must start with a letter or digit and contain only letters, digits, dots, dashes and underscores.",
    );
  }
  const stem = name.split(".")[0];
  if (WINDOWS_RESERVED.test(stem)) {
    return fail(`"${name}" is a reserved Windows device name and cannot be used as a profile.`);
  }
  return { ok: true, name, key: name.toLowerCase() };
}

export function isValidProfileName(raw: unknown): raw is string {
  return validateProfileName(raw).ok;
}

/** The base state folder: `NEXON_HOME`, or `~/.nexon` when unset/empty. */
export function baseNexonHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.NEXON_HOME || path.join(os.homedir(), ".nexon");
}

/** The folder a named profile owns beneath `baseHome`. Throws `ProfileError` on an invalid name. */
export function profileDirectory(baseHome: string, profile: string): string {
  const checked = validateProfileName(profile);
  if (!checked.ok) throw new ProfileError(checked.error);
  return path.join(baseHome, PROFILE_DIR, checked.key);
}

/**
 * Resolve the effective home from the environment. `NEXON_PROFILE` unset means the base folder;
 * any defined value (including an empty string) must be a valid profile or this throws.
 */
export function resolveNexonHome(env: NodeJS.ProcessEnv = process.env): string {
  const base = baseNexonHome(env);
  const raw = env[PROFILE_ENV];
  if (raw === undefined) return base;
  const checked = validateProfileName(raw);
  if (!checked.ok) {
    throw new ProfileError(`${checked.error} Set ${PROFILE_ENV} to a valid profile name, or unset it.`);
  }
  return path.join(base, PROFILE_DIR, checked.key);
}

/** The active profile name, or null when no profile is selected. Throws on an invalid value. */
export function activeProfile(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[PROFILE_ENV];
  if (raw === undefined) return null;
  const checked = validateProfileName(raw);
  if (!checked.ok) {
    throw new ProfileError(`${checked.error} Set ${PROFILE_ENV} to a valid profile name, or unset it.`);
  }
  return checked.name;
}

export interface CliProfileResult {
  ok: boolean;
  /** The selected profile name, or null when none was given. */
  profile: string | null;
  /** `argv` with any `--profile`/`--profile=` option removed, safe for existing option parsing. */
  argv: string[];
  /** Set when the profile option or environment value is invalid. */
  error?: string;
}

/**
 * Minimal CLI wiring helper: extract `--profile NAME` / `--profile=NAME` from argv, validate it,
 * apply it to `env.NEXON_PROFILE`, and return argv without the flag. An invalid value does not
 * modify `env` and reports `ok: false` with a clear message; callers should print it and exit 2.
 * Also validates an existing `NEXON_PROFILE` so a bad environment fails before any state is
 * opened. Does not read or write any files.
 */
export function applyCliProfile(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): CliProfileResult {
  const cleaned: string[] = [];
  let selected: string | undefined;
  let sawFlag = false;
  let error: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === PROFILE_FLAG || arg.startsWith(`${PROFILE_FLAG}=`)) {
      if (sawFlag) {
        error = error ?? "The --profile option may be given only once.";
        continue;
      }
      sawFlag = true;
      let value: string | undefined;
      if (arg === PROFILE_FLAG) {
        const next = argv[index + 1];
        if (next === undefined || next.startsWith("-")) {
          error = error ?? "The --profile option requires a profile name.";
          continue;
        }
        value = next;
        index += 1;
      } else {
        value = arg.slice(PROFILE_FLAG.length + 1);
        if (value === "") {
          error = error ?? "The --profile option requires a profile name.";
          continue;
        }
      }
      selected = value;
      continue;
    }
    cleaned.push(arg);
  }
  if (error) return { ok: false, profile: null, argv: cleaned, error };
  if (selected !== undefined) {
    const checked = validateProfileName(selected);
    if (!checked.ok) return { ok: false, profile: null, argv: cleaned, error: checked.error };
    env[PROFILE_ENV] = checked.name;
    return { ok: true, profile: checked.name, argv: cleaned };
  }
  const rawEnv = env[PROFILE_ENV];
  if (rawEnv === undefined) return { ok: true, profile: null, argv: cleaned };
  const checked = validateProfileName(rawEnv);
  if (!checked.ok) return { ok: false, profile: null, argv: cleaned, error: checked.error };
  env[PROFILE_ENV] = checked.name;
  return { ok: true, profile: checked.name, argv: cleaned };
}
