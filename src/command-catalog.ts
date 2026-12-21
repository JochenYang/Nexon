import { listCommands, type UserCommand } from "./commands.js";

/**
 * One catalog for the two kinds of things a person can invoke: resource commands (prompt
 * templates discovered from builtin, user, project and plugin folders) and application actions
 * (new conversation, model, compact, export, panels, and so on). The desktop slash panel, the
 * side-question panel, the TUI and future surfaces all read this shape instead of keeping their
 * own lists; the module is plain data and pure builders so it can be shared by any frontend.
 */

export type CommandSource = UserCommand["source"];

export type ActionCategory =
  | "session"
  | "model"
  | "context"
  | "conversation"
  | "export"
  | "settings"
  | "panel"
  | "team"
  | "goal"
  | "browser"
  | "computer"
  | "workspace"
  | "diagnostics"
  | "clipboard"
  | "approval"
  | "navigation";

export type ActionDiscoverability = "primary" | "contextual" | "search-only";
export type ActionAudience = "all" | "session" | "side";
export type ActionRunAvailability = "idle" | "any";
export type ActionContextKey = "session" | "folder" | "idle" | "trusted" | "panel" | "view";

/** What an action needs from the current surface before it can be shown or run. */
export interface ActionVisibility {
  session: boolean;
  folder: boolean;
  idle: boolean;
  trusted: boolean;
  panels?: readonly string[];
  views?: readonly string[];
}

export interface CatalogCommand {
  kind: "command";
  name: string;
  source: CommandSource;
  description: string;
  argumentHint?: string;
  path: string;
  body: string;
  /** Whether this command has a usable template body that can be expanded. */
  expandable: boolean;
  /** Whether the side-question branch may offer and send this command. */
  sideAllowed: boolean;
  error?: string;
}

export interface CatalogAction {
  kind: "action";
  id: string;
  category: ActionCategory;
  description?: string;
  discoverability: ActionDiscoverability;
  audience: ActionAudience;
  runAvailability: ActionRunAvailability;
  visibleWhen: ActionVisibility;
  /** Flattened view of `visibleWhen` for consumers that only need capability tags. */
  context: readonly ActionContextKey[];
  /** Whether the side-question branch may offer this action; the whitelist is below. */
  sideAllowed: boolean;
  argumentHint?: string;
  shortcut?: string;
}

export interface CommandCatalog {
  version: 1;
  commands: CatalogCommand[];
  actions: CatalogAction[];
}

export interface CatalogContext {
  hasSession?: boolean;
  hasFolder?: boolean;
  busy?: boolean;
  trusted?: boolean;
  panel?: string;
  view?: string;
  side?: boolean;
}

export interface CatalogQuery {
  /** "side" narrows to what a side-question branch may offer; "session" is the main surface. */
  mode?: "session" | "side";
  /** Shorthand for `mode: "side"`. */
  side?: boolean;
  context?: CatalogContext;
  text?: string;
  kind?: "all" | "command" | "action";
  source?: CommandSource | readonly CommandSource[];
  category?: ActionCategory;
  discoverability?: ActionDiscoverability;
  runAvailability?: ActionRunAvailability;
}

/**
 * Actions a side-question branch may offer. They only read, navigate or inspect context; nothing
 * here changes the main conversation, starts a team or goal, compacts, writes settings, or
 * approves a write. The side branch's tool gate still allows only read/grep/find, so this list is
 * the UI boundary rather than the only defense.
 */
export const SIDE_ALLOWED_ACTION_IDS: readonly string[] = Object.freeze([
  "help",
  "context",
  "status",
  "usage",
  "export",
  "transcript",
  "copy",
  "parent",
  "retry",
  "doctor",
  "panel",
  "workbench",
]);

const SIDE_ALLOWED_ACTION_SET: ReadonlySet<string> = new Set(SIDE_ALLOWED_ACTION_IDS);

/**
 * Built-in commands a side branch is not offered: they run or change the conversation itself.
 * This mirrors the existing side panel's `LEFT_OUT` set; user, project and plugin commands stay
 * available because the branch's execution layer enforces the read-only tool whitelist.
 */
