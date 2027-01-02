/**
 * SMTP sending for one configured mailbox account.
 *
 * The transport never logs (`logger: false`, `debug: false`), uses implicit TLS
 * on the preset port, and closes in `finally`. Error strings are scrubbed of
 * the secret before being returned.
 */

import { createTransport, type SendMailOptions, type Transporter, type SMTPTransportOptions } from "nodemailer";
import { classifyConnectionError, formatMailError } from "./errors.js";
import { getMailPreset, type MailPreset } from "./presets.js";
import type { MailAccountConfig, MailResult, SendMailInput } from "./types.js";
import { validateMailAccountConfig, validateSendInput } from "./validation.js";

const SMTP_CONNECT_TIMEOUT_MS = 15_000;
const SMTP_GREETING_TIMEOUT_MS = 10_000;
const SMTP_SOCKET_TIMEOUT_MS = 60_000;

export interface SendMailSuccess {
  ok: true;
  messageId?: string;
  response?: string;
  accepted?: string[];
  rejected?: string[];
}

export interface SendMailFailure {
  ok: false;
  error: string;
}

export type SendMailResult = SendMailSuccess | SendMailFailure;

export function smtpTransportOptions(config: MailAccountConfig, preset: MailPreset): SMTPTransportOptions {
  return {
    host: preset.smtp.host,
    port: preset.smtp.port,
    secure: preset.smtp.secure,
    // Non-implicit-TLS presets (Outlook SMTP 587) must upgrade with STARTTLS before AUTH.
    ...(preset.smtp.secure ? {} : { requireTLS: true }),
    auth: { user: config.address, pass: config.secret },
    connectionTimeout: SMTP_CONNECT_TIMEOUT_MS,
    greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    logger: false,
    debug: false,
  };
}

function createSmtpTransport(config: MailAccountConfig, preset: MailPreset): Transporter {
  return createTransport(smtpTransportOptions(config, preset));
}

function buildMessage(config: MailAccountConfig, input: SendMailInput): SendMailOptions {
  const message: SendMailOptions = {
    from: config.address,
    to: input.to,
    subject: input.subject,
  };
  if (input.cc !== undefined) message.cc = input.cc;
  if (input.bcc !== undefined) message.bcc = input.bcc;
  if (input.text !== undefined) message.text = input.text;
  if (input.html !== undefined) message.html = input.html;
  if (input.attachments !== undefined) {
    message.attachments = input.attachments.map((attachment) => ({
      filename: attachment.filename,
      ...(attachment.path !== undefined
        ? { path: attachment.path }
        : { content: attachment.content, encoding: "base64" }),
      ...(attachment.contentType !== undefined ? { contentType: attachment.contentType } : {}),
    }));
  }
  return message;
}

export async function sendMessage(
  cfg: MailAccountConfig,
  input: SendMailInput,
): Promise<SendMailResult> {
  const validatedConfig = validateMailAccountConfig(cfg);
  if (!validatedConfig.ok) return validatedConfig;
  const validatedInput = validateSendInput(input);
  if (!validatedInput.ok) return validatedInput;

  const config = validatedConfig.value;
  const messageInput = validatedInput.value;
  const preset = getMailPreset(config.preset);
  const transport = createSmtpTransport(config, preset);
  try {
    const info = await transport.sendMail(buildMessage(config, messageInput));
    const accepted = Array.isArray(info.accepted) ? [...info.accepted] : [];
    const rejected = Array.isArray(info.rejected) ? [...info.rejected] : [];
    if (accepted.length === 0 && rejected.length > 0) {
      return {
        ok: false,
        error: `SMTP rejected all recipients: ${rejected.join(", ")}`,
      };
    }
    const result: SendMailSuccess = { ok: true };
    if (info.messageId) result.messageId = String(info.messageId);
    if (info.response) result.response = String(info.response);
    result.accepted = accepted;
    result.rejected = rejected;
    return result;
  } catch (err) {
    return { ok: false, error: formatMailError("SMTP send failed", err, config.secret) };
  } finally {
    transport.close();
  }
}

/** Connect + authenticate without sending; used by `testConnection`. */
export async function verifySmtp(cfg: MailAccountConfig): Promise<MailResult<true>> {
  const validated = validateMailAccountConfig(cfg);
  if (!validated.ok) return validated;
  const config = validated.value;
  const preset = getMailPreset(config.preset);
  const transport = createSmtpTransport(config, preset);
  try {
    await transport.verify();
    return { ok: true, value: true };
  } catch (err) {
    return { ok: false, error: classifyConnectionError(err, config.secret) };
  } finally {
    transport.close();
  }
}
