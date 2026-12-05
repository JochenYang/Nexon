// A stand-in for `nexon web --background` that answers with a scripted model, so the desktop page can be checked
// end to end without an API key. Start it with NEXON_BIN=<this file>; it prints the same one JSON line.
import { startServer } from "../../dist/server.js";
import { SessionStore } from "../../dist/session.js";

const usage = { promptTokens: 12, completionTokens: 6, cachedPromptTokens: 0 };

// A probe that wants to watch the loading states needs the model to take a moment; every other run
// answers at once, as before.
const delay = Number(process.env.NEXON_MOCK_DELAY_MS ?? 0);

/** The text of the last user message, whatever shape its content has. */
function lastUserText(messages) {
  const last = [...messages].reverse().find((m) => m.role === "user");
  const content = last?.content;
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
    const asked = lastUserText(messages);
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
