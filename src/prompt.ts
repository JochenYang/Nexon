import fs from "node:fs";
import path from "node:path";
import { memoryIndexText, type MemoryIndex, type MemoryOptions } from "./memory.js";

/**
 * The folder a session belongs to. Session folders carry `info.json` with the
 * `cwd` they were opened for; a one-off CLI session has no such file, and then
 * the process folder is the best available answer. Memory is gated on this
 * folder's trust.
 */
function sessionFolder(transcriptPath: string): string | undefined {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(path.dirname(transcriptPath), "info.json"), "utf8"));
    if (raw && typeof raw === "object" && typeof (raw as { cwd?: unknown }).cwd === "string") {
      const cwd = (raw as { cwd: string }).cwd;
      if (cwd) return cwd;
    }
  } catch {
    // No info.json (a one-off session) or an unreadable one: fall through.
  }
  return undefined;
}

/**
 * What this session's limits are, as the model is told. They are stated as fact and nothing more:
 * the framework decides nothing about how the model works, but a limit it does not know is one it
 * has to guess, and a guess about how much fits in one reply shapes the whole plan.
 */
export interface PromptLimits {
  /** The model's output limit for one reply, when anything states one. */
  maxOutput?: number;
  /** How many characters a tool result may carry before it is cut in the middle. */
  toolOutputMaxChars: number;
}

const LIMITS_OPEN = "<nexon:limits>";
const LIMITS_CLOSE = "</nexon:limits>";

/** The block that states the limits; it is rewritten in place when the model changes. */
export function limitsBlock(limits: PromptLimits): string {
  const reply = limits.maxOutput !== undefined
    ? `One reply may be at most ${limits.maxOutput} tokens, and what you think, what you write and what you pass to a tool in that reply all come out of that one allowance.`
    : "The length of one reply is limited by the gateway this model is reached through; this framework states no figure.";
  return `${LIMITS_OPEN}\n${reply} A tool result longer than ${limits.toolOutputMaxChars} characters is cut in the middle.\n${LIMITS_CLOSE}`;
}

/**
 * A system message whose limits block is current. Everything else in it is left as it is, the
 * model's own edits included: only the block between the markers is replaced, and a message
 * without one gets the block at its end.
 */
export function withLimits(system: string, limits: PromptLimits): string {
  const block = limitsBlock(limits);
  const open = system.indexOf(LIMITS_OPEN);
  const close = open < 0 ? -1 : system.indexOf(LIMITS_CLOSE, open);
  if (open >= 0 && close >= 0) return system.slice(0, open) + block + system.slice(close + LIMITS_CLOSE.length);
  return `${system.trimEnd()}\n\n${block}`;
}

/**
 * The entire model-facing description. It deliberately gives the model no
 * strategy rules — only a description of the loop, the tool list and its one
 * guideline, its editable context, and the status line it sees after every
 * turn.
 *
 * Placeholders are filled with the session's concrete paths. The memory index
 * is appended when the folder is trusted and has entries; bodies stay on disk
 * and the model reads them with its existing file access.
 */
/**
 * What the model is told about its memory. It says what kind of thing lasts and leaves the
 * judgement to the model: nothing here decides when something is remembered, and nothing
 * summarizes a conversation on the model's behalf.
 */
function memorySection(index: MemoryIndex): string {
  const rules = [
    `Memory: you keep notes about this project across sessions in ${index.dir}, one file per entry.`,
    "Use the memory tool while you work to read an entry or to list them; read an entry before relying on what it says.",
    "Writing is not something you do during a turn. When the turn is over, a separate pass reads it and writes what is worth keeping: say in your reply what should be kept, and it is saved then.",
    "What lasts is what will still matter in another session: who the person is and how they want to work, a correction they gave you, a fact about the project that the code does not record, where something lives outside this folder. What the repository already records (its structure, a past fix, its history), what only matters to this conversation, and a mere record of finished work do not last.",
    "Never put a credential, a key or a token in an entry.",
  ].join("\n");
  return index.text ? `${rules}\n\n${index.text}` : rules;
}

export const RUNTIME_PROMPT = (transcriptPath: string, memory: MemoryOptions = {}, limits?: PromptLimits): string => {
  const index = memoryIndexText({ ...memory, cwd: memory.cwd ?? sessionFolder(transcriptPath) });
  const base = `You are a coding agent inside a minimal framework: one loop sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you; how you approach the task and use your context is yours. Complete it as efficiently and accurately as possible.

Tools: bash, read, write, edit, grep, find, fetch, websearch${index.trusted ? ", memory" : ""}.

Use read for files (it returns an image, or a text description when the current model does not accept images), grep/find for search, and edit/write for changes instead of cat, sed, shell search or redirection.

Plan: when you and the user agree on a plan, or you make one for a multi-step task, keep it in your reply as a \`\`\`todo fenced block: a JSON array of {"title": string, "status": "pending" | "in-progress" | "completed" | "cancelled"}. It is one list for the task: update it in place as the work progresses — mark what you finished, set the next item in-progress — and do not write a new list with different items for the same task. A status must be true: never mark an item completed before it is done, and keep at most one item in-progress. When every item is done, send the list once more with all of them completed. Omitting the block leaves the last list on screen; to take the list off the screen, send the block once with an empty array. Always close the fence.

Your editable context is in ${transcriptPath}, rewritten after every turn. Edit it to remove, shorten or reorganize anything; your version is what gets sent next. Trim what no longer matters. To view an image, edit a message's "content" there into an array of parts and add {"type":"image_url","image_url":{"url":"<data-uri-or-http-url>"}}; you will see it next turn.

After each turn the framework appends one line with the turn number, context size, tokens, cost and elapsed time. Do not stop to ask whether to go on: keep working until the task is done. A tool that failed is not a reason to stop — read what it said and try another way. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.`;
  const withMemory = index.trusted ? `${base}\n\n${memorySection(index)}` : base;
  return limits ? withLimits(withMemory, limits) : withMemory;
};

/** The bash tool, in OpenAI Chat Completions function-calling shape. */
export const BASH_TOOL = {
  type: "function",
  function: {
    name: "bash",
    description:
      "Run a bash command (bash -lc) in the configured workdir. Returns combined stdout+stderr and the exit code. The process group is killed after timeout_s seconds. For a long-running job, start it detached: nohup CMD > LOG 2>&1 & then read LOG later. To delegate a search or subtask to a fresh-context sub-agent, run: \"$NEXON_SELF\" --task-file SUBTASK.md --session SUBDIR --workdir \"$PWD\" --quiet  and read SUBDIR/log/result.md (depth is capped by NEXON_DEPTH).",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to run." },
        timeout_s: { type: "integer", description: "Seconds before the command is killed." },
        description: {
          type: "string",
          description:
            "Required: a clear, concise description of what the command does, in active voice. Do not echo the command text, flags or paths.",
        },
      },
      required: ["command", "description"],
      additionalProperties: false,
    },
  },
};
