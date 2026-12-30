import type { MailPresetId } from "./presets.js";

/** One mailbox account. `secret` is the provider authorization code, never logged or returned. */
export interface MailAccountConfig {
  preset: MailPresetId;
  address: string;
  secret: string;
}

export interface MailMessageSummary {
  uid: number;
  subject: string;
  from: string;
  to: string[];
  date: string;
  seen: boolean;
  hasAttachments: boolean;
  mailbox?: string;
}

export interface MailAttachmentMeta {
  filename: string;
  size: number;
  contentType: string;
  contentId?: string;
}

export interface MailMessageDetail extends MailMessageSummary {
  text: string;
  html?: string;
  /** Attachment metadata only; content is fetched on demand by `downloadAttachment`. */
  attachments: MailAttachmentMeta[];
}

export interface SendAttachment {
  filename: string;
  /** Local file to read at send time. Mutually exclusive with `content`. */
  path?: string;
  /** Base64-encoded file content. Mutually exclusive with `path`. */
  content?: string;
  contentType?: string;
}

export interface SendMailInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  attachments?: SendAttachment[];
}

export type MailResult<T> = { ok: true; value: T } | { ok: false; error: string };