export const SIDE_EXCLUDED_BUILTIN_COMMANDS: readonly string[] = Object.freeze([
  "team",
  "goal",
  "compact",
  "init",
  "worktree",
]);

const SIDE_EXCLUDED_BUILTIN_SET: ReadonlySet<string> = new Set(SIDE_EXCLUDED_BUILTIN_COMMANDS);

export function isCommandSideAllowed(command: Pick<UserCommand, "name" | "source">): boolean {
  return command.source !== "builtin" || !SIDE_EXCLUDED_BUILTIN_SET.has(command.name);
}

export function isSideAllowed(action: CatalogAction | string): boolean {
  return typeof action === "string" ? SIDE_ALLOWED_ACTION_SET.has(action) : action.sideAllowed;
}

/** Alias with an explicit name for callers that read better with the action prefix. */
export const isActionSideAllowed = isSideAllowed;

interface ActionSeed {
  id: string;
  category: ActionCategory;
  description?: string;
  discoverability: ActionDiscoverability;
  audience: ActionAudience;
  runAvailability: ActionRunAvailability;
  visibleWhen?: Partial<ActionVisibility>;
  argumentHint?: string;
  shortcut?: string;
}

function defineAction(seed: ActionSeed): CatalogAction {
  const panels = seed.visibleWhen?.panels ? [...seed.visibleWhen.panels] : undefined;
  const views = seed.visibleWhen?.views ? [...seed.visibleWhen.views] : undefined;
  const visibleWhen: ActionVisibility = {
    session: seed.visibleWhen?.session === true,
    folder: seed.visibleWhen?.folder === true,
    idle: seed.visibleWhen?.idle === true || seed.runAvailability === "idle",
    trusted: seed.visibleWhen?.trusted === true,
    ...(panels && panels.length > 0 ? { panels } : {}),
    ...(views && views.length > 0 ? { views } : {}),
  };
  const context: ActionContextKey[] = [];
  if (visibleWhen.session) context.push("session");
  if (visibleWhen.folder) context.push("folder");
  if (visibleWhen.idle) context.push("idle");
  if (visibleWhen.trusted) context.push("trusted");
  if (visibleWhen.panels) context.push("panel");
  if (visibleWhen.views) context.push("view");
  return {
    kind: "action",
    id: seed.id,
    category: seed.category,
    ...(seed.description !== undefined ? { description: seed.description } : {}),
    discoverability: seed.discoverability,
    audience: seed.audience,
    runAvailability: seed.runAvailability,
    visibleWhen,
    context,
    sideAllowed: SIDE_ALLOWED_ACTION_SET.has(seed.id),
    ...(seed.argumentHint !== undefined ? { argumentHint: seed.argumentHint } : {}),
    ...(seed.shortcut !== undefined ? { shortcut: seed.shortcut } : {}),
  };
}

