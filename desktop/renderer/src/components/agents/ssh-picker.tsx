"use client";

/**
 * Which global SSH connection this session runs through: this computer, or one of the
 * connections saved in settings. Connections are made once, for every session, in the settings
 * page's SSH card; here a session only picks one (and the pick takes effect next turn).
 * The name alone is the row's first line; where the connection goes stays on a quieter second
 * line — the trigger above the composer shows the name and nothing else, so a long run
 * directory can never push the composer around.
 */

import { useEffect, useState } from "react";
import { Button } from "@/components/motion/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";

export interface SshPickerConnection {
  id: string;
  alias: string;
  name?: string;
  port?: number;
  remoteCwd: string;
  verified: boolean;
}

/** What a connection is called wherever it is listed: its name when it has one. */
export function sshConnectionName(row: { name?: string; alias: string }): string {
  if (row.name) return row.name;
  const at = row.alias.lastIndexOf("@");
  return at >= 0 ? row.alias.slice(at + 1) : row.alias;
}

function displayName(row: SshPickerConnection): string {
  return sshConnectionName(row);
}

/** The quiet second line: the destination and the run directory, as saved. */
export function sshConnectionDetail(row: SshPickerConnection): string {
  const destination = row.port && row.port !== 22 ? `${row.alias}:${row.port}` : row.alias;
  return `${destination} · ${row.remoteCwd}`;
}

/** @deprecated Kept for callers that still want the one-line form in menus. */
export function sshConnectionLabel(row: SshPickerConnection): string {
  return `${displayName(row)} · ${row.remoteCwd}`;
}

const LOCAL = "__local__";

export interface SshPickerBindingState {
  id: string;
  alias: string;
  name?: string;
  default: boolean;
}

export function SshPicker({
  connections,
  currentId,
  labels,
  onLocal,
  onPick,
  bindings,
  onSetDefault,
  onUnbind,
  onUnbindAll,
  onAddBinding,
}: {
  /** The global connections on offer, as the settings card saved them. */
  connections: SshPickerConnection[];
  /** The connection this session points at now; null is this computer. */
  currentId: string | null;
  labels: {
    host: string;
    thisComputer: string;
    unverified: string;
    probeFailed: (error: string) => string;
    bindings: string;
    default: string;
    setDefault: string;
    unbind: string;
    unbindAll: string;
    addBinding: string;
    bindingFailed: (error: string) => string;
  };
  onLocal: () => void;
  /** Points the session at this connection. Returns why it could not, when it could not. */
  onPick: (connection: SshPickerConnection) => Promise<string | null>;
  /** Every host bound to the open session (not passed on the blank page). */
  bindings?: SshPickerBindingState[];
  onSetDefault?: (connection: SshPickerConnection) => Promise<string | null>;
  onUnbind?: (connection: SshPickerConnection) => Promise<string | null>;
  onUnbindAll?: () => void;
  onAddBinding?: (connection: SshPickerConnection) => Promise<string | null>;
}) {
  const [choice, setChoice] = useState(currentId ?? LOCAL);
  const [note, setNote] = useState<string | null>(null);
  const [bindingNote, setBindingNote] = useState<string | null>(null);
  useEffect(() => {
    setChoice(currentId ?? LOCAL);
    setNote(null);
    setBindingNote(null);
  }, [currentId]);

  const pick = (value: string) => {
    setNote(null);
    setChoice(value);
    if (value === LOCAL) {
      onLocal();
      return;
    }
    const connection = connections.find((row) => row.id === value);
    if (!connection) return;
    void onPick(connection).then((why) => {
      if (why !== null) setNote(labels.probeFailed(why));
    });
  };
  const bindingOf = (id: string) => connections.find((row) => row.id === id)
    ?? bindings?.find((row) => row.id === id) as SshPickerConnection | undefined;
  const boundIds = new Set((bindings ?? []).map((row) => row.id));
  const unbound = connections.filter((row) => !boundIds.has(row.id));
  const report = (result: Promise<string | null> | undefined) => {
    if (!result) return;
    void result.then((why) => { if (why !== null) setBindingNote(labels.bindingFailed(why)); });
  };

  return (
    <div data-testid="ssh-picker" className="flex w-full flex-col gap-2">
      <Select value={choice} onValueChange={pick}>
        <SelectTrigger compact className="w-full" data-testid="ssh-host" aria-label={labels.host}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={LOCAL} label={labels.thisComputer}>{labels.thisComputer}</SelectItem>
          {connections.map((row) => (
            <SelectItem key={row.id} value={row.id} label={`${displayName(row)}${row.verified ? "" : ` (${labels.unverified})`}`}>
              <span className="flex min-w-0 flex-col">
                <span className="truncate">
                  {displayName(row)}
                  {row.verified ? null : <span className="text-tertiary"> ({labels.unverified})</span>}
                </span>
                <span className="truncate text-caption text-tertiary">{sshConnectionDetail(row)}</span>
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {note ? <p className="text-caption text-muted-foreground" data-testid="ssh-note">{note}</p> : null}
      {bindings && bindings.length > 0 ? (
        <div data-testid="ssh-bindings" className="flex flex-col gap-1.5 border-t border-border pt-2">
          <p className="text-caption text-tertiary">{labels.bindings}</p>
          {bindings.map((row) => {
            const connection = bindingOf(row.id);
            return (
              <div key={row.id} className="flex min-w-0 items-center gap-1 text-caption">
                <span className="min-w-0 flex-1 truncate">
                  {sshConnectionName(row)}
                  {row.default ? <span className="ml-1.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-tertiary">{labels.default}</span> : null}
                </span>
                {!row.default && onSetDefault && connection ? (
                  <Button size="sm" variant="ghost" data-testid={`ssh-make-default-${row.id}`} className="h-6 px-1.5 text-caption" onClick={() => report(onSetDefault(connection))}>
                    {labels.setDefault}
                  </Button>
                ) : null}
                {onUnbind && connection ? (
                  <Button size="sm" variant="ghost" data-testid={`ssh-unbind-${row.id}`} className="h-6 px-1.5 text-caption" onClick={() => report(onUnbind(connection))}>
                    {labels.unbind}
                  </Button>
                ) : null}
              </div>
            );
          })}
          {((unbound.length > 0 && onAddBinding) || onUnbindAll) ? (
            <div className="flex min-w-0 items-center gap-1.5">
              {unbound.length > 0 && onAddBinding ? (
                <Select value="" onValueChange={(value) => {
                  const connection = connections.find((row) => row.id === value);
                  if (connection) report(onAddBinding(connection));
                }}>
                  <SelectTrigger compact className="min-w-0 flex-1" data-testid="ssh-add-binding" aria-label={labels.addBinding}>
                    <SelectValue placeholder={labels.addBinding} />
                  </SelectTrigger>
                  <SelectContent>
                    {unbound.map((row) => (
                      <SelectItem key={row.id} value={row.id} label={sshConnectionName(row)}>{sshConnectionName(row)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
              {onUnbindAll ? (
                <Button size="sm" variant="ghost" data-testid="ssh-unbind-all" className="h-6 px-1.5 text-caption" onClick={onUnbindAll}>
                  {labels.unbindAll}
                </Button>
              ) : null}
            </div>
          ) : null}
          {bindingNote ? <p className="text-caption text-pen-pink" data-testid="ssh-binding-note">{bindingNote}</p> : null}
        </div>
      ) : null}
      {currentId ? (
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" data-testid="ssh-local" onClick={onLocal}>
            {labels.thisComputer}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
