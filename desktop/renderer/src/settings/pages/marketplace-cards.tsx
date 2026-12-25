"use client";

/**
 * The marketplace as it is drawn: a featured hero banner over categorized sections of clean
 * two-column rows (icon, title, single-line description, and one action). Opening any row previews
 * what the plugin brings before anything is written.
 */

import { useEffect, useState, type ReactNode } from "react";
import { Compass, FileCode2, FlaskConical, Plus, Sparkles, Terminal, Wrench, type LucideIcon } from "lucide-react";
import { Loader } from "@/components/motion/loader";
import { Button } from "@/components/motion/button";
import { Switch } from "@/components/motion/switch";
import { TooltipButton } from "@/components/tooltip-button";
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

/** Local vector icons for curated picks so they render instantaneously with zero network requests. */
const CURATED_ICONS: Readonly<Record<string, { icon: LucideIcon; className: string }>> = {
  "andrej-karpathy-skills": { icon: Compass, className: "bg-pen-blue/10 text-pen-blue border-pen-blue/20" },
  emil: { icon: Sparkles, className: "bg-pen-purple/10 text-pen-purple border-pen-purple/20" },
  "developer-essentials": { icon: Wrench, className: "bg-pen-orange/10 text-pen-orange border-pen-orange/20" },
  "javascript-typescript": { icon: FileCode2, className: "bg-pen-blue/10 text-pen-blue border-pen-blue/20" },
  "python-development": { icon: Terminal, className: "bg-pen-green/10 text-pen-green border-pen-green/20" },
  tear: { icon: FlaskConical, className: "bg-pen-pink/10 text-pen-pink border-pen-pink/20" },
};

/**
 * A plugin's icon: local semantic glyph for curated picks, the catalogue picture when present
 * (loaded lazily over https only), or the first letter of its name as an offline fallback.
 */
export function PluginIcon({
  name,
  icon,
  size = "list",
}: {
  name: string;
  icon?: string;
  size?: "list" | "row" | "hero";
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [icon]);
  const px = size === "hero" ? 48 : size === "list" ? 40 : 24;
  const glyphSize = size === "hero" ? "size-6" : size === "list" ? "size-5" : "size-3.5";
  const box = size === "hero"
    ? "size-12 rounded-xl text-title"
    : size === "list"
      ? "size-10 rounded-[0.7rem] text-subtitle"
      : "size-6 rounded-md text-caption";
  // Accept either the same-origin marketplace icon proxy or an https address.
  const source = icon !== undefined && (/^https:\/\//i.test(icon) || icon.startsWith("/api/plugins/marketplace/icon?"))
    ? icon
    : null;
  if (source !== null && !failed) {
    return (
      <img
        src={source}
        alt=""
        width={px}
        height={px}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={cn(box, "shrink-0 border border-border bg-background object-cover")}
      />
    );
  }
  const curated = CURATED_ICONS[name];
  if (curated) {
    const Glyph = curated.icon;
    return (
      <span
        aria-hidden="true"
        data-testid={`plugin-icon-${name}`}
        className={cn(box, "flex shrink-0 items-center justify-center border", curated.className)}
      >
        <Glyph className={glyphSize} aria-hidden="true" />
      </span>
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
  add?: string;
  details?: string;
  featured?: string;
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
 * One plugin as a card. Kept for compatibility with callers that prefer a framed tile.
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
        onOpen !== undefined && "cursor-pointer hover:border-border-hover hover:bg-hover",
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
        <div className="pointer-events-auto relative flex shrink-0 items-center gap-1.5">{children}</div>
      </div>
    </article>
  );
}

/**
 * Clean borderless marketplace row: icon, title, single-line description, and right-aligned
 * quick add (`+`) or installed state controls. Hover softly lifts the row surface.
 */
export function MarketRow({ entry, busy, labels, useName, actions }: {
  entry: MarketplaceEntry;
  busy: boolean;
  labels: ItemLabels;
  useName: string;
  actions: ItemActions;
}) {
  const installed = entry.installed;
  const update = entry.update?.state === "available";
  return (
    <article
      data-testid={`marketplace-card-${entry.id}`}
      className="group relative flex min-w-0 items-center gap-3.5 rounded-xl px-3 py-2.5 transition-colors hover:bg-hover"
    >
      <Button
        type="button"
        variant="ghost"
        aria-label={entry.name}
        onClick={() => actions.onOpen(entry)}
        className="absolute inset-0 h-auto w-auto rounded-xl border-0 p-0 opacity-0"
      />
      <div className="pointer-events-none shrink-0">
        <PluginIcon name={entry.id} icon={entry.icon} size="list" />
      </div>
      <div className="pointer-events-none min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-body font-medium text-foreground">{entry.name}</span>
          {update ? (
            <span
              data-testid={`marketplace-update-state-${entry.id}`}
              className="shrink-0 rounded-full bg-pen-green/10 px-1.5 py-0.5 text-[11px] leading-none text-pen-green"
            >
              {labels.updateAvailable}
            </span>
          ) : installed ? (
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[11px] leading-none text-tertiary">
              {labels.installed}
            </span>
          ) : null}
        </div>
        <p className="mt-0.5 truncate text-caption text-muted-foreground">{entry.description}</p>
      </div>
      <div className="pointer-events-auto relative flex shrink-0 items-center gap-2">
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
          <TooltipButton
            label={labels.install}
            variant="ghost"
            size="icon"
            data-testid={`marketplace-install-${entry.id}`}
            disabled={busy}
            onClick={() => actions.onInstall(entry)}
            className="size-8 rounded-full text-muted-foreground hover:bg-hover-strong hover:text-foreground"
          >
            <Plus className="size-icon-s" aria-hidden="true" />
          </TooltipButton>
        )}
      </div>
    </article>
  );
}

