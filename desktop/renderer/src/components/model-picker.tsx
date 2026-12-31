"use client";

/**
 * The composer's model menu: a panel that opens from the model button and shows the providers the
 * person has set up, the models of one of them, and the reasoning effort as a track. A search box
 * narrows the models, so a provider with a dozen of them is still one glance.
 *
 * The panel decides nothing about what a choice means. It says which provider and model were
 * picked, and the page applies that: the model becomes what new conversations start with, and the
 * open conversation follows when the model belongs to its own provider. Every word comes from
 * `labels`, so the panel follows the app's language.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useReducedMotion } from "motion/react";
import { Check, ChevronDown, ChevronsUpDown, Search } from "lucide-react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { MenuItemHighlight } from "@/components/motion/menu/menu-item-highlight";
import { cn } from "@/lib/utils";
import type { ProviderProtocol, ProviderRow } from "../api";
import { ProviderLogo } from "../settings/provider-logo";
import { initialPickerProviderId } from "@/lib/model-picker-choice";
import { EffortSlider, EFFORT_LEVELS, type EffortLevel } from "./effort-slider";

/** The short name of each API format, as the provider's header shows it. */
const FORMAT: Record<ProviderProtocol, string> = {
  anthropic: "Messages",
  "openai-chat": "Chat",
  "openai-responses": "Responses",
  "google-generative-ai": "Gemini",
  "google-interactions": "Gemini",
};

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
  /** The action that opens the provider settings from the empty menu. */
  configureProvider: string;
  effort: string;
  effortDefault: string;
  /** Said while no level is chosen, so the dimmed track is understood. */
  effortDefaultHint: string;
  /** Said when the level saved is one the model was said not to have. */
  effortOutside: string;
  /** The name of the model the open conversation is using, for a reader that cannot see the check. */
  current: string;
  /** The tag on a model that takes images. */
  vision: string;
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
  /**
   * The reasoning levels the model in use was said to have; all levels when it was not said to
   * lack any, or when nothing is said about it.
   */
  efforts?: string[];
  /** Said the model refuses being told not to reason; only an explicit false hides the off stop. */
  reasoningOff?: boolean;
  onPick: (providerId: string, model: string) => void;
  onEffort: (level: string) => void;
  /** The menu closed without a choice: a press somewhere else on the page. */
  onClose: () => void;
  /** Opens the provider settings when no provider is configured yet. */
  onConfigure?: () => void;
  labels: ModelPickerLabels;
  /**
   * Which edge of the button the panel aligns to. `end` (default) opens towards the left, for a
   * button at the right end of the composer; `start` opens towards the right, for a button near
   * the left edge of a pane whose overflow would otherwise clip the panel.
   */
  align?: "start" | "end";
}

/** The composer's button for the menu: the model in use, and the arrow that says it opens upward. */
export function ModelPickerButton({ model, placeholder, open, label, effort, onClick, children }: {
  model: string;
  /** Shown when no model is configured yet, before a provider is set up. */
  placeholder?: string;
  open: boolean;
  label: string;
  /** The reasoning level the request carries, shown after the model's name; none when it carries none. */
  effort?: string;
  onClick: () => void;
  /** The panel that opens from the button; it places itself against this row. */
  children?: ReactNode;
}) {
  const shown = model || placeholder || "";
  return (
    <div className="relative">
      <Button variant="ghost" size="sm" data-testid="model-picker" aria-label={`${label}: ${shown}${effort ? ` · ${effort}` : ""}`} aria-expanded={open}
        onClick={onClick}
        className="h-8 min-w-0 max-w-[18rem] gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground">
        <span className={cn("min-w-0 truncate", model && "font-mono")}>{shown}</span>
        {effort ? <span data-testid="model-picker-effort" className="shrink-0 text-tertiary">{effort}</span> : null}
        <ChevronDown className={cn("size-icon-s shrink-0 text-tertiary transition-transform duration-200", open && "rotate-180")} aria-hidden="true" />
      </Button>
      {children}
    </div>
  );
}

/** The provider the menu is showing: its mark, its name, the format it speaks, and the arrow that switches. */
function ProviderHead({ row, switchable, open, label, onToggle }: {
  row: ProviderRow;
  switchable: boolean;
  open: boolean;
  label: string;
  onToggle: () => void;
}) {
  const body = (
    <>
      <span className="min-w-0 truncate">{row.name}</span>
      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-caption text-tertiary">{FORMAT[row.protocol]}</span>
      {switchable ? <ChevronsUpDown className="ml-auto size-icon-xs shrink-0 text-tertiary" aria-hidden="true" /> : null}
    </>
  );
  // With one provider there is nothing to switch to, so the header is a line and not a control.
  return switchable ? (
    <Button variant="ghost" size="sm" data-testid="model-picker-provider" aria-expanded={open} aria-label={label} onClick={onToggle}
      className="h-7 min-w-0 flex-1 justify-start gap-1.5 rounded-lg px-1.5 text-caption font-normal text-foreground">
      {body}
    </Button>
  ) : (
    <div data-testid="model-picker-provider" className="flex h-7 min-w-0 flex-1 items-center gap-1.5 px-1.5 text-caption text-foreground">
      {body}
    </div>
  );
}

