"use client";

/**
 * The conversation tree: roots with their forks and side branches nested underneath, each node
 * showing its label when it has one and the branch's own opening words. Opening a node goes back
 * to the conversation through the shell's event; deleting a node removes that conversation (a side
 * branch's parent removes its hidden side branch with it).
 */

import { useCallback, useEffect, useState } from "react";
import { GitBranch } from "lucide-react";
import { api, type SessionTreeNode, type SessionTreeProjection } from "../../api";
import { Button } from "@/components/motion/button";
import { Card, ConfirmButton, Empty } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

function TreeNodeRow({ node, depth, openLabel, deleteLabel, deleteAsk, askingDelete, onOpen, onAskDelete, onDelete }: {
  node: SessionTreeNode;
  depth: number;
  openLabel: string;
  deleteLabel: string;
  deleteAsk: string;
  askingDelete: string | null;
  onOpen: (id: string) => void;
  onAskDelete: (id: string | null) => void;
  onDelete: (id: string) => Promise<boolean>;
}) {
  const relation = node.label
    ?? (node.side ? "side" : node.kind === "fork" ? "fork" : "");
  return (
    <li>
      <div
        className="flex min-w-0 items-center gap-2 py-2 pr-2"
        style={{ paddingLeft: 16 + depth * 16 }}
        data-testid="branch-tree-node"
        data-node-id={node.id}
        data-node-kind={node.kind}
      >
        <GitBranch className="size-3.5 shrink-0 text-tertiary" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-body text-foreground">
          {node.title || node.preview || node.id}
        </span>
        {relation ? (
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-caption leading-none text-muted-foreground">
            {relation}
          </span>
        ) : null}
        {node.archived ? (
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-caption leading-none text-muted-foreground">
            archived
          </span>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          data-testid={`branch-open-${node.id}`}
          className="h-6 shrink-0 px-2 text-caption"
          onClick={() => onOpen(node.id)}
        >
          {openLabel}
        </Button>
        <ConfirmButton
          armed={askingDelete === node.id}
          label={deleteLabel}
          confirmLabel={deleteAsk}
          onArm={() => onAskDelete(node.id)}
          onConfirm={async () => {
            onAskDelete(null);
            if (!(await onDelete(node.id))) onAskDelete(node.id);
          }}
          onDisarm={() => onAskDelete(null)}
          testId={`branch-delete-${node.id}`}
          confirmTestId={`branch-delete-confirm-${node.id}`}
        />
      </div>
      {node.children.length > 0 ? (
        <ul>
          {node.children.map((child) => (
            <TreeNodeRow
              key={child.id}
              node={child}
              depth={depth + 1}
              openLabel={openLabel}
              deleteLabel={deleteLabel}
              deleteAsk={deleteAsk}
              askingDelete={askingDelete}
              onOpen={onOpen}
              onAskDelete={onAskDelete}
              onDelete={onDelete}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function BranchesCard() {
  const { t } = useSettingsStrings();
  const [tree, setTree] = useState<SessionTreeProjection | null>(null);
  const [askingDelete, setAskingDelete] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api.sessionTree();
      setTree(data);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const open = (id: string) => {
    window.dispatchEvent(new CustomEvent("nexon:open-session", { detail: { id } }));
  };

  const remove = async (id: string): Promise<boolean> => {
    setFailure(null);
    try {
      await api.remove(id);
      await load();
      return true;
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  return (
    <Card title={t("cardBranches")}>
      {tree === null ? null : tree.roots.length === 0 || tree.total <= 1 ? (
        <Empty>{t("branchesEmpty")}</Empty>
      ) : (
        <ul data-testid="branch-tree" className="divide-y divide-border">
          {tree.roots.map((root) => (
            <TreeNodeRow
              key={root.id}
              node={root}
              depth={0}
              openLabel={t("branchOpen")}
              deleteLabel={t("archivedDelete")}
              deleteAsk={t("archivedDeleteAsk")}
              askingDelete={askingDelete}
              onOpen={open}
              onAskDelete={setAskingDelete}
              onDelete={remove}
            />
          ))}
        </ul>
      )}
      {failure ? (
        <p className="px-4 py-2 text-caption text-pen-pink" role="alert" data-testid="branch-tree-failure">{failure}</p>
      ) : null}
    </Card>
  );
}