const ACTION_SEEDS: readonly ActionSeed[] = [
  {
    id: "new",
    category: "session",
    description: "Start a new conversation",
    discoverability: "primary",
    audience: "all",
    runAvailability: "any",
    shortcut: "Ctrl+N",
  },
  {
    id: "assistant",
    category: "session",
    description: "Open the assistant conversation",
    discoverability: "search-only",
    audience: "all",
    runAvailability: "any",
  },
  {
    id: "open-folder",
    category: "workspace",
    description: "Open a folder to work in",
    discoverability: "primary",
    audience: "all",
    runAvailability: "any",
    argumentHint: "[folder]",
    shortcut: "Ctrl+O",
  },
  {
    id: "find",
    category: "navigation",
    description: "Search conversations and actions",
    discoverability: "search-only",
    audience: "all",
    runAvailability: "any",
    argumentHint: "[query]",
    shortcut: "Ctrl+K",
  },
  {
    id: "settings",
    category: "settings",
    description: "Open settings",
    discoverability: "primary",
    audience: "all",
    runAvailability: "any",
    shortcut: "Ctrl+,",
  },
  {
    id: "sidebar",
    category: "panel",
    description: "Show or hide the sidebar",
    discoverability: "contextual",
    audience: "all",
    runAvailability: "any",
    shortcut: "Ctrl+B",
  },
  {
    id: "panel",
    category: "panel",
    description: "Show or hide the side panel",
    discoverability: "contextual",
    audience: "all",
    runAvailability: "any",
    shortcut: "Ctrl+Shift+B",
  },
  {
    id: "workbench",
    category: "panel",
    description: "Open a workbench panel",
    discoverability: "search-only",
    audience: "all",
    runAvailability: "any",
    argumentHint: "[panel]",
  },
  {
    id: "terminal",
    category: "panel",
    description: "Open the terminal dock",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "any",
    visibleWhen: { folder: true },
  },
  {
    id: "model",
    category: "model",
    description: "Switch the model for this conversation",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "idle",
    visibleWhen: { session: true },
    argumentHint: "model",
  },
  {
    id: "compact",
    category: "context",
    description: "Summarize the conversation and shorten its context",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "idle",
    visibleWhen: { session: true },
  },
  {
    id: "export",
    category: "export",
    description: "Export the conversation transcript",
    discoverability: "contextual",
    audience: "all",
    runAvailability: "any",
    visibleWhen: { session: true },
    argumentHint: "[format]",
  },
  {
    id: "team",
    category: "team",
    description: "Start or use an Agent Team",
    discoverability: "primary",
    audience: "session",
    runAvailability: "idle",
    visibleWhen: { session: true },
    argumentHint: "[team template] [task]",
  },
  {
    id: "goal",
    category: "goal",
    description: "Keep one objective for this conversation across turns",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "any",
    visibleWhen: { session: true },
    argumentHint: "objective",
  },
  {
    id: "browser",
    category: "browser",
    description: "Use the browser tool for a web task",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "any",
    visibleWhen: { session: true },
    argumentHint: "instruction or url",
  },
  {
    id: "computer",
    category: "computer",
    description: "Drive a desktop GUI application",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "any",
    visibleWhen: { session: true },
    argumentHint: "instruction",
  },
  {
    id: "init",
    category: "workspace",
    description: "Write AGENTS.md for this project",
    discoverability: "search-only",
    audience: "session",
    runAvailability: "idle",
    visibleWhen: { folder: true },
  },
  {
    id: "worktree",
    category: "workspace",
    description: "Open this conversation in a git worktree",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "idle",
    visibleWhen: { session: true, folder: true, trusted: true },
    argumentHint: "[branch]",
  },
  {
    id: "help",
    category: "diagnostics",
    description: "Show help",
    discoverability: "primary",
    audience: "all",
    runAvailability: "any",
  },
  {
    id: "context",
    category: "context",
    description: "Show what fills the context window",
    discoverability: "contextual",
    audience: "all",
    runAvailability: "any",
    visibleWhen: { session: true },
  },
  {
    id: "status",
    category: "diagnostics",
    description: "Show the current session status",
    discoverability: "contextual",
    audience: "all",
    runAvailability: "any",
    visibleWhen: { session: true },
  },
  {
    id: "usage",
    category: "diagnostics",
    description: "Show token and cost usage",
    discoverability: "search-only",
    audience: "all",
    runAvailability: "any",
  },
  {
    id: "transcript",
    category: "conversation",
    description: "Inspect the conversation transcript",
    discoverability: "search-only",
    audience: "all",
    runAvailability: "any",
    visibleWhen: { session: true },
  },
  {
    id: "copy",
    category: "clipboard",
    description: "Copy part of the conversation",
    discoverability: "contextual",
    audience: "all",
    runAvailability: "any",
    visibleWhen: { session: true },
    argumentHint: "[what]",
  },
  {
    id: "parent",
    category: "navigation",
    description: "Return to the parent conversation",
    discoverability: "contextual",
    audience: "side",
    runAvailability: "any",
    visibleWhen: { session: true },
  },
  {
    id: "retry",
    category: "conversation",
    description: "Retry the last turn",
    discoverability: "contextual",
    audience: "all",
    runAvailability: "idle",
    visibleWhen: { session: true },
  },
  {
    id: "doctor",
    category: "diagnostics",
    description: "Run diagnostics",
    discoverability: "search-only",
    audience: "all",
    runAvailability: "any",
  },
  {
    id: "fork",
    category: "conversation",
    description: "Fork this conversation",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "idle",
    visibleWhen: { session: true },
  },
  {
    id: "rewind",
    category: "conversation",
    description: "Rewind the conversation and files to a checkpoint",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "idle",
    visibleWhen: { session: true },
  },
  {
    id: "clear",
    category: "conversation",
    description: "Clear the conversation",
    discoverability: "search-only",
    audience: "session",
    runAvailability: "idle",
    visibleWhen: { session: true },
  },
  {
    id: "side-question",
    category: "conversation",
    description: "Ask a side question without interrupting the running turn",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "any",
    visibleWhen: { session: true },
  },
  {
    id: "approve",
    category: "approval",
    description: "Approve a pending write or tool call",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "any",
    visibleWhen: { session: true },
  },
  {
    id: "deny",
    category: "approval",
    description: "Deny a pending write or tool call",
    discoverability: "contextual",
    audience: "session",
    runAvailability: "any",
    visibleWhen: { session: true },
  },
  {
    id: "schedules",
    category: "navigation",
    description: "Open scheduled tasks",
    discoverability: "search-only",
    audience: "all",
    runAvailability: "any",
  },
  {
    id: "automations",
    category: "navigation",
    description: "Open automations",
    discoverability: "search-only",
    audience: "all",
    runAvailability: "any",
  },
  {
    id: "about",
    category: "diagnostics",
    description: "Show information about Nexon",
    discoverability: "search-only",
    audience: "all",
    runAvailability: "any",
  },
];

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cloneAction(action: CatalogAction): CatalogAction {
  return {
    ...action,
    visibleWhen: {
      ...action.visibleWhen,
      ...(action.visibleWhen.panels ? { panels: [...action.visibleWhen.panels] } : {}),
      ...(action.visibleWhen.views ? { views: [...action.visibleWhen.views] } : {}),
    },
    context: [...action.context],
  };
}

