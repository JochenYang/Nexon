// A stand-in for `nexon web --background` that answers with a scripted model, so the desktop page can be checked
// end to end without an API key. Start it with NEXON_BIN=<this file>; it prints the same one JSON line.
import { startServer } from "../../dist/server.js";
import { SessionStore } from "../../dist/session.js";

const usage = { promptTokens: 12, completionTokens: 6, cachedPromptTokens: 0 };
const provider = {
  async chat(messages, _tools, _cfg, onEvent) {
    // The harness appends a status line after the tool result, so look for the result after the last assistant turn.
    const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
    const answered = lastAssistant
      ? messages.slice(messages.indexOf(lastAssistant) + 1).some((m) => m.role === "tool")
      : false;
    if (answered) {
      onEvent?.({ type: "delta", text: "Done — the command ran and I read its output." });
      return { content: "Done — the command ran and I read its output.", toolCalls: [], usage };
    }
    onEvent?.({ type: "delta", text: "I'll check the folder first." });
    return {
      content: "I'll check the folder first.",
      toolCalls: [{ id: "call_mock_1", name: "bash", arguments: { command: "echo hello-from-mock", description: "print a marker" } }],
      usage,
    };
  },
};

const running = await startServer({ store: new SessionStore(process.env.NEXON_HOME), provider });
process.stdout.write(JSON.stringify({ url: running.url }) + "\n");
