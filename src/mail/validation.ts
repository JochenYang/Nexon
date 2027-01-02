/**
 * Runtime validation for mail inputs. Everything here is pure and offline so
 * callers can validate before opening a connection, and tests can exercise it
 * without a live mailbox.
 */

import { isMailPresetId } from "./presets.js";
import type {
  MailAccountConfig,
  MailResult,
  SendAttachment,
  SendMailInput,
} from "./types.js";

const MAX_ADDRESS_CHARS = 254;
const MAX_LOCAL_CHARS = 64;
const MAX_SECRET_CHARS = 8192;
const MAX_SUBJECT_CHARS = 998;
const MAX_RECIPIENTS_PER_FIELD = 100;
const MAX_ATTACHMENTS = 20;
const MAX_ATTACHMENT_FILENAME_CHARS = 255;
const MAX_ATTACHMENT_PATH_CHARS = 4096;
/** ~30 MB decoded; keeps a single base64 payload from exhausting memory. */
const MAX_ATTACHMENT_BASE64_CHARS = 40 * 1024 * 1024;
const MAX_BODY_CHARS = 10 * 1024 * 1024;
const MAX_MAILBOX_CHARS = 255;

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CONTENT_TYPE_RE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;[\x20-\x7E]*)?$/;
const DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function fail<T>(error: string): MailResult<T> {
  return { ok: false, error };
}

