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

import { lazy, Suspense, useMemo, type JSX, type ReactNode } from "react";
import {
  Activity,
  FileSearch,
  FileText,
  FolderKanban,
  GitBranch,
  Globe,
  History,
  Image as ImageIcon,
  ListTodo,
  ListTree,
  MessageCircle,
  Route,
  Server,
  SquareTerminal,
  Users,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import type { Overview, ProviderRow, ReviewSource, ReviewTarget, SavedTeamView, SessionState, TeamView } from "../api";
import type { ImagePanelItem, ImagePanelSource } from "./image-panel";
import { PanelShell, PanelEmpty } from "./shared";
import { usePanelStrings, type PanelTranslate } from "./use-panel-strings";

const ActivityPanel = lazy(() => import("./activity-panel").then((m) => ({ default: m.ActivityPanel })));
const BrowserPanel = lazy(() => import("./browser-panel").then((m) => ({ default: m.BrowserPanel })));
const ContextPanel = lazy(() => import("./context-panel").then((m) => ({ default: m.ContextPanel })));
const FilesPanel = lazy(() => import("./files-panel").then((m) => ({ default: m.FilesPanel })));
const ImagePanel = lazy(() => import("./image-panel").then((m) => ({ default: m.ImagePanel })));
const GitPanel = lazy(() => import("./git-panel").then((m) => ({ default: m.GitPanel })));
const McpPanel = lazy(() => import("./mcp-panel").then((m) => ({ default: m.McpPanel })));
const ReviewPanel = lazy(() => import("./review-panel").then((m) => ({ default: m.ReviewPanel })));
const SideQuestionPanel = lazy(() => import("./side-question-panel").then((m) => ({ default: m.SideQuestionPanel })));
const SnapshotsPanel = lazy(() => import("./snapshots-panel").then((m) => ({ default: m.SnapshotsPanel })));
const SpacesPanel = lazy(() => import("./spaces-panel").then((m) => ({ default: m.SpacesPanel })));
const SubagentsPanel = lazy(() => import("./subagents-panel").then((m) => ({ default: m.SubagentsPanel })));
const TasksPanel = lazy(() => import("./tasks-panel").then((m) => ({ default: m.TasksPanel })));
const TeamPanel = lazy(() => import("./team-panel").then((m) => ({ default: m.TeamPanel })));
const TracePanel = lazy(() => import("./trace-panel").then((m) => ({ default: m.TracePanel })));

export type PanelId =
  | "review"
  | "files"
  | "git"
  | "terminal"
  | "context"
  | "activity"
  | "mcp"
  | "trace"
  | "snapshots"
  | "subagents"
  | "tasks"
  | "team"
  | "spaces"
  | "browser"
  | "image"
  | "side";

/** One row of the launcher: `label` and `description` are keys of `strings.ts`, not finished words. */
export interface PanelRow {
  id: PanelId;
  label: string;
  description: string;
  icon: LucideIcon;
}

/** The panels, in the order the launcher lists them and Alt+1..9 and Alt+0 open them: the first ten have a key each. `terminal` opens the bottom dock, not this column. */
export const PANELS: PanelRow[] = [
  { id: "review", label: "review", description: "reviewDesc", icon: FileSearch },
  { id: "files", label: "files", description: "filesDesc", icon: FileText },
  // A picture a tool saw opens here, beside the conversation rather than over it.
  { id: "image", label: "image", description: "imageDesc", icon: ImageIcon },
  { id: "git", label: "git", description: "gitDesc", icon: GitBranch },
  { id: "terminal", label: "terminal", description: "terminalDesc", icon: SquareTerminal },
  { id: "context", label: "context", description: "contextDesc", icon: ListTree },
  { id: "activity", label: "activity", description: "activityDesc", icon: Activity },
  { id: "mcp", label: "mcp", description: "mcpDesc", icon: Server },
  { id: "trace", label: "trace", description: "traceDesc", icon: Route },
  { id: "snapshots", label: "snapshots", description: "snapshotsDesc", icon: History },
  // The browser needs nothing from the folder or the conversation, so it comes after the panels
  // about them, and it is the tenth: the nine shortcuts that were there keep the panels they
  // opened, and it takes Alt+0.
  { id: "browser", label: "browser", description: "browserDesc", icon: Globe },
  // The sub-agents are about one conversation and came last. Ten digits are taken by the ten
  // panels before it, so it has no key of its own: a list shows none for it rather than take
  // Alt+0 from the browser.
  { id: "subagents", label: "subagents", description: "subagentsDesc", icon: Users },
  { id: "tasks", label: "tasks", description: "tasksDesc", icon: ListTodo },
  { id: "team", label: "team", description: "teamDesc", icon: UsersRound },
  { id: "spaces", label: "spaces", description: "spacesDesc", icon: FolderKanban },
  // The side question is opened from the composer, not from the launcher, and comes last so it
  // takes no key from the panels that have one.
  { id: "side", label: "side", description: "sideDesc", icon: MessageCircle },
];

export { panelAccelerator, panelIndexForKey } from "./shortcuts";

export interface SidePanelProps {
  panel: PanelId;
  /** The open conversation, or null on the empty page: the panels that are about one say so. */
  sessionId: string | null;
  cwd: string;
  session: SessionState | null;
  overview: Overview | null;
  onOpenSession: (id: string) => void;
  onClose: () => void;
  /** The column's tab strip, when panels are open as tabs. */
  tabs?: ReactNode;
  /** Bumped by the app when the folder may have changed under the panel's feet. */
  refreshKey?: number;
  /** Which list of changes the review panel shows; the thread's entry picks it. */
  reviewSource: ReviewSource;
  onReviewSourceChange: (next: ReviewSource) => void;
  /** Optional snapshot anchor when Review is opened from a specific historical turn card. */
  reviewTarget?: ReviewTarget | null;
  onReviewTargetChange?: (next: ReviewTarget | null) => void;
  /** Optional file in the review list to expand and scroll into view when opened from the thread. */
  reviewFocus?: { path: string; nonce: number } | null;
  /** Opens another panel from inside one, as the review panel's commit entry opens Git. */
  onOpenPanel: (id: PanelId) => void;
  /** The picture the image panel shows; the app sets it when a tool row's picture is pressed. */
  imageSource?: ImagePanelSource | null;
  /** Every picture in the open conversation, oldest first, for the image panel's history. */
  imageHistory?: readonly ImagePanelItem[];
  /** Whether a finished thought stays as a row that opens, as in the conversation. */
  showThinking?: boolean;
  /** Agent Teams data for the Team panel. */
  teams?: readonly TeamView[];
  teamProviders?: readonly ProviderRow[];
  teamTemplates?: readonly SavedTeamView[];
  onTeamChanged?: () => void | Promise<void>;
}

/** The panels that read one conversation; without one they have nothing to show. */
const NEEDS_SESSION: ReadonlySet<PanelId> = new Set(["context", "mcp", "trace", "snapshots", "subagents", "tasks", "team", "side"]);
/** The panels that read the open folder. */
const NEEDS_FOLDER: ReadonlySet<PanelId> = new Set(["files", "git"]);

export function PersistentBrowserPanel({
  onClose,
  tabs,
  hidden = false,
}: {
  onClose: () => void;
  tabs?: ReactNode;
  hidden?: boolean;
}): JSX.Element {
  return (
    <Suspense fallback={null}>
      <BrowserPanel onClose={onClose} tabs={tabs} hidden={hidden} />
    </Suspense>
  );
}

export function SidePanel({
  panel,
  sessionId,
  cwd,
  session,
  overview,
  onOpenSession,
  onClose,
  tabs,
  refreshKey = 0,
  reviewSource,
  onReviewSourceChange,
  reviewTarget = null,
  onReviewTargetChange,
  reviewFocus = null,
  onOpenPanel,
  imageSource = null,
  imageHistory = [],
  showThinking = false,
  teams = [],
  teamProviders = [],
  teamTemplates = [],
  onTeamChanged = () => undefined,
}: SidePanelProps): JSX.Element {
  const { t } = usePanelStrings();
  // The browser brings its own frame: its body fills the column and scrolls with the page, not with
  // the panel, so it cannot sit inside the shared padded, scrolling body.
  if (panel === "browser") {
    return (
      <Suspense fallback={null}>
        <BrowserPanel onClose={onClose} tabs={tabs} />
      </Suspense>
    );
  }
  return (
    <PanelShell title={t(panel)} onClose={onClose} tabs={tabs}>
      {/* What a panel needs it says in its own place, rather than opening and failing to load. */}
      {NEEDS_FOLDER.has(panel) && !cwd ? <PanelEmpty>{t("panelNoFolder")}</PanelEmpty> : null}
      {NEEDS_SESSION.has(panel) && !sessionId ? <PanelEmpty>{t("panelNeedsSession")}</PanelEmpty> : null}
      {/* Review reads the folder, the conversation, or both: it says in its own place when it has
          neither, because its sources differ in what they need. */}
      <Suspense fallback={null}>
        {panel === "review" && (cwd || sessionId) ? (
          <ReviewPanel
            cwd={cwd}
            sessionId={sessionId}
            source={reviewSource}
            onSourceChange={onReviewSourceChange}
            target={reviewTarget}
            onTargetChange={onReviewTargetChange}
            focusFile={reviewFocus}
            onOpenGit={() => onOpenPanel("git")}
            refreshKey={refreshKey}
          />
        ) : null}
        {panel === "review" && !cwd && !sessionId ? <PanelEmpty>{t("panelNeedsSession")}</PanelEmpty> : null}
        {panel === "files" && cwd ? <FilesPanel cwd={cwd} refreshKey={refreshKey} /> : null}
        {panel === "image" ? <ImagePanel key={sessionId ?? "no-session"} source={imageSource} images={imageHistory} cwd={cwd} /> : null}
        {panel === "git" && cwd ? <GitPanel cwd={cwd} refreshKey={refreshKey} /> : null}
        {panel === "context" && sessionId ? <ContextPanel sessionId={sessionId} refreshKey={refreshKey} injection={session?.injection} ledger={session?.ledger} /> : null}
        {panel === "activity" ? (
          <ActivityPanel
            overview={overview}
            currentId={session?.id ?? sessionId ?? undefined}
            onOpenSession={onOpenSession}
          />
        ) : null}
        {panel === "mcp" && sessionId ? <McpPanel sessionId={sessionId} /> : null}
        {panel === "trace" && sessionId ? <TracePanel sessionId={sessionId} /> : null}
        {panel === "snapshots" && sessionId ? <SnapshotsPanel sessionId={sessionId} refreshKey={refreshKey} /> : null}
        {panel === "subagents" && sessionId ? <SubagentsPanel /> : null}
        {panel === "tasks" && sessionId ? <TasksPanel sessionId={sessionId} confirming={session?.tasks?.confirming ?? false} /> : null}
        {panel === "spaces" ? <SpacesPanel /> : null}
        {panel === "team" && sessionId ? (
          <TeamPanel
            sessionId={sessionId}
            session={session}
            team={teams.find((row) => row.status === "active" && (row.lead_session_id === sessionId || row.workers.some((worker) => worker.session_id === sessionId))) ?? null}
            providers={teamProviders}
            templates={teamTemplates}
            onOpenSession={onOpenSession}
            onTeamChanged={onTeamChanged}
          />
        ) : null}
        {panel === "side" && sessionId ? (
          <SideQuestionPanel sessionId={sessionId} parentBusy={session?.busy ?? false} cwd={cwd} showThinking={showThinking} />
        ) : null}
      </Suspense>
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
