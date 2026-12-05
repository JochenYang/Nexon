"use client";

/**
 * The composer's model menu: a panel above the input that shows the providers the person has set
 * up, the models of one of them, and the reasoning effort as a track. A search box narrows the
 * models, so a provider with a dozen of them is still one glance.
 *
 * The panel decides nothing about what a choice means. It says which provider and model were
 * picked, and the page applies that: the model becomes what new conversations start with, and the
 * open conversation follows when the model belongs to its own provider. Every word comes from
 * `labels`, so the panel follows the app's language.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Cpu, Search } from "lucide-react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { cn } from "@/lib/utils";
import type { ProviderRow } from "../api";
import { EffortSlider, EFFORT_LEVELS, type EffortLevel } from "./effort-slider";

export interface ModelPickerLabels {
  /** The menu's name, and the row that says which provider is shown. */
  menu: string;
  provider: string;
  search: string;
  /** Shown when the search leaves no model, and when the provider lists none. */
  noMatches: string;
  noModels: string;
  /** Shown in place of the list before any provider is set up. */
  noProviders: string;
  effort: string;
  effortDefault: string;
  /** Said while no level is chosen, so the dimmed track is understood. */
  effortDefaultHint: string;
  effortUnsupported: string;
  /** The tag on the model the open conversation is using. */
  current: string;
  levels: Record<EffortLevel, string>;
}

export interface ModelPickerProps {
  open: boolean;
  providers: ProviderRow[];
  /** The profile new conversations start with when none is chosen. */
  defaultProviderId: string;
  /** The profile and model saved for new conversations; either may be unset. */
  saved: { providerId: string; model: string };
  /**
   * The open conversation's provider and model. It keeps its own provider, whatever is chosen
   * here, and only its own row is marked as the one in use: the same model id on another profile
   * is a different model.
   */
  session: { providerId: string; model: string } | null;
  /** The effort for new conversations and the open one; "" follows the model's own default. */
  effort: string;
  onPick: (providerId: string, model: string) => void;
  onEffort: (level: string) => void;
  labels: ModelPickerLabels;
}

/** The composer's button for the menu: the model in use, and the arrow that says it opens upward. */
export function ModelPickerButton({ model, open, label, onClick }: {
  model: string;
  open: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <Button variant="ghost" size="sm" data-testid="model-picker" aria-label={`${label}: ${model}`} aria-expanded={open}
      onClick={onClick}
      className="h-8 min-w-0 max-w-[14rem] gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground">
      <Cpu className="size-icon-s shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate font-mono">{model}</span>
      <ChevronDown className={cn("size-icon-s shrink-0 text-tertiary transition-transform duration-200", open && "rotate-180")} aria-hidden="true" />
    </Button>
  );
}

export function ModelPicker({ open, providers, defaultProviderId, saved, session, effort, onPick, onEffort, labels }: ModelPickerProps) {
  /** The profile whose models are listed; the saved one, else the default, until another is chosen. */
  const [viewing, setViewing] = useState<string | null>(null);
  const [needle, setNeedle] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const shownId = viewing ?? (providers.some((row) => row.id === saved.providerId) ? saved.providerId : defaultProviderId);
  const shown = providers.find((row) => row.id === shownId) ?? providers[0] ?? null;

  // Each opening starts from the whole list, with the search box ready.
  useEffect(() => {
    if (!open) return;
    setNeedle("");
    setViewing(null);
    searchRef.current?.focus();
  }, [open]);

  const models = useMemo(() => {
    const query = needle.trim().toLowerCase();
    const listed = (shown?.models ?? []).filter((model) => model.enabled !== false);
    return query ? listed.filter((model) => model.id.toLowerCase().includes(query)) : listed;
  }, [shown, needle]);

  const level = (EFFORT_LEVELS as readonly string[]).includes(effort) ? (effort as EffortLevel) : null;
  const levels = labels.levels;

  return (
    <AgentDisclosure open={open} className={cn("rounded-2xl border border-border bg-card shadow-elevation-high", open && "mb-2")}>
      <div className="p-3" data-testid="model-picker-panel">
        {providers.length === 0 ? (
          <p className="px-1 py-2 text-body text-muted-foreground">{labels.noProviders}</p>
        ) : (
          <>
            <div className="flex items-center gap-2 px-1">
              <span className="shrink-0 text-caption text-tertiary">{labels.provider}</span>
              {providers.length > 1 && shown ? (
                <Select value={shown.id} onValueChange={setViewing}>
                  <SelectTrigger className="h-7 min-w-0 flex-1 border-0 bg-transparent px-1 text-caption" aria-label={labels.provider}
                    data-testid="model-picker-provider">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {providers.map((row) => (
                      <SelectItem key={row.id} value={row.id}>{row.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <span className="min-w-0 flex-1 truncate text-caption text-foreground">{shown?.name ?? ""}</span>
              )}
            </div>

            <Input
              ref={searchRef}
              value={needle}
              onChange={setNeedle}
              placeholder={labels.search}
              aria-label={labels.search}
              leftIcon={<Search className="size-icon-s" />}
              classNames={{ field: "h-8" }}
              className="mt-1"
              data-testid="model-picker-search"
            />
            {models.length === 0 ? (
              <p className="px-2 py-3 text-caption text-tertiary">{(shown?.models ?? []).length === 0 ? labels.noModels : labels.noMatches}</p>
            ) : (
              <ul className="max-h-52 overflow-y-auto py-1" data-testid="model-picker-list">
                {models.map((model) => {
                  const current = session !== null && session.providerId === shown?.id && model.id === session.model;
                  const chosen = model.id === saved.model && shown?.id === saved.providerId;
                  return (
                    <li key={model.id}>
                      <Button
                        variant="ghost"
                        data-testid={`model-picker-model-${model.id}`}
                        aria-current={current ? "true" : undefined}
                        onClick={() => shown && onPick(shown.id, model.id)}
                        className="h-8 w-full justify-start gap-2 rounded-lg px-2 text-left font-normal text-foreground"
                      >
                        <span aria-hidden="true" className="grid w-4 shrink-0 place-items-center">
                          {current ? <Check className="size-icon-xs" /> : chosen ? <span className="size-1.5 rounded-full bg-pen-blue" /> : null}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono text-caption">{model.id}</span>
                        {current ? (
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-caption text-tertiary">{labels.current}</span>
                        ) : null}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="mt-2 border-t border-border px-1 pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-caption text-tertiary">{labels.effort}</span>
                <span data-testid="effort-value" className="text-caption text-foreground">
                  {level ? levels[level] : labels.effortDefault}
                </span>
              </div>
              <div className="mt-1.5">
                <EffortSlider
                  value={level ?? "medium"}
                  dimmed={level === null}
                  active={open}
                  label={labels.effort}
                  onChange={(next) => onEffort(next)}
                />
              </div>
              {(level === null || level === "xhigh" || level === "max") ? (
                <p data-testid="effort-hint" className="mt-1.5 text-caption text-tertiary">
                  {level === null ? labels.effortDefaultHint : labels.effortUnsupported}
                </p>
              ) : null}
              {level !== null ? (
                <Button variant="ghost" size="sm" data-testid="effort-default" onClick={() => onEffort("")}
                  className="mt-1 h-7 px-2 text-caption text-muted-foreground">
                  {labels.effortDefault}
                </Button>
              ) : null}
            </div>
          </>
        )}
      </div>
    </AgentDisclosure>
  );
}
