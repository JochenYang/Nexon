"use client";

/**
 * The Sub-agents panel: each sub-agent this conversation started is a tab in a horizontally
 * scrolling strip (running first), and the selected tab's work fills the rest of the panel with
 * its own scroll. The panel is read-only: sub-agents receive messages only from the main agent
 * through send_message; a person who wants to add a clue tells the main agent in the composer.
 */

import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { SubagentDetailHeader, SubagentMark, SUBAGENT_FLAVOURS } from "@/components/subagents";
import { subagentFlavours, subagentsInListOrder, useSubagents } from "@/lib/subagents";
import { PanelEmpty } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

export function SubagentsPanel() {
  const { t } = usePanelStrings();
  const { rows, selected, open, trace } = useSubagents();
  // The one whose work is showing: the one that was picked, or else the first of the list, so the
  // panel opened from the launcher shows something rather than an empty half.
  const shown = rows.find((row) => row.agentId === selected) ?? rows[0] ?? null;
  if (rows.length === 0) return <PanelEmpty>{t("subagentsEmpty")}</PanelEmpty>;
  const ordered = subagentsInListOrder(rows);
  const flavours = subagentFlavours(rows, SUBAGENT_FLAVOURS);
  return (
    <div data-testid="subagent-panel" className="flex h-full min-h-0 flex-col">
      <Tabs
        value={shown?.agentId ?? ""}
        onValueChange={(agentId) => open(agentId)}
        variant="underline"
        className="flex h-full min-h-0 flex-col"
      >
        {/* One tab per sub-agent; the strip scrolls sideways when there are more than fit. */}
        <TabsList
          data-testid="subagent-tabs"
          wrapperClassName="shrink-0 border-b border-border px-1"
          className="gap-0"
        >
          {ordered.map((row) => (
            <TabsTrigger
              key={row.agentId}
              value={row.agentId}
              data-testid={`subagent-tab-${row.agentId}`}
              icon={(
                <span className="grid size-icon-s place-items-center">
                  <SubagentMark status={row.status} seed={row.agentId} tone={flavours.get(row.agentId)} />
                </span>
              )}
              className="min-h-9 gap-1.5 px-2 pb-2 pt-1.5 text-caption"
            >
              <span className="block max-w-[9.5rem] truncate">{row.description || row.name}</span>
            </TabsTrigger>
          ))}
        </TabsList>
        {/* Only the selected trace mounts, so hidden tabs do not poll the service. */}
        {shown ? (
          <div role="tabpanel" className="flex min-h-0 flex-1 flex-col">
            <SubagentDetailHeader key={shown.agentId} row={shown} />
            {trace(shown.agentId)}
          </div>
        ) : null}
      </Tabs>
    </div>
  );
}
