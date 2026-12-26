/**
 * `space_*`: the assistant's view of `<home>/spaces` (worklines): the person's ongoing objectives,
 * each with its projects, sessions, shared brief (context.md) and deliverables.
 *
 * Only the assistant session is offered these tools (see `builtinToolDefinitions`). A brief write
 * must name the revision it read, so a stale write fails and hands back the latest content
 * instead of silently overwriting an edit the person made in the panel.
 */

import {
  WorklineError, createSpace, getSpaceContext, listSpaces, spaceBundle, updateSpace, writeSpaceContext,
  type UpdateSpaceInput, type WorklineSpace,
} from "../workline.js";

const MAX_LIST_ROWS = 50;
const MAX_ROW_CHARS = 400;
const MAX_CONTEXT_CHARS = 20_000;
const MAX_ARTIFACT_ROWS = 50;
const MAX_SESSIONS_SHOWN = 20;

export const SPACE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "space_list",
  "space_get",
  "space_create",
  "space_update",
  "space_context_read",
  "space_context_write",
]);

export const SPACE_LIST_TOOL = {
  type: "function",
  function: {
    name: "space_list",
    description:
      "List the spaces (worklines) on this machine, newest updated first: id, name, objective, "
      + "projects and session count. Read-only.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
};

export const SPACE_GET_TOOL = {
  type: "function",
  function: {
    name: "space_get",
    description:
      "Read one space: its name, objective, projects, sessions, brief revision and deliverables. Read-only. "
      + "Use space_context_read to read the brief itself.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The space id, from space_list." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
};

export const SPACE_CREATE_TOOL = {
  type: "function",
  function: {
    name: "space_create",
    description:
      "Create a space for an ongoing objective. Give a short name, an optional objective and optional "
      + "project folder paths. Returns the new space id.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "A short space name." },
        objective: { type: "string", description: "What this work is for." },
        projects: {
          type: "array",
          items: { type: "string" },
          description: "Folder paths that belong to this objective.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
};

export const SPACE_UPDATE_TOOL = {
  type: "function",
  function: {
    name: "space_update",
    description:
      "Update a space's name, objective or project list. Pass at least one of name, objective or projects.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The space id." },
        name: { type: "string", description: "A new short name." },
        objective: { type: "string", description: "A new objective." },
        projects: {
          type: "array",
          items: { type: "string" },
          description: "The complete new project folder list.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
};

export const SPACE_CONTEXT_READ_TOOL = {
  type: "function",
  function: {
    name: "space_context_read",
    description:
      "Read a space's shared brief (context.md) and its current revision. Read it before writing and "
      + "pass that revision to space_context_write.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The space id." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
};

export const SPACE_CONTEXT_WRITE_TOOL = {
  type: "function",
  function: {
    name: "space_context_write",
    description:
      "Update a space's shared brief (context.md) at the revision you read. "
      + "Pass EITHER `content` (replace the whole brief) OR `sections` (update/delete/append specific headings without rewriting the whole file). "
      + "Always pass expected_revision from space_context_read or space_get. If the brief changed since then, "
      + "nothing is written: the call fails and returns the latest revision and content, so re-read, merge and "
      + "write again. Keep the brief short and current: put progress under a `## 最新进展` heading and "
      + "recommended next steps under `## 推进建议`; the Spaces panel shows those two sections.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The space id." },
        content: { type: "string", description: "The complete new brief text. Omit when passing sections." },
        sections: {
          type: "array",
          minItems: 1,
          description:
            "Partial section patches. Each {heading, content} replaces that heading through the next heading of equal or higher level. "
            + "Empty content deletes the section; an unmatched heading is appended. Omit when passing content.",
          items: {
            type: "object",
            properties: {
              heading: { type: "string", description: "Markdown heading line, e.g. `## 最新进展`." },
              content: { type: "string", description: "New body for that section, or empty string to delete it." },
            },
            required: ["heading", "content"],
            additionalProperties: false,
          },
        },
        expected_revision: { type: "integer", minimum: 0, description: "The revision you read." },
      },
      required: ["id", "expected_revision"],
      additionalProperties: false,
    },
  },
};

export const SPACE_TOOL_DEFINITIONS: readonly unknown[] = [
  SPACE_LIST_TOOL,
  SPACE_GET_TOOL,
  SPACE_CREATE_TOOL,
  SPACE_UPDATE_TOOL,
  SPACE_CONTEXT_READ_TOOL,
  SPACE_CONTEXT_WRITE_TOOL,
];

export interface SpaceToolOptions {
  /** The home whose `spaces/` folder is read and written. */
  home: string;
}

export interface SpaceToolOutcome {
  ok: boolean;
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function refuse(name: string, reason: string): SpaceToolOutcome {
  return { ok: false, text: `[${name}] ${reason}` };
}

function clip(text: string, maxChars = MAX_ROW_CHARS): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}

function clipContext(content: string): string {
  if (content.length <= MAX_CONTEXT_CHARS) return content;
  return `${content.slice(0, MAX_CONTEXT_CHARS)}\n…(truncated; the full brief is ${content.length} characters)`;
}

function spaceSummary(space: WorklineSpace): string {
  const objective = space.objective ? clip(space.objective) : "no objective";
  return `- ${space.id} "${clip(space.name, 80)}" — ${objective} (projects: ${space.projects.length}, sessions: ${space.sessions.length})`;
}

function describeSpace(space: WorklineSpace, extra: { revision: number; deliverables: number }): string {
  const lines = [
    `space: ${space.id}`,
    `name: ${space.name}`,
    `objective: ${space.objective || "(none)"}`,
    `projects: ${space.projects.length > 0 ? space.projects.join(", ") : "(none)"}`,
    `sessions: ${space.sessions.length}`,
  ];
  if (space.sessions.length > 0) {
    const shown = space.sessions.slice(0, MAX_SESSIONS_SHOWN).join(", ");
    const rest = space.sessions.length - MAX_SESSIONS_SHOWN;
    lines.push(`  ${shown}${rest > 0 ? ` … (+${rest} more)` : ""}`);
  }
  lines.push(`brief revision: ${extra.revision}`);
  lines.push(`deliverables: ${extra.deliverables}`);
  return lines.join("\n");
}

/** Run one space-tool call. A malformed argument is a readable refusal, never an exception. */
export function runSpaceTool(name: string, args: unknown, options: SpaceToolOptions): SpaceToolOutcome {
  if (!SPACE_TOOL_NAMES.has(name)) return refuse(name, "unknown space tool.");
  if (!isRecord(args)) return refuse(name, "arguments must be an object.");
  const home = options.home;

  if (name === "space_list") {
    const spaces = listSpaces(home).slice(0, MAX_LIST_ROWS);
    if (spaces.length === 0) return { ok: true, text: "No spaces yet." };
    return { ok: true, text: spaces.map(spaceSummary).join("\n") };
  }

  if (name === "space_get") {
    const id = typeof args.id === "string" ? args.id : "";
    if (!id) return refuse(name, "id is required.");
    try {
      const bundle = spaceBundle(home, id);
      const lines = [describeSpace(bundle.space, {
        revision: bundle.context.revision,
        deliverables: bundle.artifacts.length,
      })];
      const artifacts = bundle.artifacts.slice(0, MAX_ARTIFACT_ROWS);
      if (artifacts.length > 0) {
        lines.push("deliverables list:");
        for (const artifact of artifacts) {
          lines.push(clip(`- ${artifact.id} "${artifact.title}" — ${artifact.path} [${artifact.kind}]`));
        }
        if (bundle.artifacts.length > artifacts.length) {
          lines.push(`… (+${bundle.artifacts.length - artifacts.length} more)`);
        }
      }
      return { ok: true, text: lines.join("\n") };
    } catch (err) {
      return refuse(name, err instanceof Error ? err.message : String(err));
    }
  }

  if (name === "space_create") {
    if (typeof args.name !== "string") return refuse(name, "name is required.");
    try {
      const space = createSpace(home, {
        name: args.name,
        ...(args.objective !== undefined ? { objective: args.objective } : {}),
        ...(args.projects !== undefined ? { projects: args.projects } : {}),
      });
      return {
        ok: true,
        text: `Created space ${space.id} ("${space.name}"). The brief starts at revision 1.`,
      };
    } catch (err) {
      return refuse(name, err instanceof Error ? err.message : String(err));
    }
  }

  if (name === "space_update") {
    const id = typeof args.id === "string" ? args.id : "";
    if (!id) return refuse(name, "id is required.");
    const input: UpdateSpaceInput = {};
    if (args.name !== undefined) input.name = args.name;
    if (args.objective !== undefined) input.objective = args.objective;
    if (args.projects !== undefined) input.projects = args.projects;
    try {
      const space = updateSpace(home, id, input);
      return { ok: true, text: `Updated space ${space.id}:\n${spaceSummary(space)}` };
    } catch (err) {
      return refuse(name, err instanceof Error ? err.message : String(err));
    }
  }

  if (name === "space_context_read") {
    const id = typeof args.id === "string" ? args.id : "";
    if (!id) return refuse(name, "id is required.");
    try {
      const context = getSpaceContext(home, id);
      return {
        ok: true,
        text: `space: ${id}\nrevision: ${context.revision}\n---\n${clipContext(context.content)}`,
      };
    } catch (err) {
      return refuse(name, err instanceof Error ? err.message : String(err));
    }
  }

  // space_context_write
  const id = typeof args.id === "string" ? args.id : "";
  if (!id) return refuse(name, "id is required.");
  const hasContent = args.content !== undefined;
  const hasSections = args.sections !== undefined;
  if (!hasContent && !hasSections) {
    return refuse(name, "pass either content (full brief) or sections (partial update).");
  }
  if (hasContent && hasSections) {
    return refuse(name, "pass either content (full brief) or sections (partial update), not both.");
  }
  if (hasContent && typeof args.content !== "string") return refuse(name, "content must be text.");
  if (hasSections && (!Array.isArray(args.sections) || args.sections.length === 0)) {
    return refuse(name, "sections must be a non-empty array of { heading, content } items.");
  }
  const expected = args.expected_revision;
  if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 0) {
    return refuse(name, "expected_revision is required: read the brief first and pass its revision.");
  }
  try {
    const context = writeSpaceContext(home, id, {
      ...(hasContent ? { content: args.content } : { sections: args.sections }),
      expected_revision: expected,
    });
    return { ok: true, text: `Wrote the brief for ${id}; revision is now ${context.revision}.` };
  } catch (err) {
    if (err instanceof WorklineError && err.code === "revision-conflict") {
      let latest: { content: string; revision: number } | null = null;
      try {
        latest = getSpaceContext(home, id);
      } catch {
        latest = null;
      }
      const revision = latest?.revision ?? (typeof err.extra.revision === "number" ? err.extra.revision : "unknown");
      const lines = [
        `conflict: the brief changed since revision ${expected}; it is now at revision ${revision}. Nothing was written.`,
      ];
      if (latest) {
        lines.push("Latest content:", clipContext(latest.content));
        lines.push(`Re-read, merge your update, and call space_context_write again with expected_revision ${latest.revision}.`);
      }
      return { ok: false, text: `[${name}] ${lines.join("\n")}` };
    }
    return refuse(name, err instanceof Error ? err.message : String(err));
  }
}
