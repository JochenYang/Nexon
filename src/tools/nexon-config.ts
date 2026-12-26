/**
 * `nexon_config`: the assistant's own way to read and change Nexon's configuration.
 *
 * Every action goes through the local service's HTTP API over loopback with the service's bearer
 * token, so the tool cannot reach a route the page cannot and the action set is a whitelist rather
 * than an arbitrary proxy. Reads only touch the GET routes; a provider key is written exactly once
 * through `provider_set_key` and is never read back, echoed or logged.
 */

/** The seam the tool uses: the local service, with its own token and JSON responses.
 * `PATCH` is here because `mcp_update` drives the service's real `PATCH /api/mcp/servers/:name`
 * route; the tool never sends a method any other action does not use.
 */
export interface NexonConfigBridge {
  request(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<unknown>;
}

export interface NexonConfigOutcome {
  ok: boolean;
  text: string;
}

const MAX_NAME = 200;
const MAX_ID = 200;
const MAX_SETTING_KEY = 200;
const MAX_MODEL = 200;
const MAX_API_KEY = 8192;
const MAX_INSTRUCTIONS = 100_000;
const MAX_LISTED_ITEMS = 500;

/** Actions that only read. The policy allows these in every mode, plan included. */
export const NEXON_CONFIG_READ_ACTIONS: ReadonlySet<string> = new Set([
  "settings_get", "mcp_list", "plugins_list", "providers_list", "provider_templates",
  "skills_list", "personalization_get", "subagents_list",
]);

/** Actions that write. They follow the mode's write rule (plan denies, confirm asks). */
export const NEXON_CONFIG_WRITE_ACTIONS: ReadonlySet<string> = new Set([
  "settings_set", "mcp_add", "mcp_update", "mcp_remove",
  "plugin_enable", "plugin_disable", "plugin_remove",
  "provider_save", "provider_set_key", "provider_clear_key", "provider_delete",
  "provider_default_model", "provider_probe", "personalization_set", "subagents_set",
]);

const ALL_ACTIONS = [...NEXON_CONFIG_READ_ACTIONS, ...NEXON_CONFIG_WRITE_ACTIONS];

/** The provider fields provider_save may set; everything else is refused before any request. */
const PROVIDER_SAVE_FIELDS: ReadonlySet<string> = new Set([
  "id", "name", "protocol", "apiBase", "models", "defaultModel", "pinned", "enabled",
]);
/**
 * Settings the assistant may write. Everything else the service stores is either a credential
 * target, an approval/guardrail switch or an updater/launcher destination, and changing one of
 * those from a model turn could grant itself permissions or send keys elsewhere; those stay in
 * the Settings page. `provider` chooses which configured profile a new conversation starts on,
 * `model` / `reasoning_effort` pick its default model, and the rest are ordinary preferences.
 */
const SETTINGS_WRITE_KEYS: ReadonlySet<string> = new Set([
  "notify", "notify_tasks", "notify_sound", "web_theme", "progress_updates", "next_question", "prompt_prediction",
  "model", "language", "reasoning_effort", "provider", "terminal_prompt", "terminal_shell",
  "auto_compact", "auto_compact_threshold", "compact_model", "model_max_retries", "model_retry_budget_s",
  "tool_window_freeze", "tool_surface", "tool_inline_limit",
  "media_max_image_bytes", "media_max_images_per_request", "media_max_request_body_bytes",
  "font_scale", "theme_preset", "message_width", "message_line_height", "code_font", "code_font_size",
  "terminal_font", "reduce_motion", "density", "sidebar_fold", "recent_project", "keybindings",
  "close_action", "side_questions", "show_thinking", "send_while_running", "working_ledger", "token_budget",
  "worker_model", "worker_provider", "worker_effort", "websearch_enabled", "native_search",
  // The reviewer's own tuning (review_effort, review_images, review_timeout_s) is not here: it
  // shapes the review that judges this model's work and approval requests, and switches what is
  // sent to the reviewer, so it is the person's to change on the Settings page. It can be read.
]);

export const NEXON_CONFIG_TOOL = {
  type: "function",
  function: {
    name: "nexon_config",
    description:
      "Read and change Nexon's own configuration: settings, MCP servers, plugins, provider profiles and the global personalization instructions. "
      + "Read the current state first (settings_get, mcp_list, plugins_list, providers_list, provider_templates, skills_list, personalization_get, subagents_list), then write with the matching action. "
      + "A provider's API key is written only by provider_set_key and never read back; provider_save never accepts a key or a keyRef. "
      + "settings_set only accepts ordinary preferences; protected settings (permission policies, default mode, tool policies, review and guardrail switches, updater URL, custom file opener, enabled skills, search URL) stay in the Settings page. Sub-agents are changed with subagents_set, which replaces the whole list (read subagents_list first and carry entries you keep over unchanged; files in the folder that could not be used are reported there and are not touched). "
      + "Never edit ~/.nexon configuration files or use shell commands for these changes. Destructive actions (mcp_remove, plugin_remove, provider_delete, provider_clear_key) need the person's confirmation first; explain them before calling.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ALL_ACTIONS,
          description: "Which configuration read or write to perform.",
        },
        key: {
          type: "string",
          description: "settings_get: one setting key to read; settings_set: the setting key to write.",
        },
        value: {
          description: "settings_set: the new value (use null to clear a setting). subagents_set: the complete sub-agent list ({name, description, model?, provider?, effort?, tools?, instructions?, inherit_instructions?} entries; use null or [] to remove all of the person's own sub-agents).",
        },
        name: {
          type: "string",
          description: "The MCP server or plugin name.",
        },
        id: {
          type: "string",
          description: "The provider id.",
        },
        config: {
          type: "object",
          description: "mcp_add / mcp_update: the server configuration object (type, command/url, args, env, headers, cwd, enabled).",
        },
        enabled: {
          type: "boolean",
          description: "mcp_update: switch the server on or off without changing its configuration.",
        },
        provider: {
          type: "object",
          description: "provider_save: the provider profile fields to set (id, name, protocol, apiBase, models, defaultModel, pinned, enabled). Omitted fields keep the stored profile; keys are never accepted here.",
        },
        api_key: {
          type: "string",
          description: "provider_set_key: the key to store. It is written once and never returned.",
        },
        model: {
          type: ["string", "null"],
          description: "provider_default_model: the default model id, or null to clear it.",
        },
        instructions: {
          type: "string",
          description: "personalization_set: the complete new global instructions text. When personalization_get reported truncated: true, do not write that partial text back; read it with the file tool or ask the person first.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function fail(text: string): NexonConfigOutcome {
  return { ok: false, text: `[nexon_config] ${text}` };
}

function ok(label: string, value: unknown): NexonConfigOutcome {
  return { ok: true, text: `[nexon_config] ${label}\n${JSON.stringify(value, null, 2)}` };
}

type Read<T> = { ok: true; value: T } | { ok: false; text: string };

function requireString(value: unknown, field: string, max: number): Read<string> {
  if (typeof value !== "string" || value.trim() === "") return { ok: false, text: `"${field}" must be a non-empty string.` };
  if (value.length > max) return { ok: false, text: `"${field}" must be at most ${max} characters.` };
  return { ok: true, value };
}

function requireName(args: Record<string, unknown>, field: string): Read<string> {
  const raw = requireString(args[field], field, MAX_NAME);
  if (!raw.ok) return raw;
  const value = raw.value.trim();
  if (value === "." || value === "..") return { ok: false, text: `"${field}" cannot be "." or "..".` };
  return { ok: true, value };
}

function requireId(args: Record<string, unknown>): Read<string> {
  const raw = requireString(args.id, "id", MAX_ID);
  if (!raw.ok) return raw;
  const value = raw.value.trim();
  if (value === "." || value === "..") return { ok: false, text: '"id" cannot be "." or "..".' };
  return { ok: true, value };
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

/** The service's failure message, with the action named so the model knows what did not happen. */
async function request(
  bridge: NexonConfigBridge,
  action: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<{ ok: true; value: unknown } | { ok: false; text: string }> {
  try {
    return { ok: true, value: await bridge.request(method, path, body) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, text: `${action} failed: ${message}` };
  }
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A value read from the settings payload: the effective value under `values`, else the top level. */
function settingValue(payload: unknown, key: string): { found: boolean; value: unknown } {
  if (!isRecord(payload)) return { found: false, value: null };
  const values = isRecord(payload.values) ? payload.values : undefined;
  if (values && Object.hasOwn(values, key)) return { found: true, value: values[key] };
  if (Object.hasOwn(payload, key)) return { found: true, value: payload[key] };
  return { found: false, value: null };
}

/** The instructions text, capped for the model's context; the full length always travels with it. */
function cappedInstructions(value: unknown): { instructions: string; chars: number; truncated: boolean } {
  const text = typeof value === "string" ? value : "";
  const cap = 20_000;
  return text.length <= cap
    ? { instructions: text, chars: text.length, truncated: false }
    : { instructions: `${text.slice(0, cap)}…`, chars: text.length, truncated: true };
}

async function readAction(args: Record<string, unknown>, action: string, bridge: NexonConfigBridge): Promise<NexonConfigOutcome> {
  if (action === "settings_get") {
    // The key is validated before the read: a malformed call must not reach the service at all.
    let key: string | undefined;
    if (args.key !== undefined) {
      const checked = requireString(args.key, "key", MAX_SETTING_KEY);
      if (!checked.ok) return fail(checked.text);
      key = checked.value;
    }
    const call = await request(bridge, action, "GET", "/api/settings");
    if (!call.ok) return fail(call.text);
    if (!isRecord(call.value)) return fail("settings_get: the service answered with an unexpected shape.");
    const sources = isRecord(call.value.settings_sources) ? call.value.settings_sources : {};
    const overridden = Object.keys(sources).filter((name) => sources[name] === "project");
    if (key !== undefined) {
      const found = settingValue(call.value, key);
      const projectOverride = sources[key] === "project";
      return ok(`setting ${key}`, {
        key, ...found,
        ...(projectOverride ? { source: "project", note: "The served folder overrides this setting; a global write will not change it there." } : {}),
      });
    }
    const values = isRecord(call.value.values) ? call.value.values : call.value;
    return ok("settings values", {
      ...values,
      ...(overridden.length ? { project_overrides: overridden } : {}),
    });
  }
  if (action === "subagents_list") {
    const call = await request(bridge, action, "GET", "/api/settings");
    if (!call.ok) return fail(call.text);
    if (!isRecord(call.value)) return fail("subagents_list: the service answered with an unexpected shape.");
    const found = settingValue(call.value, "subagents");
    const problems = settingValue(call.value, "subagent_problems");
    return ok("sub-agents", {
      subagents: found.found ? found.value : [],
      problems: problems.found ? problems.value : [],
    });
  }
  if (action === "mcp_list") {
    const call = await request(bridge, action, "GET", "/api/mcp");
    if (!call.ok) return fail(call.text);
    const payload = isRecord(call.value) ? call.value : {};
    return ok("MCP servers", {
      servers: listOf(payload.servers),
      ...(typeof payload.error === "string" ? { error: payload.error } : {}),
    });
  }
  if (action === "plugins_list") {
    const call = await request(bridge, action, "GET", "/api/plugins");
    if (!call.ok) return fail(call.text);
    const payload = isRecord(call.value) ? call.value : {};
    return ok("plugins", listOf(payload.plugins).filter(isRecord).slice(0, MAX_LISTED_ITEMS).map((row) => ({
      name: row.name,
      version: row.version,
      ...(typeof row.description === "string" ? { description: row.description } : {}),
      enabled: row.enabled,
      scope: row.scope,
      source: row.source,
      ...(row.blocked !== undefined ? { blocked: row.blocked } : {}),
      contributes: row.contributes,
    })));
  }
  if (action === "providers_list") {
    const call = await request(bridge, action, "GET", "/api/providers");
    if (!call.ok) return fail(call.text);
    const payload = isRecord(call.value) ? call.value : {};
    return ok("provider profiles", {
      default: payload.default,
      providers: listOf(payload.providers).filter(isRecord).slice(0, MAX_LISTED_ITEMS).map((row) => ({
        id: row.id,
        name: row.name,
        protocol: row.protocol,
        apiBase: row.apiBase,
        auth: row.auth,
        models: listOf(row.models).filter(isRecord).map((model) => model.id).filter((id) => typeof id === "string"),
        defaultModel: row.defaultModel,
        pinned: row.pinned,
        enabled: row.enabled,
        // The status only: no masked value, so nothing shaped like the key reaches the model.
        key: isRecord(row.key)
          ? { configured: row.key.configured, source: row.key.source, writable: row.key.writable }
          : undefined,
      })),
    });
  }
  if (action === "provider_templates") {
    const call = await request(bridge, action, "GET", "/api/providers/templates");
    if (!call.ok) return fail(call.text);
    const payload = isRecord(call.value) ? call.value : {};
    return ok("provider templates", listOf(payload.templates).filter(isRecord).slice(0, MAX_LISTED_ITEMS).map((row) => ({
      id: row.id,
      name: row.name,
      protocol: row.protocol,
      apiBase: row.apiBase,
      ...(typeof row.note === "string" ? { note: row.note } : {}),
      ...(row.auth === "oauth" ? { auth: "oauth" } : {}),
      models: listOf(row.models).filter(isRecord).map((model) => model.id).filter((id) => typeof id === "string").slice(0, 100),
    })));
  }
  if (action === "skills_list") {
    const call = await request(bridge, action, "GET", "/api/skills");
    if (!call.ok) return fail(call.text);
    const payload = isRecord(call.value) ? call.value : {};
    const prompt = isRecord(payload.prompt) ? payload.prompt : {};
    return ok("skills", {
      skills: listOf(payload.skills).filter(isRecord).slice(0, MAX_LISTED_ITEMS).map((row) => ({
        name: row.name,
        description: row.description,
        source: row.source,
        tier: row.tier,
        ...(typeof row.whenToUse === "string" && row.whenToUse ? { whenToUse: row.whenToUse } : {}),
        ...(row.error !== undefined ? { error: row.error } : {}),
      })),
      prompt: {
        truncated: prompt.truncated === true,
        degraded: prompt.degraded === true,
        omitted: listOf(prompt.omitted).filter((name): name is string => typeof name === "string"),
      },
    });
  }
  const call = await request(bridge, action, "GET", "/api/personalization");
  if (!call.ok) return fail(call.text);
  const payload = isRecord(call.value) ? call.value : {};
  const text = cappedInstructions(payload.instructions);
  return ok("personalization", {
    exists: payload.exists === true,
    path: payload.path,
    maxChars: payload.maxChars,
    ...(payload.problem !== undefined ? { problem: payload.problem } : {}),
    ...text,
    ...(text.truncated
      ? { warning: "The text was cut for this reply; do NOT pass this partial text to personalization_set, which replaces the whole file. Read it with the file tool or ask the person first." }
      : {}),
  });
}

export async function runNexonConfigTool(rawArgs: unknown, bridge: NexonConfigBridge): Promise<NexonConfigOutcome> {
  if (!isRecord(rawArgs)) return fail("arguments must be an object.");
  const action = typeof rawArgs.action === "string" ? rawArgs.action : "";
  if (!NEXON_CONFIG_READ_ACTIONS.has(action) && !NEXON_CONFIG_WRITE_ACTIONS.has(action)) {
    return fail(`unknown action. Use one of: ${ALL_ACTIONS.join(", ")}.`);
  }
  if (NEXON_CONFIG_READ_ACTIONS.has(action)) return readAction(rawArgs, action, bridge);

  if (action === "settings_set") {
    const key = requireString(rawArgs.key, "key", MAX_SETTING_KEY);
    if (!key.ok) return fail(key.text);
    if (!SETTINGS_WRITE_KEYS.has(key.value)) {
      return fail(key.value === "subagents"
        ? '"subagents" is written with subagents_set, which replaces the whole list; use subagents_list to read it first.'
        : `"${key.value}" is a protected setting; change it in the Settings page instead.`);
    }
    if (!Object.hasOwn(rawArgs, "value")) return fail('"value" is required for settings_set; use null to clear the setting.');
    const call = await request(bridge, action, "POST", "/api/settings", { key: key.value, value: rawArgs.value });
    if (!call.ok) return fail(call.text);
    return ok(`setting ${key.value} saved`, { key: key.value, value: rawArgs.value });
  }
  if (action === "subagents_set") {
    // The whole list is replaced, as in the Settings page: the service validates every entry
    // before writing any of them (to the agents folder), and refuses the list as a whole.
    if (!Object.hasOwn(rawArgs, "value")) return fail('"value" is required for subagents_set; use null or [] to remove all of the person\'s own sub-agents.');
    if (rawArgs.value !== null && !Array.isArray(rawArgs.value)) return fail('"value" must be the complete list of sub-agent entries, or null.');
    const call = await request(bridge, action, "POST", "/api/settings", { key: "subagents", value: rawArgs.value });
    if (!call.ok) return fail(call.text);
    const count = Array.isArray(rawArgs.value) ? rawArgs.value.length : 0;
    return ok(`sub-agents saved (${count})`, { count });
  }
  if (action === "mcp_add") {
    const name = requireName(rawArgs, "name");
    if (!name.ok) return fail(name.text);
    if (!isRecord(rawArgs.config)) return fail('"config" must be an object for mcp_add.');
    const call = await request(bridge, action, "POST", "/api/mcp/servers", { name: name.value, config: rawArgs.config });
    if (!call.ok) return fail(call.text);
    return ok("MCP server added", { name: name.value });
  }
  if (action === "mcp_update") {
    const name = requireName(rawArgs, "name");
    if (!name.ok) return fail(name.text);
    if (rawArgs.config !== undefined && !isRecord(rawArgs.config)) return fail('"config" must be an object when given.');
    if (rawArgs.enabled !== undefined && typeof rawArgs.enabled !== "boolean") return fail('"enabled" must be a boolean when given.');
    if (rawArgs.config === undefined && rawArgs.enabled === undefined) {
      return fail("mcp_update needs a config, an enabled flag, or both.");
    }
    const body: Record<string, unknown> = {};
    if (rawArgs.config !== undefined) body.config = rawArgs.config;
    if (rawArgs.enabled !== undefined) body.enabled = rawArgs.enabled;
    const call = await request(bridge, action, "PATCH", `/api/mcp/servers/${segment(name.value)}`, body);
    if (!call.ok) return fail(call.text);
    return ok("MCP server updated", { name: name.value, ...(rawArgs.enabled !== undefined ? { enabled: rawArgs.enabled } : {}) });
  }
  if (action === "mcp_remove") {
    const name = requireName(rawArgs, "name");
    if (!name.ok) return fail(name.text);
    const call = await request(bridge, action, "DELETE", `/api/mcp/servers/${segment(name.value)}`);
    if (!call.ok) return fail(call.text);
    return ok("MCP server removed", { name: name.value });
  }
  if (action === "plugin_enable" || action === "plugin_disable") {
    const name = requireName(rawArgs, "name");
    if (!name.ok) return fail(name.text);
    const verb = action === "plugin_enable" ? "enable" : "disable";
    const call = await request(bridge, action, "POST", `/api/plugins/${segment(name.value)}/${verb}`);
    if (!call.ok) return fail(call.text);
    return ok(`plugin ${name.value} ${action === "plugin_enable" ? "enabled" : "disabled"}`, { name: name.value });
  }
  if (action === "plugin_remove") {
    const name = requireName(rawArgs, "name");
    if (!name.ok) return fail(name.text);
    const call = await request(bridge, action, "DELETE", `/api/plugins/${segment(name.value)}`);
    if (!call.ok) return fail(call.text);
    return ok("plugin removed", { name: name.value });
  }
  if (action === "provider_save") {
    if (!isRecord(rawArgs.provider)) return fail('"provider" must be an object for provider_save.');
    const input = rawArgs.provider;
    for (const field of Object.keys(input)) {
      if (!PROVIDER_SAVE_FIELDS.has(field)) {
        return fail(`provider_save does not accept "${field}"; allowed fields: ${[...PROVIDER_SAVE_FIELDS].join(", ")}. Store keys with provider_set_key.`);
      }
    }
    const idInput = typeof input.id === "string" ? input.id.trim() : "";
    if (idInput === "." || idInput === "..") return fail('"id" cannot be "." or "..".');
    let body: Record<string, unknown> = { ...input };
    if (idInput !== "") {
      // An update is built from the stored row, so omitted fields (each model's attributes, the
      // key source) stay as they were. A key moving to another origin would need the person's
      // confirmation, which this tool never supplies, so the service refuses that move.
      const listed = await request(bridge, action, "GET", "/api/providers");
      if (!listed.ok) return fail(listed.text);
      const rows = listOf(isRecord(listed.value) ? listed.value.providers : undefined);
      const current = rows.find((row): row is Record<string, unknown> => isRecord(row) && row.id === idInput);
      if (current) {
        if (current.auth === "oauth") {
          if (!isRecord(current.oauthDescriptor)) {
            return fail("This provider signs in with an account; change it in the Settings page.");
          }
        }
        const storedModels = listOf(current.models).filter(isRecord).map((model) => ({ ...model }));
        const nextModels = input.models === undefined
          ? storedModels
          : Array.isArray(input.models)
            ? input.models.map((model) => {
                if (typeof model !== "string") return model;
                const existing = storedModels.find((stored) => stored.id === model);
                return existing ? { ...existing } : model;
              })
            : input.models;
        const merged: Record<string, unknown> = {
          id: current.id,
          name: input.name ?? current.name,
          protocol: input.protocol ?? current.protocol,
          apiBase: input.apiBase ?? current.apiBase,
          models: nextModels,
          ...(Object.hasOwn(input, "defaultModel")
            ? { defaultModel: input.defaultModel }
            : typeof current.defaultModel === "string" && current.defaultModel ? { defaultModel: current.defaultModel } : {}),
          ...(Object.hasOwn(input, "pinned")
            ? { pinned: input.pinned }
            : typeof current.pinned === "boolean" ? { pinned: current.pinned } : {}),
          ...(Object.hasOwn(input, "enabled")
            ? { enabled: input.enabled }
            : typeof current.enabled === "boolean" ? { enabled: current.enabled } : {}),
          ...(typeof current.keyRef === "string" && current.keyRef ? { keyRef: current.keyRef } : {}),
        };
        if (current.auth === "oauth") {
          merged.auth = "oauth";
          merged.oauth = current.oauthDescriptor;
        }
        body = merged;
      }
    }
    const call = await request(bridge, action, "POST", "/api/providers", body);
    if (!call.ok) return fail(call.text);
    const saved = isRecord(call.value) && isRecord(call.value.provider) ? call.value.provider : {};
    return ok("provider profile saved", { id: saved.id, name: saved.name });
  }
  if (action === "provider_set_key") {
    const id = requireId(rawArgs);
    if (!id.ok) return fail(id.text);
    if (typeof rawArgs.api_key !== "string" || rawArgs.api_key === "") {
      return fail('"api_key" must be a non-empty string for provider_set_key.');
    }
    if (rawArgs.api_key.length > MAX_API_KEY) return fail(`"api_key" must be at most ${MAX_API_KEY} characters.`);
    const call = await request(bridge, action, "POST", `/api/providers/${segment(id.value)}/key`, { key: rawArgs.api_key });
    if (!call.ok) return fail(call.text);
    // The service answers with a status object; nothing it carries is echoed here.
    return ok("provider key stored", { id: id.value, stored: true });
  }
  if (action === "provider_clear_key") {
    const id = requireId(rawArgs);
    if (!id.ok) return fail(id.text);
    const call = await request(bridge, action, "DELETE", `/api/providers/${segment(id.value)}/key`);
    if (!call.ok) return fail(call.text);
    return ok("provider key cleared", { id: id.value });
  }
  if (action === "provider_delete") {
    const id = requireId(rawArgs);
    if (!id.ok) return fail(id.text);
    const call = await request(bridge, action, "DELETE", `/api/providers/${segment(id.value)}?dropKey=1`);
    if (!call.ok) return fail(call.text);
    const dropped = isRecord(call.value) && call.value.droppedKey === true;
    return ok("provider profile deleted", { id: id.value, droppedKey: dropped });
  }
  if (action === "provider_default_model") {
    const id = requireId(rawArgs);
    if (!id.ok) return fail(id.text);
    if (!Object.hasOwn(rawArgs, "model")) return fail('"model" is required for provider_default_model; use null to clear it.');
    const model = rawArgs.model;
    if (model !== null && (typeof model !== "string" || model.trim() === "" || model.length > MAX_MODEL)) {
      return fail(`"model" must be a model id of at most ${MAX_MODEL} characters, or null.`);
    }
    const call = await request(bridge, action, "POST", `/api/providers/${segment(id.value)}/default-model`, { model });
    if (!call.ok) return fail(call.text);
    return ok("default model saved", { id: id.value, model });
  }
  if (action === "provider_probe") {
    const id = requireId(rawArgs);
    if (!id.ok) return fail(id.text);
    const call = await request(bridge, action, "POST", `/api/providers/${segment(id.value)}/probe`);
    if (!call.ok) return fail(call.text);
    const answer = isRecord(call.value) ? call.value : {};
    return ok("provider probe", {
      id: id.value,
      ok: answer.ok,
      status: answer.status,
      ms: answer.ms,
      checked: answer.checked,
      ...(answer.model !== undefined ? { model: answer.model } : {}),
      ...(typeof answer.error === "string" ? { error: answer.error } : {}),
    });
  }
  // personalization_set
  if (typeof rawArgs.instructions !== "string") return fail('"instructions" must be a string for personalization_set.');
  if (rawArgs.instructions.length > MAX_INSTRUCTIONS) {
    return fail(`"instructions" must be at most ${MAX_INSTRUCTIONS} characters.`);
  }
  const call = await request(bridge, action, "POST", "/api/personalization", { instructions: rawArgs.instructions });
  if (!call.ok) return fail(call.text);
  const state = isRecord(call.value) ? call.value : {};
  return ok("personalization saved", {
    exists: state.exists === true,
    chars: rawArgs.instructions.length,
    ...(state.truncated === true ? { truncated: true } : {}),
  });
}
