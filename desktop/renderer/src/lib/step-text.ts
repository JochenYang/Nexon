import type { ToolRow } from "./thread-items";

/** What kind of step a call is, from the tool's name. */
export type StepKind = "read" | "write" | "edit" | "command" | "search" | "fetch" | "web" | "mcp" | "review" | "other";

/** The translate function shape both the page and its tests can supply. */
export type StepTranslate<K extends string = string> = (key: K, values?: Record<string, string | number>) => string;

export function stepKind(name: string): StepKind {
  if (name === "read") return "read";
  if (name === "write") return "write";
  if (name === "edit") return "edit";
  if (name === "bash") return "command";
  if (name === "grep" || name === "find") return "search";
  if (name === "fetch") return "fetch";
  if (name === "websearch") return "web";
  if (name === "review") return "review";
  if (name.startsWith("mcp__")) return "mcp";
  return "other";
}

/** The thing a call worked on, in one line: a description, a path, a pattern, a query or an address. */
export function stepTarget(item: ToolRow): string {
  const name = item.name ?? "bash";
  const kind = stepKind(name);
  if (kind === "command") {
    // The model writes what the command is for; that reads better than its first line of shell.
    const described = typeof item.description === "string" ? item.description.trim() : "";
    if (described) return described;
    return String(item.command ?? "").split("\n")[0].trim();
  }
  // A built-in tool's row keeps its arguments as the service wrote them (`read {"path":"…"}`).
  const match = /^\S+\s+(\{[\s\S]*\})$/.exec(String(item.command ?? "").trim());
  let args: Record<string, unknown> | null = null;
  if (match) {
    try {
      args = JSON.parse(match[1]) as Record<string, unknown>;
    } catch {
      // Not arguments after all; the label itself is what is left to show.
    }
  }
  const fromArgs = (keys: string[]): string => {
    for (const key of keys) {
      const value = args?.[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  };
  // What a search looked for is the term, not the folder it looked in: the term comes first, even
  // when the service's own target for the call is the folder.
  if (kind === "search" || kind === "web") {
    const term = fromArgs(["pattern", "query"]);
    if (term) return term;
  }
  if (item.target) return item.target;
  const value = fromArgs(["path", "pattern", "query", "url"]);
  if (value) return value;
  return String(item.command ?? "").split("\n")[0].trim() || name;
}

/**
 * The human-readable label of a `code` step: the model's rationale when it gave one, and
 * otherwise what the first inner action worked on, so a model that leaves the optional field
 * out (as the assistant conversation's history has) still shows a step instead of only the name.
 */
export function codeRationale(item: ToolRow): string {
  const match = /^code:\s*(.+)$/.exec(String(item.command ?? "").split("\n")[0].trim());
  if (match) {
    const note = match[1].trim();
    if (note && !/^\d+\s+chars$/i.test(note)) return note;
  }
  const first = item.subcallList?.find((sub) => (sub.target ?? "").trim() || (sub.diffPath ?? "").trim());
  const label = ((first?.target ?? "").trim() || (first?.diffPath ?? "").trim()).replace(/\s+/g, " ");
  if (!label) return "";
  return label.length > 80 ? `${label.slice(0, 79)}…` : label;
}

/** What a call says in one line: the verb for what it did, in the tense of its state, and its object. */
export function stepPhrase<K extends string>(item: ToolRow, t: StepTranslate<K>, running: boolean): string {
  const name = item.name ?? "bash";
  const kind = stepKind(name);
  if (kind === "mcp") {
    const [, server = "", tool = name] = name.split("__");
    return t((running ? "stepMcpRunning" : "stepMcp") as K, { server, tool });
  }
  if (kind === "other") {
    const base = t((running ? "stepOtherRunning" : "stepOther") as K, { tool: name });
    if (name === "code") {
      const rationale = codeRationale(item);
      if (rationale) return `${base} · ${rationale}`;
    }
    return base;
  }
  if (kind === "review") return t((running ? "stepReviewRunning" : "stepReview") as K);
  const suffix = running ? "Running" : "";
  const key = { read: "Read", write: "Write", edit: "Edit", command: "Command", search: "Search", fetch: "Fetch", web: "Web" }[kind];
  return t(`step${key}${suffix}` as K, { target: stepTarget(item) });
}

/** The line a call's row shows: its phrase, or that phrase said to have failed, been refused or stopped. */
export function stepLine<K extends string>(item: ToolRow, t: StepTranslate<K>): string {
  const phrase = stepPhrase(item, t, item.status === "running");
  if (item.status === "error") return t("stepFailed" as K, { step: phrase });
  if (item.status === "denied") return t("stepDenied" as K, { step: phrase });
  if (item.status === "stopped") return t("stepStopped" as K, { step: phrase });
  return phrase;
}

/** What a finished group of calls did, in one line: how many items were looked at, commands run, files edited. */
export function groupSummary<K extends string>(tools: ToolRow[], t: StepTranslate<K>): string {
  const looked = new Set<string>();
  const edited = new Set<string>();
  let commands = 0;
  let other = 0;
  const countOne = (name: string, target: string): void => {
    const kind = stepKind(name);
    if (kind === "read" || kind === "search" || kind === "fetch" || kind === "web") looked.add(`${kind}\u0000${target}`);
    else if (kind === "write" || kind === "edit") edited.add(target);
    else if (kind === "command") commands += 1;
    else other += 1;
  };
  for (const tool of tools) {
    if (tool.subcallList?.length) {
      for (const sub of tool.subcallList) {
        countOne(sub.name, sub.diffPath || sub.target || sub.name);
      }
      continue;
    }
    if (tool.diffs?.length) {
      for (const diff of tool.diffs) edited.add(diff.path || "file");
      continue;
    }
    countOne(tool.name ?? "bash", stepTarget(tool));
  }
  const parts: string[] = [];
  if (looked.size > 0) parts.push(t("groupLookedCount" as K, { count: looked.size }));
  if (commands > 0) parts.push(commands === 1 ? t("groupRanOne" as K) : t("groupRanMany" as K, { count: commands }));
  if (edited.size > 0) parts.push(t("groupEditedCount" as K, { count: edited.size }));
  // Generic calls stay out of a summary that already names concrete work; a run made only of
  // other tools still says something rather than collapsing to a bare "done".
  if (parts.length === 0 && other > 0) return t("groupOtherCount" as K, { count: other });
  if (parts.length === 0) return t("groupDone" as K);
  return parts.join(t("groupJoin" as K));
}
