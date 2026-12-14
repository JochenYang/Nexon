"use client";

/**
 * Which global SSH connection this session runs through: this computer, or one of the
 * connections saved in settings. Connections are made once, for every session, in the settings
 * page's SSH card; here a session only picks one (and the pick takes effect next turn).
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
export function sshConnectionLabel(row: SshPickerConnection): string {
  return row.name ? `${row.name} · ${row.alias}` : row.alias;
}

const LOCAL = "__local__";

export function SshPicker({
  connections,
  currentId,
  labels,
  onLocal,
  onPick,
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
  };
  onLocal: () => void;
  /** Points the session at this connection. Returns why it could not, when it could not. */
  onPick: (connection: SshPickerConnection) => Promise<string | null>;
}) {
  const [choice, setChoice] = useState(currentId ?? LOCAL);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    setChoice(currentId ?? LOCAL);
    setNote(null);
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

  return (
    <div data-testid="ssh-picker" className="flex w-full flex-col gap-2">
      <Select value={choice} onValueChange={pick}>
        <SelectTrigger compact className="w-full" data-testid="ssh-host" aria-label={labels.host}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={LOCAL} label={labels.thisComputer}>{labels.thisComputer}</SelectItem>
          {connections.map((row) => (
            <SelectItem key={row.id} value={row.id} label={`${sshConnectionLabel(row)} · ${row.remoteCwd}`}>
              {sshConnectionLabel(row)} · {row.remoteCwd}
              {row.verified ? null : <span className="text-tertiary"> ({labels.unverified})</span>}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {note ? <p className="text-caption text-muted-foreground" data-testid="ssh-note">{note}</p> : null}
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
