/**
 * A content preview for an approval card. It rides on the live
 * `approval_request` event only: the journal, traces and hooks never see it,
 * and the transcript never carries it. The limits keep one oversized write
 * from turning the card into a second copy of the file.
 */

import { stripControls } from "./text.js";

export const MAX_PREVIEW_CHARS = 2000;
export const MAX_PREVIEW_BLOCKS = 20;

export interface PreviewBlock {
  /** The text being replaced; absent for a whole-file write. */
  before?: string;
  /** The text that will be written. */
  after: string;
}

export interface ApprovalPreview {
  kind: "write" | "edit";
  path: string;
  blocks: PreviewBlock[];
  truncated: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function clip(value: unknown, state: { truncated: boolean }): string {
  if (typeof value !== "string") return "";
  if (value.length <= MAX_PREVIEW_CHARS) return value;
  state.truncated = true;
  return value.slice(0, MAX_PREVIEW_CHARS);
}

/** Build the preview for a write/edit call; other tools have nothing to preview. */
export function buildApprovalPreview(tool: { name: string; args: unknown }): ApprovalPreview | undefined {
  if (tool.name !== "write" && tool.name !== "edit") return undefined;
  const args = asRecord(tool.args);
  const state = { truncated: false };
  const pathValue = typeof args.path === "string" ? args.path : "";
  if (tool.name === "write") {
    return {
      kind: "write",
      path: pathValue,
      blocks: [{ after: clip(args.content, state) }],
      truncated: state.truncated,
    };
  }
  const edits = Array.isArray(args.edits) ? args.edits : [];
  if (edits.length > MAX_PREVIEW_BLOCKS) state.truncated = true;
  const blocks: PreviewBlock[] = edits.slice(0, MAX_PREVIEW_BLOCKS).map((raw) => {
    const row = asRecord(raw);
    return {
      before: clip(row.oldText, state),
      after: clip(row.newText, state),
    };
  });
  return { kind: "edit", path: pathValue, blocks, truncated: state.truncated };
}

/** A terminal-friendly rendering of the preview; control characters are removed. */
export function formatApprovalPreview(preview: ApprovalPreview): string {
  const lines: string[] = [];
  if (preview.kind === "write") {
    lines.push(`写入 ${stripControls(preview.path)}`);
    lines.push(stripControls(preview.blocks[0]?.after ?? ""));
  } else {
    lines.push(`修改 ${stripControls(preview.path)}（${preview.blocks.length} 处）`);
    preview.blocks.forEach((block, index) => {
      lines.push(`#${index + 1}`);
      lines.push(`- ${stripControls(block.before ?? "")}`);
      lines.push(`+ ${stripControls(block.after)}`);
    });
  }
  if (preview.truncated) lines.push("（预览已截断）");
  return lines.join("\n");
}
