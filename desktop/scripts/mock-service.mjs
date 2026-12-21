// A stand-in for `nexon web --background` that answers with a scripted model, so the desktop page can be checked
// end to end without an API key. Start it with NEXON_BIN=<this file>; it prints the same one JSON line.
import { startServer } from "../../dist/server.js";
import { SessionStore } from "../../dist/session.js";

const usage = { promptTokens: 12, completionTokens: 6, cachedPromptTokens: 0 };

// A probe that wants to watch the loading states needs the model to take a moment; every other run
// answers at once, as before.
const delay = Number(process.env.NEXON_MOCK_DELAY_MS ?? 0);

/**
 * What the person actually asked in this turn. The harness adds a status line as a user message
 * after every turn, so the last user message is usually that line and not the request.
 */
function askedInTurn(messages) {
  const line = [...messages].reverse().find((m) => {
    if (m.role !== "user") return false;
    const text = typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content) ? m.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join(" ") : "";
    // The harness adds a status line after every turn and the dynamic trailing context as a
    // separate user message; neither is what the person asked.
    return !text.startsWith("[nexon]") && !text.includes("<nexon:");
  });
  const content = line?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join(" ");
  return "";
}

const provider = {
  async chat(messages, _tools, _cfg, onEvent) {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    // The harness appends a status line after the tool result, so look for the result after the last assistant turn.
    const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
    const answered = lastAssistant
      ? messages.slice(messages.indexOf(lastAssistant) + 1).some((m) => m.role === "tool")
      : false;
    // What the person asked for is read from their own message, not from the status line the
    // harness adds after every turn: a state asked for once has to hold for the whole turn.
    const asked = askedInTurn(messages);
    const state = /nexon-state-([a-z-]+)/.exec(asked)?.[1] ?? "";
    if (state === "error") {
      await new Promise((resolve) => setTimeout(resolve, 300));
      throw new Error("the scripted model refused: simulated failure for the state probe");
    }
    if (state === "empty-reply") {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { content: "", toolCalls: [], usage };
    }
    if (state === "hold") {
      // A turn that is still running while the queue probe arranges, drags and promotes: the strip
      // only exists while a turn runs, and a turn that answers at once would leave nothing to see.
      await new Promise((resolve) => setTimeout(resolve, Number(process.env.NEXON_MOCK_HOLD_MS ?? 20000)));
      return { content: "held", toolCalls: [], usage };
    }
    if (state === "stale") {
      // The same command twice. It appends to the file it was approved for, so the second time the
      // content behind the grant has changed and the question comes back as a stale one.
      if (answered) return { content: "Appended a line.", toolCalls: [], usage };
      return {
        content: "Appending a line.",
        toolCalls: [{ id: "call_stale", name: "bash", arguments: {
          command: "printf 'line\\n' >> nexon-state-stale.txt", description: "append a line to a file", timeout_s: 10 } }],
        usage,
      };
    }
    if (state === "stall") {
      // The model keeps calling a tool and never gets anywhere: each round it asks for the same
      // quick command. That is what the harness treats as a stall (a run of turns without progress),
      // not a command that takes long, which is the model's own timing to choose.
      if (!answered) {
        onEvent?.({ type: "delta", text: "Checking the folder again." });
        return {
          content: "Checking the folder again.",
          toolCalls: [{ id: "call_stall", name: "bash", arguments: { command: "echo still-looking", description: "a quick command that leads nowhere", timeout_s: 10 } }],
          usage,
        };
      }
      // After the tool result the model calls the same tool once more: the status line says the turn
      // went nowhere, and the harness counts that as a stalled round.
      onEvent?.({ type: "delta", text: "Checking the folder again." });
      return {
        content: "Checking the folder again.",
        toolCalls: [{ id: "call_stall", name: "bash", arguments: { command: "echo still-looking", description: "a quick command that leads nowhere", timeout_s: 10 } }],
        usage,
      };
    }
    if (state === "interrupt") {
      // Text arrives slowly, so there is something streaming to interrupt.
      for (let index = 0; index < 40; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        onEvent?.({ type: "delta", text: `streamed word ${index} ` });
      }
      return { content: "streamed to the end", toolCalls: [], usage };
    }
    if (state === "thought") {
      // What the model thinks arrives slowly before anything else, then the answer.
      for (let index = 0; index < 24; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        onEvent?.({ type: "reasoning_delta", text: `thought ${index} ` });
      }
      await new Promise((resolve) => setTimeout(resolve, 600));
      onEvent?.({ type: "delta", text: "The answer after thinking." });
      return { content: "The answer after thinking.", toolCalls: [], usage };
    }
    if (state === "fail") {
      // A command that runs and fails: the card must say so and keep what it printed, and the turn
      // goes on to the model's reply.
      if (answered) {
        onEvent?.({ type: "delta", text: "The command failed; its card says so above." });
        return { content: "The command failed; its card says so above.", toolCalls: [], usage };
      }
      onEvent?.({ type: "delta", text: "Running a command that fails." });
      return {
        content: "Running a command that fails.",
        toolCalls: [{ id: "call_fail", name: "bash", arguments: { command: "echo 'before the failure'; exit 3", description: "a command that fails", timeout_s: 10 } }],
        usage,
      };
    }
    if (state === "code") {
      // A reply with a fenced block: it is drawn as the library's code block, with its language and a copy button.
      const reply = "Here it is:\n\n```ts\nconst answer = 42;\n```\n\nThat is all.";
      onEvent?.({ type: "delta", text: reply });
      return { content: reply, toolCalls: [], usage };
    }
    if (state === "overflow") {
      // The way a provider says the context is too large, in words the harness has to recognise.
      const error = new Error("This model's maximum context length is 128000 tokens. However, your messages resulted in 150000 tokens.");
      error.status = 400;
      throw error;
    }
    if (state === "run-rows") {
      // Two described calls in one stretch, so the group summary has counts and enough work to time.
      const toolResults = messages.filter((m) => m.role === "tool").length;
      if (toolResults === 0) {
        onEvent?.({ type: "delta", text: "Running the described command." });
        return {
          content: "Running the described command.",
          toolCalls: [{
            id: "call_run_rows_1", name: "bash",
            arguments: { command: "echo hello-from-mock", description: "查看项目文件并运行测试", timeout_s: 10 },
          }],
          usage,
        };
      }
      if (toolResults === 1) {
        return {
          content: null,
          toolCalls: [{
            id: "call_run_rows_2", name: "bash",
            arguments: { command: "echo second-line", description: "检查 README", timeout_s: 10 },
          }],
          usage,
        };
      }
      onEvent?.({ type: "delta", text: "Run rows verified." });
      return { content: "Run rows verified.", toolCalls: [], usage };
    }
    if (state === "diff") {
      // A turn that changes a file, so the conversation's change card has a diff to show. The first
      // call runs a command that writes three lines; after its result the turn ends with a reply.
      if (answered) {
        onEvent?.({ type: "delta", text: "Wrote the three lines to the file." });
        return { content: "Wrote the three lines to the file.", toolCalls: [], usage };
      }
      onEvent?.({ type: "delta", text: "Writing a small file." });
      return {
        content: "Writing a small file.",
        toolCalls: [{
          id: "call_diff_1", name: "bash",
          arguments: { command: "printf 'one\\ntwo\\nthree\\n' > nexon-state-diff.txt", description: "write three lines to a new file", timeout_s: 10 },
        }],
        usage,
      };
    }

    if (answered) {
      onEvent?.({ type: "delta", text: "Done — the command ran and I read its output." });
      return { content: "Done — the command ran and I read its output.", toolCalls: [], usage };
    }
    // The plan travels as the fence the prompt asks for, so the page's todo list has something to draw.
    const opening = "I'll check the folder first.\n\n```todo\n"
      + '[{"title":"Check the folder","status":"in-progress"},{"title":"Report the result","status":"pending"}]\n```';
    onEvent?.({ type: "delta", text: opening });
    const command = process.env.NEXON_MOCK_MUTATE === "1"
      ? "echo hello-from-mock > mock.txt"
      : "echo hello-from-mock";
    // The tour drives the three approval paths by naming them in the message: a network tool call, a
    // read outside the folder, and a credential read. Everything else keeps the plain marker command.
    const toolCall = /fetch/i.test(asked)
      ? { id: "call_mock_1", name: "fetch", arguments: { url: "https://example.invalid/nexon-tour?probe=1" } }
      : /credential/i.test(asked)
        ? { id: "call_mock_1", name: "bash", arguments: { command: "cat ~/.nexon/credentials.json", description: "read the credential store" } }
        : /outside/i.test(asked)
          ? { id: "call_mock_1", name: "bash", arguments: { command: "cat /etc/hosts", description: "read a file outside the folder" } }
          : { id: "call_mock_1", name: "bash", arguments: { command, description: "print a marker" } };
    return { content: opening, toolCalls: [toolCall], usage };
  },
};

// The scripted service is only ever started for a check, against a home made for it. Without one
// it would answer for the person's real configuration, and the checks write to what they find.
const home = process.env.NEXON_HOME;
if (!home) throw new Error("NEXON_HOME must be set: the scripted service must not run against the real home.");

const running = await startServer({ store: new SessionStore(home), provider });
process.stdout.write(JSON.stringify({ url: running.url }) + "\n");
