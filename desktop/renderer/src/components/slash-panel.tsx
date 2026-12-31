"use client";

/**
 * The panel that opens above the composer while the prompt starts with `/`: Nexon's commands and
 * the person's own first, then the skills the agent knows, each group narrowed by what was typed.
 * Picking a command leaves `/name ` in the prompt for the service to expand; picking a skill
 * writes `$name `, the syntax the prompt uses for a skill.
 *
 * It says nothing itself: every word comes from `labels`. The page owns which row is active, so
 * the arrow keys and Enter keep working while focus stays in the prompt.
 */

import { useEffect, useRef } from "react";
import { Bot, Command, FilePlus2, GitBranch, Globe, Info, Monitor, Scissors, Sparkles, Target, UsersRound } from "lucide-react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { Button } from "@/components/motion/button";
import { cn } from "@/lib/utils";

export interface SlashPanelCommand {
  name: string;
  /** A localized display name for a command that has no catalog entry (for example a page action). */
  label?: string;
  description: string;
  /** The argument shape written after the name (`[team template] [task]`), from the catalog. */
  argumentHint?: string;
  /** Where the command comes from: Nexon itself, the person's folders, or this project. A file
   * of the same name in a project replaces one Nexon offers, so the source is what tells them apart. */
  source?: string;
}

export interface SlashPanelSkill {
  name: string;
  description: string;
  /** Where the skill came from: the person's own folders, or this project. */
  source?: string;
}

export interface SlashPanelSubagent {
  name: string;
  description: string;
  /** Where the sub-agent comes from: the person's custom list, a plugin, or built-in. */
  source?: string;
  plugin?: string;
}

export interface SlashPanelLabels {
  /** The group headings. */
  commands: string;
  skills: string;
  subagents: string;
  noMatches: string;
  /** The line at the bottom: that typing narrows all groups. */
  hint: string;
  /** How an item's source is named: built-in, the person's, a plugin, or this project's. */
  builtin: string;
  user: string;
  project: string;
  plugin: string;
}

export interface SlashPanelProps {
  /** What follows the slash. */
  query: string;
  commands: SlashPanelCommand[];
  skills: SlashPanelSkill[];
  subagents?: SlashPanelSubagent[];
  /** The row the arrow keys are on, counted across all groups. */
  active: number;
  labels: SlashPanelLabels;
  onPickCommand: (name: string) => void;
  onPickSkill: (name: string) => void;
  onPickSubagent?: (name: string) => void;
}

/** Whether a row's name or description carries the text that was typed. */
export function slashMatches(query: string, name: string, description: string, label?: string): boolean {
  const needle = query.trim().toLowerCase();
  return needle === ""
    || name.toLowerCase().includes(needle)
    || description.toLowerCase().includes(needle)
    || (label ?? "").toLowerCase().includes(needle);
}

const ROW = "h-auto w-full items-start justify-start gap-2 rounded-lg px-2 py-1.5 text-left font-normal";

/** The mark of one row: each built-in command keeps its own, everything else shares the rest. */
export function SlashKindIcon({
  name,
  skill = false,
  subagent = false,
  className,
}: {
  name: string;
  skill?: boolean;
  subagent?: boolean;
  className?: string;
}) {
  const cls = className ?? "size-3.5 shrink-0";
  if (subagent) return <Bot className={cls} aria-hidden="true" />;
  if (skill) return <Sparkles className={cls} aria-hidden="true" />;
  if (name === "goal") return <Target className={cls} aria-hidden="true" />;
  if (name === "team") return <UsersRound className={cls} aria-hidden="true" />;
  if (name === "worktree") return <GitBranch className={cls} aria-hidden="true" />;
  if (name === "browser") return <Globe className={cls} aria-hidden="true" />;
  if (name === "computer") return <Monitor className={cls} aria-hidden="true" />;
  if (name === "compact") return <Scissors className={cls} aria-hidden="true" />;
  if (name === "init") return <FilePlus2 className={cls} aria-hidden="true" />;
  return <Command className={cls} aria-hidden="true" />;
}

/** The word for where a command, skill, or sub-agent comes from. */
function sourceWord(source: string | undefined, labels: SlashPanelLabels, plugin?: string): string {
  if (source === "builtin") return labels.builtin;
  if (source === "plugin") return plugin ? `${labels.plugin} (${plugin})` : labels.plugin;
  return source === "project" ? labels.project : labels.user;
}

