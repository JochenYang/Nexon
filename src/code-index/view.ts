/**
 * Session-side view of the code index: whether this session may use the index at all, the
 * manager it talks to, and the one-line status note the model gets when the index changes.
 *
 * The rule is the same for the tool list, the run path and the settings page: the capability is
 * on in settings, the session's folder is a trusted local project, the engine can run here, and
 * the session's files are not on an SSH host.
 */
import { codeIndexUsableSync } from "./engine.js";
import { codeIndexManager, scopeRefusal, type CodeIndexManager } from "./manager.js";
import { codeIndexEnabled } from "./settings.js";
import { isTrusted, loadSettings, type Settings } from "../session.js";

export interface CodeIndexSessionAccess {
  /** The manager for this home; always present. */
  manager: CodeIndexManager;
  /** Whether the three tools may be offered and run for this session. */
  usable: boolean;
  /** The session folder that is (or would be) indexed. */
  root: string;
}

/**
 * Decide the code-index access for one session. `cwd` is the session's own folder; an SSH
 * workspace means the file tools do not read this computer, so there is no local index.
 */
export function codeIndexAccess(home: string, cwd: string, ssh?: boolean): CodeIndexSessionAccess {
  const manager = codeIndexManager(home);
  if (ssh === true) return { manager, usable: false, root: cwd };
  let settings: Settings;
  try {
    settings = loadSettings(home);
  } catch {
    return { manager, usable: false, root: cwd };
  }
  if (!codeIndexEnabled(settings)) return { manager, usable: false, root: cwd };
  if (!codeIndexUsableSync()) return { manager, usable: false, root: cwd };
  if (!cwd || scopeRefusal(cwd, home) !== null) return { manager, usable: false, root: cwd };
  try {
    if (!isTrusted(cwd, home)) return { manager, usable: false, root: cwd };
  } catch {
    return { manager, usable: false, root: cwd };
  }
  return { manager, usable: true, root: cwd };
}
