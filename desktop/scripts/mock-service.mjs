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
  const line = [...messages].reverse().find((m) => m.role === "user" && !(typeof m.content === "string" && m.content.startsWith("[nexon]")));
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
    if (state === "overflow") {
      // The way a provider says the context is too large, in words the harness has to recognise.
      const error = new Error("This model's maximum context length is 128000 tokens. However, your messages resulted in 150000 tokens.");
      error.status = 400;
      throw error;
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

const running = await startServer({ store: new SessionStore(process.env.NEXON_HOME), provider });
process.stdout.write(JSON.stringify({ url: running.url }) + "\n");
