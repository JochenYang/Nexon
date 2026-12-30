/**
 * IMAP operations for one configured mailbox account.
 *
 * Every public function validates its inputs, opens a short-lived ImapFlow
 * session, and releases it with `logout()` in `finally`. Connections never log
 * (`logger: false`) and every error string is scrubbed of the secret before it
 * leaves this module. The scan/read paths return metadata only; attachment
 * content is fetched by `downloadAttachment` with an explicit size cap.
 */

import fs from "node:fs/promises";
import { ImapFlow, type FetchMessageObject, type MessageStructureObject, type SearchObject } from "imapflow";
import { simpleParser, type Attachment, type ParsedMail } from "mailparser";
import { classifyConnectionError, formatMailError } from "./errors.js";
import { getMailPreset, type MailPreset } from "./presets.js";
import type {
  MailAccountConfig,
  MailAttachmentMeta,
  MailMessageDetail,
  MailMessageSummary,
  MailResult,
} from "./types.js";
import {
  validateMailAccountConfig,
  validateMailboxName,
  validateUid,
} from "./validation.js";

const IMAP_CONNECT_TIMEOUT_MS = 15_000;
const IMAP_GREETING_TIMEOUT_MS = 10_000;
const IMAP_SOCKET_TIMEOUT_MS = 60_000;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const MAX_QUERY_CHARS = 500;
export const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES_CAP = 100 * 1024 * 1024;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

export interface MailboxInfo {
  path: string;
  name: string;
  delimiter: string;
  specialUse?: string;
}

export interface SearchMessagesOptions {
  mailbox?: string;
  query?: string;
  /** ISO date/time string; only messages on or after it are returned. */
  since?: string;
  /** Defaults to 20, capped at 100. */
  limit?: number;
}

export interface ReadMessageOptions {
  mailbox?: string;
  uid: number;
}

export interface DownloadAttachmentOptions {
  mailbox?: string;
  uid: number;
  /** Match an attachment by file name (case-insensitive). Takes precedence over `index`. */
  filename?: string;
  /** Zero-based attachment index, used when `filename` is absent. Defaults to 0. */
  index?: number;
  /** When set, bytes are written there (mode 0600) instead of returned as base64. */
  outputPath?: string;
  /** Defaults to 25 MB, capped at 100 MB. */
  maxBytes?: number;
}

export interface DownloadedAttachment {
  filename: string;
  contentType: string;
  size: number;
  base64?: string;
  outputPath?: string;
}

interface ValidatedSearchOptions {
  mailbox: string;
  query?: string;
  since?: Date;
  limit: number;
}

type ImapWork<T> = (client: ImapFlow, config: MailAccountConfig, preset: MailPreset) => Promise<T>;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function createClient(config: MailAccountConfig, preset: MailPreset): ImapFlow {
  return new ImapFlow({
    host: preset.imap.host,
    port: preset.imap.port,
    secure: preset.imap.secure,
    auth: { user: config.address, pass: config.secret },
    logger: false,
    // Implicit TLS with Node's default certificate verification.
    tls: {},
    connectionTimeout: IMAP_CONNECT_TIMEOUT_MS,
    greetingTimeout: IMAP_GREETING_TIMEOUT_MS,
    socketTimeout: IMAP_SOCKET_TIMEOUT_MS,
    // NetEase 163 requires an IMAP ID command after login. ImapFlow sends ID
    // from `clientInfo` while connecting when the server advertises ID.
    ...(preset.needsImapId ? { clientInfo: { name: "Nexon", version: "1.0.0" } } : {}),
  });
}

