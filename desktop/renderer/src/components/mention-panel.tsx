"use client";

/**
 * The panel that opens above the composer while typing `@` at a word start: matching workspace
 * files, derived directories, and sub-agents. Selecting a file or folder inserts `@path ` inline at
 * the caret; selecting a sub-agent inserts `@agent:name ` at the head so the service expands it.
 */

import { useEffect, useRef } from "react";
import { Bot, FileText, Folder, Info, Search } from "lucide-react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { Button } from "@/components/motion/button";
import { type SlashPanelSubagent } from "@/components/slash-panel";
import { cn } from "@/lib/utils";

export interface MentionPanelLabels {
  files: string;
  folders: string;
  subagents: string;
  noMatches: string;
  loading: string;
  noWorkspace: string;
  hint: string;
  builtin: string;
  user: string;
  project: string;
  plugin: string;
}

export interface MentionPanelProps {
  query: string;
  files: string[];
  folders: string[];
  subagents: SlashPanelSubagent[];
  active: number;
  loading: boolean;
  hasWorkspace: boolean;
  error: string | null;
  note: string | null;
  labels: MentionPanelLabels;
  onPickFile: (relativePath: string) => void;
  onPickFolder: (relativeDir: string) => void;
  onPickSubagent: (name: string) => void;
}

const ROW = "h-auto w-full items-start justify-start gap-2 rounded-lg px-2 py-1.5 text-left font-normal";

function splitRel(rel: string): { dir: string; name: string } {
  const clean = rel.replace(/\/+$/, "");
  const slash = clean.lastIndexOf("/");
  if (slash < 0) return { dir: "", name: rel };
  const suffix = rel.endsWith("/") ? "/" : "";
  return { dir: clean.slice(0, slash + 1), name: `${clean.slice(slash + 1)}${suffix}` };
}

function sourceWord(source: string | undefined, labels: MentionPanelLabels, plugin?: string): string {
  if (source === "builtin") return labels.builtin;
  if (source === "plugin") return plugin ? `${labels.plugin} (${plugin})` : labels.plugin;
  return source === "project" ? labels.project : labels.user;
}

export function MentionPanel({
  query,
  files,
  folders,
  subagents,
  active,
  loading,
  hasWorkspace,
  error,
  note,
  labels,
  onPickFile,
  onPickFolder,
  onPickSubagent,
}: MentionPanelProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const activeEl = rootRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [active, query, files.length, folders.length, subagents.length]);

  const empty = files.length === 0 && folders.length === 0 && subagents.length === 0;

  return (
    <AgentDisclosure open bleed className="mb-2 rounded-2xl border border-border bg-card shadow-elevation-high">
      <div ref={rootRef} className="p-2" data-testid="mention-panel">
        <div className="flex items-center gap-2 px-2 py-1 text-caption text-muted-foreground" data-testid="mention-query">
          <Search className="size-icon-s shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate font-mono">@{query}</span>
          {loading ? <span className="ml-auto shrink-0 text-tertiary">{labels.loading}</span> : null}
        </div>

        {error ? (
          <p className="px-2 py-1 text-caption text-pen-pink" data-testid="mention-error">{error}</p>
        ) : null}

        {!hasWorkspace ? (
          <p className="px-2 py-1 text-caption text-tertiary" data-testid="mention-no-workspace">{labels.noWorkspace}</p>
        ) : null}

        {empty && !loading ? (
          <p className="px-2 py-3 text-caption text-tertiary">{labels.noMatches}</p>
        ) : empty ? null : (
          <div className="scrollbar-visible max-h-[min(24rem,50vh)] overflow-y-auto pr-0.5">
            {files.length > 0 ? (
              <>
                <p className="px-2 pt-1 text-caption text-tertiary">{labels.files} · {files.length}</p>
                <ul data-testid="mention-files">
                  {files.map((file, index) => {
                    const { dir, name } = splitRel(file);
                    return (
                      <li key={file}>
                        <Button
                          variant="ghost"
                          data-testid="mention-file-item"
                          data-active={index === active || undefined}
                          onClick={() => onPickFile(file)}
                          className={cn(ROW, index === active && "bg-muted")}
                        >
                          <FileText className="mt-0.5 size-icon-s shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate font-mono text-caption">
                            <span className="font-semibold text-foreground">{name}</span>
                            {dir ? <span className="ml-1.5 text-tertiary">{dir}</span> : null}
                          </span>
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : null}

            {folders.length > 0 ? (
              <>
                <p className="px-2 pt-2 text-caption text-tertiary">{labels.folders} · {folders.length}</p>
                <ul data-testid="mention-folders">
                  {folders.map((folder, index) => {
                    const at = files.length + index;
                    const { dir, name } = splitRel(folder);
                    return (
                      <li key={folder}>
                        <Button
                          variant="ghost"
                          data-testid="mention-folder-item"
                          data-active={at === active || undefined}
                          onClick={() => onPickFolder(folder)}
                          className={cn(ROW, at === active && "bg-muted")}
                        >
                          <Folder className="mt-0.5 size-icon-s shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate font-mono text-caption">
                            <span className="font-semibold text-foreground">{name}</span>
                            {dir ? <span className="ml-1.5 text-tertiary">{dir}</span> : null}
                          </span>
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : null}

            {subagents.length > 0 ? (
              <>
                <p className="px-2 pt-2 text-caption text-tertiary">{labels.subagents} · {subagents.length}</p>
                <ul data-testid="mention-subagents">
                  {subagents.map((agent, index) => {
                    const at = files.length + folders.length + index;
                    return (
                      <li key={`${agent.source ?? ""}:${agent.plugin ?? ""}:${agent.name}`}>
                        <Button
                          variant="ghost"
                          data-testid={`mention-subagent-${agent.name}`}
                          data-active={at === active || undefined}
                          onClick={() => onPickSubagent(agent.name)}
                          className={cn(ROW, at === active && "bg-muted")}
                        >
                          <span className="flex shrink-0 items-center gap-1.5 font-mono text-caption font-semibold text-foreground">
                            <Bot className="size-icon-s shrink-0 text-muted-foreground" aria-hidden="true" />
                            @agent:{agent.name}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-caption text-tertiary">
                            {sourceWord(agent.source, labels, agent.plugin)}{agent.description ? ` · ${agent.description}` : ""}
                          </span>
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : null}
          </div>
        )}

        {note ? (
          <p className="px-2 pt-1.5 text-caption text-tertiary" data-testid="mention-note">{note}</p>
        ) : null}

        <footer className="flex items-center gap-1.5 px-2 pt-2 text-caption text-tertiary">
          <Info className="size-icon-xs shrink-0" aria-hidden="true" />
          <span>{labels.hint}</span>
        </footer>
      </div>
    </AgentDisclosure>
  );
}