export function SlashPanel({
  query,
  commands,
  skills,
  subagents = [],
  active,
  labels,
  onPickCommand,
  onPickSkill,
  onPickSubagent,
}: SlashPanelProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const activeEl = rootRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [active, query, commands.length, skills.length, subagents.length]);

  return (
    <AgentDisclosure open bleed className="mb-2 rounded-2xl border border-border bg-card shadow-elevation-high">
      <div ref={rootRef} className="p-2" data-testid="slash-panel">
        {/* What was typed, as the panel's own first line: the prompt keeps the focus. It stays
            because the panel floats over the composer, so this is where the person sees the
            text being typed; the mark is the prompt's own slash, not a search control. */}
        <div className="flex items-center px-2 py-1 font-mono text-caption text-muted-foreground" data-testid="slash-query">
          <span className="min-w-0 truncate text-foreground">/{query}</span>
        </div>

        {commands.length === 0 && skills.length === 0 && subagents.length === 0 ? (
          <p className="px-2 py-3 text-caption text-tertiary">{labels.noMatches}</p>
        ) : (
          <div className="scrollbar-visible max-h-[min(24rem,50vh)] overflow-y-auto pr-0.5">
            {commands.length > 0 ? (
              <>
                <p className="px-2 pt-1 text-caption text-tertiary">{labels.commands}</p>
                <ul data-testid="slash-commands">
                  {commands.map((command, index) => (
                    <li key={command.name}>
                      <Button variant="ghost" data-testid={`slash-command-${command.name}`} data-active={index === active || undefined}
                        onClick={() => onPickCommand(command.name)}
                        className={cn(ROW, index === active && "bg-muted")}>
                        <span className="flex shrink-0 items-center gap-1.5 font-mono text-caption font-semibold text-foreground">
                          <SlashKindIcon name={command.name} className="size-icon-s shrink-0 text-muted-foreground" />
                          <span>/{command.name}</span>
                          {command.label ? (
                            <span className="font-sans font-normal text-muted-foreground" data-testid={`slash-command-label-${command.name}`}>
                              {command.label}
                            </span>
                          ) : null}
                          {command.argumentHint ? (
                            <span className="font-normal text-tertiary" data-testid={`slash-command-hint-${command.name}`}>
                              {command.argumentHint}
                            </span>
                          ) : null}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-caption text-tertiary">
                          {sourceWord(command.source, labels)} · {command.description}
                        </span>
                      </Button>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}

            {skills.length > 0 ? (
              <>
                <p className="px-2 pt-2 text-caption text-tertiary">{labels.skills} · {skills.length}</p>
                <ul data-testid="slash-skills">
                  {skills.map((skill, index) => {
                    const at = commands.length + index;
                    return (
                      <li key={`${skill.source ?? ""}:${skill.name}`}>
                        <Button variant="ghost" data-testid={`slash-skill-${skill.name}`} data-active={at === active || undefined}
                          onClick={() => onPickSkill(skill.name)}
                          className={cn(ROW, at === active && "bg-muted")}>
                          <span className="flex shrink-0 items-center gap-1.5 font-mono text-caption font-semibold text-foreground">
                            <SlashKindIcon name={skill.name} skill className="size-icon-s shrink-0 text-muted-foreground" />
                            ${skill.name}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-caption text-tertiary">
                            {sourceWord(skill.source, labels)} · {skill.description}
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
                <ul data-testid="slash-subagents">
                  {subagents.map((agent, index) => {
                    const at = commands.length + skills.length + index;
                    return (
                      <li key={`${agent.source ?? ""}:${agent.plugin ?? ""}:${agent.name}`}>
                        <Button variant="ghost" data-testid={`slash-subagent-${agent.name}`} data-active={at === active || undefined}
                          onClick={() => onPickSubagent?.(agent.name)}
                          className={cn(ROW, at === active && "bg-muted")}>
                          <span className="flex shrink-0 items-center gap-1.5 font-mono text-caption font-semibold text-foreground">
                            <SlashKindIcon name={agent.name} subagent className="size-icon-s shrink-0 text-muted-foreground" />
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

        <footer className="flex items-center gap-1.5 px-2 pt-2 text-caption text-tertiary">
          <Info className="size-icon-xs shrink-0" aria-hidden="true" />
          <span>{labels.hint}</span>
        </footer>
      </div>
    </AgentDisclosure>
  );
}
