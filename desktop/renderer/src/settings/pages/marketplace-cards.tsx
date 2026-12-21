"use client";

/**
 * The marketplace as it is drawn: a section for each group of plugins, and inside it a grid of
 * cards, two across where there is room. A card holds an icon, the name, two lines of what the
 * plugin is, where it comes from and the one action that applies — installing, updating or
 * switching it on. Opening a card shows what it would bring before anything is written.
 */

import { useEffect, useState, type ReactNode } from "react";
import { Loader } from "@/components/motion/loader";
import { Button } from "@/components/motion/button";
import { Switch } from "@/components/motion/switch";
import { withoutAddressSecrets, type MarketplaceEntry, type PluginPreview } from "../../api";
import { cn } from "@/lib/utils";
import type { SettingsTranslate } from "../use-settings-strings";

/** Backgrounds of the letter tile, for a plugin whose icon the catalogue does not carry. */
const TILE_COLOURS = [
  "bg-pen-blue/10 text-pen-blue",
  "bg-pen-purple/10 text-pen-purple",
  "bg-pen-orange/10 text-pen-orange",
  "bg-pen-green/10 text-pen-green",
];

/** One colour per name, so a plugin keeps its tile wherever it is drawn. */
function tileColour(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return TILE_COLOURS[hash % TILE_COLOURS.length];
}

/**
 * A plugin's icon: the picture the catalogue names, or the first letter of its name. A picture
 * that does not load falls back to the letter, so a line never shows a broken image.
 */
export function PluginIcon({ name, icon, size = "list" }: { name: string; icon?: string; size?: "list" | "row" }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [icon]);
  // Only a picture the catalogue gives by address is fetched, and only over https.
  const source = icon !== undefined && /^https:\/\//i.test(icon) ? icon : null;
  const box = size === "list" ? "h-10 w-10 rounded-[0.7rem] text-subtitle" : "h-6 w-6 rounded-md text-caption";
  if (source !== null && !failed) {
    return (
      <img
        src={source}
        alt=""
        width={size === "list" ? 40 : 24}
        height={size === "list" ? 40 : 24}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={cn(box, "shrink-0 border border-border object-cover")}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      data-testid={`plugin-icon-${name}`}
      className={cn(
        box,
        "flex shrink-0 items-center justify-center border border-border font-semibold uppercase",
        tileColour(name),
      )}
    >
      {Array.from(name.trim())[0] ?? "?"}
    </span>
  );
}

/** What a card says about a plugin: one listed in the marketplace. */
export interface CardEntry {
  id: string;
  name: string;
  description: string;
  icon?: string;
}

/** What every card shows, in the page's words. */
export interface ItemLabels {
  install: string;
  update: string;
  updateAvailable: string;
  installed: string;
  /** Where an entry of the public catalogue comes from. */
  source: string;
  /** Where an entry this app picked from a public repository comes from. */
  pick: string;
}

export interface ItemActions {
  onOpen: (entry: MarketplaceEntry) => void;
  onInstall: (entry: MarketplaceEntry) => void;
  onUpdate: (entry: MarketplaceEntry) => void;
  onToggle: (entry: MarketplaceEntry, on: boolean) => void;
}

/**
 * One plugin as a card. With `onOpen` the whole card opens the details and the action keeps its
 * own press; without it the card is a display, and only the action answers.
 */
export function MarketCard({ entry, source, badges, testId, onOpen, children }: {
  entry: CardEntry;
  /** Where the plugin comes from, in the page's words. */
  source: string;
  /** What follows the name: a state of a catalogue entry, or a version. */
  badges?: ReactNode;
  testId?: string;
  onOpen?: () => void;
  children: ReactNode;
}) {
  return (
    <article
      data-testid={testId ?? `marketplace-card-${entry.id}`}
      className={cn(
        "relative flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-3.5 transition-colors",
        onOpen !== undefined && "cursor-pointer hover:border-muted-foreground/25 hover:bg-muted/20",
      )}
    >
      {onOpen !== undefined ? (
        <Button
          type="button"
          variant="ghost"
          aria-label={entry.name}
          onClick={onOpen}
          className="absolute inset-0 h-auto w-auto rounded-xl border-0 p-0 opacity-0"
        />
      ) : null}
      <div className="pointer-events-none flex min-w-0 items-start gap-3">
        <PluginIcon name={entry.id} icon={entry.icon} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-body font-semibold text-foreground">{entry.name}</span>
            {badges}
          </div>
          <p className="mt-1 line-clamp-2 min-h-10 text-caption leading-relaxed text-tertiary">{entry.description}</p>
        </div>
      </div>
      <div className="mt-auto flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 truncate rounded-full border border-border bg-muted/40 px-2 py-0.5 text-caption text-tertiary">
          {source}
        </span>
        {/* Above the cover. The card's own button is positioned, so it takes every press and every
            hover meant for what comes after it in the order unless that is positioned too; a real
            pointer never reached the install button or the switch here (2026-12-12), while a
            scripted press did, which is why a walkthrough that clicks by script saw nothing. */}
        <div className="pointer-events-auto relative flex shrink-0 items-center gap-1.5">{children}</div>
      </div>
    </article>
  );
}

