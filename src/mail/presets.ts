/**
 * Built-in mail provider presets.
 *
 * Presets use implicit TLS on the standard ports (993 / 465) unless declared
 * otherwise (Outlook SMTP uses 587 with STARTTLS). QQ and Foxmail share the same
 * endpoints; Foxmail addresses are full QQ mail addresses too, so the login name
 * is always the full address. Authorization codes, not account passwords, are
 * required by these providers — the caller stores that code as the account
 * secret and passes it in.
 */

export type MailPresetId = "qq" | "foxmail" | "163" | "gmail" | "outlook";

export interface MailPresetEndpoint {
  host: string;
  port: number;
  secure: boolean;
}

export interface MailPreset {
  id: MailPresetId;
  label: { "zh-CN": string; en: string };
  imap: MailPresetEndpoint;
  smtp: MailPresetEndpoint;
  /**
   * NetEase 163 rejects mailbox commands until the client sends an IMAP ID
   * command after login. ImapFlow sends ID from `clientInfo` during connect.
   */
  needsImapId: boolean;
}

export const MAIL_PRESETS: Readonly<Record<MailPresetId, MailPreset>> = Object.freeze({
  qq: Object.freeze({
    id: "qq",
    label: { "zh-CN": "QQ 邮箱", en: "QQ Mail" },
    imap: { host: "imap.qq.com", port: 993, secure: true },
    smtp: { host: "smtp.qq.com", port: 465, secure: true },
    needsImapId: false,
  }),
  foxmail: Object.freeze({
    id: "foxmail",
    label: { "zh-CN": "Foxmail 邮箱", en: "Foxmail" },
    imap: { host: "imap.qq.com", port: 993, secure: true },
    smtp: { host: "smtp.qq.com", port: 465, secure: true },
    needsImapId: false,
  }),
  163: Object.freeze({
    id: "163",
    label: { "zh-CN": "网易 163 邮箱", en: "NetEase 163 Mail" },
    imap: { host: "imap.163.com", port: 993, secure: true },
    smtp: { host: "smtp.163.com", port: 465, secure: true },
    needsImapId: true,
  }),
  gmail: Object.freeze({
    id: "gmail",
    label: { "zh-CN": "Gmail", en: "Gmail" },
    imap: { host: "imap.gmail.com", port: 993, secure: true },
    smtp: { host: "smtp.gmail.com", port: 465, secure: true },
    needsImapId: false,
  }),
  outlook: Object.freeze({
    id: "outlook",
    label: { "zh-CN": "Outlook", en: "Outlook" },
    imap: { host: "outlook.office365.com", port: 993, secure: true },
    smtp: { host: "smtp.office365.com", port: 587, secure: false },
    needsImapId: false,
  }),
});

export const MAIL_PRESET_IDS: readonly MailPresetId[] = Object.freeze(["qq", "foxmail", "163", "gmail", "outlook"]);

export function listMailPresets(): MailPreset[] {
  return MAIL_PRESET_IDS.map((id) => MAIL_PRESETS[id]);
}

export function isMailPresetId(value: unknown): value is MailPresetId {
  return typeof value === "string" && Object.hasOwn(MAIL_PRESETS, value);
}

export function getMailPreset(id: MailPresetId): MailPreset {
  return MAIL_PRESETS[id];
}
