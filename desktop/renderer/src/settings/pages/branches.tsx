"use client";

/**
 * The read-only conversation tree: roots with their forks and side branches nested underneath,
 * each node showing its label when it has one and the branch's own opening words. Editing the
 * tree comes later; opening a node goes back to the conversation through the shell's event.
 */

import { useEffect, useState } from "react";
import { GitBranch } from "lucide-react";
import { api, type SessionTreeNode, type SessionTreeProjection } from "../../api";
import { Button } from "@/components/motion/button";
import { Card, Empty, Value } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

function TreeNodeRow({ node, depth, openLabel, onOpen }: {
  node: SessionTreeNode;
  depth: number;
  openLabel: string;
  onOpen: (id: string) => void;
}) {
  const relation = node.label
    ?? (node.side ? "side" : node.kind === "fork" ? "fork" : "");
  return (
    <li>
      <div
        className="flex items-center gap-2 py-1"
        style={{ paddingLeft: depth * 16 }}
        data-testid="branch-tree-node"
        data-node-id={node.id}
        data-node-kind={node.kind}
      >
        <GitBranch className="size-icon-xs shrink-0 text-tertiary" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-body text-foreground">
          {node.title || node.preview || node.id}
        </span>
        {relation ? (
          <span className="shrink-0 rounded-full bg-muted px-1.5 text-caption text-muted-foreground">
            {relation}
          </span>
        ) : null}
        {node.archived ? <Value>archived</Value> : null}
        <Button
          variant="ghost"
          size="sm"
          data-testid={`branch-open-${node.id}`}
          className="h-5 shrink-0 px-1.5 text-caption"
          onClick={() => onOpen(node.id)}
        >
          {openLabel}
        </Button>
      </div>
      {node.children.length > 0 ? (
        <ul>
          {node.children.map((child) => (
            <TreeNodeRow key={child.id} node={child} depth={depth + 1} openLabel={openLabel} onOpen={onOpen} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function BranchesCard() {
  const { t } = useSettingsStrings();
  const [tree, setTree] = useState<SessionTreeProjection | null>(null);

  useEffect(() => {
    let alive = true;
    void api.sessionTree()
      .then((data) => { if (alive) setTree(data); })
      .catch(() => { if (alive) setTree({ roots: [], labels: [], total: 0 }); });
    return () => { alive = false; };
  }, []);

  const open = (id: string) => {
    window.dispatchEvent(new CustomEvent("nexon:open-session", { detail: { id } }));
  };

  return (
    <Card title={t("cardBranches")}>
      {tree === null ? null : tree.roots.length === 0 || tree.total <= 1 ? (
        <Empty>{t("branchesEmpty")}</Empty>
      ) : (
        <ul data-testid="branch-tree" className="divide-y divide-border">
          {tree.roots.map((root) => (
            <TreeNodeRow key={root.id} node={root} depth={0} openLabel={t("branchOpen")} onOpen={open} />
          ))}
        </ul>
      )}
    </Card>
  );
}