/** One catalogue entry as a card, with the one action its state allows. */
export function MarketItem({ entry, busy, labels, useName, actions }: {
  entry: MarketplaceEntry;
  busy: boolean;
  labels: ItemLabels;
  /** The switch's accessible name, which names this plugin. */
  useName: string;
  actions: ItemActions;
}) {
  const installed = entry.installed;
  const update = entry.update?.state === "available";
  return (
    <MarketCard
      entry={entry}
      source={entry.origin === "pick" ? labels.pick : labels.source}
      badges={update ? (
        <span
          data-testid={`marketplace-update-state-${entry.id}`}
          className="shrink-0 rounded-full bg-pen-green/10 px-1.5 text-caption text-pen-green"
        >
          {labels.updateAvailable}
        </span>
      ) : installed ? (
        <span className="shrink-0 rounded-full bg-muted px-1.5 text-caption text-tertiary">{labels.installed}</span>
      ) : null}
      onOpen={() => actions.onOpen(entry)}
    >
      {installed ? (
        <>
          {update ? (
            <Button
              size="sm"
              variant="outline"
              data-testid={`marketplace-update-${entry.id}`}
              disabled={busy}
              onClick={() => actions.onUpdate(entry)}
            >
              {labels.update}
            </Button>
          ) : null}
          <span data-testid={`marketplace-state-${entry.id}`} className="inline-flex">
            <Switch
              checked={installed.enabled}
              disabled={busy}
              ariaLabel={useName}
              onCheckedChange={(on) => actions.onToggle(entry, on)}
            />
          </span>
        </>
      ) : (
        <Button
          size="sm"
          variant="outline"
          data-testid={`marketplace-install-${entry.id}`}
          disabled={busy}
          onClick={() => actions.onInstall(entry)}
        >
          {labels.install}
        </Button>
      )}
    </MarketCard>
  );
}

/** A line of a list inside the details: a small heading and what belongs under it. */
function DetailList({ title, testId, children }: { title: string; testId: string; children: ReactNode }) {
  return (
    <div className="space-y-1" data-testid={testId}>
      <p className="text-caption text-muted-foreground">{title}</p>
      {children}
    </div>
  );
}

const MONO_LINE = "break-all font-mono text-caption text-tertiary";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What each MCP server in a manifest would start, one line per server: the program and its
 * arguments, or the address it answers on. A credential in an address is left out; nothing else
 * of the entry is shown, so a key in `env` or `headers` never reaches the page.
 */
export function serverLines(manifest: PluginPreview["manifest"]): string[] {
  return Object.entries(manifest.mcpServers ?? {}).map(([name, config]) => {
    if (!isRecord(config)) return name;
    if (typeof config.command === "string") {
      const args = Array.isArray(config.args) ? config.args.filter((arg): arg is string => typeof arg === "string") : [];
      return `${name}: ${[config.command, ...args].join(" ")}`;
    }
    if (typeof config.url === "string") {
      const shown = withoutAddressSecrets(config.url);
      return shown === null ? name : `${name}: ${shown}`;
    }
    return name;
  });
}

/** One detail panel: what was read from upstream, why it could not be, or that it is being read. */
export function DetailBody({ preview, failure, labels, t }: {
  preview: PluginPreview | null;
  failure: string | null;
  labels: {
    loading: string;
    servers: string;
    hooks: string;
    agentProblems: string;
    files: (count: number) => string;
  };
  t: SettingsTranslate;
}) {
  if (failure !== null) {
    return <p data-testid="plugin-preview-failure" className="text-caption text-pen-pink">{failure}</p>;
  }
  if (preview === null) {
    return (
      <p data-testid="plugin-preview-loading" className="flex items-center gap-2 text-caption text-tertiary">
        <Loader variant="spinner" size={16} label={labels.loading} />
        {labels.loading}
      </p>
    );
  }
  const servers = serverLines(preview.manifest);
  return (
    <div className="space-y-3" data-testid="plugin-preview">
      <p className="text-caption text-muted-foreground">
        {t("pluginsContributes", {
          servers: servers.length,
          skills: preview.contributes.skills.length,
          commands: preview.contributes.commands.length,
          hooks: preview.contributes.hooks.length,
          agents: preview.contributes.agents.length,
        })}
      </p>
      {preview.contributes.agents.length > 0 ? (
        <DetailList title={t("marketplaceSurfaceAgents")} testId="plugin-preview-agents">
          <ul className="flex flex-wrap gap-1">
            {preview.contributes.agents.map((name) => (
              <li key={name} className="rounded border border-border bg-muted px-1.5 font-mono text-caption text-tertiary">{name}</li>
            ))}
          </ul>
        </DetailList>
      ) : null}
      {servers.length > 0 ? (
        <DetailList title={labels.servers} testId="plugin-preview-servers">
          <ul className="space-y-0.5">
            {servers.map((line) => <li key={line} className={MONO_LINE}>{line}</li>)}
          </ul>
        </DetailList>
      ) : null}
      {preview.contributes.hooks.length > 0 ? (
        <DetailList title={labels.hooks} testId="plugin-preview-hooks">
          <ul className="space-y-0.5">
            {preview.contributes.hooks.map((file) => <li key={file} className={MONO_LINE}>{file}</li>)}
          </ul>
        </DetailList>
      ) : null}
      {preview.agentProblems.length > 0 ? (
        <DetailList title={labels.agentProblems} testId="plugin-preview-agent-problems">
          <ul className="space-y-0.5">
            {preview.agentProblems.map((line) => <li key={line} className={MONO_LINE}>{line}</li>)}
          </ul>
        </DetailList>
      ) : null}
      <p className="text-caption text-muted-foreground">{labels.files(preview.files.length)}</p>
    </div>
  );
}
