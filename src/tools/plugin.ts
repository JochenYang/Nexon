/**
 * `plugin`: validate, preview and install a Nexon plugin draft written inside the working folder.
 *
 * The model writes a plugin folder (plugin.json + the files for its skills, commands, agents,
 * hooks and MCP servers) with the ordinary file tools, then uses this tool to read it through the
 * same validation, digest and install path the marketplace uses. A draft must stay inside the
 * working folder (or an added directory), and installation always starts switched off so the
 * person reviews the preview and enables it from Settings → Extensions.
 */

import fs from "node:fs";
import path from "node:path";

import { installPlugin, previewPlugin, type PluginPreview } from "../plugins.js";
import { buildMcpNodeTemplate, buildMcpPythonTemplate, buildRuntimeNodeTemplate } from "../plugin-templates.js";
import { pluginAgentsHook } from "../subagents.js";
import { errorText, resolvePath } from "./paths.js";

export interface PluginToolOptions {
  workdir?: string;
  extraDirs?: string[];
  home?: string;
}

export interface PluginToolOutcome {
  ok: boolean;
  text: string;
}

const PLUGIN_ACTIONS = ["scaffold", "validate", "preview", "install"] as const;
type PluginAction = (typeof PLUGIN_ACTIONS)[number];
const PLUGIN_TEMPLATES = ["mcp-node", "mcp-python", "runtime-node"] as const;
type PluginTemplateKind = (typeof PLUGIN_TEMPLATES)[number];

export const PLUGIN_TOOL = {
  type: "function",
  function: {
    name: "plugin",
    description:
      "Scaffold, validate, preview or install a Nexon plugin draft inside the working folder. "
      + "Use action \"scaffold\" (template: \"mcp-node\" | \"mcp-python\" | \"runtime-node\") to write starter files into a new draft folder; "
      + "\"validate\" checks the manifest and files; \"preview\" returns what it contributes and its contentDigest; "
      + "action \"install\" with that digest installs it into ~/.nexon/plugins so it starts switched off (the user enables it in Plugins → Installed). "
      + "Never write directly into ~/.nexon/plugins, and never enable a plugin silently.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...PLUGIN_ACTIONS],
          description: "scaffold, validate, preview, or install.",
        },
        path: {
          type: "string",
          description: "Folder containing (or to create) plugin.json, relative to the working folder.",
        },
        template: {
          type: "string",
          enum: [...PLUGIN_TEMPLATES],
          description: "Starter template for scaffold (default: mcp-node).",
        },
        name: {
          type: "string",
          description: "Optional plugin name for scaffold (defaults to the target folder name).",
        },
        digest: {
          type: "string",
          description: "contentDigest or digest returned by preview; required for install so the installed bytes match what was previewed.",
        },
      },
      required: ["action", "path"],
      additionalProperties: false,
    },
  },
};

function formatPreview(preview: PluginPreview, detailed: boolean): string {
  const { manifest, contributes } = preview;
  const lines: string[] = [
    `[plugin] ${manifest.name}@${manifest.version} is valid${manifest.description ? `: ${manifest.description}` : "."}`,
  ];
  const counts: string[] = [];
  if (contributes.skills.length) counts.push(`${contributes.skills.length} skill folder(s): ${contributes.skills.join(", ")}`);
  if (contributes.commands.length) counts.push(`${contributes.commands.length} command folder(s): ${contributes.commands.join(", ")}`);
  if (contributes.agents.length) counts.push(`${contributes.agents.length} agent folder(s): ${contributes.agents.join(", ")}`);
  if (contributes.hooks.length) counts.push(`${contributes.hooks.length} hook file(s): ${contributes.hooks.join(", ")}`);
  if (contributes.mcpServers.length) counts.push(`${contributes.mcpServers.length} MCP server(s): ${contributes.mcpServers.join(", ")}`);
  lines.push(counts.length ? `[plugin] contributes ${counts.join("; ")}` : "[plugin] contributes no extension points.");
  if (manifest.mcpServers) {
    for (const [name, raw] of Object.entries(manifest.mcpServers)) {
      const config = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      const target = typeof config.command === "string"
        ? `${config.command}${Array.isArray(config.args) ? ` ${config.args.filter((arg) => typeof arg === "string").join(" ")}` : ""}`
        : typeof config.url === "string"
          ? config.url
          : "(no command or url configured)";
      lines.push(`[plugin] MCP ${name}: ${target}`);
    }
  }
  if (manifest.runtime !== undefined) {
    const perms = manifest.runtime.permissions ?? [];
    lines.push(
      `[plugin] runtime process: ${manifest.runtime.engine ?? "node"} ${manifest.runtime.entry}`
      + `${perms.length > 0 ? ` (permissions: ${perms.join(", ")})` : " (no permissions)"}`,
    );
  }
  if (detailed) {
    for (const problem of preview.agentProblems) lines.push(`[plugin] skipped agent: ${problem}`);
    const files = preview.files.length > 40 ? `${preview.files.slice(0, 40).join(", ")}, …` : preview.files.join(", ");
    lines.push(`[plugin] files (${preview.files.length}): ${files || "(none)"}`);
    lines.push(`[plugin] contentDigest: ${preview.contentDigest}`);
    lines.push(`[plugin] digest: ${preview.digest}`);
  }
  return lines.join("\n");
}

