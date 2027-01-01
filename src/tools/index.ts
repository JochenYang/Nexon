/**
 * The built-in tools the harness always offers next to `bash`.
 *
 * They are plain OpenAI function definitions plus one runner, so the agent
 * reaches them through the same seam it uses for MCP tools: permissions,
 * hooks, approval and tracing all see them as ordinary tool calls. `fetch` and
 * `websearch` reach the network; the five file tools stay inside the workdir.
 */

import type { ContentPart } from "../types.js";
import type { ToolDiff } from "../diff.js";
import { sanitizeUrl } from "../trace.js";
import { blockedNetworkUrl } from "../policy.js";
import { AGENT_TOOL, BASH_TOOL, SEND_MESSAGE_TOOL, TOOL_SEARCH_TOOL } from "../prompt.js";
import { FETCH_TOOL, runFetch, type FetchOptions } from "./fetch.js";
import { WEBSEARCH_TOOL, runWebsearch, type WebsearchOptions } from "./websearch.js";
import { READ_TOOL, runRead } from "./read.js";
import { WRITE_TOOL, runWrite } from "./write.js";
import { EDIT_TOOL, runEdit } from "./edit.js";
import { GREP_TOOL, runGrep } from "./grep.js";
import { FIND_TOOL, runFind } from "./find.js";
import { MEMORY_TOOL, runMemory, type MemoryToolOutcome } from "./memory.js";
import { SESSION_SEARCH_TOOL, runSessionSearch, type SessionSearchOptions, type SessionSearchOutcome } from "./session-search.js";
import { SCHEDULE_TOOL, runScheduleTool, type ScheduleToolOptions, type ScheduleToolOutcome } from "./schedule.js";
import {
  SPACE_TOOL_DEFINITIONS, SPACE_TOOL_NAMES, runSpaceTool, type SpaceToolOptions,
} from "./space.js";
import {
  COORDINATOR_TASK_TOOL_DEFINITIONS, COORDINATOR_TASK_TOOL_NAMES, runCoordinatorTaskTool,
  type CoordinatorTaskToolOptions,
} from "./coordinator.js";
import { BROWSER_TOOL, runBrowser, bridgePageProbe, type BrowserBridge, type BrowserOutcome } from "./browser.js";
import type { BrowserWriteLedger } from "../browser-write-ledger.js";
import type { BrowserPageProbe } from "../browser-core.js";
import { ASK_TOOL, runAsk, type AskHandler, type AskOutcome } from "./ask.js";
import { RENDER_WIDGET_TOOL, runRenderWidget, type RenderWidgetOutcome, type RenderWidgetPayload } from "./render-widget.js";
import { PRESENT_PLAN_TOOL, runPresentPlan, type PlanCardPayload, type PresentPlanOutcome } from "./present-plan.js";
import { PLUGIN_TOOL, runPluginTool, type PluginToolOptions } from "./plugin.js";
import {
  NEXON_CONFIG_TOOL, NEXON_CONFIG_READ_ACTIONS, NEXON_CONFIG_WRITE_ACTIONS, runNexonConfigTool,
  type NexonConfigBridge, type NexonConfigOutcome,
} from "./nexon-config.js";
import { UPDATE_STEPS_TOOL, runUpdateSteps, type TodoItem } from "./steps.js";
import {
  COMPUTER_TOOL, MAX_COMPUTER_CALLS_PER_TURN, computerBatchForbidden, parseComputerBatch,
  runComputerBatch, type ComputerExecutorOptions, type ComputerOverlayEvent,
} from "../computer.js";
import {
  runRemoteEdit, runRemoteFind, runRemoteGrep, runRemoteRead, runRemoteWrite,
  type RemoteFileTarget,
} from "./remote-fs.js";
import { SSH_TOOL_NAMES, runSshTool } from "./ssh.js";
import {
  CODE_INDEX_TOOL_DEFINITIONS, CODE_INDEX_TOOL_NAMES, isCodeIndexTool, runCodeIndexTool, type CodeIndexToolOptions,
} from "./code-index.js";
import type { MemoryOptions } from "../memory.js";
import { OFFICE_TOOL, runOfficeTool } from "../office/index.js";
import { MAIL_TOOL, runMailTool } from "./mail.js";
import { CONNECTOR_CLI_TOOL, runConnectorCliTool } from "./connector-cli.js";

