/** The local service's API, in the shape the page uses. */

/**
 * An address as the page may show it: userinfo, query string and fragment are where credentials
 * live, so they are left out. Null when the text is not an http(s) address at all, so a value
 * like `javascript:` can never be turned into a link later.
 */
export function withoutAddressSecrets(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** What testing one model came back with: the model answered, or why it did not. */
export interface ModelProbe {
  ok: boolean;
  ms: number;
  /** The HTTP status of the answer: 200 when the model answered, the refusal's status when it did not. */
  status?: number;
  reply?: string;
  error?: string;
}

export type UsageRange = "7" | "30" | "90" | "365" | "all";

/** One skill as the settings page shows it: its prompt presentation and search keywords included. */
export interface SkillApiRow {
  name: string;
  description: string;
  path: string;
  source: string;
  error?: string;
  tier?: "always" | "default_false";
  whenToUse?: string;
  searchKeywords?: string[];
  presentation?: "description" | "name-only";
}

/** Whether this skill block was shortened, degraded to names, or left skills out. */
export interface SkillPromptStatus {
  truncated: boolean;
  degraded: boolean;
  omitted: string[];
}

export interface SkillsApiPayload {
  skills: SkillApiRow[];
  prompt: SkillPromptStatus;
}

export interface UsageBucket {
  calls: number;
  inputTokens: number;
  cachedTokens: number;
  freshTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
  rateTokens: number;
  streamMs: number;
}

export interface UsageDayRow extends UsageBucket {
  date: string;
}

export interface UsageModelRow extends UsageBucket {
  model: string;
  providerId?: string;
  cacheHitRate: number;
  avgSpeed: number | null;
  share: number;
}

export interface UsageSessionRow extends UsageBucket {
  id: string;
  title: string;
  cwd: string;
  model: string;
  providerId?: string;
  kind?: "assistant";
  archived: boolean;
  cacheHitRate: number;
  lastAt: number;
  lastDate: string;
}

export interface UsageReport {
  cumulative: {
    totalTokens: number;
    inputTokens: number;
    cachedTokens: number;
    freshTokens: number;
    outputTokens: number;
    cacheHitRate: number;
    calls: number;
    sessions: number;
    activeDays: number;
  };
  summary: {
    totalTokens: number;
    inputTokens: number;
    cachedTokens: number;
    freshTokens: number;
    outputTokens: number;
    cacheHitRate: number;
    calls: number;
    activeDays: number;
    windowDays: number;
    streakDays: number;
    topModel: string | null;
    topModelShare: number;
    topModelCalls: number;
    topModelSpeed: number | null;
  };
  availableModels: string[];
  heatmap: UsageDayRow[];
  daily: UsageDayRow[];
  models: UsageModelRow[];
  sessions: UsageSessionRow[];
}

/** Where a fork or side branch was cut from, with the label the person gave it. */
export interface BranchOrigin {
  source_session_id: string;
  before_user_message: number | null;
  side: boolean;
  label: string | null;
}

export interface TrashRow {
  entryName: string;
  id: string;
  title: string;
  project: string;
  bytes: number;
  trashedAt: number;
  updated: number;
}

export interface SessionRow {
  id: string;
  title: string;
  updated: number;
  asked: number;
  project: string;
  calls: number;
  busy: boolean;
  pending_approvals?: number;
  status?: "approval" | "running" | "error" | "idle";
  pinned: boolean;
  archived: boolean;
  /** Only the assistant's own conversation carries this: it is the sidebar's fixed entry, not a row of the list. */
  kind?: "assistant";
  /** Team membership of this session, when it is a Lead or Worker. */
  team?: TeamLink;
  /** Fork/side origin and label, when this conversation is a branch. */
  branch_origin?: BranchOrigin;
  /** The coordinator task this conversation runs, when the assistant dispatched it. */
  task_id?: string;
}

export interface ProjectGroup {
  path: string | null;
  name: string;
  missing: boolean;
  sessions: SessionRow[];
  count: number;
  archived: number;
}

export interface Overview {
  version: string;
  cwd: string | null;
  sessions: SessionRow[];
  no_project: ProjectGroup;
  projects: ProjectGroup[];
  pinned: SessionRow[];
  /** Sessions the assistant dispatched as coordinator tasks, kept apart from projects. */
  dispatched?: SessionRow[];
  model: string;
  theme: string;
  ready: boolean;
  /** Whether the open folder is trusted; the service refuses to keep memory for one that is not. */
  trust?: boolean;
}

export interface SessionState {
  id: string;
  title: string;
  cwd: string;
  project?: string | null;
  busy: boolean;
  stopping: boolean;
  pinned?: boolean;
  archived?: boolean;
  model: string;
  /** The provider profile the session sends to; "" when it has none. */
  provider_id?: string;
  context_tokens: number;
  context_window: number;
  context_share: number | null;
  /** What the last call's request really weighed; null until a call has been answered. */
  context_actual?: number | null;
  /** Latest model request's cache hit vs prompt size; null until a call has been answered. */
  context_cache?: { cached: number; input: number } | null;
  /**
   * Session-wide totals: everything this conversation has sent, and how much of it the provider
   * read from its cache. The context meter's cache-hit rate is `cached_tokens / input_tokens`.
   */
  input_tokens?: number;
  output_tokens?: number;
  /** Session-wide tokens used so far (input + output). */
  tokens_used?: number;
  /** Session-wide token budget; null or absent means unlimited. */
  token_budget?: number | null;
  cached_tokens?: number;
  cost: string;
  model_calls: number;
  commands: number;
  items: number;
  queued_messages: { id: string; text: string; mode: string }[];
  mode?: string;
  /** False until the person trusts this folder; nothing runs before that. */
  trusted?: boolean;
  /** True when this folder overlaps NEXON_HOME: it is never trusted and offers no way to become one. */
  overlap?: boolean;
  /** True once an unattended run found this folder's `.nexon/` changed: it stays refused until it is trusted again. */
  quarantined?: boolean;
  /** Whether project-level configuration here (hooks, MCP servers, memory) counts as the person's. A scratch folder runs commands without being one. */
  config_trusted?: boolean;
  reasoning_effort?: string;
  trace?: number;
  snapshots?: number;
  mcp_tools?: number;
  skills?: number;
  /** The plan the model keeps in its replies; empty until it states one. */
  todos?: { id: string; title: string; status: "pending" | "in-progress" | "completed" | "cancelled" }[];
  /** The plan card snapshot kept for this conversation; null when none was approved. */
  plan?: PlanSnapshot | null;
  /** The objective this conversation works toward across turns; null when none is set. */
  goal?: GoalState | null;
  /** The global SSH connection this conversation runs through; null on this computer. */
  ssh_connection?: SshConnectionState | null;
  /** Folder override on the default SSH connection; null uses the connection's own folder. */
  ssh_cwd?: string | null;
  /** Every host bound to this conversation, default first (superset of ssh_connection). */
  ssh_bindings?: SshBindingState[];
  /** Extra writable directories added to this session. */
  extra_dirs?: string[];
  /** True when this session runs in a managed git worktree. */
  worktree?: boolean;
  worktree_branch?: string;
  /** Team membership of this session, when it is a Lead or Worker. */
  team?: TeamLink;
  /** Where this conversation branches from, with its label; null for a root conversation. */
  branch_origin?: BranchOrigin | null;
  /** Unified background work (tasks, Workers, sub-agents) for this conversation. */
  background_work?: BackgroundWorkResponse;
  /** Work ids whose result stayed unread after the person stopped them. */
  unread_background?: string[];
  /** The tool window this session is in: its id and whether the declared list is frozen. */
  toolWindow?: { id: string; frozen: boolean };
  /** Whether the last compaction's summary request started with the main request's prefix. */
  prefixReused?: boolean;
  /** Why a turn was stopped for the goal's budget, and when; null when nothing was. */
  goalStop?: { which: "seconds" | "tokens" | "requests"; at: number } | null;
  /** Background tasks: how many run, how many carry a notice nobody has been told about, and whether the count is still being confirmed. */
  tasks?: { running: number; undelivered: number; confirming: boolean };
  /** What this turn's injection surface carried: the new entries, the entries in force, and whether it was a full send. */
  injection?: { added: number; total: number; full: boolean; addedEntries: string[]; entries: string[] };
  /** Active working-state ledger entries for this session's store. */
  ledger?: LedgerRow[];
}

/** The session's persisted plan snapshot: the latest plan card decision. */
export interface PlanSnapshot {
  id: string;
  title: string;
  summary?: string;
  body: string;
  steps?: string[];
  status: "approved" | "revise" | "dismissed";
  approvedAt?: number;
  updatedAt: number;
}

/** Team membership of one session. A Lead has `role: "lead"`; a Worker names its team and lead. */
export interface TeamLink {  team_id: string;
  role: "lead" | "worker";
  lead_session_id?: string;
  worker_id?: string;
  role_name?: string;
  label?: string;
}

export type TeamPermissionMode = "plan" | "confirm" | "autonomous" | "full";
export type TeamDefaultWorkerMode = "inherit" | TeamPermissionMode;

/** One Worker as the team settings / creation form describes it. */
export interface TeamWorkerSpec {
  role: string;
  label: string;
  model?: string;
  provider_id?: string;
  effort?: string;
  mode?: TeamPermissionMode;
  working_dir?: string;
  worktree?: boolean;
  source_branch?: string;
  initial_task?: string;
  role_prompt?: string;
}

export interface SavedTeamMember extends TeamWorkerSpec {}

export interface SavedTeamView {
  id: string;
  name: string;
  revision: number;
  command?: string;
  description?: string;
  members: SavedTeamMember[];
  created_at?: number;
  updated_at?: number;
  /** Present on built-in presets returned by the service; never stored as a user template. */
  name_key?: string;
  description_key?: string;
  source?: "builtin" | "user";
  enabled?: boolean;
}

export interface TeamSettings {
  worker_soft_limit: number;
  worker_hard_limit: number;
  default_worker_mode: TeamDefaultWorkerMode;
  worker_idle_release_minutes: number;
  enabled_builtin_templates: string[];
}

export interface TeamWorkerQueueItem {
  id: string;
  text: string;
  mode: string;
  source?: string;
}

export interface TeamWorkerView {
  id: string;
  session_id: string;
  role: string;
  label: string;
  status: "idle" | "running" | "done" | "error";
  focused: boolean;
  queued_count: number;
  queued?: TeamWorkerQueueItem[];
  model: string;
  provider_id: string;
  effort: string;
  mode: string;
  cwd: string;
  worktree: boolean;
  worktree_branch: string;
  role_prompt?: string;
  last_report_at?: number;
  created_at: number;
  updated_at: number;
}

export interface TeamView {
  id: string;
  lead_session_id: string;
  status: "active" | "completed" | "cancelled";
  default_worker_mode: TeamDefaultWorkerMode;
  created_at: number;
  updated_at: number;
  workers: TeamWorkerView[];
  /** Stored conclusions waiting for the Lead to claim them. */
  pending_reports_count?: number;
}

export type TeamReportKind = "report" | "question" | "progress";

export interface TeamReport {
  id: string;
  team_id: string;
  worker_id: string;
  session_id: string;
  role: string;
  label: string;
  kind: TeamReportKind;
  text: string;
  review: boolean;
  status: "pending" | "claimed";
  created_at: number;
  claimed_at?: number;
}

export interface TeamsPayload {
  teams: TeamView[];
  templates: SavedTeamView[];
  builtin_templates?: SavedTeamView[];
  settings: TeamSettings;
  error?: string;
}

export interface TeamWorkerReceipt {
  worker_id: string;
  session_id: string;
  wake_kind: "started" | "queued" | "steered";
  queued_message_id?: string;
}

export interface SshConnectionState {
  id: string;
  alias: string;
  name?: string;
  port?: number;
  privateKeyPath?: string;
  auth?: "key" | "password";
  remoteCwd: string;
  /** Absent means POSIX; only cmd/PowerShell are stored. */
  shell?: "posix" | "cmd" | "powershell";
  /** Optional grouping, labels and note kept with the connection. */
  group?: string;
  tags?: string[];
  note?: string;
  /** Last connection test outcome, persisted on the record. */
  lastTest?: { at: number; status: string; detail?: string };
  verified: boolean;
  createdAt: number;
}

export interface SshBindingState {
  id: string;
  name?: string;
  alias: string;
  remoteCwd: string;
  shell?: "posix" | "cmd" | "powershell";
  verified: boolean;
  default: boolean;
}

export interface GoalState {
  objective: string;
  status: "active" | "paused" | "complete" | "blocked";
  /** What must be true for the goal to count as done, when the goal states it. */
  rubric?: string;
  limits: { seconds?: number; tokens?: number; requests?: number };
  usage: { seconds: number; tokens: number; requests: number };
}

export type UiEvent = { type: string; seq?: number; at?: number } & Record<string, unknown>;

/** Live sub-agent row from `/api/sessions/:id/subagents/overview`. */
export interface SubagentOverviewRow {
  agentId: string;
  name: string;
  description: string;
  status: string;
  runId?: string | null;
  taskKey?: string;
  revision?: number;
  queued?: number;
  acceptance_status?: "pending" | "accepted" | "needs_work" | "stale" | null;
  report_id?: string;
  messages?: Array<{ messageId: string; mode: string; status: string; reason?: string }>;
}

/**
 * One file a retraction would touch: what it would do to it, and the change it would undo. The
 * diff is the checkpoint against the folder as it is now, bounded by the service; a file with no
 * diff is still listed, so nothing is ever deleted or written back without being named.
 */
export interface RetractChange {
  /** Workspace-relative path, as the service reports it. */
  path: string;
  /** Written back because it is missing now, written back because it differs, or deleted. */
  action: "create" | "modify" | "delete";
  /** Lines the file gains and loses when it is put back; only with a diff. */
  added?: number;
  removed?: number;
  diff?: string;
  /** The diff was cut at the service's limit. */
  truncated?: boolean;
}

export interface SnapshotItem {
  id: string;
  label: string;
  at: number;
  files: number;
  kind?: "turn" | "safety";
  messageN?: number;
  summary?: string;
  canRetract?: boolean;
}

export interface SnapshotOverview {
  snapshots: SnapshotItem[];
  sshRemote?: boolean;
  disabledReason?: string | null;
}

export interface RewindConversationImpact {
  ok: boolean;
  n: number | null;
  message_n?: number;
  removed_messages: number;
  removed_user_messages: number;
  at?: number;
  code?: string;
  error?: string;
}

export interface RewindPreviewResult {
  ok: boolean;
  id: string;
  scope?: "conversation" | "files" | "both";
  restored: string[];
  removed: string[];
  changes: RetractChange[];
  conversation?: RewindConversationImpact;
  code?: string;
  error?: string;
}

export interface RewindResult {
  ok: boolean;
  restored: string[];
  removed: string[];
  scope?: "conversation" | "files" | "both";
  safetyId?: string;
  unchanged?: boolean;
  retracted?: boolean;
  n?: number;
  files?: string;
  keptFiles?: boolean;
  note?: string;
  code?: string;
  error?: string;
}

export interface Settings {
  values: Record<string, unknown>;
  version: string;
}

/** The global AGENTS.md under Nexon's home, as the personalization page edits it. */
export interface PersonalizationState {
  path: string;
  exists: boolean;
  instructions: string;
  maxChars: number;
  /** The file is longer than `maxChars`; `instructions` is only its head and cannot be saved here. */
  truncated?: boolean;
  /** The file cannot be used as UTF-8 text here (a link, a directory, NUL bytes, ...). */
  problem?: string;
}

/** One MCP server as the settings page lists it. */
export interface McpServerRow {
  name: string;
  type: string;
  /** Whose server it is: the person's own (`user`) is editable, this folder's (`project`) is not. */
  scope?: "user" | "project";
  /** Where the entry came from: user, project, plugin or managed connector. */
  sourceKind?: "user" | "project" | "plugin" | "connector";
  /** Whether the person has the server switched on. */
  enabled?: boolean;
  state: string;
  error?: string;
  blocked?: string;
  tools: number;
  /** Tools this server exposes, for per-server management. */
  toolDetails?: Array<{ name: string; qualified: string; description: string }>;
  /**
   * The server's configuration as it can be shown: values of `env` and `headers` come back as
   * masks, and a mask sent back means "keep what is stored".
   */
  config?: Record<string, unknown>;
}

/** One hook of the person's own `hooks.json`, as the settings page edits it. */
export interface HookRow {
  /** `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `TurnEnd`, `SubagentStop`, `PreCompact` or `SessionEnd`. */
  event: string;
  /** Tool name a tool hook applies to; absent means every tool. */
  matcher?: string;
  command: string;
  timeoutMs?: number;
}

/** One permission rule: a tool (or `*`), what the call must say, and what it decides. */
export interface PermissionRuleRow {
  tool: string;
  match?: string;
  decision: "allow" | "deny";
}

/** What a plugin says about itself, as `plugin.json` holds it. */
export interface PluginManifest {
  name: string;
  version: string;
  description?: string;
  /** MCP servers the plugin brings, by name; each has the shape of an `mcp.json` entry. */
  mcpServers?: Record<string, unknown>;
  /** Folders with skills, commands, agents and hooks, relative to the plugin. */
  skills?: string[];
  commands?: string[];
  hooks?: string[];
  /** Folders with sub-agent files, relative to the plugin. */
  agents?: string[];
  /** Optional isolated subprocess runtime declaration. */
  runtime?: {
    entry: string;
    engine?: "node";
    permissions?: string[];
    config?: Record<string, string | number | boolean>;
    timeoutMs?: number;
  };
}

/** Presentation metadata a plugin's manifest may declare under `interface`. */
export interface AgentImportItem {
  id: string;
  kind: "mcp" | "skill" | "instructions";
  name: string;
  detail: string;
}

export interface AgentImportSource {
  id: string;
  label: string;
  items: AgentImportItem[];
}

export interface PluginInterface {
  displayName?: string;
  shortDescription?: string;
  description?: string;
  category?: string;
  capabilities?: string[];
  defaultPrompt?: string;
  composerIcon?: string;
  logo?: string;
  brandColor?: string;
  developerName?: string;
}

export interface PluginRow {
  name: string;
  version: string;
  description?: string;
  interface?: PluginInterface;
  enabled: boolean;
  scope: "user" | "project";
  /** Where it was installed from: a folder or a git address. */
  source: string;
  /** Why it contributes nothing although it is here; a plugin of an untrusted folder says so. */
  blocked?: string;
  /**
   * What it brings, as the names that really load here: servers, skills, commands, hooks and
   * the sub-agents of its agent files.
   */
  contributes: { mcpServers: string[]; skills: string[]; commands: string[]; hooks: string[]; agents: string[] };
  /** Agent files that could not be used, each with its reason. */
  problems?: string[];
}

/**
 * One plugin of the marketplace. Nothing in it is installed until the person chooses it;
 * `installed` and `update` say what is here now, and are both null before that.
 */
export interface MarketplaceEntry {
  /** The plugin's name upstream, which is also the folder it is installed into. */
  id: string;
  /** The plugin's name and description in the page's language. */
  name: string;
  description: string;
  /** The address of the plugin's icon when the catalogue has one; https only. */
  icon?: string;
  /** Presentation metadata of the installed plugin, when its manifest declares `interface`. */
  interface?: PluginInterface;
  /** What the plugin is for; it is the group it sits in. Empty when unnamed. */
  category: string;
  /** What it brings: commands, agents, skills, MCP servers, hooks. */
  surfaces: string[];
  /** Every listed entry is public: the page has no other list. */
  segment: "public";
  /**
   * Which public list it comes from: a plugin this app picked from a public repository, or the
   * public catalogue. It is what the card says about where the plugin is from; never an address.
   */
  origin: "pick" | "catalogue";
  homepage?: string;
  installed: { version: string; enabled: boolean } | null;
  update: { state: "available" | "current"; checkedAt: number } | null;
}

/** The marketplace as the page lists it, and how the reading of the public catalogue went. */
export interface MarketplaceListing {
  catalogue: { fetchedAt: number | null; failure: string | null };
  entries: MarketplaceEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPluginInterface(value: unknown): PluginInterface | undefined {
  if (!isRecord(value)) return undefined;
  const out: PluginInterface = {};
  for (const field of ["displayName", "shortDescription", "description", "category", "defaultPrompt", "composerIcon", "logo", "brandColor", "developerName"] as const) {
    if (typeof value[field] === "string" && value[field] !== "") out[field] = value[field];
  }
  if (Array.isArray(value.capabilities)) {
    const caps = value.capabilities.filter((row): row is string => typeof row === "string");
    if (caps.length > 0) out.capabilities = caps;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The listing as the page may use it. The service is read across a version change — a page drawn
 * by a newer build can meet a service that was started before it — so every field is taken for
 * what it is, and what is missing gets the value that shows nothing rather than one that throws.
 */
export function marketplaceListing(data: unknown): MarketplaceListing {
  const listing = isRecord(data) ? data : {};
  const catalogue = isRecord(listing.catalogue) ? listing.catalogue : {};
  const entries = Array.isArray(listing.entries) ? listing.entries : [];
  const read = entries.filter(isRecord).flatMap((entry): MarketplaceEntry[] => {
    if (typeof entry.id !== "string" || entry.id === "") return [];
    const installed = isRecord(entry.installed) && typeof entry.installed.enabled === "boolean"
      ? { version: typeof entry.installed.version === "string" ? entry.installed.version : "", enabled: entry.installed.enabled }
      : null;
    const rawUpdate = isRecord(entry.update) ? entry.update : null;
    const state: "available" | "current" | null =
      rawUpdate !== null && (rawUpdate.state === "available" || rawUpdate.state === "current") ? rawUpdate.state : null;
    const update = state !== null && rawUpdate !== null && typeof rawUpdate.checkedAt === "number"
      ? { state, checkedAt: rawUpdate.checkedAt }
      : null;
    return [{
      id: entry.id,
      // A service that predates the localized names has only the id to show.
      name: typeof entry.name === "string" && entry.name !== "" ? entry.name : entry.id,
      description: typeof entry.description === "string" ? entry.description : "",
      ...(typeof entry.icon === "string" ? { icon: entry.icon } : {}),
      ...(readPluginInterface(entry.interface) !== undefined ? { interface: readPluginInterface(entry.interface) } : {}),
      category: typeof entry.category === "string" ? entry.category : "",
      surfaces: Array.isArray(entry.surfaces) ? entry.surfaces.filter((surface): surface is string => typeof surface === "string") : [],
      segment: "public",
      // A service that predates the picks has only the catalogue.
      origin: entry.origin === "pick" ? "pick" : "catalogue",
      ...(typeof entry.homepage === "string" && /^https:\/\//i.test(entry.homepage) ? { homepage: entry.homepage } : {}),
      installed,
      update,
    }];
  });
  return {
    catalogue: {
      fetchedAt: typeof catalogue.fetchedAt === "number" ? catalogue.fetchedAt : null,
      failure: typeof catalogue.failure === "string" ? catalogue.failure : null,
    },
    entries: read,
  };
}

/** What the extensions page needs from a preview: what would be written, and the digest binding the install to it. */
export interface PluginPreview {
  manifest: PluginManifest;
  files: string[];
  contributes: PluginRow["contributes"];
  agentProblems: string[];
  digest: string;
  /** Newly requested `runtime.permissions` when previewing an upgrade. */
  runtimePermissionDelta?: string[];
  /** True when this update adds a runtime process or changes the script it launches. */
  runtimeAdded?: boolean;
}

export interface MentionListing {
  files: string[];
  matched: number;
  source: "git" | "walk";
  total: number;
  indexed: boolean;
  truncated: boolean;
  degraded: boolean;
  note: string | null;
}

export interface FileEntry {
  name: string;
  path: string;
  directory: boolean;
  bytes: number;
  modified: number;
}

/** How the preview draws a file and which header actions it offers. */
export interface PreviewDescriptor {
  renderer: string;
  actions: string[];
  sandbox?: string;
  allow?: string;
  referrerPolicy?: string;
}

export interface GitStatus {
  root: string;
  branch: string;
  branches: string[];
  files: { index: string; worktree: string; path: string; from: string }[];
  log: string;
  upstream: string;
  ahead: number;
  behind: number;
}

/** Which list of changes the review panel is showing; `turn` and `session` are conversation snapshots, not Git's. */
export type ReviewSource = "unstaged" | "staged" | "turn" | "session" | "branch";
/** Optional snapshot anchor pinning the Review panel's `turn` source to a specific historical turn. */
export interface ReviewTarget {
  from?: string | null;
  to?: string | null;
  message?: number | null;
}
/** A change listing returned by `/api/sessions/:id/changes`. */
export interface SessionChangesResult {
  files: { path: string; added: number; deleted: number }[];
  patch: string;
  patches?: Record<string, string>;
  label?: string;
  scope?: "turn" | "session";
  from?: string | null;
  to?: string | null;
  missing?: boolean;
}
/** The Git-side sources the service answers for. */
export type GitReviewSource = "unstaged" | "staged" | "branch";

export interface GitReviewFile {
  path: string;
  from: string;
  index: string;
  worktree: string;
  patch: string;
  /** Why the patch was left out of the listing: too large, or past the untracked patch cap. */
  patchOmitted?: "too-large" | "limit";
  added: number;
  removed: number;
  binary: boolean;
  untracked: boolean;
}

export interface GitReviewListing {
  /** "" when the folder is not a repository. */
  root: string;
  branch: string;
  /** The base the branch was compared with, null when there is none. */
  base: string | null;
  files: GitReviewFile[];
  /** The folder holds more changed files than the listing carries. */
  truncated: boolean;
}

export interface Attachment {
  id: string;
  name: string;
  path: string;
  bytes: number;
  mime: string;
  kind: "image" | "text" | "file";
  createdAt: number;
  /** Enumerated reason the media cannot travel inline; absent when it is attached normally. */
  degraded_reason?: string;
}

export type ProviderProtocol = "openai-chat" | "anthropic" | "openai-responses" | "google-generative-ai" | "google-interactions";

/** What the service says about a provider's key; it never contains the key. */
export interface KeyDescription {
  configured: boolean;
  source: "store" | "env" | "none";
  writable: boolean;
  masked?: string;
}

/** One built-in search engine, and the keys of the person's own that are stored for it. */
export interface SearchEngineStatus {
  id: "anysearch" | "exa" | "parallel";
  /** One entry per stored key; `id` names it so that it can be removed, `masked` is all the page sees. */
  keys: { id: string; masked: string }[];
}

/** What the built-in search would use right now: the switch, the first source, and the engines. */
export interface SearchStatus {
  enabled: boolean;
  endpoint: { url: string | null; keyConfigured: boolean; keyMasked: string | null };
  engines: SearchEngineStatus[];
  /** The last engine whose free quota ran out in this run, if any. */
  quota: { engine: string; at: number } | null;
  /**
   * The last search that ended with no source answering, if any; a later search that answers
   * clears it. `reason` is what that source said about itself, never a key.
   */
  failure: { source: string; reason: string; at: number } | null;
  /**
   * The network rule in force: `null` means NEXON_NETWORK_ALLOWLIST is not set, so no host is
   * restricted; an empty array is a list that is set and empty, which refuses every host.
   * Absent when the service that answers is older than this field; the page then says "not
   * reported" instead of reading through it.
   */
  network?: { allowlist: string[] | null };
}

export interface ProviderOAuthDescriptor {
  flow: "device-code" | "authorization-code";
  authorizeUrl?: string;
  deviceAuthorizationUrl?: string;
  tokenUrl: string;
  clientId: string;
  scopes?: string;
  modelsDiscoveryUrl?: string;
  contract?: "generic" | "openrouter" | "minimax" | "nous" | "copilot" | "openai-codex" | "google-ai-ultra";
  extraAuthParams?: Record<string, string>;
  extraDeviceParams?: Record<string, string>;
  redirectPort?: number;
  clientSecretEnv?: string;
}

export interface ProviderOAuthCredentialStatus {
  configured: boolean;
  account?: string;
  expiresAt?: number;
}

export interface ProviderOAuthLoginStatus {
  state: "idle" | "starting" | "device" | "browser" | "success" | "error";
  userCode?: string;
  verificationUrl?: string;
  expiresAt?: number;
  error?: string;
}

export interface ProviderRow {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  apiBase: string;
  keyRef?: string;
  models?: ProviderModel[];
  /** The model a conversation starts with while this profile is the default; `null` or absent when none is set. */
  defaultModel?: string | null;
  pinned?: boolean;
  /** Session-affinity headers: auto (OpenCode only) by default, on (x-session-id too), off. */
  sessionAffinity?: "auto" | "on" | "off";
  promptCacheKey?: "auto" | "on" | "off";
  /** Absent means enabled; a profile that is off is never picked for a session. */
  enabled?: boolean;
  /** Which of the provider's marks to show, when a preset matches the profile; the page fills it in. */
  logoKey?: string;
  /** `oauth` for a profile that signs in with an account; absent/`apiKey` for a keyed profile. */
  auth?: "apiKey" | "oauth";
  oauth?: ProviderOAuthCredentialStatus;
  /** The public descriptor an OAuth profile was created with, sent back on saves. */
  oauthDescriptor?: ProviderOAuthDescriptor;
  key: KeyDescription;
}

/** One model a profile offers, with what was set for it. */
export interface ProviderModel {
  id: string;
  /** Context window in tokens; the composer's meter uses it when the model is the session's. */
  contextWindow?: number;
  vision?: boolean;
  /** A model that is off stays listed but is not offered. */
  enabled?: boolean;
  /** The reasoning levels the model was said to have; absent means every level is offered, an empty list means it has none. */
  efforts?: string[];
  /** Said the model refuses being told not to reason; only an explicit false hides the off stop. */
  reasoningOff?: boolean;
  /** What the model takes as input, when it was said for it. */
  inputs?: string[];
  /** The most tokens the model may answer with; absent means the request carries no limit of its own. */
  maxOutput?: number;
  /** The provider runs web search on its own side for this model; the built-in search is then left out. */
  nativeSearch?: boolean;
}

/** One model a provider lists, with what the provider itself says about it. */
export interface ProviderModelInfo {
  id: string;
  /** The reasoning levels the model has; an empty list means it has none, absent means the provider said nothing. */
  efforts?: string[];
  contextWindow?: number;
  maxOutput?: number;
  inputs?: string[];
}

/** What a create or update sends; `null` clears an optional field. */
export interface ProviderDraft {
  id?: string;
  name: string;
  protocol: ProviderProtocol;
  apiBase: string;
  keyRef?: string | null;
  models?: (string | ProviderModel)[] | null;
  defaultModel?: string | null;
  pinned?: boolean | null;
  sessionAffinity?: "auto" | "on" | "off" | null;
  promptCacheKey?: "auto" | "on" | "off" | null;
  enabled?: boolean;
  /** `oauth` creates/keeps an account-based profile; absent or `apiKey` keeps the keyed profile. */
  auth?: "apiKey" | "oauth";
  oauth?: ProviderOAuthDescriptor | null;
  /** Said after the person was told that a key will be sent to the new host of the endpoint. */
  confirmKeyRedirect?: boolean;
}

export interface ProviderTemplate {
  id: string;
  /** The preset's name in Chinese; `nameEn` is the same name for every other language. */
  name: string;
  nameEn: string;
  protocol: ProviderProtocol;
  apiBase: string;
  note?: string;
  /** Where a key is requested; absent when the provider needs none. */
  keyUrl?: string;
  /** Which of the provider's marks to show; see `settings/provider-logo`. */
  logoKey: string;
  /** The models the provider lists, to prefill a profile made from this preset. */
  models?: string[];
  /** `oauth` when the preset signs in with an account. */
  auth?: "oauth";
  oauth?: ProviderOAuthDescriptor;
}

export interface ProvidersPayload {
  providers: ProviderRow[];
  default: string;
}

export interface ProvidersExport {
  version: number;
  providers: Omit<ProviderRow, "key">[];
}

/** One remembered note; the body stays on disk, the service only describes it. */
export type MemoryKind = "user" | "feedback" | "project" | "reference";

export interface MemoryEntry {
  name: string;
  description: string;
  type: MemoryKind;
  file: string;
  bytes: number;
}

export interface MemoryPayload {
  /** The project the entries belong to; the service keeps one set per folder. */
  cwd: string;
  /** Whether that folder is trusted; an untrusted one reads as empty and refuses writes. */
  trusted: boolean;
  entries: MemoryEntry[];
  /** The text the service injects into the system prompt; the page shows the same thing. */
  index: string;
  truncated: boolean;
}

export interface MemoryDraft {
  name: string;
  description: string;
  type: MemoryKind;
  body: string;
  /** The project the note belongs to; omitted, the service uses the folder it serves. */
  cwd?: string;
  /** The one set that belongs to no project: what the assistant remembers across all of them. */
  scope?: "global";
}

export type LedgerKind = "correction" | "constraint" | "open-question" | "context-gap";
export type LedgerStatus = "active" | "superseded" | "completed";

export interface LedgerRow {
  id: string;
  operationId: string;
  kind: LedgerKind;
  name: string;
  description: string;
  body: string;
  status: LedgerStatus;
  closeReason: string | null;
  closedAt: number | null;
  source: { sessionId: string; messageIndex: number | null; excerpt: string };
  createdAt: number;
  updatedAt: number;
  supersedes: string[];
}

export interface MemoryLedgerPayload {
  cwd: string;
  trusted: boolean;
  rows: LedgerRow[];
  active: LedgerRow[];
  superseded: LedgerRow[];
  completed: LedgerRow[];
  working_ledger: boolean;
}

export type ScheduleOutcome = "done" | "error" | "skipped" | "stopped";

/** A task the service runs on a timer. `cron` and `everyMinutes` are exclusive. */
export interface ScheduleRow {
  id: string;
  name?: string | null;
  prompt: string;
  /** A saved script (allowlisted) this job runs instead of a prompt. */
  script?: string | null;
  cron: string | null;
  everyMinutes: number | null;
  cwd: string | null;
  enabled: boolean;
  deliver?: "assistant" | null;
  lastRun: number | null;
  nextRun: number | null;
  lastError: string | null;
  running?: boolean;
}

export interface ScheduleDraft {
  id?: string;
  name?: string | null;
  prompt: string;
  script?: string | null;
  cron?: string | null;
  everyMinutes?: number | null;
  cwd?: string | null;
  enabled?: boolean;
  deliver?: "assistant" | null;
}

export interface ScheduleLedgerRow {
  id: string;
  at: number;
  outcome: ScheduleOutcome;
  ms: number;
  error?: string;
}

export type AutomationTrigger = "schedule" | "manual" | "session_end";

export interface AutomationStep {
  title: string;
  prompt: string;
}

export interface AutomationRow {
  id: string;
  name: string;
  description: string | null;
  trigger: AutomationTrigger;
  cron: string | null;
  everyMinutes: number | null;
  cwd: string | null;
  steps: AutomationStep[];
  deliver: "assistant" | null;
  enabled: boolean;
  lastRun: number | null;
  nextRun: number | null;
  lastError: string | null;
  lastOutcome: ScheduleOutcome | null;
  runCount: number;
  running: boolean;
}

export interface AutomationDraft {
  id?: string;
  name: string;
  description?: string | null;
  trigger: AutomationTrigger;
  cron?: string | null;
  everyMinutes?: number | null;
  cwd?: string | null;
  steps: AutomationStep[];
  deliver?: "assistant" | null;
  enabled?: boolean;
}

export interface AutomationLedgerRow {
  id: string;
  at: number;
  outcome: ScheduleOutcome;
  trigger: AutomationTrigger;
  ms: number;
  error?: string;
}

async function request<T>(path: string, body?: unknown, method?: string, timeoutMs?: number): Promise<T> {
  const response = await fetch(path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    ...(timeoutMs && timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  const data = timeoutMs
    ? await response.json() as T & { error?: string; code?: string; host?: string }
    : await response.json().catch(() => ({})) as T & { error?: string; code?: string; host?: string };
  if (!response.ok) {
    // What kind of refusal it was travels with the error: a save the person has to confirm carries
    // its code and the host it is about, and a missing resource its HTTP status.
    const failure = new Error(data.error || `The local service refused ${path}.`) as Error & { code?: string; host?: string; status?: number };
    if (typeof data.code === "string") failure.code = data.code;
    if (typeof data.host === "string") failure.host = data.host;
    failure.status = response.status;
    throw failure;
  }
  return data;
}

export interface BackgroundTaskRow {
  id: string;
  command: string;
  description: string;
  logPath: string;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  status: "running" | "exited" | "stopped" | "failed" | "interrupted";
  stopReason?: string;
  /** True once the output was read or handed over in the foreground; an automatic notice does not set it. */
  delivered?: boolean;
  /** True once the completion notice reached the conversation. */
  notified?: boolean;
}

/** One resource command in the shared catalog. */
export interface CommandCatalogCommand {
  kind: "command";
  name: string;
  source: string;
  description: string;
  argumentHint?: string;
  expandable: boolean;
  /** Whether a side-question branch may offer this command. */
  sideAllowed: boolean;
  error?: string;
}

/** One application action in the shared catalog. */
export interface CommandCatalogAction {
  kind: "action";
  id: string;
  category: string;
  description?: string;
  discoverability: string;
  audience: string;
  runAvailability: string;
  sideAllowed: boolean;
  argumentHint?: string;
  shortcut?: string;
}

export interface CommandCatalog {
  version: number;
  commands: CommandCatalogCommand[];
  actions: CommandCatalogAction[];
}

/** One unified background work item: a background task, a team Worker or a sub-agent. */
export interface BackgroundWorkItem {
  id: string;
  kind: "task" | "worker" | "subagent";
  session_id: string | null;
  team_id: string | null;
  label: string;
  description: string;
  status: "waiting" | "running" | "failed" | "interrupted" | "stopped" | "done" | "idle";
  status_priority: number;
  raw_status: string;
  wait_reason: string | null;
  tool_count: number | null;
  started_at: number;
  updated_at: number;
  stoppable: boolean;
  unread: boolean;
  notice_owed: boolean;
}

export interface BackgroundWorkSummary {
  total: number;
  active: number;
  waiting: number;
  running: number;
  failed: number;
  interrupted: number;
  stopped: number;
  done: number;
  idle: number;
  unread: number;
  /** Tasks whose completion notice is still owed to the conversation (unread results excluded). */
  undelivered: number;
  by_status: Record<string, number>;
  by_kind: Record<string, number>;
}

export interface BackgroundWorkResponse {
  items: BackgroundWorkItem[];
  counts: BackgroundWorkSummary;
}

export interface SessionTreeNode {
  id: string;
  title: string;
  project: string | null;
  kind: "root" | "fork" | "side";
  side: boolean;
  source_session_id: string | null;
  before_user_message: number | null;
  label: string | null;
  archived: boolean;
  updated_at: number;
  preview: string;
  children: SessionTreeNode[];
}

export interface SessionTreeProjection {
  roots: SessionTreeNode[];
  labels: Array<{ id: string; label: string }>;
  total: number;
}

export interface SpaceArtifact {
  id: string;
  title: string;
  path: string;
  kind: string;
  session_id: string | null;
  note: string;
  added_at: number;
}

export interface CoordinatorTaskRow {
  id: string;
  title: string;
  brief: string;
  user_words: string;
  done_when: string;
  project: string;
  space_id: string | null;
  space_name?: string;
  attachments: string[];
  worktree: boolean;
  session_id: string | null;
  cwd: string;
  model?: string;
  provider_id?: string | null;
  status: "queued" | "running" | "waiting_approval" | "waiting_answer" | "done" | "failed" | "stopped" | "cancelled";
  closed: boolean;
  stop_reason: string | null;
  created_at: number;
  updated_at: number;
  queued_at: number;
  started_at: number | null;
  ended_at: number | null;
  round: number;
  last_reply: string;
  report: { at: number; status: string; text: string } | null;
  summary: {
    conclusion: string;
    accepted: boolean;
    deliverables: { path: string; note?: string }[];
    evidence: { path: string; note?: string }[];
    at: number;
  } | null;
  pending_messages: string[];
}

export interface SpaceView {
  id: string;
  name: string;
  objective: string;
  projects: string[];
  sessions: string[];
  created_at: number;
  updated_at: number;
  context_revision?: number;
  artifact_count?: number;
}

export interface SpaceContext {
  content: string;
  revision: number;
  updated_at?: number;
}

export interface SpaceBundle {
  space: SpaceView;
  context: SpaceContext;
  artifacts: SpaceArtifact[];
}

/** One desktop app grant the person gave for a live session (memory-only). */
export interface ComputerGrantRow {
  session_id: string;
  key: string;
  name: string;
  path: string;
  startedAt: number;
}

/** One connector in the catalog with this installation's connection state. */
export interface CustomConnectorInput {
  name: string;
  description?: string;
  transport: "http" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export type ConnectorFailureKind =
  | "needs-auth"
  | "reauth"
  | "dependency-missing"
  | "config"
  | "network"
  | "auth"
  | "service"
  | "not-ready";
export type ConnectorRecoveryAction =
  | "connect"
  | "reauth"
  | "retry"
  | "check-dependency"
  | "edit-config"
  | "reload";

export interface ConnectorToolDetail {
  name: string;
  qualified: string;
  description: string;
  disabled: boolean;
  policy: boolean;
}

export interface ConnectorRow {
  id: string;
  connectorId: string;
  name: Record<string, string>;
  description: Record<string, string>;
  category: "collaboration" | "mail" | "developer";
  carrier: "mcp-oauth" | "cli" | "mail" | "custom";
  state: "connected" | "starting" | "needs-auth" | "needs-reauth" | "disabled" | "dependency-missing" | "error";
  enabled: boolean;
  configured?: boolean;
  label?: string;
  serverName?: string;
  hint?: Record<string, string>;
  error?: string;
  diagnostic?: {
    kind: ConnectorFailureKind;
    action?: ConnectorRecoveryAction;
    message?: string;
    retryable?: boolean;
  };
  tools?: number;
  toolDetails?: ConnectorToolDetail[];
  /** CLI login in progress: link to open next and which step it is. */
  authorizationUrl?: string;
  authStep?: "config" | "login";
  cliInstalled?: boolean;
  custom?: CustomConnectorInput;
}

/** One standing approval the person chose to remember across sessions. */
export interface ApprovalGrantRow {
  id: string;
  tool: string;
  label: string;
  grantKey: string;
  scope: "session" | "always";
  fingerprint: string;
  cwd: string;
  createdAt: number;
  expiresAt: number | null;
  sessionId?: string;
}

/** A session-only approval grant held in memory by a live session. */
export interface SessionApprovalGrantRow {
  session_id: string;
  grant: ApprovalGrantRow;
}

/** Live state of one project's code index. */
export interface CodeIndexStatusView {
  state: string;
  reason: string | null;
  reasonDetail: string | null;
  filesTotal: number;
  filesDone: number;
  symbols: number;
  building: boolean;
  syncing: boolean;
  dirty: number;
  parseErrors: number;
  error?: string | null;
  indexedAt?: number;
}

/** The code-index view one project folder gets. */
export interface CodeIndexProjectView {
  indexed: boolean;
  reason: string;
  root: string;
  key: string;
  capability: { ok: boolean; reason: string };
  status: CodeIndexStatusView | null;
  active: boolean;
}

export interface CodeIndexEntryRow {
  key: string;
  root: string | null;
  state: string;
  files: number;
  filesDone: number;
  symbols: number;
  bytes: number;
  lastUsedAt: number;
  inUse: boolean;
  orphan: boolean;
  error?: string;
}

export interface CodeIndexPayload {
  enabled: boolean;
  capability: { ok: boolean; reason: string };
  settings: { autoIndex: boolean; minFilesToAutoIndex: number; maxFiles: number; exclude: string[]; maxIdleDays: number; maxTotalMB: number };
  view: CodeIndexProjectView | null;
  store: { dir: string; entries: CodeIndexEntryRow[]; policy: { maxIdleDays: number; maxTotalMB: number } };
  /** Keys the next cleanup would remove (idle and over-quota, same rule the action uses). */
  sweepDue: string[];
}

/* -------------------------------------------------------------------------- */
/* Code review (remote pull requests on GitHub, Gitee and CNB)                */
/* -------------------------------------------------------------------------- */

export type CodeReviewPlatform = "github" | "gitee" | "cnb";

export interface CodeReviewCapabilities {
  reviews: boolean;
  inlineComments: "line" | "position" | "none";
  listReviewRequests: boolean;
  mergeHeadGuard: boolean;
  fileLimit?: number;
}

export interface CodeReviewPlatformState {
  configured: boolean;
  connected: boolean;
  account?: string;
  repos: string[];
  capabilities: CodeReviewCapabilities;
}

export interface CodeReviewRepository {
  repo: string;
  description?: string;
  private?: boolean;
  updatedAt?: string;
  url?: string;
}

export interface CodeReviewState {
  platforms: Record<CodeReviewPlatform, CodeReviewPlatformState>;
  review: { model: string; provider: string };
}

export type CodeReviewConnectStart =
  | { kind: "device"; userCode: string; verificationUrl: string; expiresAt: number; intervalMs?: number }
  | { kind: "browser"; authorizeUrl: string; expiresAt: number };

export interface CodeReviewConnectPoll {
  status: "pending" | "success" | "error";
  account?: string;
  error?: string;
  intervalMs?: number;
}

export interface CodeReviewPullSummary {
  platform: CodeReviewPlatform;
  connectionId?: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  authorLogin?: string;
  state: string;
  draft?: boolean;
  updatedAt: string;
  createdAt?: string;
  url: string;
  headRef?: string;
  baseRef?: string;
  reviewDecision?: string;
  commentCount?: number;
  requestedReviewers?: string[];
  /** Set by the service when the signed-in viewer authored this pull request. */
  isMine?: boolean;
  /** Set by the service when the signed-in viewer was explicitly requested to review it. */
  awaitingMyReview?: boolean;
}

export interface CodeReviewPullDetail extends CodeReviewPullSummary {
  body?: string;
  headSha?: string;
  baseSha?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  merged?: boolean;
  /** What the signed-in account may do here; null means the platform could not confirm it. */
  viewerPermissions?: { canMerge: boolean | null; canClose: boolean | null };
}

export interface CodeReviewFile {
  path: string;
  previousPath?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  binary?: boolean;
  omission?: string;
}

/** A conversation bound to a remote pull request or issue. */
export type CodeReviewBinding =
  | { kind: "pull"; platform: CodeReviewPlatform; repo: string; number: number }
  | { kind: "issue"; platform: CodeReviewPlatform; repo: string; number: string };

export interface CodeReviewComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url?: string;
  path?: string;
  line?: number;
  position?: number;
  inReplyTo?: string;
  kind: "comment" | "review" | "review_comment";
}

export interface CodeReviewReview {
  id?: string;
  author?: string;
  body?: string;
  state?: string;
  submittedAt?: string;
  url?: string;
}

export interface CodeReviewSnapshot {
  platform: CodeReviewPlatform;
  connectionId?: string;
  repo: string;
  number: number;
  headSha: string;
  baseSha: string;
  complete: boolean;
  omissions: string[];
}

export interface CodeReviewFinding {
  priority: "P0" | "P1" | "P2" | "P3";
  title: string;
  path?: string;
  line?: number;
  body: string;
  position?: number;
}

export interface CodeReviewDraft {
  snapshot: CodeReviewSnapshot;
  findings: CodeReviewFinding[];
  summary: string;
  stale: boolean;
  createdAt: number;
}

export interface CodeReviewPullResponse {
  pull: CodeReviewPullDetail;
  snapshot: CodeReviewSnapshot | null;
  files: CodeReviewFile[];
  comments: CodeReviewComment[];
  reviews: { supported: boolean; items: CodeReviewReview[]; truncated?: boolean; omissions?: string[] };
  /** True when the comment list reached the platform's page size and later comments were not read. */
  commentsTruncated?: boolean;
  stale: boolean;
  errors: string[];
  chatSessionId?: string | null;
  /** The worktree session started to fix this pull request, when one exists. */
  fix?: CodeReviewFix | null;
}

export interface CodeReviewFix {
  sessionId: string;
  branch: string;
  projectCwd: string;
  headSha?: string;
}

export interface CodeReviewIssueSummary {
  platform: CodeReviewPlatform;
  repo: string;
  /** Platform-native issue id: numeric on GitHub/CNB, alphanumeric on Gitee. */
  number: string;
  title: string;
  author: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  url: string;
  labels?: string[];
  commentCount?: number;
}

export interface CodeReviewIssueDetail extends CodeReviewIssueSummary {
  body?: string;
}

export interface CodeReviewIssueResponse {
  issue: CodeReviewIssueDetail;
  comments: CodeReviewComment[];
  errors: string[];
  fix?: CodeReviewFix | null;
  chatSessionId?: string | null;
}

/** Model, reasoning effort and permission chosen in the PR/issue composer. */
export interface CodeReviewChatOptions {
  model?: { providerId?: string; model: string };
  mode?: "plan" | "confirm" | "autonomous" | "full";
  effort?: string;
}

export interface CodeReviewCheckoutResult {
  ok: boolean;
  sessionId?: string;
  cwd?: string;
  branch?: string;
  projectCwd?: string;
  headSha?: string;
  headRef?: string;
  warning?: string;
  error?: string;
  code?: string;
}

export interface CodeReviewMergeResult {
  ok: boolean;
  sessionId?: string;
  branch?: string;
  projectCwd?: string;
  targetBranch?: string;
  /** Whether the merged worktree was kept in place (uncommitted changes) instead of cleaned up. */
  worktree?: { kept: boolean; reason?: string };
  status?: number;
  code?: string;
  error?: string;
}

export interface CodeReviewAiResult {
  ok: boolean;
  draft?: CodeReviewDraft;
  model?: string;
  provider?: string | null;
  raw?: string;
  reason?: string;
  error?: string;
}

export interface CodeReviewWritebackResult {
  ok: boolean;
  kind?: "comment" | "review";
  event?: "approve" | "request_changes" | "comment";
  inlineCount?: number;
  /** For a reply: whether it became a native thread reply or a quoted comment. */
  reply?: { mode: "thread" | "quote"; commentId: string };
  /** For `preview: true`: the exact final payload the service would send. */
  preview?: { body: string; inlineCount: number; replyBody?: string; signInToken?: string };
  /** Provider result; a review carries `partialFailure` when some actions landed and a later one failed. */
  result?: {
    partialFailure?: {
      message: string;
      postedComments?: number;
      failedComments?: number;
      reviewEventApplied?: boolean;
    };
  } | null;
  reason?: string;
  message?: string;
  error?: string;
}

export const api = {
  overview: (cwd?: string | null) =>
    request<Overview>(`/api/state${cwd === null ? "?no_project=1" : cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`),
  settings: (timeoutMs?: number) => request<Settings>("/api/settings", undefined, undefined, timeoutMs),
  codeIndex: (cwd?: string | null) =>
    request<CodeIndexPayload>(`/api/code-index${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`),
  /** Light poll for the composer status chip: no index store listing or cleanup plan. */
  codeIndexLite: (cwd?: string | null) =>
    request<Pick<CodeIndexPayload, "enabled" | "capability" | "view">>(`/api/code-index?lite=1${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ""}`),
  codeIndexRefresh: (cwd: string) => request<CodeIndexPayload>("/api/code-index/refresh", { cwd }),
  codeIndexRebuild: (cwd: string) => request<CodeIndexPayload>("/api/code-index/rebuild", { cwd }),
  codeIndexRemove: (body: { cwd?: string; key?: string }) => request<CodeIndexPayload>("/api/code-index/remove", body),
  codeIndexSweep: (cwd?: string | null) =>
    request<CodeIndexPayload & { removed: CodeIndexEntryRow[]; busy: CodeIndexEntryRow[] }>("/api/code-index/sweep", { cwd }),
  /** `confirm` answers a refusal the service asks the person about; without it a refused save changes nothing. */
  saveSetting: (key: string, value: unknown, confirm = false, timeoutMs?: number) =>
    request<Settings>("/api/settings", confirm ? { key, value, confirm: true } : { key, value }, undefined, timeoutMs),
  /** Removes one key from the trusted folder's `.nexon/settings.json`, restoring the inherited value. */
  clearProjectOverride: (key: string, cwd?: string | null) =>
    request<{ ok: boolean; removed: boolean; settings: Settings }>(
      "/api/settings/override",
      { key, ...(cwd ? { cwd } : {}) },
      "DELETE",
    ),
  /** The global AGENTS.md under Nexon's home; empty text removes the file. */
  personalization: () => request<PersonalizationState>("/api/personalization"),
  savePersonalization: (instructions: string) =>
    request<PersonalizationState>("/api/personalization", { instructions }),
  createSession: (cwd?: string | null, options?: { worktree?: boolean; sshConnectionId?: string; sshCwd?: string }) =>
    request<{ id: string; cwd?: string; worktree?: boolean; worktree_branch?: string }>(
      "/api/sessions",
      cwd === null
        ? {
            no_project: true,
            ...(options?.sshConnectionId ? { ssh_connection_id: options.sshConnectionId } : {}),
            ...(options?.sshCwd ? { ssh_cwd: options.sshCwd } : {}),
          }
        : {
            ...(cwd ? { cwd } : {}),
            ...(options?.worktree ? { worktree: true } : {}),
            ...(options?.sshConnectionId ? { ssh_connection_id: options.sshConnectionId } : {}),
            ...(options?.sshCwd ? { ssh_cwd: options.sshCwd } : {}),
          },
    ),
  /** The fixed assistant conversation: made the first time it is asked for, never archived or deleted. */
  assistant: () => request<{ id: string }>("/api/assistant"),
  newAssistantSegment: () =>
    request<{ ok: boolean; id: string; previous: string | null; code?: string; error?: string }>(
      "/api/assistant/new-segment", {},
    ),
  /** One piece of a stored artifact, by character offset; the answer says where the next piece starts. */
  artifact: (id: string, artifactId: string, offset = 0, limit = 4000) =>
    request<{ id: string; bytes: number; digest: string; path: string; offset: number; limit: number; content: string; nextOffset: number; more: boolean }>(
      `/api/sessions/${id}/artifacts/${encodeURIComponent(artifactId)}?offset=${offset}&limit=${limit}`,
    ),
  session: (id: string) => request<{ state: SessionState; history: UiEvent[]; seq: number }>(`/api/sessions/${id}`),
  message: (id: string, text: string, mode: "steer" | "queue" = "steer") =>
    request<{ result: string }>(`/api/sessions/${id}/message`, { text, mode }),
  /** Writes a brief of this conversation and starts a fresh one in the same workspace from it. */
  handoff: (id: string, instruction = "", language?: string, operationId?: string) =>
    request<{ id: string; cwd: string; worktree?: boolean; worktree_branch?: string }>(
      `/api/sessions/${id}/handoff`,
      {
        ...(instruction ? { instruction } : {}),
        ...(language ? { language } : {}),
        ...(operationId ? { operationId } : {}),
      },
    ),
  interrupt: (id: string) => request<{ ok: true }>(`/api/sessions/${id}/interrupt`, {}),
  /** Takes one queued message back before the turn that follows reads it. */
  unqueue: (id: string, queueId: string) =>
    request<{ state: SessionState }>(`/api/sessions/${id}/unqueue`, { queue_id: queueId }),
  /** Puts the queued messages in the order given; a list that is not the queue any more is refused. */
  reorderQueue: (id: string, ids: string[]) =>
    request<{ ok: true; state: SessionState }>(`/api/sessions/${id}/queue/reorder`, { ids }),
  /** Pauses, resumes or drops this conversation's goal; the answer carries the fresh state. */
  goalAction: (id: string, action: "pause" | "resume" | "clear") =>
    request<{ ok: true; state: SessionState }>(`/api/sessions/${id}/goal/${action}`, {}),
  /** Changes the goal's caps; only the person can, and `null` clears one cap. */
  goalBudget: (id: string, limits: { seconds?: number | null; tokens?: number | null; requests?: number | null }) =>
    request<{ ok: true; state: SessionState }>(`/api/sessions/${id}/goal/budget`, limits),
  /** Asks a side question on a hidden branch of this conversation; the running turn is not touched. */
  sideAsk: (id: string, question: string, before?: number) =>
    request<{ id: string }>(`/api/sessions/${id}/side`, before === undefined ? { question } : { question, before }),
  /** The side branch this conversation has, and what its parent turn is doing. */
  side: (id: string) => request<{ id: string | null; parent: { id: string; busy: boolean } }>(`/api/sessions/${id}/side`),
  /** Drops the side branch; closing the panel is what calls this. */
  sideClose: (id: string) => request<{ ok: true }>(`/api/sessions/${id}/side`, {}, "DELETE"),
  /** The SSH hosts this computer already knows, from the person's own ssh configuration. */
  sshHosts: () => request<{ hosts: { alias: string; source: string }[] }>("/api/ssh-hosts"),
  /** Assigns a session to an SSH host, or takes it back to this computer with an empty alias. */
  sshSet: (id: string, alias: string, remoteCwd: string, port?: number) =>
    request<{ ok: true; state: SessionState }>(`/api/sessions/${id}/ssh/set`, { alias, remote_cwd: remoteCwd, ...(port ? { port } : {}) }),
  /** Assigns a session to an existing saved SSH connection by id, preserving its auth and key settings. */
  sshSetConnection: (id: string, connectionId: string, cwd?: string) =>
    request<{ ok: true; state: SessionState }>(`/api/sessions/${id}/ssh/set`, { connection_id: connectionId, ...(cwd ? { remote_cwd: cwd } : {}) }),
  /** Adds another host binding to a session, or updates its folder override. */
  sshAddBinding: (id: string, connectionId: string, cwd?: string) =>
    request<{ ok: true; state: SessionState }>(`/api/sessions/${id}/ssh/add`, { connection_id: connectionId, ...(cwd ? { remote_cwd: cwd } : {}) }),
  /** Unbinds one host; unbinding the default promotes the next host or returns to local. */
  sshRemoveBinding: (id: string, connectionId: string) =>
    request<{ ok: true; state: SessionState }>(`/api/sessions/${id}/ssh/remove`, { connection_id: connectionId }),
  /** Makes a bound host the session's default for bash and the file tools. */
  sshSetDefault: (id: string, connectionId: string) =>
    request<{ ok: true; state: SessionState }>(`/api/sessions/${id}/ssh/default`, { connection_id: connectionId }),
  /** Clears every host binding from the session: it runs locally again. */
  sshClearBindings: (id: string) =>
    request<{ ok: true; state: SessionState }>(`/api/sessions/${id}/ssh/clear`, {}),
  /** Sets or clears the session-only folder override on the default host. */
  sshSetCwd: (id: string, cwd?: string) =>
    request<{ ok: true; state: SessionState }>(`/api/sessions/${id}/ssh/cwd`, { ...(cwd ? { remote_cwd: cwd } : {}) }),
  /** The global SSH connections every session can pick from. */
  sshConnections: () => request<{ connections: SshConnectionState[] }>("/api/ssh-connections"),
  /** Saves one global SSH connection (a known alias and its folder on that host). */
  sshConnectionCreate: (alias: string, remoteCwd: string, port?: number, identityFile?: string, auth?: "key" | "password", password?: string, name?: string, shell?: "posix" | "cmd" | "powershell", meta?: { group?: string; tags?: string[]; note?: string }) =>
    request<{ connection: SshConnectionState; connections: SshConnectionState[] }>("/api/ssh-connections", {
      alias, remote_cwd: remoteCwd,
      ...(name ? { name } : {}),
      ...(port && port !== 22 ? { port } : {}),
      ...(identityFile ? { identity_file: identityFile } : {}),
      ...(auth === "password" ? { auth, ...(password ? { password } : {}) } : {}),
      ...(shell && shell !== "posix" ? { shell } : {}),
      ...(meta?.group ? { group: meta.group } : {}),
      ...(meta?.tags && meta.tags.length > 0 ? { tags: meta.tags } : {}),
      ...(meta?.note ? { note: meta.note } : {}),
    }),
  /** Edits one saved connection in place; its id (and the sessions using it) stay. */
  sshConnectionUpdate: (id: string, patch: { name?: string; alias?: string; remoteCwd?: string; port?: number; identityFile?: string; auth?: "key" | "password"; password?: string; shell?: "posix" | "cmd" | "powershell"; group?: string; tags?: string[]; note?: string }) =>
    request<{ connection: SshConnectionState; connections: SshConnectionState[] }>("/api/ssh-connections/update", {
      id,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.alias !== undefined ? { alias: patch.alias } : {}),
      ...(patch.remoteCwd !== undefined ? { remote_cwd: patch.remoteCwd } : {}),
      ...(patch.port !== undefined ? { port: patch.port } : {}),
      ...(patch.identityFile !== undefined ? { identity_file: patch.identityFile } : {}),
      ...(patch.auth !== undefined ? { auth: patch.auth } : {}),
      ...(patch.password ? { password: patch.password } : {}),
      ...(patch.shell !== undefined ? { shell: patch.shell } : {}),
      ...(patch.group !== undefined ? { group: patch.group } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.note !== undefined ? { note: patch.note } : {}),
    }),
  /** Whether one saved connection answers; nothing is changed on the host. */
  sshConnectionProbe: (id: string) =>
    request<{ stale?: boolean; status?: string; detail?: string; connection?: SshConnectionState }>("/api/ssh-connections/probe", { id }),
  /** Runs one temporary command on a saved connection from its settings console. */
  sshConnectionRun: (id: string, command: string, timeoutS?: number) =>
    request<{ ok: boolean; outcome: string; exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean; detail?: string; durationMs?: number }>("/api/ssh-connections/run", { id, command, ...(timeoutS ? { timeout_s: timeoutS } : {}) }),
  /** Drops one global SSH connection; sessions using it fall back to this computer. */
  sshConnectionDrop: (id: string) =>
    request<{ ok: boolean; connections: SshConnectionState[] }>("/api/ssh-connections/drop", { id }),
  /** Whether one host answers; nothing is changed there. */
  sshProbe: (id: string, alias: string) =>
    request<{ status: string; detail?: string }>(`/api/sessions/${id}/ssh/probe`, { alias }),
  /** Sends one queued message into the running turn now; refused when no turn runs or it carries files. */
  promoteQueue: (id: string, queueId: string) =>
    request<{ ok: true; result: "steered"; n: number; state: SessionState }>(
      `/api/sessions/${id}/queue/promote`,
      { queue_id: queueId },
    ),
  approve: (id: string, approvalId: string, allow: boolean | "scope" | "session" | "always") =>
    request<{ ok: true }>(`/api/sessions/${id}/approve`, allow === "scope" || allow === "session"
      ? { id: approvalId, outcome: "allow-session" }
      : allow === "always"
        ? { id: approvalId, outcome: "allow-always" }
        : { id: approvalId, allow }),
  setTodos: (
    id: string,
    todos: Array<{ id?: string; title: string; status: string }>,
    base?: Array<{ id?: string; title: string; status: string }>,
  ) =>
    request<{ ok: boolean; stale?: boolean; error?: string; state: SessionState }>(
      `/api/sessions/${id}/todos`, { todos, ...(base ? { base } : {}) },
    ),
  approvalGrants: () => request<{ grants: ApprovalGrantRow[]; session_grants?: SessionApprovalGrantRow[]; error?: string }>("/api/approval/grants"),
  revokeApprovalGrant: (id: string) =>
    request<{ ok: true; removed: number; grants: ApprovalGrantRow[]; error?: string }>("/api/approval/grants/revoke", { id }),
  revokeAllApprovalGrants: () =>
    request<{ ok: true; removed: number; grants: ApprovalGrantRow[]; error?: string }>("/api/approval/grants/revoke", { all: true }),
  revokeSessionApprovalGrant: (sessionId: string, id?: string) =>
    request<{ ok: true; removed: number; session_grants: SessionApprovalGrantRow[] }>("/api/approval/grants/revoke", {
      session_id: sessionId, ...(id ? { id } : {}),
    }),
  computerGrants: () => request<{ grants: ComputerGrantRow[] }>("/api/computer/grants"),
  connectors: () => request<{ connectors: ConnectorRow[] }>("/api/connectors"),
  setConnectorEnabled: (connectorId: string, enabled: boolean) =>
    request<{ connector: ConnectorRow }>("/api/connectors", { connectorId, enabled }),
  connectConnector: (connectorId: string, mail?: { address?: string; secret?: string }) =>
    request<{ state: string; authorizationUrl?: string; address?: string }>(
      "/api/connectors",
      { connectorId, action: "connect", ...(mail ?? {}) },
    ),
  disconnectConnector: (connectorId: string) =>
    request<{ ok: true }>("/api/connectors", { connectorId, action: "disconnect" }),
  uninstallCliConnector: (connectorId: string) =>
    request<{ ok: true; removed: boolean }>("/api/connectors", { connectorId, action: "uninstall" }),
  addCustomConnector: (custom: CustomConnectorInput) =>
    request<{ connector: ConnectorRow }>("/api/connectors", { action: "add-custom", custom }),
  updateCustomConnector: (connectorId: string, custom: CustomConnectorInput) =>
    request<{ connector: ConnectorRow }>("/api/connectors", { action: "update-custom", connectorId, custom }),
  deleteCustomConnector: (connectorId: string) =>
    request<{ ok: true }>("/api/connectors", { action: "delete-custom", connectorId }),
  clearComputerGrants: (filter: { session_id?: string; key?: string } = {}) =>
    request<{ ok: true; removed: number; grants: ComputerGrantRow[] }>("/api/computer/grants/clear", filter),
  ask: (
    id: string,
    askId: string,
    answers: Array<{ id?: string; question: string; selected: string[]; other?: string }>,
    cancelled = false,
  ) => request<{ ok: boolean }>(`/api/sessions/${id}/ask`, { id: askId, answers, cancelled }),
  config: (id: string, key: string, value: unknown) =>
    request<{ state: SessionState }>(`/api/sessions/${id}/config`, { key, value }),
  /** Approves, revises, dismisses or clears the session's plan snapshot. */
  plan: (
    id: string,
    action: "approve" | "revise" | "dismiss" | "clear",
    plan?: { id: string; title: string; summary?: string; body: string; steps?: string[] },
  ) =>
    request<{ ok: true; plan: PlanSnapshot | null; state: SessionState }>(
      `/api/sessions/${encodeURIComponent(id)}/plan`,
      { action, ...(plan ? { plan } : {}) },
    ),
  title: (id: string, title: string) => request<{ state: SessionState }>(`/api/sessions/${id}/title`, { title }),
  flag: (id: string, name: "pinned" | "archived", on: boolean) =>
    request<{ state: SessionState }>(`/api/sessions/${id}/flag`, { name, on }),
  /** The conversations put away, for the settings page to restore or delete. */
  archived: () => request<{ sessions: SessionRow[] }>("/api/archived"),
  /** Deleted conversations kept on disk under trash, newest trashed first. */
  trash: () => request<{ items: TrashRow[]; totalBytes: number }>("/api/trash"),
  restoreTrash: (entryName: string) =>
    request<{ ok: boolean; id?: string; error?: string }>("/api/trash/restore", { id: entryName }),
  purgeTrash: (entryName?: string) =>
    request<{ ok: boolean; removed: number; bytes: number; error?: string }>("/api/trash/purge", entryName === undefined ? {} : { id: entryName }),
  usage: (params?: { range?: "7" | "30" | "90" | "365" | "all"; model?: string; date?: string }) => {
    const q = new URLSearchParams();
    if (params?.range) q.set("range", params.range);
    if (params?.model && params.model !== "all") q.set("model", params.model);
    if (params?.date) q.set("date", params.date);
    const qs = q.toString();
    return request<UsageReport>(`/api/usage${qs ? `?${qs}` : ""}`);
  },
  /**
   * A new conversation that starts from this one: everything before the `beforeUserMessage`-th
   * message the person sent, or the whole conversation when that is left out.
   */
  fork: (id: string, beforeUserMessage?: number) =>
    request<{ id: string }>(`/api/sessions/${encodeURIComponent(id)}/fork`, beforeUserMessage === undefined ? {} : { beforeUserMessage }),
  remove: (id: string) => request<{ ok: true }>(`/api/sessions/${id}/delete`, {}),
  files: (cwd: string, path = ".") =>
    request<{ root: string; folder: string; items: FileEntry[] }>(
      `/api/workbench/files?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
    ),
  mentionFiles: (cwd: string, q = "", limit = 30) =>
    request<MentionListing>(
      `/api/files?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(q)}&limit=${encodeURIComponent(String(limit))}`,
    ),
  file: (cwd: string, path: string) =>
    request<{ kind: string; name: string; path: string; text?: string; dataUrl?: string; bytes?: number; preview?: PreviewDescriptor }>(
      `/api/workbench/file?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
    ),
  /** Opens a path in an editor the machine has: VS Code, Cursor, Windsurf or Zed. */
  /** A page rendered by the service for the sandboxed preview frame, with its folder as base. */
  htmlPreviewUrl: (cwd: string, path: string) =>
    `/api/workbench/file-preview?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
  openWith: (cwd: string, editor: string, path: string, confirmed?: boolean) =>
    request<{ ok: boolean; needsConfirmation?: boolean }>(
      `/api/workbench/editor?cwd=${encodeURIComponent(cwd)}`,
      { editor, path, ...(confirmed ? { confirmed: true } : {}) },
    ),
  /** Shows a path in the system's file manager, with the file picked. */
  reveal: (cwd: string, path: string) =>
    request<{ ok: true }>(`/api/workbench/reveal?cwd=${encodeURIComponent(cwd)}`, { path }),
  /** Opens a path with the system's own association for it. */
  openSystem: (cwd: string, path: string, confirmed?: boolean) =>
    request<{ ok: boolean; needsConfirmation?: boolean }>(
      `/api/workbench/system?cwd=${encodeURIComponent(cwd)}`,
      { path, ...(confirmed ? { confirmed: true } : {}) },
    ),
  /** Lists the operating system's registered applications for a file, with icons and the default marker. */
  fileApps: (cwd: string, path: string) =>
    request<{ apps: { id: string; name: string; iconDataUrl: string | null; isDefault: boolean }[] }>(
      `/api/workbench/file-apps?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
    ),
  /** Opens a file with an associated application id, or asks the OS "Open with" chooser. */
  openFileApp: (cwd: string, path: string, action: "open" | "choose", appId?: string, confirmed?: boolean) =>
    request<{ ok: boolean; needsConfirmation?: boolean; cancelled?: boolean; error?: string }>(
      `/api/workbench/file-apps?cwd=${encodeURIComponent(cwd)}`,
      { path, action, ...(appId !== undefined ? { appId } : {}), ...(confirmed !== undefined ? { confirmed } : {}) },
    ),
  addProject: (path: string) => request<{ path: string }>("/api/projects", { path }),
  /** Takes the project off the sidebar; the folder and its conversations stay. */
  removeProject: (path: string) =>
    request<{ path: string; removed: boolean }>("/api/projects", { path, remove: true }),
  git: (cwd: string) => request<GitStatus>(`/api/workbench/git?cwd=${encodeURIComponent(cwd)}`),
  context: (id: string) =>
    request<{
      items: { kind: string; chars: number; tokens: number; text: string }[];
      tokens: number;
      shown?: number;
      actual?: number | null;
      window: number;
      snapshot?: {
        components: Record<"SYSTEM_PROMPT" | "MEMORY" | "TOOLS" | "SKILLS" | "MESSAGES" | "OTHER", number>;
        totalTokens: number;
        window: number;
        totalCountSource: "local_estimate" | "provider_usage_anchored";
      };
    }>(
      `/api/sessions/${id}/context`,
    ),
  /**
   * Folds the older messages into a summary right now. The service does it on its own: no model
   * call, no tools, no approval, and nothing is sent as a message.
   */
  compact: (id: string) =>
    request<{ removed: number; summaryChars: number; tokens: number; reason?: string }>(
      `/api/sessions/${encodeURIComponent(id)}/compact`, {},
    ),
  resetSession: (id: string) =>
    request<{ ok: true; state: SessionState }>(
      `/api/sessions/${encodeURIComponent(id)}/reset`, {},
    ),
  changes: (id: string, opts?: { scope?: "turn" | "session"; from?: string | null; to?: string | null; message?: number | null; includePatches?: boolean }) => {
    const params = new URLSearchParams();
    if (opts?.scope === "session") params.set("scope", "session");
    if (opts?.from) params.set("from", opts.from);
    if (opts?.to) params.set("to", opts.to);
    if (typeof opts?.message === "number" && Number.isInteger(opts.message) && opts.message > 0) {
      params.set("message", String(opts.message));
    }
    if (opts?.includePatches === false) params.set("patches", "0");
    const qs = params.toString();
    return request<SessionChangesResult>(`/api/sessions/${id}/changes${qs ? `?${qs}` : ""}`);
  },
  terminalStart: (id: string, cwd: string, shell?: string) =>
    request<{ id: string; output: string; cursor: number; cwd: string; shell?: string | null }>("/api/workbench/terminal", {
      action: "start", session: id, cwd, ...(shell ? { shell } : {}),
    }),
  terminalShells: () =>
    request<{ shells: { id: string; label: string; kind: string }[]; default: string }>("/api/workbench/shells"),
  terminalInput: (id: string, terminalId: string, text: string) =>
    request<{ ok: true }>("/api/workbench/terminal", { action: "input", session: id, id: terminalId, text }),
  terminalRead: (id: string, terminalId: string, after: number) =>
    request<{ items: { id: string; output: string; cursor: number; exit: number | null; cwd: string; reset?: boolean }[] }>(
      `/api/workbench/terminals?session=${encodeURIComponent(id)}&id=${encodeURIComponent(terminalId)}&after=${after}`,
    ),
  /** Where the panel listens for what the shell writes; `after` is the cursor it already holds. */
  terminalStreamUrl: (id: string, terminalId: string, after: number) =>
    `/api/workbench/terminals/stream?session=${encodeURIComponent(id)}&id=${encodeURIComponent(terminalId)}&after=${after}`,
  terminalResize: (id: string, terminalId: string, cols: number, rows: number) =>
    request<{ ok: true }>("/api/workbench/terminal", { action: "resize", session: id, id: terminalId, cols, rows }),
  terminalClose: (id: string, terminalId: string) =>
    request<{ ok: true }>("/api/workbench/terminal", { action: "close", session: id, id: terminalId }),
  // What the session offers the model: skills, `/name` commands, hooks, MCP servers and file checkpoints.
  skills: (id: string) =>
    request<SkillsApiPayload>(`/api/sessions/${id}/skills`),
  commands: (id: string) =>
    request<{ commands: { name: string; description: string; argumentHint?: string; source: string }[] }>(
      `/api/sessions/${id}/commands`),
  /** The same list for a folder, before any conversation in it exists. */
  folderCommands: (cwd?: string | null) =>
    request<{ commands: { name: string; description: string; argumentHint?: string; source: string }[] }>(
      `/api/commands${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`),
  /** The shared command/action catalog: commands with their argument hints and side-branch visibility,
   * narrowed by mode (session or side) and free text. Every slash surface reads this one shape. */
  commandCatalog: (opts?: { cwd?: string | null; session?: string | null; mode?: "session" | "side"; text?: string }) => {
    const params = new URLSearchParams();
    if (opts?.cwd) params.set("cwd", opts.cwd);
    if (opts?.session) params.set("session", opts.session);
    if (opts?.mode) params.set("mode", opts.mode);
    if (opts?.text) params.set("text", opts.text);
    const query = params.toString();
    return request<{ catalog: CommandCatalog }>(`/api/command-catalog${query ? `?${query}` : ""}`);
  },
  /** Expand a `/name args` command template as it will be sent, without sending it. */
  commandPreview: (name: string, args: string, cwd?: string | null) =>
    request<{ text: string; error?: string }>("/api/command-preview", {
      name, args, ...(cwd ? { cwd } : {}),
    }),
  hooks: (id: string) =>
    request<{ specs: { event: string; matcher?: string; command: string; source: string }[]; error?: string }>(
      `/api/sessions/${id}/hooks`),
  /** The person's own hooks file: the part of the settings page that can be edited. */
  hooksFile: () => request<{ hooks: HookRow[]; error?: string }>("/api/hooks"),
  /** Replaces the person's own hooks file with these hooks; the service answers with what it kept. */
  saveHooks: (hooks: HookRow[]) => request<{ hooks: HookRow[] }>("/api/hooks", { hooks }, "PUT"),
  snapshots: (id: string) =>
    request<SnapshotOverview>(`/api/sessions/${encodeURIComponent(id)}/snapshots`),
  rewindPreview: (id: string, snapshotId: string, scope?: "conversation" | "files" | "both") =>
    request<RewindPreviewResult>(
      `/api/sessions/${encodeURIComponent(id)}/rewind-preview`,
      { id: snapshotId, ...(scope ? { scope } : {}) },
    ),
  rewind: (
    id: string,
    snapshotId: string,
    opts?: {
      expect?: { restored: string[]; removed: string[] };
      mode?: "files" | "retract";
      scope?: "conversation" | "files" | "both";
    },
  ) =>
    request<RewindResult>(
      `/api/sessions/${encodeURIComponent(id)}/rewind`,
      {
        id: snapshotId,
        ...(opts?.expect ? { expect: opts.expect } : {}),
        ...(opts?.mode ? { mode: opts.mode } : {}),
        ...(opts?.scope ? { scope: opts.scope } : {}),
      },
    ),
  /**
   * Takes back one of the person's own messages, by the number the service gave it: the
   * conversation goes back to before it, and so do the files it led to. `files` says whether a
   * checkpoint could put the files back. `expect` is the list the person was shown; when the
   * folder has changed since, the service refuses with `retract-changed` instead of deleting
   * something that was never named. `keepFiles` leaves the folder as it is and takes back the
   * conversation alone, so there is no list to check.
   */
  retract: (id: string, n: number, expect?: { restored: string[]; removed: string[] }, keepFiles = false) =>
    request<{ ok: boolean; n: number; restored: string[]; removed: string[]; files: string; wrote?: boolean; keptFiles?: boolean; note?: string }>(
      `/api/sessions/${encodeURIComponent(id)}/retract`,
      { n, files: !keepFiles, ...(expect && !keepFiles ? { expect } : {}) }),
  /** What taking that message back would do to the folder, without doing it. */
  retractPreview: (id: string, n: number) =>
    request<{ ok: boolean; n: number; restored: string[]; removed: string[]; files: string; changes: RetractChange[] }>(
      `/api/sessions/${encodeURIComponent(id)}/retract-preview`, { n }),
  trust: (id: string) => request<{ state: SessionState }>(`/api/sessions/${id}/trust`, {}),
  mcp: (id: string) =>
    request<{ servers: McpServerRow[];
      tools: { server: string; name: string; description: string; qualified: string; disabled?: boolean }[];
      /** The tools Nexon itself provides, with whether the person has switched each one off, and
       * whether a per-tool permission policy applies (tools that never ask have none). */
      builtin?: { name: string; description: string; disabled: boolean; policy?: boolean }[];
      /** Why the configuration could not be read at all; the list is empty then, and that is not the same as none configured. */
      error?: string }>(`/api/sessions/${id}/mcp`),
  /** Starts every server again from the files as they are now; the page reads the list again after it. */
  reloadMcp: (id: string) => request<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}/mcp/reload`, {}),
  /** The same lists with no conversation open: what the files configure, nothing started. */
  mcpWithoutSession: () =>
    request<{ servers: McpServerRow[];
      tools: { server: string; name: string; description: string; qualified: string; disabled?: boolean }[];
      builtin?: { name: string; description: string; disabled: boolean; policy?: boolean }[];
      error?: string }>("/api/mcp"),
  reloadMcpWithoutSession: () => request<{ ok: true }>("/api/mcp/reload", {}),
  retryMcpServer: (name: string) => request<{ ok: boolean; error?: string }>("/api/mcp/retry", { name }),
  refreshConnector: (connectorId: string) =>
    request<{ state?: string; ok?: boolean; error?: string }>("/api/connectors", { connectorId, action: "refresh" }),
  skillsWithoutSession: () =>
    request<SkillsApiPayload>("/api/skills"),
  subagentChoices: () =>
    request<{ subagents: { name: string; description: string; source: "builtin" | "plugin" | "dir"; plugin?: string }[]; problems?: { file: string; problem: string }[] }>("/api/subagents"),
  hooksWithoutSession: () =>
    request<{ specs: { event: string; matcher?: string; command: string; source: string }[]; error?: string }>("/api/hooks/specs"),
  // The user's own MCP servers, written to `~/.nexon/mcp.json` only. A server this folder brings
  // stays read-only here, and the service says so instead of writing it.
  addMcpServer: (name: string, config: Record<string, unknown>) =>
    request<{ name: string }>("/api/mcp/servers", { name, config }),
  updateMcpServer: (name: string, changes: { config?: Record<string, unknown>; enabled?: boolean }) =>
    request<{ name: string }>(`/api/mcp/servers/${encodeURIComponent(name)}`, changes, "PATCH"),
  deleteMcpServer: (name: string) =>
    request<{ ok: true }>(`/api/mcp/servers/${encodeURIComponent(name)}`, {}, "DELETE"),
  /** What is installed: the user's own plugins and the ones this folder brings. */
  plugins: () => request<{ plugins: PluginRow[] }>("/api/plugins"),
  /** What other agents' config folders on this machine hold, ready to import. */
  agentImports: () => request<{ sources: AgentImportSource[] }>("/api/import/agents"),
  // Agent Teams: active teams, saved team templates and defaults.
  teams: () => request<TeamsPayload>("/api/teams"),
  startTeam: (sessionId: string, defaultWorkerMode?: TeamDefaultWorkerMode) =>
    request<{ ok: true; team: TeamView }>("/api/teams/start", {
      session_id: sessionId,
      ...(defaultWorkerMode ? { default_worker_mode: defaultWorkerMode } : {}),
    }),
  createTeamWorkers: (sessionId: string, workers: TeamWorkerSpec[], opts?: { savedTeamId?: string; allowFullFromTemplate?: boolean }) =>
    request<{
      ok: true;
      team: TeamView;
      results: Array<{ ok: boolean; role: string; label: string; worker?: TeamWorkerView; error?: string }>;
      soft_limit?: number;
      hard_limit?: number;
    }>("/api/teams/workers/create", {
      session_id: sessionId,
      workers,
      ...(opts?.savedTeamId ? { saved_team_id: opts.savedTeamId } : {}),
      ...(opts?.allowFullFromTemplate ? { allow_full_from_template: true } : {}),
    }),
  sendTeamWorker: (sessionId: string, worker: string, message: string, delivery?: "queue" | "steer") =>
    request<{ ok: true; team: TeamView; worker: TeamWorkerView; receipt: TeamWorkerReceipt }>("/api/teams/workers/send", {
      session_id: sessionId, worker, message, ...(delivery ? { delivery } : {}),
    }),
  interruptTeamWorker: (sessionId: string, worker: string, message: string) =>
    request<{ ok: true; team: TeamView; receipt: { worker_id: string; session_id: string; queued_message_id?: string; stop_outcome: string } }>("/api/teams/workers/interrupt", {
      session_id: sessionId, worker, message,
    }),
  controlTeamWorker: (sessionId: string, action:
    "idle" | "archive" | "update" | "end" | "focus"
    | "queue_cancel" | "queue_promote" | "queue_edit" | "queue_merge" | "queue_top" | "queue_move", args?: {
    worker?: string;
    queue_id?: string;
    queue_ids?: string[];
    message?: string;
    direction?: "up" | "down" | "top" | "bottom";
    position?: number;
    changes?: { role?: string; label?: string; model?: string; provider_id?: string; effort?: string; mode?: TeamPermissionMode | ""; role_prompt?: string };
  }) =>
    request<{ ok: true; team: TeamView | null; result?: unknown; results?: unknown; worker?: TeamWorkerView; merged?: string; removed?: string[]; edited?: string; text?: string; moved?: string; position?: number }>("/api/teams/workers/control", {
      session_id: sessionId, action, ...(args ?? {}),
    }),
  saveTeamSettings: (settings: TeamSettings) =>
    request<{ ok: true; settings: TeamSettings }>("/api/teams/settings", { settings }, "PUT"),
  /** Stored Worker conclusions not yet claimed by this Lead. */
  pendingTeamReports: (sessionId: string) =>
    request<{ team_id: string; reports: TeamReport[]; count: number }>(
      `/api/teams/reports?session_id=${encodeURIComponent(sessionId)}`,
    ),
  /** Claim pending conclusions: the Lead receives each once and it stops counting as pending. */
  claimTeamReports: (sessionId: string, reportIds?: string[]) =>
    request<{
      ok: true;
      team_id: string;
      claimed: TeamReport[];
      already_claimed: string[];
      missing: string[];
      pending_count: number;
      delivered: boolean;
    }>("/api/teams/reports/claim", {
      session_id: sessionId,
      ...(reportIds?.length ? { report_ids: reportIds } : {}),
    }),
  saveTeamTemplates: (templates: Array<{ id?: string; name: string; revision?: number; command?: string; description?: string; members: TeamWorkerSpec[] }>) =>
    request<{ ok: true; templates: SavedTeamView[] }>("/api/teams/templates", { templates }, "PUT"),
  exportTeamTemplates: () =>
    request<{ version: number; templates: Array<{ name: string; members: TeamWorkerSpec[] }> }>("/api/teams/templates/export"),
  importTeamTemplates: (templates: Array<{ name: string; members: TeamWorkerSpec[] }>) =>
    request<{ ok: true; templates: SavedTeamView[]; imported: number }>("/api/teams/templates/import", { templates }),
  /** Replaces a session's extra writable directories; the page receives the new state. */
  setExtraDirs: (id: string, dirs: string[]) =>
    request<{ ok: true; extra_dirs: string[]; state: SessionState }>(`/api/sessions/${encodeURIComponent(id)}/extra-dirs`, { dirs }),
  /** Imports the chosen items; the service rescans and matches them itself. */
  applyAgentImports: (selections: Array<{ source: string; items: string[] }>) =>
    request<{
      imported: Array<{ kind: string; name: string; source: string }>;
      skipped: Array<{ kind: string; name: string; source: string; reason: string; code?: string }>;
    }>("/api/import/agents/apply", { selections }),
  // The marketplace routes name an entry of the built-in list and never an address: where a plugin
  // comes from is the list's decision, not the page's. Names and descriptions come back in the
  // language the page is showing.
  /** The listing as the page may use it, whatever the service made of the request. */
  marketplace: (locale: string) =>
    request<unknown>(`/api/plugins/marketplace?locale=${encodeURIComponent(locale)}`).then(marketplaceListing),
  /** Reads the public catalogue again now; the listing comes back with it. */
  refreshMarketplace: (locale: string) =>
    request<unknown>("/api/plugins/marketplace/refresh", { locale }).then(marketplaceListing),
  previewMarketplacePlugin: (id: string) =>
    request<PluginPreview & { installed: false }>("/api/plugins/marketplace/preview", { id }),
  /** Installs the entry, or brings an installed one up to its upstream once the preview was seen. */
  installMarketplacePlugin: (id: string, digest: string) =>
    request<{ name: string; installed: true; updated: boolean }>("/api/plugins/marketplace/install", { id, digest }),
  /** Compares each installed plugin's own folder with upstream; `ok` is false when no repository answered. */
  checkPluginUpdates: () =>
    request<{
      ok: boolean;
      checkedAt: number;
      entries: { id: string; state: "available" | "current" }[];
      unreachable: string[];
    }>("/api/plugins/updates/check", {}),
  setPluginEnabled: (name: string, enabled: boolean) =>
    request<{ ok: true }>(`/api/plugins/${encodeURIComponent(name)}/${enabled ? "enable" : "disable"}`, {}),
  removePlugin: (name: string) =>
    request<{ ok: true }>(`/api/plugins/${encodeURIComponent(name)}`, {}, "DELETE"),
  search: (q: string, archived = false) =>
    request<{ hits: { sessionId: string; title: string; at: number; kind: string; snippet: string }[] }>(
      `/api/search?q=${encodeURIComponent(q)}${archived ? "&archived=1" : ""}`),
  // The Git panel's writes; the server answers with the new status so the list redraws once.
  // The folder travels in the query, as it does for every read: the write route takes its folder
  // from there, and a folder sent only in the body would be ignored — the write would land in
  // whatever folder the service was started in.
  gitOp: (cwd: string, action: string, body: Record<string, unknown> = {}) =>
    request<{ ok: boolean; output?: string; error?: string; status?: GitStatus }>(
      `/api/workbench/git?cwd=${encodeURIComponent(cwd)}`, { action, ...body }),
  gitDiff: (cwd: string, path: string, staged = false) =>
    request<{ patch: string }>(
      `/api/workbench/git-diff?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}${staged ? "&staged=1" : ""}`),
  /** Every file of one Git source with its own patch: what the review panel lists and acts on. */
  gitReview: (cwd: string, source: GitReviewSource) =>
    request<GitReviewListing>(
      `/api/workbench/git-review?cwd=${encodeURIComponent(cwd)}&source=${encodeURIComponent(source)}`),
  /** One file's patch for a Git source, for a diff the listing left out to keep it bounded. */
  gitFilePatch: (cwd: string, source: GitReviewSource, filePath: string) =>
    request<{ ok: true; patch: string } | { ok: false; code: string; error: string }>(
      `/api/workbench/git-file-patch?cwd=${encodeURIComponent(cwd)}&source=${encodeURIComponent(source)}&path=${encodeURIComponent(filePath)}`),
  /** A page of commits with parents and refs, laid out as lanes by the Git panel. */
  gitCommits: (cwd: string, max = 50, skip = 0) =>
    request<{ ok: boolean; commits: Array<{ hash: string; parents: string[]; refs: string[]; subject: string; author: string; time: number }>; truncated: boolean; error: string }>(
      `/api/workbench/git-commits?cwd=${encodeURIComponent(cwd)}&max=${max}&skip=${skip}`),
  /** A file's diff against a turn's snapshot range or the session's baseline snapshot. */
  sessionDiff: (id: string, path: string, opts?: { scope?: "turn" | "session"; from?: string | null; to?: string | null; message?: number | null }) => {
    const params = new URLSearchParams({ path });
    if (opts?.scope === "session") params.set("scope", "session");
    if (opts?.from) params.set("from", opts.from);
    if (opts?.to) params.set("to", opts.to);
    if (typeof opts?.message === "number" && Number.isInteger(opts.message) && opts.message > 0) {
      params.set("message", String(opts.message));
    }
    return request<{ patch: string }>(`/api/sessions/${id}/changes/diff?${params.toString()}`);
  },
  downloadUrl: (cwd: string, path: string) =>
    `/api/workbench/download?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
  /** The same file with its own type, for an element that draws it: a PDF, a video, a recording. */
  fileUrl: (cwd: string, path: string) =>
    `/api/workbench/download?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}&inline=1`,
  // Attachments travel with the next message; the server keeps the files after it is sent.
  /** The saved rules, and the reason they could not be read when they could not: the gate refuses on it. */
  permissionRules: () => request<{ rules: PermissionRuleRow[]; error?: string | null }>("/api/permission-rules"),
  savePermissionRules: (rules: PermissionRuleRow[]) =>
    request<{ rules: PermissionRuleRow[] }>("/api/permission-rules", { rules }, "PUT"),
  attachments: (id: string) =>
    request<{ items: Attachment[]; pending: string[] }>(`/api/sessions/${id}/attachments`),
  addAttachment: (id: string, name: string, data: string, mime?: string) =>
    request<{ item: Attachment }>(`/api/sessions/${id}/attachments`, { name, data, mime }),
  removeAttachment: (id: string, attachmentId: string) =>
    request<{ ok: boolean }>(`/api/sessions/${id}/attachments`, { id: attachmentId }, "DELETE"),
  suggestions: (id: string) =>
    request<{ suggestions: { text: string }[] }>(`/api/sessions/${id}/suggestions`),
  prediction: (id: string) =>
    request<{ prediction: string }>(`/api/sessions/${id}/prediction`),
  trace: (id: string) =>
    request<{ entries: { at: number; provider: string; model: string; url: string; status: number | null;
      stream: boolean; attempts: number; durationMs: number; promptTokens: number; completionTokens: number;
      cachedPromptTokens: number; error?: string }[] }>(`/api/sessions/${id}/trace`),
  /**
   * What one sub-agent did, from the line after `after`: the events in the page's own protocol, so
   * the conversation's rows are drawn from them as they are from the conversation's own. It comes
   * in parts: `more` says the part was full and the next read starts after `cursor`. A tool's
   * output is cut in the middle when it is long, and says so with `truncated`.
   */
  subagentTrace: (id: string, agentId: string, after = 0) =>
    request<{ events: UiEvent[]; cursor: number; more: boolean; status: string }>(
      `/api/sessions/${id}/subagents/${agentId}/trace?after=${Math.max(0, Math.floor(after))}`,
    ),
  /** Ends one running sub-agent; the service refuses one it did not see start, or that has ended. */
  stopSubagent: (id: string, agentId: string, runId?: string) =>
    request<{ ok: true }>(`/api/sessions/${id}/subagents/${agentId}/stop`, runId ? { runId } : {}),
  /** Live collaboration overview of this session's sub-agents: state, receipts and acceptance. */
  subagentOverview: (id: string) =>
    request<{ subagents: SubagentOverviewRow[] }>(`/api/sessions/${id}/subagents/overview`),
  /** The background commands this conversation started (bash run_in_background). */
  tasks: (id: string) => request<{ tasks: BackgroundTaskRow[] }>(`/api/sessions/${id}/tasks`),
  taskOutput: (id: string, taskId: string, maxChars = 16000) =>
    request<{ task: BackgroundTaskRow; output: string }>(
      `/api/sessions/${id}/tasks/${encodeURIComponent(taskId)}/output?maxChars=${maxChars}`,
    ),
  stopTask: (id: string, taskId: string) =>
    request<{ ok: true; task?: BackgroundTaskRow }>(
      `/api/sessions/${id}/tasks/${encodeURIComponent(taskId)}/stop`, {},
    ),
  /** Unified background work (tasks, Workers, sub-agents) for one conversation or across all. */
  backgroundWork: (id: string) => request<BackgroundWorkResponse>(`/api/sessions/${id}/background-work`),
  allBackgroundWork: () => request<BackgroundWorkResponse>("/api/background-work"),
  stopBackgroundWork: (id: string) =>
    request<{ ok: true; stopped: { tasks: string[]; workers: string[]; subagents: string[] }; unread: string[] }>(
      `/api/sessions/${id}/background-work/stop`, {},
    ),
  readBackgroundWork: (id: string, ids?: string[]) =>
    request<{ ok: boolean; unread?: string[] }>(
      `/api/sessions/${id}/background-work/read`, ids ? { ids } : {},
    ),
  /** Set or clear a branch label on a fork/side conversation. */
  setBranchLabel: (id: string, label: string | null) =>
    request<{ ok: boolean; id: string; branch_origin: BranchOrigin | null; error?: string }>(
      `/api/sessions/${encodeURIComponent(id)}/branch-label`, { label },
    ),
  /** Read-only conversation tree: roots, forks, side branches, labels and previews. */
  sessionTree: () => request<SessionTreeProjection>("/api/session-tree"),
  /** Worklines (Spaces): objective, context.md revisions, sessions and the deliverable Library. */
  spaces: () => request<{ spaces: SpaceView[] }>("/api/spaces"),
  createSpace: (input: { id?: string; name: string; objective?: string; projects?: string[] }) =>
    request<{ space: SpaceView }>("/api/spaces", input),
  space: (id: string) => request<SpaceBundle>(`/api/spaces/${encodeURIComponent(id)}`),
  updateSpace: (id: string, input: { name?: string; objective?: string; projects?: string[] }) =>
    request<{ space: SpaceView }>(`/api/spaces/${encodeURIComponent(id)}/update`, input),
  writeSpaceContext: (id: string, content: string, expectedRevision?: number) =>
    request<{ context: SpaceContext }>(`/api/spaces/${encodeURIComponent(id)}/context`, {
      content, ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
    }, "PUT"),
  addSpaceSession: (id: string, sessionId: string) =>
    request<{ ok: boolean; space: SpaceView }>(`/api/spaces/${encodeURIComponent(id)}/sessions/add`, { session_id: sessionId }),
  removeSpaceSession: (id: string, sessionId: string) =>
    request<{ ok: boolean; space: SpaceView }>(`/api/spaces/${encodeURIComponent(id)}/sessions/remove`, { session_id: sessionId }),
  addSpaceArtifact: (id: string, input: { path: string; title?: string; kind?: string; session_id?: string | null; note?: string }) =>
    request<{ artifact: SpaceArtifact; artifacts: SpaceArtifact[] }>(`/api/spaces/${encodeURIComponent(id)}/artifacts/add`, input),
  removeSpaceArtifact: (id: string, artifactId: string) =>
    request<{ ok: boolean; artifacts: SpaceArtifact[] }>(`/api/spaces/${encodeURIComponent(id)}/artifacts/remove`, { artifact_id: artifactId }),
  /** Coordinator tasks dispatched by the assistant, across every session. */
  coordinatorTasks: () => request<{ tasks: CoordinatorTaskRow[] }>("/api/tasks"),
  stopCoordinatorTask: (id: string) =>
    request<{ task: CoordinatorTaskRow }>(`/api/tasks/${encodeURIComponent(id)}/stop`, {}),
  cancelCoordinatorTask: (id: string) =>
    request<{ task: CoordinatorTaskRow }>(`/api/tasks/${encodeURIComponent(id)}/cancel`, {}),
  takeOverCoordinatorTask: (id: string) =>
    request<{ task: CoordinatorTaskRow }>(`/api/tasks/${encodeURIComponent(id)}/take-over`, {}),
  sendCoordinatorTask: (id: string, message: string) =>
    request<{ task: CoordinatorTaskRow }>(`/api/tasks/${encodeURIComponent(id)}/send`, { message }),
  models: () =>
    request<{ models: string[]; current: string; models_scope: string }>("/api/models"),
  // Providers: profiles never carry a key; `key` is what the service will say about one.
  providers: () => request<ProvidersPayload>("/api/providers"),
  saveProvider: (draft: ProviderDraft) => request<{ provider: ProviderRow }>("/api/providers", draft),
  /** Makes one model the profile's own default; the service does the read and the write in one step. */
  setDefaultModel: (id: string, model: string | null) =>
    request<{ provider: ProviderRow }>(`/api/providers/${encodeURIComponent(id)}/default-model`, { model }),
  deleteProvider: (id: string, dropKey = false) =>
    request<{ ok: boolean; droppedKey: boolean }>(
      `/api/providers/${encodeURIComponent(id)}${dropKey ? "?dropKey=1" : ""}`, {}, "DELETE",
    ),
  setProviderKey: (id: string, key: string) =>
    request<{ key: KeyDescription }>(`/api/providers/${encodeURIComponent(id)}/key`, { key }),
  revealProviderKey: (id: string) =>
    request<{ key: string }>(`/api/providers/${encodeURIComponent(id)}/key`),
  clearProviderKey: (id: string) =>
    request<{ key: KeyDescription }>(`/api/providers/${encodeURIComponent(id)}/key`, {}, "DELETE"),
  /** Starts an account sign-in; returns the device code / browser URL to show the person. */
  providerOAuthLogin: (id: string) =>
    request<{ status: ProviderOAuthLoginStatus }>(`/api/providers/${encodeURIComponent(id)}/oauth/login`, {}),
  providerOAuthStatus: (id: string) =>
    request<{ status: ProviderOAuthLoginStatus; oauth: ProviderOAuthCredentialStatus }>(
      `/api/providers/${encodeURIComponent(id)}/oauth/status`,
    ),
  providerOAuthCancel: (id: string) =>
    request<{ ok: boolean }>(`/api/providers/${encodeURIComponent(id)}/oauth/cancel`, {}),
  providerOAuthLogout: (id: string) =>
    request<{ oauth: ProviderOAuthCredentialStatus; key: KeyDescription }>(
      `/api/providers/${encodeURIComponent(id)}/oauth/logout`, {},
    ),
  /** Whether the built-in search is on, which source answers first, and which engines hold a key. */
  searchStatus: () => request<SearchStatus>("/api/search-status"),
  /** Stores one more key for an engine beside the provider keys; the engine's keys are used in turn. */
  saveSearchEngineKey: (engine: string, key: string) =>
    request<SearchStatus>("/api/search-engine-key", { engine, key }),
  /** Removes one stored key, named by the id the status gave it. */
  removeSearchEngineKey: (engine: string, keyId: string) =>
    request<SearchStatus>("/api/search-engine-key", { engine, keyId }, "DELETE"),
  /** One real query through the chain, or through one engine when it is named. */
  testSearch: (engine?: string) =>
    request<{ ok: boolean; engine: string | null; ms: number; results: number; message: string }>(
      "/api/search-test", engine === undefined ? {} : { engine },
    ),
  probeProvider: (id: string) =>
    request<{
      ok: boolean;
      status: number | null;
      ms: number;
      error?: string;
      /** Which check was made: one shortest question to a model, or the model list. */
      checked?: "chat" | "models";
      /** The model that was asked, when the check was a question. */
      model?: string;
    }>(
      `/api/providers/${encodeURIComponent(id)}/probe`, {},
    ),
  /** Asks one model a shortest question through the transport a conversation uses. */
  probeModel: (id: string, model: string) =>
    request<ModelProbe>(`/api/providers/${encodeURIComponent(id)}/model-probe`, { model }),
  /** What the model catalogue knows about one model id; `found` is false when it knows nothing about it. */
  modelCatalog: (model: string) =>
    request<{ found: boolean; contextWindow?: number; maxOutput?: number; efforts?: string[]; inputs?: string[] }>(`/api/model-catalog?model=${encodeURIComponent(model)}`),
  /** What the provider itself lists, with the levels, sizes and inputs it says each model has. */
  providerModels: (id: string) =>
    request<{ models: ProviderModelInfo[] }>(`/api/providers/${encodeURIComponent(id)}/models`),
  providerTemplates: () => request<{ templates: ProviderTemplate[] }>("/api/providers/templates"),
  exportProviders: () => request<ProvidersExport>("/api/providers/export"),
  importProviders: (data: unknown) => request<{ providers: ProviderRow[] }>("/api/providers/import", { data }),

  // Memory: the user writes it, the model only reads the index the service injects. `scope:
  // "global"` is the one set that belongs to no project: what the assistant remembers across all
  // of them.
  memory: (cwd?: string, scope?: "global") =>
    request<MemoryPayload>(`/api/memory${scope === "global" ? "?scope=global" : cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`),
  memoryEntry: (name: string, cwd?: string, scope?: "global") => {
    const params = new URLSearchParams({ name });
    if (scope === "global") params.set("scope", "global");
    else if (cwd) params.set("cwd", cwd);
    return request<{ entry: MemoryEntry; body: string }>(`/api/memory/entry?${params.toString()}`);
  },
  saveMemory: (draft: MemoryDraft) => request<{ entry: MemoryEntry }>("/api/memory", draft),
  deleteMemory: (name: string, cwd?: string, scope?: "global") =>
    request<{ ok: true }>(
      `/api/memory/${encodeURIComponent(name)}${scope === "global" ? "?scope=global" : cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`, {}, "DELETE",
    ),
  memoryLedger: (cwd?: string, scope?: "global") =>
    request<MemoryLedgerPayload>(
      `/api/memory/ledger${scope === "global" ? "?scope=global" : cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`,
    ),
  updateLedgerStatus: (draft: {
    id?: string; name?: string; status: "superseded" | "completed"; reason: string;
    cwd?: string; scope?: "global"; operationId?: string;
  }) => request<{ row: LedgerRow; rows: LedgerRow[] }>("/api/memory/ledger/status", draft),

  // Schedules: the service runs them in its own process and never catches up after a restart.
  schedules: () => request<{ schedules: ScheduleRow[] }>("/api/schedules"),
  scheduleHistory: (id?: string, limit = 30) =>
    request<{ history: ScheduleLedgerRow[] }>(
      `/api/schedules/history?limit=${encodeURIComponent(String(limit))}${id ? `&id=${encodeURIComponent(id)}` : ""}`,
    ),
  saveSchedule: (draft: ScheduleDraft) => request<{ schedule: ScheduleRow }>("/api/schedules", draft),
  deleteSchedule: (id: string) =>
    request<{ ok: true }>(`/api/schedules/${encodeURIComponent(id)}`, {}, "DELETE"),
  runSchedule: (id: string) =>
    request<{ ok: boolean; started: boolean; skipped: boolean; error?: string }>(
      `/api/schedules/${encodeURIComponent(id)}/run`, {},
    ),
  stopSchedule: (id: string) =>
    request<{ ok: boolean; stopped: boolean }>(`/api/schedules/${encodeURIComponent(id)}/stop`, {}),

  // Automations: multi-step workflows triggered manually, on schedule, or on session turn end.
  automations: () => request<{ automations: AutomationRow[] }>("/api/automations"),
  automationHistory: (id?: string, limit = 30) =>
    request<{ history: AutomationLedgerRow[] }>(
      `/api/automations/history?limit=${encodeURIComponent(String(limit))}${id ? `&id=${encodeURIComponent(id)}` : ""}`,
    ),
  saveAutomation: (draft: AutomationDraft) => request<{ automation: AutomationRow }>("/api/automations", draft),
  deleteAutomation: (id: string) =>
    request<{ ok: true }>(`/api/automations/${encodeURIComponent(id)}`, {}, "DELETE"),
  runAutomation: (id: string) =>
    request<{ ok: boolean; started: boolean; skipped: boolean; error?: string }>(
      `/api/automations/${encodeURIComponent(id)}/run`, {},
    ),
  stopAutomation: (id: string) =>
    request<{ ok: boolean; stopped: boolean }>(`/api/automations/${encodeURIComponent(id)}/stop`, {}),

  // Code review: connections and repositories never carry tokens; the service holds them.
  codeReviewState: () => request<CodeReviewState>("/api/code-review/state"),
  codeReviewConnectStart: (platform: CodeReviewPlatform) =>
    request<CodeReviewConnectStart>("/api/code-review/connect/start", { platform }),
  /** Saves one platform's OAuth application credentials (stored in the service credential file). */
  codeReviewApp: (platform: CodeReviewPlatform, clientId: string, clientSecret?: string) =>
    request<{ ok: boolean; configured: boolean; hasClientSecret?: boolean }>("/api/code-review/app", {
      platform, clientId, ...(clientSecret ? { clientSecret } : {}),
    }),
  codeReviewAppClear: (platform: CodeReviewPlatform) =>
    request<{ ok: boolean; configured: boolean }>("/api/code-review/app", { platform, remove: true }),
  codeReviewConnectPoll: (platform: CodeReviewPlatform) =>
    request<CodeReviewConnectPoll>("/api/code-review/connect/poll", { platform }),
  codeReviewConnectCancel: (platform: CodeReviewPlatform) =>
    request<{ ok: boolean }>("/api/code-review/connect/cancel", { platform }),
  codeReviewDisconnect: (platform: CodeReviewPlatform) =>
    request<{ ok: boolean }>("/api/code-review/disconnect", { platform }),
  codeReviewRepo: (platform: CodeReviewPlatform, repo: string, action: "add" | "remove") =>
    request<{ ok: boolean; state?: CodeReviewState }>("/api/code-review/repos", { platform, repo, action }),
  /** Lists the connected account's repositories on one platform (read-only). */
  codeReviewRepos: (platform: CodeReviewPlatform) =>
    request<{ platform: CodeReviewPlatform; repositories: CodeReviewRepository[]; truncated: boolean }>(
      `/api/code-review/repos?platform=${encodeURIComponent(platform)}`,
    ),
  codeReviewPulls: (options: { platform?: CodeReviewPlatform; repo?: string; state?: string; page?: number } = {}) => {
    const query = new URLSearchParams();
    if (options.platform) query.set("platform", options.platform);
    if (options.repo) query.set("repo", options.repo);
    if (options.state) query.set("state", options.state);
    if (options.page) query.set("page", String(options.page));
    const qs = query.toString();
    return request<{ pulls: CodeReviewPullSummary[]; errors: { platform: string; repo: string; message: string }[]; truncated: boolean; viewer?: Partial<Record<CodeReviewPlatform, string>> }>(
      `/api/code-review/pulls${qs ? `?${qs}` : ""}`,
    );
  },
  codeReviewPull: (platform: CodeReviewPlatform, repo: string, number: number) =>
    request<CodeReviewPullResponse>(
      `/api/code-review/pull?platform=${encodeURIComponent(platform)}&repo=${encodeURIComponent(repo)}&number=${number}`,
    ),
  /** The pull request or issue a conversation is bound to, or null for an ordinary conversation. */
  codeReviewSession: (sessionId: string) =>
    request<{ target: CodeReviewBinding | null }>(
      `/api/code-review/session?sessionId=${encodeURIComponent(sessionId)}`,
    ),
  /** Merges an open pull request on the platform after confirmation. */
  codeReviewPullMerge: (platform: CodeReviewPlatform, repo: string, number: number, confirm: boolean, headSha?: string) =>
    request<{ ok: boolean; reason?: string; message?: string; error?: string }>("/api/code-review/pull-merge", {
      platform, repo, number, confirm, ...(headSha ? { headSha } : {}),
    }),
  /** Closes an open pull request without merging it after confirmation. */
  codeReviewPullClose: (platform: CodeReviewPlatform, repo: string, number: number, confirm: boolean) =>
    request<{ ok: boolean; reason?: string; message?: string; error?: string }>("/api/code-review/pull-close", {
      platform, repo, number, confirm,
    }),
  codeReviewAi: (platform: CodeReviewPlatform, repo: string, number: number) =>
    request<CodeReviewAiResult>("/api/code-review/ai-review", { platform, repo, number }),
  codeReviewWriteback: (payload: {
    platform: CodeReviewPlatform;
    repo: string;
    number: number;
    kind: "comment" | "review";
    event?: "approve" | "request_changes" | "comment";
    body?: string;
    draft?: CodeReviewDraft;
    /** Comment id to reply to; the service posts a thread reply or a quoted comment. */
    replyTo?: string;
    /** The quoted preview that was confirmed; the service refuses to post if the target changed. */
    replyQuote?: string;
    /** The head commit id the page showed; comments are refused if the pull request moved. */
    headSha?: string;
    /** Ask for the exact final payload without sending anything. */
    preview?: boolean;
    /** When sending a review: the previewed body; a different result is refused as stale. */
    expectedBody?: string;
    /** When sending a review: the previewed inline comment count; a different result is refused as stale. */
    expectedInlineCount?: number;
    /** When sending after a preview: the preview's sign-in token; refused with 409 if the account changed. */
    expectedSignInToken?: string;
    confirm: boolean;
  }) => request<CodeReviewWritebackResult>("/api/code-review/writeback", payload),
  codeReviewChat: (platform: CodeReviewPlatform, repo: string, number: number, text: string, options?: CodeReviewChatOptions) =>
    request<{ ok: boolean; sessionId: string; created: boolean }>("/api/code-review/chat", {
      platform, repo, number, text,
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.mode ? { mode: options.mode } : {}),
      ...(options?.effort !== undefined ? { effort: options.effort } : {}),
    }),
  codeReviewIssueChat: (platform: CodeReviewPlatform, repo: string, number: string, text: string, options?: CodeReviewChatOptions) =>
    request<{ ok: boolean; sessionId: string; created: boolean }>("/api/code-review/issue-chat", {
      platform, repo, number, text,
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.mode ? { mode: options.mode } : {}),
      ...(options?.effort !== undefined ? { effort: options.effort } : {}),
    }),
  codeReviewIssues: (options: { platform?: CodeReviewPlatform; repo?: string; state?: string; page?: number } = {}) => {
    const query = new URLSearchParams();
    if (options.platform) query.set("platform", options.platform);
    if (options.repo) query.set("repo", options.repo);
    if (options.state) query.set("state", options.state);
    if (options.page) query.set("page", String(options.page));
    const qs = query.toString();
    return request<{ issues: CodeReviewIssueSummary[]; errors: { platform: string; repo: string; message: string }[]; truncated: boolean }>(
      `/api/code-review/issues${qs ? `?${qs}` : ""}`,
    );
  },
  codeReviewIssue: (platform: CodeReviewPlatform, repo: string, number: string) =>
    request<CodeReviewIssueResponse>(
      `/api/code-review/issue?platform=${encodeURIComponent(platform)}&repo=${encodeURIComponent(repo)}&number=${encodeURIComponent(number)}`,
    ),
  /** Posts a comment on an issue after confirmation; the service sends it to the platform. */
  codeReviewIssueComment: (platform: CodeReviewPlatform, repo: string, number: string, body: string, confirm: boolean) =>
    request<{ ok: boolean; reason?: string; message?: string; error?: string; comment?: CodeReviewComment }>(
      "/api/code-review/issue-comment",
      { platform, repo, number, body, confirm },
    ),
  /** Closes or reopens an issue after confirmation. */
  codeReviewIssueState: (platform: CodeReviewPlatform, repo: string, number: string, state: "open" | "closed", confirm: boolean) =>
    request<{ ok: boolean; reason?: string; message?: string; error?: string; state?: string }>(
      "/api/code-review/issue-state",
      { platform, repo, number, state, confirm },
    ),
  /** Checks a pull request out into its own managed worktree and starts a session there. */
  codeReviewCheckout: (platform: CodeReviewPlatform, repo: string, number: number, cwd?: string) =>
    request<CodeReviewCheckoutResult>("/api/code-review/checkout", {
      platform, repo, number, ...(cwd ? { cwd } : {}),
    }),
  /** Merges the worktree branch of a pull request's fix session back into the project's current branch. */
  codeReviewMerge: (platform: CodeReviewPlatform, repo: string, number: number) =>
    request<CodeReviewMergeResult>("/api/code-review/merge", { platform, repo, number }),
  /** Merges the worktree branch of an issue's fix session back into the project's current branch. */
  codeReviewIssueMerge: (platform: CodeReviewPlatform, repo: string, number: string) =>
    request<CodeReviewMergeResult>("/api/code-review/issue-merge", { platform, repo, number }),
  /** Starts a worktree session from the project's current HEAD to fix an issue. */
  codeReviewIssueCheckout: (platform: CodeReviewPlatform, repo: string, number: string, text?: string) =>
    request<CodeReviewCheckoutResult>("/api/code-review/issue-checkout", {
      platform, repo, number, ...(text ? { text } : {}),
    }),
};