/**
 * Featured hero banner showing curated picks as an interactive icon showcase on the left and
 * the active pick's summary and actions on the right.
 */
export function FeaturedPluginHero({
  entries,
  busy,
  labels,
  surfaceLabel,
  useName,
  actions,
}: {
  entries: MarketplaceEntry[];
  busy: boolean;
  labels: ItemLabels;
  surfaceLabel: (surface: string) => string;
  useName: (entry: MarketplaceEntry) => string;
  actions: ItemActions;
}) {
  const [selectedId, setSelectedId] = useState<string>(entries[0]?.id ?? "");
  const active = entries.find((item) => item.id === selectedId) ?? entries[0];
  if (!active) return null;

  const installed = active.installed;
  const update = active.update?.state === "available";
  const showcase = entries.slice(0, 6);

  return (
    <section
      data-testid="marketplace-featured"
      className="grid overflow-hidden rounded-2xl border border-border bg-card md:grid-cols-[1.15fr_1fr]"
    >
      <div className="flex items-center justify-center bg-sidebar/75 p-6">
        <div className="grid max-w-xs grid-cols-3 gap-3">
          {showcase.map((item) => {
            const isActive = item.id === active.id;
            return (
              <Button
                key={item.id}
                type="button"
                variant="ghost"
                aria-label={item.name}
                aria-pressed={isActive}
                onClick={() => setSelectedId(item.id)}
                className={cn(
                  "h-auto flex-col gap-0 rounded-2xl border bg-background p-2.5 transition-colors hover:bg-background",
                  isActive
                    ? "border-foreground/35 shadow-elevation-low"
                    : "border-border/80 opacity-85 hover:opacity-100",
                )}
              >
                <PluginIcon name={item.id} icon={item.icon} size="hero" />
              </Button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-col justify-center gap-3 p-6">
        <span className="text-caption font-medium text-muted-foreground">
          {labels.featured ?? labels.pick}
        </span>
        <div>
          <h3 className="text-title font-semibold tracking-tight text-foreground">{active.name}</h3>
          <p className="mt-2 line-clamp-3 text-body text-muted-foreground">{active.description}</p>
        </div>
        {active.surfaces.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {active.surfaces.map((surface) => (
              <span
                key={surface}
                className="rounded-full border border-border bg-background px-2 py-0.5 text-caption text-tertiary"
              >
                {surfaceLabel(surface)}
              </span>
            ))}
          </div>
        ) : null}
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {installed ? (
            <>
              {update ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy}
                  data-testid={`marketplace-featured-update-${active.id}`}
                  onClick={() => actions.onUpdate(active)}
                >
                  {labels.update}
                </Button>
              ) : (
                <span className="inline-flex items-center gap-2 rounded-full border border-border bg-background px-3 py-1 text-caption text-foreground">
                  <span>{labels.installed}</span>
                  <Switch
                    checked={installed.enabled}
                    disabled={busy}
                    ariaLabel={useName(active)}
                    onCheckedChange={(on) => actions.onToggle(active, on)}
                  />
                </span>
              )}
            </>
          ) : (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              data-testid={`marketplace-featured-add-${active.id}`}
              onClick={() => actions.onInstall(active)}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span>{labels.add ?? labels.install}</span>
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            data-testid={`marketplace-featured-details-${active.id}`}
            onClick={() => actions.onOpen(active)}
          >
            {labels.details ?? labels.install}
          </Button>
        </div>
      </div>
    </section>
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
  const runtime = preview.manifest.runtime;
  const runtimePerms = runtime?.permissions ?? [];
  const addedPerms = preview.runtimePermissionDelta ?? [];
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
      {runtime !== undefined ? (
        <DetailList title={t("pluginsPreviewRuntimeRuns")} testId="plugin-preview-runtime-entry">
          <p className={MONO_LINE}>{runtime.engine ?? "node"} {runtime.entry}</p>
          {preview.runtimeAdded ? (
            <p data-testid="plugin-preview-runtime-new" className="text-caption text-pen-orange">
              {t("pluginsPreviewRuntimeNew")}
            </p>
          ) : null}
        </DetailList>
      ) : null}
      {runtimePerms.length > 0 ? (
        <DetailList title={t("pluginsPreviewRuntimePerms")} testId="plugin-preview-runtime-perms">
          <ul className="flex flex-wrap gap-1">
            {runtimePerms.map((perm) => (
              <li
                key={perm}
                className={cn(
                  "rounded border px-1.5 font-mono text-caption",
                  addedPerms.includes(perm)
                    ? "border-pen-orange/40 bg-pen-orange/10 text-pen-orange"
                    : "border-border bg-muted text-tertiary",
                )}
              >
                {perm}
              </li>
            ))}
          </ul>
        </DetailList>
      ) : null}
      {addedPerms.length > 0 ? (
        <p data-testid="plugin-preview-runtime-delta" className="text-caption text-pen-orange">
          {t("pluginsPreviewRuntimeAdded")} {addedPerms.join(", ")}
        </p>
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