export { FETCH_TOOL, runFetch } from "./fetch.js";
export { WEBSEARCH_TOOL, runWebsearch, searchEndpointOf } from "./websearch.js";
export { READ_TOOL, runRead } from "./read.js";
export { WRITE_TOOL, runWrite } from "./write.js";
export { EDIT_TOOL, runEdit } from "./edit.js";
export { GREP_TOOL, runGrep } from "./grep.js";
export { FIND_TOOL, runFind } from "./find.js";
export { MEMORY_TOOL, runMemory } from "./memory.js";
export { SESSION_SEARCH_TOOL, runSessionSearch } from "./session-search.js";
export { SCHEDULE_TOOL, runScheduleTool } from "./schedule.js";
export {
  SPACE_CONTEXT_READ_TOOL, SPACE_CONTEXT_WRITE_TOOL, SPACE_CREATE_TOOL, SPACE_GET_TOOL, SPACE_LIST_TOOL,
  SPACE_TOOL_DEFINITIONS, SPACE_TOOL_NAMES, SPACE_UPDATE_TOOL, runSpaceTool,
} from "./space.js";
export type { SpaceToolOptions, SpaceToolOutcome } from "./space.js";
export {
  COORDINATOR_TASK_TOOL_DEFINITIONS, COORDINATOR_TASK_TOOL_NAMES, runCoordinatorTaskTool,
} from "./coordinator.js";
export type { CoordinatorTaskToolOptions, CoordinatorTaskToolOutcome } from "./coordinator.js";
export { BROWSER_TOOL, runBrowser } from "./browser.js";
export { ASK_TOOL, parseAskArgs, runAsk } from "./ask.js";
export { MAX_WIDGET_HTML_BYTES, RENDER_WIDGET_TOOL, runRenderWidget } from "./render-widget.js";
export { MAX_PLAN_BODY_BYTES, PRESENT_PLAN_TOOL, runPresentPlan } from "./present-plan.js";
export type { AskAnswerRow, AskHandler, AskOption, AskOutcome, AskQuestion, AskRequestPayload, AskResultPayload } from "./ask.js";
export type { RenderWidgetOutcome, RenderWidgetPayload } from "./render-widget.js";
export type { PlanCardPayload, PresentPlanOutcome } from "./present-plan.js";
export type { MemoryToolOutcome } from "./memory.js";
export type { SessionSearchOptions, SessionSearchOutcome } from "./session-search.js";
export type { ScheduleToolOptions, ScheduleToolOutcome } from "./schedule.js";
export type { BrowserBridge, BrowserOutcome } from "./browser.js";
export { COMPUTER_TOOL } from "../computer.js";
export { PLUGIN_TOOL, runPluginTool } from "./plugin.js";
export type { PluginToolOptions } from "./plugin.js";
export {
  NEXON_CONFIG_READ_ACTIONS, NEXON_CONFIG_TOOL, NEXON_CONFIG_WRITE_ACTIONS, runNexonConfigTool,
} from "./nexon-config.js";
export type { NexonConfigBridge, NexonConfigOutcome } from "./nexon-config.js";
export { UPDATE_STEPS_TOOL, runUpdateSteps, isUpdateStepsAppliedText, TODO_STATUSES, TODO_MAX_ITEMS, TODO_TITLE_MAX, UPDATE_STEPS_MAX_ITEMS } from "./steps.js";
export { CODE_INDEX_LOOKUP_TOOL, CODE_INDEX_MAP_TOOL, CODE_INDEX_STATUS_TOOL, CODE_INDEX_TOOL_DEFINITIONS, CODE_INDEX_TOOL_NAMES, isCodeIndexTool, runCodeIndexTool } from "./code-index.js";
export type { CodeIndexToolOptions } from "./code-index.js";
export type { TodoItem, TodoStatus, UpdateStepsOutcome } from "./steps.js";
export type { FetchOptions, FetchOutcome } from "./fetch.js";
export type { WebsearchOptions, WebsearchOutcome } from "./websearch.js";
export type { ReadOptions, ReadOutcome } from "./read.js";
export type { WriteOptions, WriteOutcome } from "./write.js";
export type { EditOptions, EditOutcome } from "./edit.js";
export type { GrepOptions, GrepOutcome } from "./grep.js";
export type { FindOptions, FindOutcome } from "./find.js";

const FILE_TOOLS = new Set(["read", "write", "edit", "grep", "find"]);

/** Whether a name is one of the five file tools, which answer to `decideBuiltinTool`. */
export function isFileTool(name: string): boolean {
  return FILE_TOOLS.has(name);
}

export const BUILTIN_TOOL_DEFINITIONS: readonly unknown[] = [
  READ_TOOL,
  WRITE_TOOL,
  EDIT_TOOL,
  GREP_TOOL,
  FIND_TOOL,
  FETCH_TOOL,
  WEBSEARCH_TOOL,
  MEMORY_TOOL,
  SESSION_SEARCH_TOOL,
  SCHEDULE_TOOL,
  // Always offered, even when this service has no browser attached: the desktop registers its
  // bridge after the service starts, and a call before that states why instead of hiding the tool.
  BROWSER_TOOL,
  // Always offered like browser: the executor answers for itself where it cannot run, instead
  // of the tool vanishing on the platforms and installs that have no desktop helper yet.
  COMPUTER_TOOL,
  ASK_TOOL,
  RENDER_WIDGET_TOOL,
  PRESENT_PLAN_TOOL,
  PLUGIN_TOOL,
  UPDATE_STEPS_TOOL,
  // Office documents (read/create pdf/docx/xlsx/pptx) and the connected mail account. Both are
  // always defined; the runner answers when nothing is connected or the folder is unavailable.
  OFFICE_TOOL,
  MAIL_TOOL,
  CONNECTOR_CLI_TOOL,
  // Offered only when the code index is turned on and the session's folder can be indexed; the
  // filter below decides per session, like websearch and memory.
  ...CODE_INDEX_TOOL_DEFINITIONS,
];

/**
 * The built-in definitions for one session. `websearch` is left out when it cannot work, and
 * `memory` when the folder is not trusted, so a model is never offered a tool that can only fail:
 * it would spend a turn on it. `sessionSearch` is enabled per caller (every conversation can read
 * a session the person named, while only the assistant browses across all of them); `schedule` is
 * off unless the caller asks for it, so only the assistant session carries it. `spaces` and
 * `tasks` likewise add the workline and coordinator task tools only to the assistant conversation.
 * `browser` is left out when no desktop bridge is attached: every other caller (CLI, TUI, a
 * standalone service) would only be able to fail with it.
 */