/** Practical RFC 5321-shaped check; rejects whitespace, controls, quotes, angle brackets. */
export function isValidEmailAddress(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const address = value.trim();
  if (address === "" || address.length > MAX_ADDRESS_CHARS) return false;
  if (/[\s\u0000-\u001F\u007F<>()\[\],;:"\\]/.test(address)) return false;
  const at = address.indexOf("@");
  if (at <= 0 || at !== address.lastIndexOf("@")) return false;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (local.length === 0 || local.length > MAX_LOCAL_CHARS) return false;
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  if (domain.length === 0 || domain.startsWith(".") || domain.endsWith(".")) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => DOMAIN_LABEL_RE.test(label));
}

export function validateMailAccountConfig(input: unknown): MailResult<MailAccountConfig> {
  const row = asRecord(input);
  if (!row) return fail("Mail account config must be an object.");
  if (!isMailPresetId(row.preset)) {
    return fail('Unknown mail preset: expected "qq", "foxmail", "163", "gmail" or "outlook".');
  }
  if (!isValidEmailAddress(row.address)) {
    return fail("Invalid email address.");
  }
  if (typeof row.secret !== "string" || row.secret.trim() === "") {
    return fail("Mail secret (authorization code) is required.");
  }
  if (CONTROL_CHARS.test(row.secret)) {
    return fail("Mail secret contains control characters.");
  }
  if (row.secret.length > MAX_SECRET_CHARS) {
    return fail(`Mail secret must be at most ${MAX_SECRET_CHARS} characters.`);
  }
  return {
    ok: true,
    value: {
      preset: row.preset,
      address: row.address.trim(),
      secret: row.secret,
    },
  };
}

function validateAddressList(
  value: unknown,
  field: string,
  required: boolean,
): MailResult<string[] | undefined> {
  if (value === undefined || value === null) {
    return required ? fail(`"${field}" is required and must contain at least one email address.`) : { ok: true, value: undefined };
  }
  if (!Array.isArray(value)) return fail(`"${field}" must be an array of email addresses.`);
  if (value.length === 0) {
    return required ? fail(`"${field}" must contain at least one email address.`) : { ok: true, value: undefined };
  }
  if (value.length > MAX_RECIPIENTS_PER_FIELD) {
    return fail(`"${field}" must contain at most ${MAX_RECIPIENTS_PER_FIELD} recipients.`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (!isValidEmailAddress(item)) return fail(`"${field}" contains an invalid email address.`);
    out.push((item as string).trim());
  }
  return { ok: true, value: out };
}

function validateAttachment(raw: unknown, index: number): MailResult<SendAttachment> {
  const row = asRecord(raw);
  if (!row) return fail(`Attachment #${index + 1} must be an object.`);

  if (typeof row.filename !== "string") return fail(`Attachment #${index + 1} needs a filename.`);
  const filename = row.filename.trim();
  if (filename === "" || filename.length > MAX_ATTACHMENT_FILENAME_CHARS) {
    return fail(`Attachment #${index + 1} filename must be 1-${MAX_ATTACHMENT_FILENAME_CHARS} characters.`);
  }
  if (CONTROL_CHARS.test(filename) || /[\\/]/.test(filename) || filename === "." || filename === "..") {
    return fail(`Attachment #${index + 1} filename must be a plain file name without path separators.`);
  }

  const hasPath = row.path !== undefined && row.path !== null;
  const hasContent = row.content !== undefined && row.content !== null;
  if (hasPath === hasContent) {
    return fail(`Attachment #${index + 1} must set exactly one of "path" or "content".`);
  }

  const out: SendAttachment = { filename };
  if (hasPath) {
    if (typeof row.path !== "string") return fail(`Attachment #${index + 1} path must be a string.`);
    // Keep the exact spelling: trimming here made SMTP read a different file than the approval
    // fingerprint checked when a file name ends or begins with whitespace.
    const filePath = row.path;
    if (filePath.trim() === "" || filePath.length > MAX_ATTACHMENT_PATH_CHARS || CONTROL_CHARS.test(filePath)) {
      return fail(`Attachment #${index + 1} path is invalid.`);
    }
    out.path = filePath;
  } else {
    if (typeof row.content !== "string") return fail(`Attachment #${index + 1} content must be base64 text.`);
    const compact = row.content.replace(/\s+/g, "");
    if (compact === "") return fail(`Attachment #${index + 1} content is empty.`);
    if (compact.length > MAX_ATTACHMENT_BASE64_CHARS) {
      return fail(`Attachment #${index + 1} content is too large.`);
    }
    if (!BASE64_RE.test(compact)) {
      return fail(`Attachment #${index + 1} content is not valid base64.`);
    }
    out.content = compact;
  }

  if (row.contentType !== undefined && row.contentType !== null) {
    if (typeof row.contentType !== "string") return fail(`Attachment #${index + 1} contentType must be a string.`);
    const contentType = row.contentType.trim();
    if (contentType.length === 0 || contentType.length > 255 || !CONTENT_TYPE_RE.test(contentType)) {
      return fail(`Attachment #${index + 1} contentType is invalid.`);
    }
    out.contentType = contentType;
  }
  return { ok: true, value: out };
}

/** Validate an outbound message before it reaches SMTP. Never echoes secret data. */
export function validateSendInput(input: unknown): MailResult<SendMailInput> {
  const row = asRecord(input);
  if (!row) return fail("Mail input must be an object.");

  const to = validateAddressList(row.to, "to", true);
  if (!to.ok) return to;
  const cc = validateAddressList(row.cc, "cc", false);
  if (!cc.ok) return cc;
  const bcc = validateAddressList(row.bcc, "bcc", false);
  if (!bcc.ok) return bcc;

  if (typeof row.subject !== "string") return fail("Subject is required.");
  const subject = row.subject.trim();
  if (subject === "") return fail("Subject must not be empty.");
  if (subject.length > MAX_SUBJECT_CHARS) return fail(`Subject must be at most ${MAX_SUBJECT_CHARS} characters.`);
  if (/[\r\n]/.test(row.subject) || CONTROL_CHARS.test(subject)) {
    return fail("Subject must not contain line breaks or control characters.");
  }

  let text: string | undefined;
  if (row.text !== undefined && row.text !== null) {
    if (typeof row.text !== "string") return fail('"text" must be a string.');
    if (row.text.length > MAX_BODY_CHARS) return fail('"text" is too large.');
    text = row.text;
  }
  let html: string | undefined;
  if (row.html !== undefined && row.html !== null) {
    if (typeof row.html !== "string") return fail('"html" must be a string.');
    if (row.html.length > MAX_BODY_CHARS) return fail('"html" is too large.');
    html = row.html;
  }
  if ((text ?? "").length === 0 && (html ?? "").length === 0) {
    return fail('Either "text" or "html" body is required.');
  }

  let attachments: SendAttachment[] | undefined;
  if (row.attachments !== undefined && row.attachments !== null) {
    if (!Array.isArray(row.attachments)) return fail('"attachments" must be an array.');
    if (row.attachments.length > MAX_ATTACHMENTS) {
      return fail(`At most ${MAX_ATTACHMENTS} attachments are allowed.`);
    }
    const out: SendAttachment[] = [];
    for (const [index, item] of row.attachments.entries()) {
      const parsed = validateAttachment(item, index);
      if (!parsed.ok) return parsed;
      out.push(parsed.value);
    }
    attachments = out;
  }

  const value: SendMailInput = {
    to: to.value as string[],
    subject,
  };
  if (cc.value !== undefined) value.cc = cc.value;
  if (bcc.value !== undefined) value.bcc = bcc.value;
  if (text !== undefined) value.text = text;
  if (html !== undefined) value.html = html;
  if (attachments !== undefined) value.attachments = attachments;
  return { ok: true, value };
}

/** Mailbox name (defaults to INBOX); rejects controls to keep IMAP commands well-formed. */
export function validateMailboxName(value: unknown): MailResult<string> {
  if (value === undefined || value === null) return { ok: true, value: "INBOX" };
  if (typeof value !== "string") return fail("mailbox must be a string.");
  const mailbox = value.trim();
  if (mailbox === "") return { ok: true, value: "INBOX" };
  if (mailbox.length > MAX_MAILBOX_CHARS || CONTROL_CHARS.test(mailbox)) {
    return fail("mailbox name is invalid.");
  }
  return { ok: true, value: mailbox };
}

/** Positive integer UID. */
export function validateUid(value: unknown): MailResult<number> {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return fail("uid must be a positive integer.");
  }
  return { ok: true, value };
}