export async function runPluginTool(rawArgs: unknown, options: PluginToolOptions): Promise<PluginToolOutcome> {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
    ? rawArgs as Record<string, unknown>
    : {};
  const action = typeof args.action === "string" ? args.action : "";
  if (!PLUGIN_ACTIONS.includes(action as PluginAction)) {
    return { ok: false, text: '[plugin] action must be "scaffold", "validate", "preview" or "install".' };
  }
  if (!options.workdir || options.workdir.trim() === "") {
    return { ok: false, text: "[plugin] the working directory is not configured." };
  }
  if (!options.home || options.home.trim() === "") {
    return { ok: false, text: "[plugin] the Nexon home directory is not configured." };
  }
  let root: string;
  try {
    root = resolvePath(options.workdir, args.path, options.extraDirs ?? []).absolute;
  } catch (err) {
    return { ok: false, text: `[plugin] ${errorText(err)}` };
  }
  if (action === "scaffold") {
    const kindRaw = typeof args.template === "string" && args.template.trim() !== ""
      ? args.template.trim()
      : "mcp-node";
    if (!PLUGIN_TEMPLATES.includes(kindRaw as PluginTemplateKind)) {
      return { ok: false, text: `[plugin] template must be one of ${PLUGIN_TEMPLATES.join(", ")}.` };
    }
    const kind = kindRaw as PluginTemplateKind;
    const pluginName = typeof args.name === "string" && args.name.trim() !== ""
      ? args.name.trim()
      : path.basename(root);
    try {
      if (fs.existsSync(root) && fs.readdirSync(root).length > 0) {
        return { ok: false, text: `[plugin] target draft folder is not empty: ${String(args.path)}` };
      }
      const files = kind === "mcp-python"
        ? buildMcpPythonTemplate(pluginName)
        : kind === "runtime-node"
          ? buildRuntimeNodeTemplate(pluginName)
          : buildMcpNodeTemplate(pluginName);
      for (const file of files) {
        const target = path.join(root, ...file.path.split("/"));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file.content, "utf8");
      }
      return {
        ok: true,
        text: `[plugin] scaffolded ${kind} draft "${pluginName}" at ${String(args.path)} (${files.map((f) => f.path).join(", ")}). Next: call action "validate" or "preview".`,
      };
    } catch (err) {
      return { ok: false, text: `[plugin] ${errorText(err)}` };
    }
  }
  try {
    if (!fs.statSync(root).isDirectory()) {
      return { ok: false, text: `[plugin] ${path.basename(root)} is not a folder; name the folder containing plugin.json.` };
    }
  } catch {
    return { ok: false, text: `[plugin] the draft folder does not exist: ${String(args.path)}` };
  }
  const previewOptions = { home: options.home, cwd: options.workdir, agents: pluginAgentsHook(options.home) };
  try {
    if (action === "validate" || action === "preview") {
      const preview = await previewPlugin(root, previewOptions);
      return { ok: true, text: formatPreview(preview, action === "preview") };
    }
    const digest = typeof args.digest === "string" ? args.digest.trim() : "";
    if (digest === "") {
      return { ok: false, text: "[plugin] install needs the digest returned by preview; preview the draft first." };
    }
    const expect = digest.startsWith("sha256-tree-v1:")
      ? { expectContentDigest: digest }
      : { expectDigest: digest };
    const installed = await installPlugin(root, { ...previewOptions, ...expect, enabled: false });
    return {
      ok: true,
      text: `[plugin] installed ${installed.name} (switched off). Ask the user to review and enable it in Settings → Extensions; it contributes nothing until enabled.`,
    };
  } catch (err) {
    return { ok: false, text: `[plugin] ${errorText(err)}` };
  }
}