/** The application action metadata, sorted by id for stable output. */
export const APP_ACTIONS: readonly CatalogAction[] = Object.freeze(
  ACTION_SEEDS.map(defineAction).sort((a, b) => compareStrings(a.id, b.id)),
);

export const ACTION_CATALOG = APP_ACTIONS;

/**
 * Builds the catalog from an already-discovered command list. Pure: it reads no files, mutates
 * nothing, copies only known fields, and sorts entries so repeated builds serialize identically.
 */
export function buildCommandCatalog(commands: readonly UserCommand[]): CommandCatalog {
  const normalizedCommands: CatalogCommand[] = commands.map((command) => {
    const description = typeof command.description === "string" ? command.description : "";
    const argumentHint = typeof command.argumentHint === "string" && command.argumentHint !== ""
      ? command.argumentHint
      : undefined;
    const path = typeof command.path === "string" ? command.path : "";
    const body = typeof command.body === "string" ? command.body : "";
    const error = typeof command.error === "string" && command.error !== "" ? command.error : undefined;
    return {
      kind: "command",
      name: command.name,
      source: command.source,
      description,
      ...(argumentHint !== undefined ? { argumentHint } : {}),
      path,
      body,
      expandable: error === undefined && body.trim().length > 0,
      sideAllowed: isCommandSideAllowed(command),
      ...(error !== undefined ? { error } : {}),
    };
  });
  normalizedCommands.sort((a, b) =>
    compareStrings(a.name, b.name)
    || compareStrings(a.source, b.source)
    || compareStrings(a.path, b.path));

  const actions = APP_ACTIONS.map(cloneAction).sort((a, b) => compareStrings(a.id, b.id));
  return { version: 1, commands: normalizedCommands, actions };
}

