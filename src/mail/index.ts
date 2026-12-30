/**
 * Mail adapter entry point.
 *
 * The adapter is pure with respect to credentials: callers read the account
 * secret from the credential store (`connector:<instanceId>`) and pass it in
 * as `cfg.secret`. No function here touches the credential store, logs the
 * secret, or throws — failures come back as `{ ok: false, error }`.
 */

import { verifyImap } from "./imap.js";
import { verifySmtp } from "./smtp.js";
import type { MailAccountConfig, MailResult } from "./types.js";
import { validateMailAccountConfig } from "./validation.js";

export * from "./presets.js";
export * from "./types.js";
export * from "./imap.js";
export * from "./smtp.js";
export { classifyConnectionError, errorDetail, formatMailError, redactSecret } from "./errors.js";
export {
  isValidEmailAddress,
  validateMailAccountConfig,
  validateMailboxName,
  validateSendInput,
  validateUid,
} from "./validation.js";

export interface ConnectionTestResult {
  imap: boolean;
  smtp: boolean;
}

/**
 * Probe IMAP (connect + logout) and SMTP (verify). Never throws; the error is
 * a readable classification such as an invalid authorization code, IMAP not
 * enabled, or network unreachable, with the secret scrubbed.
 */
export async function testConnection(cfg: MailAccountConfig): Promise<MailResult<ConnectionTestResult>> {
  const validated = validateMailAccountConfig(cfg);
  if (!validated.ok) return validated;

  const config = validated.value;
  const [imap, smtp] = await Promise.all([verifyImap(config), verifySmtp(config)]);
  if (imap.ok && smtp.ok) {
    return { ok: true, value: { imap: true, smtp: true } };
  }
  const reasons: string[] = [];
  if (!imap.ok) reasons.push(`IMAP：${imap.error}`);
  if (!smtp.ok) reasons.push(`SMTP：${smtp.error}`);
  return { ok: false, error: reasons.join("；") };
}