export function builtinToolDefinitions(opts: {
  websearch?: boolean;
  memory?: boolean;
  sessionSearch?: boolean;
  schedule?: boolean;
  spaces?: boolean;
  tasks?: boolean;
  browser?: boolean;
  computer?: boolean;
  ask?: boolean;
  renderWidget?: boolean;
  /** The assistant's configuration tool; it is not part of the ordinary built-in list. */
  nexonConfig?: boolean;
  /** The code index is on and this session's folder is a local, trusted project. */
  codeIndex?: boolean;
} = {}): unknown[] {
  const base = BUILTIN_TOOL_DEFINITIONS.filter((definition) => {
    const fn = definition && typeof definition === "object"
      ? (definition as { function?: { name?: unknown } }).function
      : undefined;
    if (fn?.name === "websearch") return opts.websearch !== false;
    if (fn?.name === "memory") return opts.memory !== false;
    if (fn?.name === "session_search") return opts.sessionSearch === true;
    if (fn?.name === "schedule") return opts.schedule === true;
    if (fn?.name === "browser") return opts.browser !== false;
    if (fn?.name === "computer") return opts.computer !== false;
    if (typeof fn?.name === "string" && CODE_INDEX_TOOL_NAMES.has(fn.name)) return opts.codeIndex === true;
    if (fn?.name === "ask") return opts.ask === true;
    if (fn?.name === "render_widget") return opts.renderWidget === true;
    if (fn?.name === "present_plan") return opts.renderWidget === true;
    return true;
  });
  return [
    ...base,
    ...(opts.spaces === true ? SPACE_TOOL_DEFINITIONS : []),
    ...(opts.tasks === true ? COORDINATOR_TASK_TOOL_DEFINITIONS : []),
    // The assistant's configuration tool travels with the assistant's other flags, never with the
    // ordinary built-in list: no other session may read or change the person's Nexon configuration.
    ...(opts.nexonConfig === true ? [NEXON_CONFIG_TOOL] : []),
  ];
}

/** Whether a name belongs to a built-in tool. */
export function isBuiltinTool(name: string): boolean {
  return isFileTool(name) || name === "fetch" || name === "websearch" || name === "memory"
    || name === "session_search" || name === "schedule" || name === "browser" || name === "computer"
    || name === "ask" || name === "render_widget" || name === "present_plan"
    || name === "plugin" || name === "update_steps" || name === "nexon_config"
    || name === "office" || name === "mail" || name === "connector_cli"
    || isCodeIndexTool(name)
    || SSH_TOOL_NAMES.has(name) || SPACE_TOOL_NAMES.has(name) || COORDINATOR_TASK_TOOL_NAMES.has(name);
}

/** Whether a name is one of the assistant's coordinator tools (spaces or dispatched tasks). */
export function isCoordinatorTool(name: string): boolean {
  return SPACE_TOOL_NAMES.has(name) || COORDINATOR_TASK_TOOL_NAMES.has(name);
}

const COORDINATOR_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "task_create",
  "task_send",
  "task_stop",
  "task_cancel",
  "task_take_over",
  "task_summary",
  "space_create",
  "space_update",
  "space_context_write",
]);

/**
 * Whether a coordinator tool performs a coordination write (dispatching/managing tasks or updating
 * spaces/briefs) rather than an inspection read. Writes do not burn the counted exploration budget.
 */
export function isCoordinatorWriteTool(name: string): boolean {
  return COORDINATOR_WRITE_TOOL_NAMES.has(name);
}

/** The model-facing name of one tool definition, or null for a shape we do not recognize. */
export function toolDefinitionName(definition: unknown): string | null {
  const fn = definition && typeof definition === "object"
    ? (definition as { function?: { name?: unknown } }).function
    : undefined;
  return typeof fn?.name === "string" ? fn.name : null;
}

export interface BuiltinToolSummary {
  name: string;
  description: string;
}

/**
 * Every tool Nexon itself provides, in a stable order for the settings page. `websearch` is
 * always listed, even when it cannot work in this folder: the settings page still needs its row.
 * The loader is listed too, so it can be seen and switched off like any other built-in.
 */
