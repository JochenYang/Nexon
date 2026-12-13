"use client";

/**
 * The Sub-agents panel: the sub-agents this conversation started, those still running first, and
 * the work of the one that is picked — read-only, drawn the way a turn of the conversation is
 * drawn, and following it while it runs.
 *
 * The rows are the conversation's own and the work is drawn by the app (see `lib/subagents`), so
 * the panel is the list and the words. One of its rows ends a running sub-agent, and the turn that
 * started it goes on.
 *
 * It draws no frame of its own. The column wraps every panel in the same shell — the tab strip,
 * the close control, the body — and this is only what goes inside that body. A shell of its own
 * here would draw the tab strip and the close control a second time.
 */

import { SubagentList } from "@/components/subagents";
import { useSubagents } from "@/lib/subagents";
import { PanelEmpty } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

export function SubagentsPanel() {
  const { t } = usePanelStrings();
  const { rows, selected, open, trace } = useSubagents();
  // The one whose work is showing: the one that was picked, or else the first of the list, so the
  // panel opened from the launcher shows something rather than an empty half.
  const shown = rows.find((row) => row.agentId === selected) ?? rows[0] ?? null;
  if (rows.length === 0) return <PanelEmpty>{t("subagentsEmpty")}</PanelEmpty>;
  return (
    <div data-testid="subagent-panel" className="flex h-full min-h-0 flex-col">
      {/* The list takes at most its own height's worth of rows: with many runs the work below it
          keeps its room and the list scrolls instead. */}
      <div data-testid="subagent-panel-list" className="max-h-60 shrink-0 overflow-y-auto border-b border-border pb-1.5">
        <SubagentList rows={rows} selectedId={shown?.agentId ?? null} onPick={open} />
      </div>
      {/* The work fills what the list leaves and scrolls on its own. */}
      {shown ? trace(shown.agentId) : null}
    </div>
  );
}