export function ModelPicker({ open, providers, defaultProviderId, saved, session, effort, efforts, reasoningOff, onPick, onEffort, onClose, onConfigure, labels, align = "end" }: ModelPickerProps) {
  /** The profile whose models are listed; the saved one, else the default, until another is chosen. */
  const [viewing, setViewing] = useState<string | null>(null);
  const reduce = useReducedMotion() === true;
  /** Which row the pointer rests on: one shared highlight glides between rows like beUI menus. */
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  /** Whether the list of providers is unfolded under the header. */
  const [switching, setSwitching] = useState(false);
  const [needle, setNeedle] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // An open conversation shows its own provider first; a new conversation follows the saved pick.
  const shownId = viewing ?? initialPickerProviderId({
    sessionProviderId: session?.providerId,
    savedProviderId: saved.providerId,
    providerIds: providers.map((row) => row.id),
    defaultProviderId,
  });
  const shown = providers.find((row) => row.id === shownId) ?? providers[0] ?? null;

  // Each opening starts from the whole list, with the search box ready.
  useEffect(() => {
    if (!open) return;
    setNeedle("");
    setViewing(null);
    setSwitching(false);
    searchRef.current?.focus();
  }, [open]);

  // A press anywhere else closes the menu, as it closes any menu that lost the pointer.
  useEffect(() => {
    if (!open) return;
    const onPress = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (rootRef.current?.contains(target)) return;
      // The model button folds the menu itself: closing here and opening on its click would
      // leave it open.
      if (target?.closest?.("[data-testid=model-picker]")) return;
      onClose();
    };
    document.addEventListener("pointerdown", onPress);
    return () => document.removeEventListener("pointerdown", onPress);
  }, [open, onClose]);

  const models = useMemo(() => {
    const query = needle.trim().toLowerCase();
    const listed = (shown?.models ?? []).filter((model) => model.enabled !== false);
    return query ? listed.filter((model) => model.id.toLowerCase().includes(query)) : listed;
  }, [shown, needle]);

  const level = (EFFORT_LEVELS as readonly string[]).includes(effort) ? (effort as EffortLevel) : null;
  const levels = labels.levels;
  // The stops are exactly what the model's profile entry says it has: the levels chosen there,
  // with "off" first unless the model was said to refuse it. Nothing said offers every
  // level and off. A saved choice the model does not offer is kept as saved — the service leaves
  // it out of the request — and the track rests instead of lying about it.
  const declared = efforts !== undefined;
  const canOff = reasoningOff !== false;
  const offered: readonly EffortLevel[] = useMemo(() => [
    ...(canOff ? (["off"] as const) : []),
    ...(declared ? EFFORT_LEVELS.filter((name) => name !== "off" && efforts.includes(name)) : EFFORT_LEVELS.filter((name) => name !== "off")),
  ], [canOff, declared, efforts]);
  const showEffort = offered.length > 0;
  const outside = level !== null && !offered.includes(level);
  const shownLevel: EffortLevel | null = level !== null && !outside ? level : null;

  return (
    <AgentDisclosure
      open={open}
      bleed
      // In the main composer the button sits at the right end of the row, so the panel opens
      // towards the left of it; anchored to its left edge it would run past the window. A
      // composer at the left edge of its pane passes `align="start"` so the panel stays inside.
      className={cn(
        "absolute bottom-full z-30 mb-2 w-80 max-w-[calc(100vw-3rem)] rounded-2xl border border-border bg-card shadow-elevation-high",
        align === "start" ? "left-0" : "right-0",
      )}
    >
      <div
        ref={rootRef}
        // Vertically the menu scrolls; sideways it never does. The reasoning track's knob passes the
        // end of its track for a moment when a level is chosen, and a scrollbar that appears and
        // vanishes with it reads as a glitch.
        className="max-h-[min(26rem,calc(100dvh-14rem))] overflow-x-hidden overflow-y-auto p-3"
        data-testid="model-picker-panel"
      >
        {providers.length === 0 || !shown ? (
          <div className="flex flex-col gap-2 px-1 py-2">
            <p className="text-body text-muted-foreground">{labels.noProviders}</p>
            {onConfigure ? (
              <Button
                variant="outline"
                size="sm"
                data-testid="model-picker-configure"
                onClick={onConfigure}
                className="self-start"
              >
                {labels.configureProvider}
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2">
              <ProviderLogo logoKey={shown.logoKey} name={shown.name} providerId={shown.id} />
              <ProviderHead
                row={shown}
                switchable={providers.length > 1}
                open={switching}
                label={labels.provider}
                onToggle={() => setSwitching((on) => !on)}
              />
            </div>
            {switching ? (
              <ul className="mt-1 max-h-40 overflow-y-auto rounded-lg border border-border p-1" data-testid="model-picker-providers" onMouseLeave={() => setHoverKey(null)}>
                {providers.map((row) => (
                  <li key={row.id}>
                    <Button
                      variant="ghost"
                      data-testid={`model-picker-provider-${row.id}`}
                      aria-current={row.id === shown.id ? "true" : undefined}
                      onMouseEnter={() => setHoverKey(`provider:${row.id}`)}
                      onClick={() => { setViewing(row.id); setSwitching(false); }}
                      className="relative isolate h-8 w-full justify-start gap-2 rounded-lg px-2 text-left font-normal text-foreground hover:bg-transparent"
                    >
                      {hoverKey === `provider:${row.id}` ? (
                        <MenuItemHighlight layoutId="model-picker-providers" reduce={reduce} />
                      ) : null}
                      <ProviderLogo logoKey={row.logoKey} name={row.name} providerId={row.id} />
                      <span className="min-w-0 flex-1 truncate text-caption">{row.name}</span>
                      {row.id === shown.id ? <Check className="size-icon-xs shrink-0" aria-hidden="true" /> : null}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}

            <Input
              ref={searchRef}
              value={needle}
              onChange={setNeedle}
              placeholder={labels.search}
              aria-label={labels.search}
              leftIcon={<Search className="size-icon-s" />}
              classNames={{ field: "h-7 ring-0", input: "text-caption" }}
              className="mt-1.5"
              data-testid="model-picker-search"
            />
            {models.length === 0 ? (
              <p className="px-2 py-3 text-caption text-tertiary">{(shown.models ?? []).length === 0 ? labels.noModels : labels.noMatches}</p>
            ) : (
              <ul className="max-h-52 overflow-y-auto py-1" data-testid="model-picker-list" onMouseLeave={() => setHoverKey(null)}>
                {models.map((model) => {
                  const current = session !== null && session.providerId === shown.id && model.id === session.model;
                  const chosen = model.id === saved.model && shown.id === saved.providerId;
                  // What was said about the inputs wins; the old single mark stands in when nothing was.
                  const sees = model.inputs?.includes("image") ?? model.vision === true;
                  return (
                    <li key={model.id}>
                      <Button
                        variant="ghost"
                        data-testid={`model-picker-model-${model.id}`}
                        aria-current={current ? "true" : undefined}
                        onMouseEnter={() => setHoverKey(`model:${model.id}`)}
                        onClick={() => onPick(shown.id, model.id)}
                        className="relative isolate h-8 w-full justify-start gap-2 rounded-lg px-2 text-left font-normal text-foreground hover:bg-transparent"
                      >
                        {hoverKey === `model:${model.id}` ? (
                          <MenuItemHighlight layoutId="model-picker-models" reduce={reduce} />
                        ) : null}
                        <span aria-hidden="true" className="grid w-4 shrink-0 place-items-center">
                          {current ? <Check className="size-icon-xs" /> : chosen ? <span className="size-1.5 rounded-full bg-pen-blue" /> : null}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono text-caption">{model.id}</span>
                        {sees ? (
                          <span data-testid="model-picker-vision" className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-caption text-tertiary">
                            {labels.vision}
                          </span>
                        ) : null}
                        {current ? <span className="sr-only">{labels.current}</span> : null}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}

            {showEffort ? (
            <div className="mt-2 border-t border-border px-1 pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-caption text-tertiary">{labels.effort}</span>
                <span data-testid="effort-value" className="text-caption text-foreground">
                  {shownLevel ? levels[shownLevel] : labels.effortDefault}
                </span>
              </div>
              <div className="mt-1.5">
                <EffortSlider
                  value={shownLevel}
                  levels={offered}
                  dimmed={shownLevel === null || outside}
                  active={open}
                  label={labels.effort}
                  valueLabel={shownLevel ? levels[shownLevel] : labels.effortDefault}
                  onChange={(next) => onEffort(next)}
                />
              </div>
              {level === null || outside ? (
                <p data-testid="effort-hint" className="mt-1.5 text-caption text-tertiary">
                  {outside ? labels.effortOutside : labels.effortDefaultHint}
                </p>
              ) : null}
              {level !== null ? (
                <Button variant="ghost" size="sm" data-testid="effort-default" onClick={() => onEffort("")}
                  className="mt-1 h-7 px-2 text-caption text-muted-foreground">
                  {labels.effortDefault}
                </Button>
              ) : null}
            </div>
            ) : null}
          </>
        )}
      </div>
    </AgentDisclosure>
  );
}