export function builtinToolSummaries(): BuiltinToolSummary[] {
  return [AGENT_TOOL(), SEND_MESSAGE_TOOL(), BASH_TOOL(), ...BUILTIN_TOOL_DEFINITIONS, TOOL_SEARCH_TOOL()].flatMap((definition) => {
    const name = toolDefinitionName(definition);
    if (name === null) return [];
    const description = (definition as { function?: { description?: unknown } }).function?.description;
    return [{ name, description: typeof description === "string" ? description : "" }];
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function textBytes(value: unknown): number {
  return typeof value === "string" ? Buffer.byteLength(value, "utf8") : 0;
}

/**
 * A display label for one tool call, safe to put in events, the journal and
 * traces. A fetch URL loses its userinfo and credential-looking query params and
 * its POST body is shown only as a byte count; write and edit never show the
 * content being written, only the path, the number of edits and the number of bytes.
 */
export function describeToolCall(name: string, args: unknown): string {
  const safe = redactArgs(name, args);
  return `${name} ${JSON.stringify(safe ?? {})}`;
}

function redactArgs(name: string, args: unknown): unknown {
  if (!isRecord(args)) return args;
  if (name === "write") {
    return { path: args.path, bytes: textBytes(args.content) };
  }
  if (name === "edit") {
    const edits = Array.isArray(args.edits) ? args.edits : [];
    const bytes = edits.reduce((sum, edit) => sum + (isRecord(edit) ? textBytes(edit.newText) : 0), 0);
    return { path: args.path, edits: edits.length, bytes };
  }
  // A memory entry's body is what the model wrote for itself; the card and the journal carry the
  // call, not a second copy of the text.
  if (name === "memory") {
    return { action: args.action, name: args.name, type: args.type, bytes: textBytes(args.body) };
  }
  // A code program may hold anything the model read; the card states its size and rationale, while
  // the approval reviewer receives the bounded source separately.
  if (name === "code") {
    return {
      chars: typeof args.code === "string" ? args.code.length : 0,
      ...(typeof args.rationale === "string" ? { rationale: args.rationale.slice(0, 120) } : {}),
    };
  }
  // Browser text typed into a page may be a password, so only its length is shown. Clicked text is
  // the page's own label and is what an approval card needs to say.
  if (name === "browser") {
    const action = args.action;
    return {
      action,
      ...(typeof args.target === "string" ? { target: args.target } : {}),
      ...(typeof args.url === "string" ? { url: sanitizeUrl(args.url, { keepParams: true }) } : {}),
      ...(typeof args.label === "string" ? { label: args.label } : {}),
      ...(action === "click" && typeof args.text === "string" ? { text: args.text } : {}),
      ...(action === "type" && typeof args.text === "string" ? { chars: args.text.length } : {}),
      ...((action === "scroll" || action === "swipe") && typeof args.direction === "string" ? { direction: args.direction } : {}),
      ...((action === "type" || action === "click") && typeof args.index === "number" ? { index: args.index } : {}),
      ...(action === "press" && typeof args.key === "string" ? { key: args.key } : {}),
      ...(action === "read" && typeof args.offset === "number" ? { offset: args.offset } : {}),
      ...(action === "wait" && typeof args.text === "string" ? { text: args.text } : {}),
      ...(action === "wait" && typeof args.timeout_ms === "number" ? { timeout_ms: args.timeout_ms } : {}),
    };
  }
  // A computer batch on the card names its actions and counts, never the text it would type:
  // typed text may be a password the person pasted into the prompt. A launch is the exception
  // shown in full: what program and with what arguments is exactly what the person is approving.
  // Each action also names its target (element id, key chord, window title, background flag) so
  // the card shows what is approved, not only which kinds run.
  if (name === "computer") {
    const actions = Array.isArray(args.actions) ? args.actions : [];
    const rowOf = (a: unknown): Record<string, unknown> => (a && typeof a === "object" && !Array.isArray(a) ? a as Record<string, unknown> : {});
    const launches = actions.flatMap((a) => {
      if (rowOf(a).kind !== "launch") return [];
      const row = rowOf(a);
      const shown = [typeof row.path === "string" ? row.path : "?",
        ...(Array.isArray(row.args) ? row.args.filter((v): v is string => typeof v === "string") : [])].join(" ");
      return [shown.slice(0, 200)];
    });
    const windows = actions.flatMap((a) => {
      const row = rowOf(a);
      if (row.kind !== "tree" && row.kind !== "activate") return [];
      return typeof row.window === "string" && row.window.trim() ? [row.window.trim().slice(0, 120)] : [];
    });
    const targets = actions.map((a) => {
      const row = rowOf(a);
      const parts = [String(row.kind ?? "?")];
      if (typeof row.element_id === "string" && row.element_id) parts.push(row.element_id);
      if (typeof row.keys === "string" && row.keys) parts.push(`key=${row.keys}`);
      if (typeof row.action === "string" && row.kind === "invoke") parts.push(row.action);
      if (typeof row.window === "string" && row.window) parts.push(`window=${row.window.slice(0, 80)}`);
      if (typeof row.path === "string" && row.kind === "launch") parts.push(row.path.slice(0, 120));
      if (typeof row.text === "string") parts.push(`${row.text.length} chars`);
      if (row.background === true) parts.push("background");
      return parts.join(" ");
    });
    return {
      actions: actions.length,
      kinds: actions.map((a) => (a && typeof a === "object" && "kind" in a ? String((a as { kind?: unknown }).kind) : "?")).join(","),
      ...(targets.length ? { targets } : {}),
      ...(launches.length ? { launches } : {}),
      ...(windows.length ? { windows } : {}),
      ...(typeof args.rationale === "string" ? { rationale: args.rationale.slice(0, 120) } : {}),
    };
  }
  if (name === "ask") {
    const questions = Array.isArray(args.questions) ? args.questions : [];
    const first = isRecord(questions[0]) && typeof questions[0].question === "string"
      ? questions[0].question.slice(0, 120)
      : undefined;
    return { count: questions.length, ...(first ? { question: first } : {}) };
  }
  if (name === "render_widget") {
    return {
      ...(typeof args.title === "string" ? { title: args.title.slice(0, 120) } : {}),
      bytes: textBytes(args.html),
      ...(typeof args.height === "number" ? { height: args.height } : {}),
    };
  }
  if (name === "present_plan") {
    return {
      ...(typeof args.title === "string" ? { title: args.title.slice(0, 120) } : {}),
      bytes: textBytes(args.body),
      ...(typeof args.requestApproval === "boolean" ? { requestApproval: args.requestApproval } : {}),
    };
  }
  // The shared brief can be long; the card and journal carry its size and revision, not a second
  // copy of the text.
  if (name === "space_context_write") {
    return { id: args.id, expected_revision: args.expected_revision, bytes: textBytes(args.content) };
  }
  if (name.startsWith("space_")) {
    return {
      ...(typeof args.id === "string" ? { id: args.id } : {}),
      ...(typeof args.name === "string" ? { name: args.name.slice(0, 120) } : {}),
    };
  }
  if (name === "task_create") {
    return {
      ...(typeof args.title === "string" ? { title: args.title.slice(0, 120) } : {}),
      ...(typeof args.project === "string" ? { project: args.project } : {}),
      ...(args.scratch === true ? { scratch: true } : {}),
      ...(typeof args.space_id === "string" ? { space_id: args.space_id } : {}),
      ...(Array.isArray(args.attachments)
        ? { attachments: args.attachments.filter((row): row is string => typeof row === "string").map((row) => row.slice(0, 200)).slice(0, 20) }
        : {}),
      ...(typeof args.worktree === "boolean" ? { worktree: args.worktree } : {}),
      ...(typeof args.model === "string" ? { model: args.model.slice(0, 200) } : {}),
      ...(typeof args.provider_id === "string" ? { provider_id: args.provider_id.slice(0, 128) } : {}),
      bytes: textBytes(args.brief),
    };
  }
  if (name === "task_send") {
    return {
      ...(typeof args.task_id === "string" ? { task_id: args.task_id } : {}),
      bytes: textBytes(args.message),
    };
  }
  if (COORDINATOR_TASK_TOOL_NAMES.has(name)) {
    return { ...(typeof args.task_id === "string" ? { task_id: args.task_id } : {}) };
  }
  // The configuration tool may carry a provider key or MCP `env`/`headers` values: the card, the
  // journal and the approval reviewer must show what is being changed without the secrets. A
  // setting's value is shown only as its type and size, since it can be anything the person stored.
  if (name === "nexon_config") {
    const action = typeof args.action === "string" ? args.action : "";
    const safe: Record<string, unknown> = { action };
    if (typeof args.key === "string") safe.key = args.key.slice(0, 200);
    if (typeof args.name === "string") safe.name = args.name.slice(0, 120);
    if (typeof args.id === "string") safe.id = args.id.slice(0, 120);
    if (typeof args.model === "string") safe.model = args.model.slice(0, 200);
    else if (action === "provider_default_model" && args.model === null) safe.model = null;
    if (typeof args.enabled === "boolean") safe.enabled = args.enabled;
    if (action === "provider_set_key") {
      safe.api_key = typeof args.api_key === "string" && args.api_key !== "" ? "***" : "(missing)";
    }
    if (action === "settings_set") {
      // Only ordinary preferences pass the tool's write list, so the card names what is being
      // changed rather than hiding it; long values still show bounded.
      const raw = args.value;
      safe.value = raw === null || raw === undefined
        ? raw ?? null
        : typeof raw === "string"
          ? raw.slice(0, 160)
          : typeof raw === "object"
            ? JSON.stringify(raw).slice(0, 200)
            : raw;
    }
    if (action === "personalization_set") {
      safe.instructions = { chars: typeof args.instructions === "string" ? args.instructions.length : 0 };
    }
    if (action === "subagents_set") {
      // The whole replacement list is what is being approved: its names and count, not the
      // instructions each entry carries.
      const list = Array.isArray(args.value) ? args.value : [];
      safe.value = {
        count: list.length,
        names: list.slice(0, 8).map((entry) =>
          isRecord(entry) && typeof entry.name === "string" ? entry.name.slice(0, 60) : "?"),
      };
    }
    const config = args.config;
    if (isRecord(config)) {
      const shapes: Record<string, unknown> = {};
      if (Object.hasOwn(config, "type")) shapes.type = config.type;
      if (Object.hasOwn(config, "command")) shapes.command = typeof config.command === "string" ? config.command.slice(0, 200) : config.command;
      if (Object.hasOwn(config, "url")) shapes.url = typeof config.url === "string" ? sanitizeUrl(config.url, { keepParams: true }) : config.url;
      if (Object.hasOwn(config, "cwd")) shapes.cwd = config.cwd;
      if (Object.hasOwn(config, "enabled")) shapes.enabled = config.enabled;
      if (Array.isArray(config.args)) {
        // Arguments say what the server will run; a credential-shaped flag hides its value so the
        // card and the journal never carry it.
        const secretFlag = /^--?[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[-_]?key|apikey|auth)[A-Za-z0-9_-]*$/i;
        let hideNext = false;
        shapes.args = config.args.slice(0, 8).map((arg) => {
          const text = typeof arg === "string" ? arg : JSON.stringify(arg);
          if (hideNext) {
            hideNext = false;
            return "***";
          }
          if (secretFlag.test(text)) {
            hideNext = true;
            return text.slice(0, 120);
          }
          return text
            .replace(/^((?:--?[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[-_]?key|apikey|auth)[A-Za-z0-9_-]*)=)(.+)$/i, "$1***")
            .replace(/\bsk-[A-Za-z0-9._-]{4,}/g, "***")
            .slice(0, 120);
        });
      }
      if (isRecord(config.env)) shapes.env = Object.keys(config.env).map((key) => `${key}=***`);
      if (isRecord(config.headers)) shapes.headers = Object.keys(config.headers).map((key) => `${key}: ***`);
      safe.config = shapes;
    }
    if (isRecord(args.provider)) {
      const provider = args.provider as Record<string, unknown>;
      safe.provider = {
        ...(typeof provider.id === "string" ? { id: provider.id.slice(0, 200) } : {}),
        ...(typeof provider.name === "string" ? { name: provider.name.slice(0, 200) } : {}),
        ...(typeof provider.protocol === "string" ? { protocol: provider.protocol } : {}),
        ...(typeof provider.apiBase === "string" ? { apiBase: sanitizeUrl(provider.apiBase) } : {}),
        ...(Array.isArray(provider.models) ? { models: `${provider.models.length} item(s)` } : {}),
        ...(typeof provider.defaultModel === "string" ? { defaultModel: provider.defaultModel.slice(0, 200) } : {}),
        ...(typeof provider.pinned === "boolean" ? { pinned: provider.pinned } : {}),
        ...(typeof provider.enabled === "boolean" ? { enabled: provider.enabled } : {}),
      };
    }
    return safe;
  }
  if (name !== "fetch") return args;
  // The card keeps the parameter's name: a fetch that carries data out under `?key=` has to be
  // visible to the person reading the card, even though the value itself never shows. A POST
  // body may hold anything the model read, so the label carries its size and the method, not the
  // text — even when the call is malformed and names no URL, the body never enters the label.
  const safe: Record<string, unknown> = {};
  if (typeof args.url === "string") safe.url = sanitizeUrl(args.url, { keepParams: true });
  if (typeof args.maxChars === "number" || typeof args.maxChars === "string") safe.maxChars = args.maxChars;
  if (typeof args.method === "string") safe.method = args.method.slice(0, 16);
  if (typeof args.body === "string" && args.body.length > 0) safe.bodyBytes = textBytes(args.body);
  return safe;
}

export interface BuiltinToolOptions {
  fetch?: FetchOptions;
  websearch?: WebsearchOptions;
  /** The session workdir; required by the five file tools. */
  workdir?: string;
  /** Extra writable directories: absolute paths inside them are accepted by the five file tools. */
  extraDirs?: string[];
  /** Read-only roots that only `read` and `grep` accept: the session's saved tool outputs. */
  readonlyDirs?: string[];
  /** Let grep and the non-Windows find walk use a native search engine when one is available. */
  nativeSearch?: boolean;
  /**
   * A call made from inside a `code` program: the tool returns its whole result up to the
   * program's bridge budget instead of the narrow per-tool cap meant for the model's context.
   */
  wide?: boolean;
  /** Which home and folder the memory tool works in; trust is resolved from them. */
  memory?: MemoryOptions;
  /** Where `session_search` reads saved sessions from. */
  sessionSearch?: SessionSearchOptions;
  /** The scheduler `schedule` drives, when this session has one. */
  schedule?: ScheduleToolOptions;
  /** The home `space_*` reads and writes; absent outside the assistant conversation. */
  space?: SpaceToolOptions;
  /** Coordinator task tools; absent outside the assistant conversation. */
  tasks?: CoordinatorTaskToolOptions;
  /** Where the plugin tool writes installed plugins; absent means the plugin tool cannot run. */
  plugin?: Pick<PluginToolOptions, "home">;
  /** Where the mail tool reads connected accounts from. */
  mail?: { home: string };
  /** Where connector_cli finds connected vendor CLIs; absent means the tool cannot run. */
  connectorCli?: { home: string };
  /** The desktop app's browser bridge, when this service was started by the desktop app. */
  browser?: {
    bridge: BrowserBridge | null;
    fetch?: typeof fetch;
    enabled?: boolean;
    target?: string;
    /** Confirmed/unconfirmed browser writes kept across calls so a blind retry is refused. */
    writeLedger?: BrowserWriteLedger;
    /** Page-state probe consulted before a write; absent means writes are not gated on page state. */
    pageProbe?: BrowserPageProbe;
    /** The conversation scope (session directory) sent with the bridge payload. */
    session?: string;
  };
  /**
   * The computer tool's executor seam and its per-turn budget box. The box is the caller's:
   * the agent holds one across a turn and zeroes it when the person's next message starts.
   */
  computer?: ComputerExecutorOptions & { budget?: { used: number }; enabled?: boolean };
  /** The SSH connection this session's files live on; absent means this disk. */
  ssh?: { target: RemoteFileTarget };
  /** Every host bound to this session, default first; used by the dedicated ssh_* tools. */
  sshTargets?: import("../ssh-transport.js").SshTarget[];
  /** Interactive question handler (desktop/web sessions only). */
  ask?: AskHandler;
  /** Whether inline HTML widgets are enabled for this session (desktop/web sessions only). */
  renderWidget?: boolean;
  /** Applies the complete replacement step list to the session's todo state. */
  updateSteps?: (steps: TodoItem[]) => void;
  /**
   * The local service's own API, when this session is the assistant running inside it. Absent means
   * `nexon_config` cannot run; present, every action still goes through a whitelist.
   */
  nexonConfig?: NexonConfigBridge;
  /** The code index manager and this session's folder; absent means the code-index tools are off. */
  codeIndex?: CodeIndexToolOptions;
}

/** One external page a tool read, for the conversation's per-turn citation list. */
export interface ToolSource {
  title: string;
  url: string;
}

export interface BuiltinToolOutcome {
  ok: boolean;
  text: string;
  /** Image parts a tool returns next to its text (read of an image). */
  parts?: ContentPart[];
  /** For write/edit: a bounded diff of what changed, shown in the conversation's step row. */
  diff?: ToolDiff;
  /** For render_widget: the self-contained HTML widget rendered inline in the conversation. */
  widget?: RenderWidgetPayload;
  /** For present_plan: the structured markdown plan card rendered inline in the conversation. */
  plan?: PlanCardPayload;
  /** For websearch/fetch: external pages this call read, shown as the turn's sources. */
  sources?: ToolSource[];
  /** Machine-readable tool result for `code` programs (for example a computer batch). */
  structured?: unknown;
}

function missingWorkdir(name: string): BuiltinToolOutcome {
  return { ok: false, text: `[${name}] the working directory is not configured.` };
}

/** Execute one built-in tool. Unknown names are reported, never run. */
export async function runBuiltinTool(
  name: string,
  args: unknown,
  signal?: AbortSignal,
  options: BuiltinToolOptions = {},
): Promise<BuiltinToolOutcome> {
  if (SSH_TOOL_NAMES.has(name)) return runSshTool(name, args, options.sshTargets ?? [], signal);
  if (name === "update_steps") {
    const outcome = runUpdateSteps(args);
    if (!outcome.ok || !outcome.steps) return { ok: false, text: outcome.text };
    if (!options.updateSteps) {
      return { ok: false, text: "[update_steps] this session has no step list to update." };
    }
    options.updateSteps(outcome.steps);
    return { ok: true, text: outcome.text };
  }
  if (name === "nexon_config") {
    if (!options.nexonConfig) {
      return { ok: false, text: "[nexon_config] Nexon configuration is only editable from the assistant inside the running service." };
    }
    const outcome: NexonConfigOutcome = await runNexonConfigTool(args, options.nexonConfig);
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "office") {
    if (!options.workdir) return missingWorkdir(name);
    const outcome = await runOfficeTool(args, { workdir: options.workdir, extraDirs: options.extraDirs });
    return { ok: outcome.ok, text: outcome.text, ...(outcome.parts ? { parts: outcome.parts } : {}) };
  }
  if (name === "mail") {
    if (!options.mail) {
      return { ok: false, text: "[mail] 邮箱工具只在运行中的服务里可用。" };
    }
    const outcome = await runMailTool(args, {
      home: options.mail.home,
      ...(options.workdir ? { workdir: options.workdir } : {}),
      ...(options.extraDirs ? { extraDirs: options.extraDirs } : {}),
    });
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "connector_cli") {
    if (!options.connectorCli) {
      return { ok: false, text: "[connector_cli] 连接器命令行工具只在运行中的服务里可用。" };
    }
    const outcome = await runConnectorCliTool(args, {
      home: options.connectorCli.home,
      ...(options.workdir ? { workdir: options.workdir } : {}),
    });
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "plugin") {
    const outcome = await runPluginTool(args, {
      workdir: options.workdir,
      extraDirs: options.extraDirs,
      home: options.plugin?.home,
    });
    return { ok: outcome.ok, text: outcome.text };
  }
  if (SPACE_TOOL_NAMES.has(name)) {
    if (!options.space) {
      return { ok: false, text: `[${name}] spaces are only available in the assistant conversation.` };
    }
    const outcome = runSpaceTool(name, args, options.space);
    return { ok: outcome.ok, text: outcome.text };
  }
  if (isCodeIndexTool(name)) {
    if (!options.codeIndex) {
      return { ok: false, text: `[${name}] the code index is turned off in Settings or unavailable for this session.` };
    }
    const outcome = await runCodeIndexTool(
      name as "code_index_status" | "code_index_lookup" | "code_index_map",
      args,
      { ...options.codeIndex, signal: options.codeIndex.signal ?? signal },
    );
    return { ok: outcome.ok, text: outcome.text };
  }
  if (COORDINATOR_TASK_TOOL_NAMES.has(name)) {
    if (!options.tasks) {
      return { ok: false, text: `[${name}] task tools are only available in the assistant conversation.` };
    }
    const outcome = runCoordinatorTaskTool(name, args, options.tasks);
    return { ok: outcome.ok, text: outcome.text };
  }
  // A session pointed at an SSH connection works on that host's files: the same five tools,
  // over SFTP and remote search instead of this disk. The gate above still judges the path.
  if (options.ssh?.target && (name === "read" || name === "write" || name === "edit" || name === "grep" || name === "find")) {
    const target = options.ssh.target;
    if (name === "read") return runRemoteRead(target, args);
    if (name === "write") return runRemoteWrite(target, args);
    if (name === "edit") return runRemoteEdit(target, args);
    if (name === "grep") return runRemoteGrep(target, args);
    return runRemoteFind(target, args);
  }
  if (name === "read") {
    if (!options.workdir) return missingWorkdir(name);
    // A local file the model opened is working material, not an external source: the turn's
    // source list is for pages the reader can open and check, so read returns no sources.
    return runRead(args, { workdir: options.workdir, extraDirs: options.extraDirs, readonlyDirs: options.readonlyDirs, signal, wide: options.wide === true });
  }
  if (name === "write") {
    if (!options.workdir) return missingWorkdir(name);
    return runWrite(args, { workdir: options.workdir, extraDirs: options.extraDirs, signal });
  }
  if (name === "edit") {
    if (!options.workdir) return missingWorkdir(name);
    return runEdit(args, { workdir: options.workdir, extraDirs: options.extraDirs, signal });
  }
  if (name === "grep") {
    if (!options.workdir) return missingWorkdir(name);
    return runGrep(args, { workdir: options.workdir, extraDirs: options.extraDirs, readonlyDirs: options.readonlyDirs, signal, nativeSearch: options.nativeSearch === true });
  }
  if (name === "find") {
    if (!options.workdir) return missingWorkdir(name);
    return runFind(args, { workdir: options.workdir, extraDirs: options.extraDirs, signal, nativeSearch: options.nativeSearch === true });
  }
  if (name === "fetch") {
    // The gate hears the label, not these arguments, so the destination is checked again here:
    // this runner is also reached by an embedder that calls it directly. `websearch` is not
    // filtered: its destinations are the operator's configured endpoint and the engines compiled
    // into this build, not a host this call names.
    const url = isRecord(args) && typeof args.url === "string" ? args.url : "";
    const blocked = url ? blockedNetworkUrl(url) : [];
    if (blocked.length > 0) {
      const list = blocked.map((host) => `"${host}"`).join(", ");
      return {
        ok: false,
        text: `[fetch] ${list} is not on the network allowlist (NEXON_NETWORK_ALLOWLIST); nothing was fetched. Add the host there or use one that is listed.`,
      };
    }
    const outcome = await runFetch(args, { signal, ...(options.fetch ?? {}) });
    return { ok: outcome.ok, text: outcome.text, ...(outcome.sources?.length ? { sources: outcome.sources } : {}) };
  }
  if (name === "websearch") {
    const outcome = await runWebsearch(args, { signal, ...(options.websearch ?? {}) });
    return { ok: outcome.ok, text: outcome.text, ...(outcome.sources?.length ? { sources: outcome.sources } : {}) };
  }
  if (name === "memory") {
    const outcome: MemoryToolOutcome = runMemory(args, options.memory ?? {});
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "session_search") {
    if (!options.sessionSearch) return { ok: false, text: "[session_search] the session store is not configured." };
    const outcome: SessionSearchOutcome = runSessionSearch(args, options.sessionSearch);
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "schedule") {
    if (!options.schedule) return { ok: false, text: "[schedule] scheduling is not configured." };
    const outcome: ScheduleToolOutcome = runScheduleTool(args, options.schedule);
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "browser") {
    if (options.browser?.enabled === false) {
      return { ok: false, text: "[browser] browser control is turned off in Settings; nothing was run." };
    }
    const browser = options.browser ?? { bridge: null };
    // The page-state probe must hit the backend the call actually resolves: a call may name a
    // `target` that overrides the settings default, so resolve it the same way runBrowser does.
    const callRow = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
    const callTarget = typeof callRow.target === "string" ? callRow.target : browser.target;
    const pageProbe = browser.pageProbe
      ?? (browser.bridge ? bridgePageProbe(browser.bridge, browser.fetch ?? globalThis.fetch, callTarget, browser.session) : undefined);
    const outcome: BrowserOutcome = await runBrowser(args, {
      signal,
      ...browser,
      ...(pageProbe ? { pageProbe } : {}),
    });
    return { ok: outcome.ok, text: outcome.text, ...(outcome.parts?.length ? { parts: outcome.parts } : {}) };
  }
  if (name === "computer") {
    if (options.computer?.enabled === false) {
      return { ok: false, text: "[computer] computer control is turned off in Settings; nothing was run." };
    }
    const budget = options.computer?.budget;
    if (budget && budget.used >= MAX_COMPUTER_CALLS_PER_TURN) {
      return {
        ok: false,
        text: `[computer] this turn has already made ${MAX_COMPUTER_CALLS_PER_TURN} computer calls; the budget for one turn is spent. Report where things stand instead of driving further.`,
      };
    }
    const parsed = parseComputerBatch(args);
    if (!parsed.ok || !parsed.batch) return { ok: false, text: `[computer] refused: ${parsed.reason ?? "the batch could not be read"}.` };
    const forbidden = computerBatchForbidden(parsed.batch);
    if (forbidden) return { ok: false, text: `[computer] refused: ${forbidden}.` };
    if (budget) budget.used += 1;
    const { budget: _box, expectedAppKey: rawExpectedAppKey, ...executor } = options.computer ?? {};
    // The approved app key travels beside the tool arguments (options), never inside the
    // model-supplied batch object, so a model cannot set or alter it.
    const expectedAppKey = typeof rawExpectedAppKey === "string" && /^[a-f0-9]{16,64}$/.test(rawExpectedAppKey)
      ? rawExpectedAppKey
      : undefined;
    const bridge = options.browser?.bridge;
    const onOverlay = executor.onOverlay ?? (bridge
      ? (event: ComputerOverlayEvent) => {
          void (options.browser?.fetch ?? fetch)(`${bridge.url}/api/browser`, {
            method: "POST",
            headers: { "content-type": "application/json", Authorization: `Bearer ${bridge.token}` },
            body: JSON.stringify({ action: "computer_overlay", event }),
            signal: AbortSignal.timeout(1500),
          }).catch(() => {});
        }
      : undefined);
    const outcome = await runComputerBatch(parsed.batch, {
      ...executor,
      ...(expectedAppKey ? { expectedAppKey } : {}),
      ...(onOverlay ? { onOverlay } : {}),
      signal,
    });
    return {
      ok: outcome.ok,
      text: outcome.text,
      ...(outcome.structured !== undefined ? { structured: outcome.structured } : {}),
      // The text part carries the context header, element table and warnings: a result whose parts
      // are only the image would drop all of that from what the model sees.
      ...(outcome.image
        ? {
            parts: [
              { type: "text", text: outcome.text },
              // Oldest frame first and the current screenshot last: the transcript, compaction and
              // image-pruning code all treat the end of a content array as the newest picture.
              ...[...(outcome.history ?? [])].reverse().map((frame) => ({
                type: "image_url" as const,
                image_url: { url: `data:${frame.mime};base64,${frame.base64}`, detail: "auto" as const },
              })),
              { type: "image_url", image_url: { url: `data:${outcome.image.mime};base64,${outcome.image.base64}`, detail: "auto" } },
            ],
          }
        : {}),
    };
  }
  if (name === "ask") {
    const outcome: AskOutcome = await runAsk(args, { ask: options.ask, signal });
    return { ok: outcome.ok, text: outcome.text };
  }
  if (name === "render_widget") {
    const outcome: RenderWidgetOutcome = runRenderWidget(args, { enabled: options.renderWidget !== false });
    return { ok: outcome.ok, text: outcome.text, ...(outcome.widget ? { widget: outcome.widget } : {}) };
  }
  if (name === "present_plan") {
    const outcome: PresentPlanOutcome = runPresentPlan(args, { enabled: options.renderWidget !== false });
    return { ok: outcome.ok, text: outcome.text, ...(outcome.plan ? { plan: outcome.plan } : {}) };
  }
  return { ok: false, text: `[nexon] unknown tool: ${name}` };
}
