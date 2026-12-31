/**
 * A content preview for an approval card. It rides on the live
 * `approval_request` event only: the journal, traces and hooks never see it,
 * and the transcript never carries it. The limits keep one oversized write
 * from turning the card into a second copy of the file.
 */

import { stripControls } from "./text.js";
import { listConnectorInstances } from "./connectors/store.js";

export const MAX_PREVIEW_CHARS = 2000;
export const MAX_PREVIEW_BLOCKS = 20;

export interface PreviewBlock {
  /** The text being replaced; absent for a whole-file write. */
  before?: string;
  /** The text that will be written. */
  after: string;
}

export interface ApprovalPreview {
  kind: "write" | "edit" | "mail";
  path: string;
  blocks: PreviewBlock[];
  truncated: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function clip(value: unknown, state: { truncated: boolean }, max = MAX_PREVIEW_CHARS): string {
  if (typeof value !== "string") return "";
  if (value.length <= max) return value;
  state.truncated = true;
  return value.slice(0, max);
}

/** Build the preview for a write/edit or mail send call; other tools have nothing to preview. */
export function buildApprovalPreview(tool: { name: string; args: unknown }, opts?: { home?: string }): ApprovalPreview | undefined {
  const args = asRecord(tool.args);
  const state = { truncated: false };
  if (tool.name === "mail") {
    if (args.action !== "send") return undefined;
    // Show the sender account the send will use so the person sees the complete message identity.
    let sender = "";
    if (opts?.home) {
      const requested = typeof args.account === "string" ? args.account : "";
      const instances = listConnectorInstances(opts.home).filter((item) => item.enabled !== false);
      const mail = requested
        ? instances.find((item) => item.id === requested || item.connectorId === requested)
        : instances.find((item) => /mail|foxmail/.test(item.connectorId));
      sender = mail?.config?.address ?? mail?.label ?? "";
    }
    const list = (value: unknown): string =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").join(", ") : "";
    const attachments = Array.isArray(args.attachments)
      ? args.attachments.map((raw) => {
          const item = asRecord(raw);
          const name = typeof item.filename === "string" ? item.filename : "(unnamed)";
          const source = typeof item.path === "string" ? item.path : typeof item.content === "string" ? "inline content" : "";
          return source ? `${name} (${source})` : name;
        }).join(", ")
      : "";
    // Each header field is its own block so a long recipient list, body or attachment list can
    // never push the Bcc/attachments out of view; text and html both show because both are sent.
    const HEADER_MAX = 8000;
    const blocks: PreviewBlock[] = [];
    if (opts?.home) blocks.push({ after: clip(`From: ${sender || "(未连接邮箱账号)"}`, state, HEADER_MAX) });
    blocks.push({ after: clip(`To: ${list(args.to)}`, state, HEADER_MAX) });
    if (args.cc !== undefined) blocks.push({ after: clip(`Cc: ${list(args.cc)}`, state, HEADER_MAX) });
    if (args.bcc !== undefined) blocks.push({ after: clip(`Bcc: ${list(args.bcc)}`, state, HEADER_MAX) });
    blocks.push({ after: clip(`Subject: ${typeof args.subject === "string" ? args.subject : ""}`, state, HEADER_MAX) });
    if (attachments) blocks.push({ after: clip(`Attachments: ${attachments}`, state, HEADER_MAX) });
    if (typeof args.text === "string") blocks.push({ after: clip(`text:\n${args.text}`, state) });
    if (typeof args.html === "string") blocks.push({ after: clip(`html:\n${args.html}`, state) });
    return {
      kind: "mail",
      path: typeof args.subject === "string" ? args.subject : "",
      blocks,
      truncated: state.truncated,
    };
  }
  if (tool.name !== "write" && tool.name !== "edit") return undefined;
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
  } else if (preview.kind === "mail") {
    lines.push(`发送邮件 ${stripControls(preview.path)}`);
    for (const block of preview.blocks) lines.push(stripControls(block.after));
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