export interface TaskCompleteEvent {
  type: "task_complete";
  kind: "schedule" | "automation";
  id: string;
  title: string;
  ok: boolean;
  outcome: ScheduleOutcome;
  summary: string;
  at: number;
}

type SessionAttentionEvent = { type: "session_attention"; id: string; busy: boolean; pending_approvals: number; turn_outcome?: "done" | "error" };

export function globalEvents(onEvent: (event: TaskCompleteEvent | SessionAttentionEvent) => void): () => void {
  const source = new EventSource("/api/events/global");
  source.onmessage = (message) => {
    try {
      const event = JSON.parse(message.data) as Partial<SessionAttentionEvent> | TaskCompleteEvent;
      if (event.type === "task_complete") onEvent(event);
      if (event.type === "session_attention" && typeof event.id === "string" && event.id
        && typeof event.busy === "boolean" && typeof event.pending_approvals === "number"
        && Number.isSafeInteger(event.pending_approvals) && event.pending_approvals >= 0
        && (event.turn_outcome === undefined || event.turn_outcome === "done" || event.turn_outcome === "error")) {
        onEvent(event as SessionAttentionEvent);
      }
    } catch {
      // ignore malformed frame
    }
  };
  return () => source.close();
}

export function eventSource(id: string, onEvent: (event: UiEvent) => void, onHello: () => void): () => void {
  const source = new EventSource(`/api/sessions/${id}/events`);
  source.onmessage = (message) => {
    try {
      const event = JSON.parse(message.data) as UiEvent;
      if (event.type === "hello") onHello();
      onEvent(event);
    } catch {
      // A partial frame is dropped; the next one carries the rest.
    }
  };
  return () => source.close();
}
