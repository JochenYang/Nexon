"use client";

/**
 * The panel the composer's plus opens, above the input: what can be added to the prompt — a file
 * from this machine, or a skill the agent already knows — with a search box that narrows both.
 *
 * It says nothing itself: every word comes from `labels`, so the panel follows the app's language
 * without a dictionary of its own. `AgentDisclosure` does the opening and closing, so the panel
 * never animates a height and stays inert while it is closed.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Paperclip, Search, Sparkles } from "lucide-react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { cn } from "@/lib/utils";

export interface AddContextSkill {
  name: string;
  description: string;
  /** Where the skill came from, shown when two of them share a name. */
  source?: string;
}

export interface AddContextPanelLabels {
  /** The panel's heading. */
  title: string;
  /** Placeholder and accessible name of the search box. */
  search: string;
  /** The row that opens the file picker. */
  attachments: string;
  /** Heading of the skills list. */
  skills: string;
  /** Shown instead of the list when no skill is installed. */
  noSkills: string;
  /** Shown instead of the list when the search matches nothing. */
  noMatches: string;
  /** Footer hints: what Enter does here, and what `/` does in the prompt. */
  pick: string;
  slash: string;
}

export interface AddContextSourceLabels {
  builtin?: string;
  user?: string;
  project?: string;
  plugin?: string;
}

export interface AddContextPanelProps {
  open: boolean;
  skills: AddContextSkill[];
  labels: AddContextPanelLabels;
  sourceLabels?: AddContextSourceLabels;
  /** Closes the panel without picking (e.g. Escape). */
  onClose?: () => void;
  /** Opens the file picker; the panel closes itself. */
  onAttach: () => void;
  /** Writes the skill into the prompt; the panel closes itself. */
  onPickSkill: (name: string) => void;
}

function skillSourceLabel(source: string | undefined, labels?: AddContextSourceLabels): string | null {
  if (!source || !labels) return null;
  if (source === "builtin") return labels.builtin ?? null;
  if (source === "project") return labels.project ?? null;
  if (source === "plugin") return labels.plugin ?? null;
  if (source === "nexon" || source === "agents") return labels.user ?? null;
  return null;
}

export function AddContextPanel({ open, skills, labels, sourceLabels, onClose, onAttach, onPickSkill }: AddContextPanelProps) {
  const [needle, setNeedle] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const rows = useMemo(() => {
    const query = needle.trim().toLowerCase();
    if (!query) return skills;
    return skills.filter((skill) =>
      skill.name.toLowerCase().includes(query) || skill.description.toLowerCase().includes(query));
  }, [skills, needle]);

  // Clear stale filter on close and focus search when opened.
  useEffect(() => {
    if (open) {
      searchRef.current?.focus();
    } else {
      setNeedle("");
    }
  }, [open]);

  return (
    <AgentDisclosure
      open={open}
      bleed
      className={cn("rounded-2xl border border-border bg-card shadow-elevation-high", open && "mb-2")}
    >
      <div className="p-3" data-testid="add-context-panel">
        <p className="px-1 text-caption text-tertiary">{labels.title}</p>
        <Input
          ref={searchRef}
          value={needle}
          onChange={setNeedle}
          placeholder={labels.search}
          aria-label={labels.search}
          leftIcon={<Search className="size-icon-xs" />}
          classNames={{ field: "h-7", input: "text-caption" }}
          className="mt-1"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onClose?.();
              return;
            }
            if (event.key !== "Enter" || rows.length === 0) return;
            event.preventDefault();
            onPickSkill(rows[0].name);
          }}
        />
        <Button
          variant="ghost"
          data-testid="add-context-attach"
          onClick={onAttach}
          className="mt-2 h-auto w-full justify-start gap-2 rounded-lg px-2 py-2 text-left text-body font-normal text-foreground"
        >
          <Paperclip className="size-icon-s text-muted-foreground" aria-hidden="true" />
          {labels.attachments}
        </Button>

        <p className="mt-2 px-1 text-caption text-tertiary">{labels.skills}</p>
        {skills.length === 0 ? (
          <p className="px-2 py-2 text-caption text-tertiary">{labels.noSkills}</p>
        ) : rows.length === 0 ? (
          <p className="px-2 py-2 text-caption text-tertiary">{labels.noMatches}</p>
        ) : (
          <ul className="max-h-64 overflow-y-auto">
            {rows.map((skill) => {
              const badge = skillSourceLabel(skill.source, sourceLabels);
              return (
                <li key={`${skill.source ?? ""}:${skill.name}`}>
                  <Button
                    variant="ghost"
                    data-testid={`add-context-skill-${skill.name}`}
                    onClick={() => onPickSkill(skill.name)}
                    className="h-auto w-full items-start justify-start gap-2 rounded-lg px-2 py-2 text-left font-normal text-foreground"
                  >
                    <span
                      aria-hidden="true"
                      className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground"
                    >
                      <Sparkles className="size-icon-xs" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-body text-foreground">{skill.name}</span>
                        {badge ? (
                          <span className="shrink-0 rounded px-1 py-0.5 text-[10px] leading-none text-tertiary bg-muted/70">
                            {badge}
                          </span>
                        ) : null}
                      </span>
                      {skill.description ? (
                        <span className="block truncate text-caption text-tertiary">{skill.description}</span>
                      ) : null}
                    </span>
                  </Button>
                </li>
              );
            })}
          </ul>
        )}

        <footer className="mt-2 flex flex-wrap items-center gap-3 px-1 text-caption text-tertiary">
          <span>↵ {labels.pick}</span>
          <span>/ {labels.slash}</span>
        </footer>
      </div>
    </AgentDisclosure>
  );
}