async function withImapClient<T>(
  cfg: MailAccountConfig,
  scope: string,
  work: ImapWork<T>,
  formatError: (error: unknown, secret: string) => string = (error, secret) => formatMailError(scope, error, secret),
): Promise<MailResult<T>> {
  const validated = validateMailAccountConfig(cfg);
  if (!validated.ok) return validated;
  const config = validated.value;
  const preset = getMailPreset(config.preset);
  const client = createClient(config, preset);
  try {
    await client.connect();
    const value = await work(client, config, preset);
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: formatError(err, config.secret) };
  } finally {
    try {
      await client.logout();
    } catch {
      // The session may already be gone after a failed connect or server BYE.
      try {
        client.close();
      } catch {
        // Nothing left to release.
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* envelope helpers                                                           */
/* -------------------------------------------------------------------------- */

interface MailboxAddress {
  name?: string;
  address?: string;
}

function formatAddress(address: MailboxAddress): string {
  const name = address.name?.trim() ?? "";
  const email = address.address?.trim() ?? "";
  if (name !== "" && email !== "") return `${name} <${email}>`;
  return email !== "" ? email : name;
}

function formatAddressList(addresses: MailboxAddress[] | undefined): string {
  if (!addresses || addresses.length === 0) return "";
  return addresses.map(formatAddress).filter((part) => part !== "").join(", ");
}

function formatDate(value: Date | string | undefined): string {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString();
  }
  return "";
}

function structureHasAttachments(node: MessageStructureObject | undefined): boolean {
  if (!node) return false;
  if (node.childNodes && node.childNodes.length > 0) {
    return node.childNodes.some(structureHasAttachments);
  }
  if ((node.disposition ?? "").toLowerCase() === "attachment") return true;
  if (node.dispositionParameters?.filename) return true;
  if (node.parameters?.name) return true;
  return false;
}

function summaryOf(message: FetchMessageObject, mailbox: string): MailMessageSummary {
  const envelope = message.envelope;
  const to = (envelope?.to ?? []).map(formatAddress).filter((part) => part !== "");
  return {
    uid: message.uid,
    subject: envelope?.subject ?? "",
    from: formatAddressList(envelope?.from),
    to,
    date: formatDate(envelope?.date),
    seen: message.flags?.has("\\Seen") ?? false,
    hasAttachments: structureHasAttachments(message.bodyStructure),
    mailbox,
  };
}

function attachmentMeta(attachment: Attachment, index: number): MailAttachmentMeta {
  const size = typeof attachment.size === "number" ? attachment.size : attachment.content?.length ?? 0;
  const meta: MailAttachmentMeta = {
    filename: attachment.filename?.trim() || `attachment-${index + 1}`,
    size,
    contentType: attachment.contentType || "application/octet-stream",
  };
  if (attachment.contentId !== undefined && attachment.contentId !== "") {
    meta.contentId = attachment.contentId;
  }
  return meta;
}

function parsedToAddresses(parsed: ParsedMail): string[] {
  const raw = parsed.to;
  if (!raw) return [];
  const objects = Array.isArray(raw) ? raw : [raw];
  return objects.flatMap((object) => object.value.map(formatAddress).filter((part) => part !== ""));
}

function validateSearchOptions(options: unknown): MailResult<ValidatedSearchOptions> {
  const row = asRecord(options);
  const mailbox = validateMailboxName(row.mailbox);
  if (!mailbox.ok) return mailbox;

  let query: string | undefined;
  if (row.query !== undefined && row.query !== null) {
    if (typeof row.query !== "string") return { ok: false, error: "query must be a string." };
    const trimmed = row.query.trim();
    if (trimmed.length > MAX_QUERY_CHARS) {
      return { ok: false, error: `query must be at most ${MAX_QUERY_CHARS} characters.` };
    }
    if (CONTROL_CHARS.test(trimmed)) return { ok: false, error: "query contains control characters." };
    if (trimmed !== "") query = trimmed;
  }

  let since: Date | undefined;
  if (row.since !== undefined && row.since !== null && row.since !== "") {
    if (typeof row.since !== "string") return { ok: false, error: "since must be an ISO date string." };
    const parsed = new Date(row.since);
    if (Number.isNaN(parsed.getTime())) {
      return { ok: false, error: 'since must be a valid ISO date string, e.g. "2026-01-01".' };
    }
    since = parsed;
  }

  let limit = DEFAULT_SEARCH_LIMIT;
  if (row.limit !== undefined && row.limit !== null) {
    if (typeof row.limit !== "number" || !Number.isInteger(row.limit) || row.limit < 1 || row.limit > MAX_SEARCH_LIMIT) {
      return { ok: false, error: `limit must be an integer from 1 to ${MAX_SEARCH_LIMIT}.` };
    }
    limit = row.limit;
  }

  const result: ValidatedSearchOptions = { mailbox: mailbox.value, limit };
  if (query !== undefined) result.query = query;
  if (since !== undefined) result.since = since;
  return { ok: true, value: result };
}

/* -------------------------------------------------------------------------- */
/* public operations                                                          */
/* -------------------------------------------------------------------------- */

export function listMailboxes(cfg: MailAccountConfig): Promise<MailResult<MailboxInfo[]>> {
  return withImapClient(cfg, "IMAP list mailboxes", async (client) => {
    const boxes = await client.list();
    return boxes.map((box) => {
      const info: MailboxInfo = { path: box.path, name: box.name, delimiter: box.delimiter };
      if (box.specialUse !== undefined) info.specialUse = box.specialUse;
      return info;
    });
  });
}

export async function searchMessages(
  cfg: MailAccountConfig,
  options: SearchMessagesOptions,
): Promise<MailResult<MailMessageSummary[]>> {
  const validated = validateSearchOptions(options);
  if (!validated.ok) return validated;
  const { mailbox, query, since, limit } = validated.value;

  return withImapClient(cfg, "IMAP search messages", async (client) => {
    const lock = await client.getMailboxLock(mailbox, { readOnly: true });
    try {
      const searchQuery: SearchObject = {};
      if (query !== undefined) searchQuery.body = query;
      if (since !== undefined) searchQuery.since = since;
      if (query === undefined && since === undefined) searchQuery.all = true;

      const found = await client.search(searchQuery, { uid: true });
      if (found === false || found === undefined) {
        throw new Error("The server rejected the IMAP search.");
      }
      if (found.length === 0) return [];
      // IMAP returns UIDs in ascending order; taking the tail keeps the newest.
      const recent = found.slice(-limit);
      const messages = await client.fetchAll(
        recent,
        { envelope: true, flags: true, bodyStructure: true },
        { uid: true },
      );
      return messages
        .map((message) => summaryOf(message, mailbox))
        .sort((a, b) => (b.date.localeCompare(a.date) || b.uid - a.uid))
        .slice(0, limit);
    } finally {
      lock.release();
    }
  });
}

export async function readMessage(
  cfg: MailAccountConfig,
  options: ReadMessageOptions,
): Promise<MailResult<MailMessageDetail>> {
  const row = asRecord(options);
  const mailbox = validateMailboxName(row.mailbox);
  if (!mailbox.ok) return mailbox;
  const uid = validateUid(row.uid);
  if (!uid.ok) return uid;
  const mailboxName = mailbox.value;
  const messageUid = uid.value;

  return withImapClient(cfg, "IMAP read message", async (client) => {
    const lock = await client.getMailboxLock(mailboxName, { readOnly: true });
    try {
      const message = await client.fetchOne(
        String(messageUid),
        { uid: true, envelope: true, flags: true, bodyStructure: true, source: true },
        { uid: true },
      );
      if (!message || !message.source) {
        throw new Error(`Message UID ${messageUid} was not found in "${mailboxName}".`);
      }
      const parsed = await simpleParser(message.source, { keepCidLinks: true });
      const summary = summaryOf(message, mailboxName);
      const html = typeof parsed.html === "string" && parsed.html !== "" ? parsed.html : undefined;
      const attachments = parsed.attachments.map(attachmentMeta);
      return {
        ...summary,
        subject: summary.subject !== "" ? summary.subject : parsed.subject ?? "",
        from: summary.from !== "" ? summary.from : parsed.from?.text ?? "",
        to: summary.to.length > 0 ? summary.to : parsedToAddresses(parsed),
        date: summary.date !== "" ? summary.date : formatDate(parsed.date),
        text: parsed.text ?? "",
        ...(html !== undefined ? { html } : {}),
        attachments,
        hasAttachments: attachments.length > 0 || summary.hasAttachments,
      };
    } finally {
      lock.release();
    }
  });
}

export async function downloadAttachment(
  cfg: MailAccountConfig,
  options: DownloadAttachmentOptions,
): Promise<MailResult<DownloadedAttachment>> {
  const row = asRecord(options);
  const mailbox = validateMailboxName(row.mailbox);
  if (!mailbox.ok) return mailbox;
  const uid = validateUid(row.uid);
  if (!uid.ok) return uid;
  const mailboxName = mailbox.value;
  const messageUid = uid.value;

  let filename: string | undefined;
  if (row.filename !== undefined && row.filename !== null) {
    if (typeof row.filename !== "string") return { ok: false, error: "filename must be a string." };
    const trimmed = row.filename.trim();
    if (trimmed === "" || CONTROL_CHARS.test(trimmed)) {
      return { ok: false, error: "filename is invalid." };
    }
    filename = trimmed;
  }

  let index = 0;
  if (row.index !== undefined && row.index !== null) {
    if (typeof row.index !== "number" || !Number.isInteger(row.index) || row.index < 0) {
      return { ok: false, error: "index must be a non-negative integer." };
    }
    index = row.index;
  }

  let outputPath: string | undefined;
  if (row.outputPath !== undefined && row.outputPath !== null) {
    if (typeof row.outputPath !== "string") return { ok: false, error: "outputPath must be a string." };
    const trimmed = row.outputPath.trim();
    if (trimmed === "" || CONTROL_CHARS.test(trimmed)) {
      return { ok: false, error: "outputPath is invalid." };
    }
    outputPath = trimmed;
  }

  let maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES;
  if (row.maxBytes !== undefined && row.maxBytes !== null) {
    if (
      typeof row.maxBytes !== "number" ||
      !Number.isInteger(row.maxBytes) ||
      row.maxBytes < 1 ||
      row.maxBytes > MAX_ATTACHMENT_BYTES_CAP
    ) {
      return { ok: false, error: `maxBytes must be an integer from 1 to ${MAX_ATTACHMENT_BYTES_CAP}.` };
    }
    maxBytes = row.maxBytes;
  }

  return withImapClient(cfg, "IMAP download attachment", async (client) => {
    const lock = await client.getMailboxLock(mailboxName, { readOnly: true });
    try {
      const message = await client.fetchOne(
        String(messageUid),
        { uid: true, source: true },
        { uid: true },
      );
      if (!message || !message.source) {
        throw new Error(`Message UID ${messageUid} was not found in "${mailboxName}".`);
      }
      const parsed = await simpleParser(message.source, { keepCidLinks: true });
      const candidates = parsed.attachments.map((attachment, position) => ({ attachment, position }));

      let chosen: { attachment: Attachment; position: number } | undefined;
      if (filename !== undefined) {
        const wanted = filename.toLowerCase();
        chosen = candidates.find((item) => (item.attachment.filename ?? "").trim().toLowerCase() === wanted);
        if (!chosen) {
          throw new Error(`Attachment "${filename}" was not found in message UID ${messageUid}.`);
        }
      } else {
        chosen = candidates[index];
        if (!chosen) {
          throw new Error(
            `Attachment index ${index} is out of range; message UID ${messageUid} has ${candidates.length} attachment(s).`,
          );
        }
      }

      const attachment = chosen.attachment;
      const size = attachment.content.length;
      const name = attachment.filename?.trim() || `attachment-${chosen.position + 1}`;
      const contentType = attachment.contentType || "application/octet-stream";
      if (size > maxBytes) {
        throw new Error(`Attachment "${name}" is ${size} bytes, above the ${maxBytes} byte limit.`);
      }
      if (outputPath !== undefined) {
        try {
          await fs.writeFile(outputPath, attachment.content, { mode: 0o600 });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(`Cannot write attachment to "${outputPath}": ${reason}`);
        }
        return { filename: name, contentType, size, outputPath };
      }
      return { filename: name, contentType, size, base64: attachment.content.toString("base64") };
    } finally {
      lock.release();
    }
  });
}

export async function markSeen(
  cfg: MailAccountConfig,
  options: ReadMessageOptions,
): Promise<MailResult<{ uid: number; seen: boolean }>> {
  const row = asRecord(options);
  const mailbox = validateMailboxName(row.mailbox);
  if (!mailbox.ok) return mailbox;
  const uid = validateUid(row.uid);
  if (!uid.ok) return uid;
  const mailboxName = mailbox.value;
  const messageUid = uid.value;

  return withImapClient(cfg, "IMAP mark seen", async (client) => {
    const lock = await client.getMailboxLock(mailboxName);
    try {
      const updated = await client.messageFlagsAdd(String(messageUid), ["\\Seen"], { uid: true });
      if (!updated) {
        throw new Error(`Failed to add the \\Seen flag to message UID ${messageUid}.`);
      }
      return { uid: messageUid, seen: true };
    } finally {
      lock.release();
    }
  });
}

/** Connect and log out, used by `testConnection`. */
export function verifyImap(cfg: MailAccountConfig): Promise<MailResult<true>> {
  return withImapClient(
    cfg,
    "IMAP connect",
    async () => true as const,
    (error, secret) => classifyConnectionError(error, secret),
  );
}