/** Convenience for callers that already have discovery options: list, then build. */
export function listCommandCatalog(opts?: Parameters<typeof listCommands>[0]): CommandCatalog {
  return buildCommandCatalog(listCommands(opts));
}

/**
 * Whether an action can be offered in the given surface. Side mode also requires the action to
 * be in the side whitelist and not aimed only at the main conversation; busy sessions hide
 * `idle` actions.
 */
export function isActionVisible(
  action: CatalogAction,
  context: CatalogContext = {},
  options?: { side?: boolean },
): boolean {
  const side = options?.side ?? context.side ?? false;
  if (side) {
    if (!action.sideAllowed || action.audience === "session") return false;
  } else if (action.audience === "side") {
    return false;
  }
  if (action.visibleWhen.session && context.hasSession === false) return false;
  if (action.visibleWhen.folder && context.hasFolder === false) return false;
  if (action.visibleWhen.trusted && context.trusted === false) return false;
  if (context.busy === true && (action.runAvailability === "idle" || action.visibleWhen.idle)) return false;
  if (action.visibleWhen.panels && !(typeof context.panel === "string" && action.visibleWhen.panels.includes(context.panel))) {
    return false;
  }
  if (action.visibleWhen.views && !(typeof context.view === "string" && action.visibleWhen.views.includes(context.view))) {
    return false;
  }
  return true;
}

function matchesText(needle: string, ...fields: Array<string | undefined>): boolean {
  return fields.some((field) => typeof field === "string" && field.toLowerCase().includes(needle));
}

/**
 * Filters a catalog by mode, context, side and free text. Unknown query fields are ignored and
 * the result keeps the catalog's stable order.
 */
export function queryCommandCatalog(catalog: CommandCatalog, query: CatalogQuery = {}): CommandCatalog {
  const side = query.side === true || query.mode === "side" || query.context?.side === true;
  const text = typeof query.text === "string" ? query.text.trim().toLowerCase() : "";
  const sourceFilter = query.source === undefined
    ? null
    : new Set<CommandSource>(typeof query.source === "string" ? [query.source] : [...query.source]);
  const context = query.context ?? {};

  const commands = catalog.commands
    .filter((command) => {
      if (side && !command.sideAllowed) return false;
      if (sourceFilter && !sourceFilter.has(command.source)) return false;
      if (text && !matchesText(text, command.name, command.description, command.argumentHint, command.source)) return false;
      return true;
    })
    .slice()
    .sort((a, b) =>
      compareStrings(a.name, b.name)
      || compareStrings(a.source, b.source)
      || compareStrings(a.path, b.path));

  const actions = catalog.actions
    .filter((action) => {
      if (!isActionVisible(action, { ...context, side }, { side })) return false;
      if (query.category !== undefined && action.category !== query.category) return false;
      if (query.discoverability !== undefined && action.discoverability !== query.discoverability) return false;
      if (query.runAvailability !== undefined && action.runAvailability !== query.runAvailability) return false;
      if (text && !matchesText(text, action.id, action.description, action.argumentHint, action.category, action.shortcut)) {
        return false;
      }
      return true;
    })
    .slice()
    .sort((a, b) => compareStrings(a.id, b.id));

  if (query.kind === "command") return { version: 1, commands, actions: [] };
  if (query.kind === "action") return { version: 1, commands: [], actions };
  return { version: 1, commands, actions };
}

/** Alias for callers that think of the catalog itself as the thing being filtered. */
export const filterCommandCatalog = queryCommandCatalog;

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareStrings)) {
      const entry = record[key];
      if (entry !== undefined) out[key] = stableValue(entry);
    }
    return out;
  }
  return value;
}

/** Deterministic JSON for snapshots and cache keys: object keys sorted, arrays keep their order. */
export function serializeCommandCatalog(catalog: CommandCatalog): string {
  return JSON.stringify(stableValue(catalog));
}

export const serializeCatalog = serializeCommandCatalog;
