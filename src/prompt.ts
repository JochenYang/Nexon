/**
 * The entire model-facing description. Nexon, like Freehand, deliberately gives
 * the model no strategy rules — only a description of the loop, the one tool,
 * its editable context, and the status line it sees after every turn.
 *
 * Placeholders are filled with the session's concrete paths.
 */
export const RUNTIME_PROMPT = (transcriptPath: string): string =>
  `You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.

Tool: bash.

Your editable context is stored in ${transcriptPath}. The framework writes it after every turn. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work. To view an image, edit a message's "content" in that file into an array of parts and add {"type":"image_url","image_url":{"url":"<data-uri-or-http-url>"}}; you will see it on the next turn.

After each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.`;

/** The single tool, in OpenAI Chat Completions function-calling shape. */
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
