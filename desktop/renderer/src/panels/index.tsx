"use client";

/**
 * The side panels, and the contract the app wires them through.
 *
 * `PANELS[].label` is a key of `strings.ts`, not a finished word: the app
 * renders it through `usePanelStrings().t` (or `usePanels()`, which does that
 * for it), so the eight names follow the language without a second list.
 *
 * The shell is a plain `aside` on purpose. beUI's `Drawer` is a modal sheet —
 * fixed, with a scrim, a focus trap and a scroll lock — while this panel is a
 * column the app lays out beside the thread, so a Drawer would cover the very
 * conversation the panel is about. Everything interactive inside it is still
 * beUI: buttons, inputs, tabs, tables, tooltips, the approval card.
 */

import { useMemo, type JSX } from "react";
import {
  Activity,
  FileText,
  GitBranch,
  History,
  ListTree,
  Route,
  Server,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";
import type { Overview, SessionState } from "../api";
import { ActivityPanel } from "./activity-panel";
import { ContextPanel } from "./context-panel";
import { FilesPanel } from "./files-panel";
import { GitPanel } from "./git-panel";
import { McpPanel } from "./mcp-panel";
import { PanelShell } from "./shared";
import { SnapshotsPanel } from "./snapshots-panel";
import { TracePanel } from "./trace-panel";
import { usePanelStrings, type PanelTranslate } from "./use-panel-strings";

export type PanelId =
  | "files"
  | "git"
  | "terminal"
  | "context"
  | "activity"
  | "mcp"
  | "trace"
  | "snapshots";

/** One row of the launcher: `label` and `description` are keys of `strings.ts`, not finished words. */
export interface PanelRow {
  id: PanelId;
  label: string;
  description: string;
  icon: LucideIcon;
}

/** The panels, in the order the launcher lists them and Alt+1..8 open them. `terminal` opens the bottom dock, not this column. */
export const PANELS: PanelRow[] = [
  { id: "files", label: "files", description: "filesDesc", icon: FileText },
  { id: "git", label: "git", description: "gitDesc", icon: GitBranch },
  { id: "terminal", label: "terminal", description: "terminalDesc", icon: SquareTerminal },
  { id: "context", label: "context", description: "contextDesc", icon: ListTree },
  { id: "activity", label: "activity", description: "activityDesc", icon: Activity },
  { id: "mcp", label: "mcp", description: "mcpDesc", icon: Server },
  { id: "trace", label: "trace", description: "traceDesc", icon: Route },
  { id: "snapshots", label: "snapshots", description: "snapshotsDesc", icon: History },
];

export interface SidePanelProps {
  panel: PanelId;
  sessionId: string;
  cwd: string;
  session: SessionState | null;
  overview: Overview | null;
  onOpenSession: (id: string) => void;
  onClose: () => void;
}

export function SidePanel({
  panel,
  sessionId,
  cwd,
  session,
  overview,
  onOpenSession,
  onClose,
}: SidePanelProps): JSX.Element {
  const { t } = usePanelStrings();
  return (
    <PanelShell title={t(panel)} onClose={onClose}>
      {panel === "files" ? <FilesPanel cwd={cwd} /> : null}
      {panel === "git" ? <GitPanel cwd={cwd} /> : null}
      {panel === "context" ? <ContextPanel sessionId={sessionId} /> : null}
      {panel === "activity" ? (
        <ActivityPanel
          overview={overview}
          currentId={session?.id ?? sessionId}
          onOpenSession={onOpenSession}
        />
      ) : null}
      {panel === "mcp" ? <McpPanel sessionId={sessionId} /> : null}
      {panel === "trace" ? <TracePanel sessionId={sessionId} /> : null}
      {panel === "snapshots" ? <SnapshotsPanel sessionId={sessionId} /> : null}
    </PanelShell>
  );
}

/** The panel strings in the app's language; every word the panels show comes from here. */
export { usePanelStrings };
export type { PanelTranslate };

/** `PANELS` with the words already translated, for a launcher that shows them. */
export function usePanels(): PanelRow[] {
  const { t } = usePanelStrings();
  return useMemo(
    () => PANELS.map((panel) => ({ ...panel, label: t(panel.label), description: t(panel.description) })),
    [t],
  );
}
