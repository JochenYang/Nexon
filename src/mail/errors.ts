/**
 * Error formatting and classification for mail operations.
 *
 * Errors from IMAP/SMTP libraries may echo connection details or even the
 * credential in a server response. Every string that leaves this module is
 * scrubbed of the secret first, then reduced to a short actionable message.
 */

const MAX_DETAIL_CHARS = 400;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Replace every occurrence of the secret (raw or URL-encoded) with `***`. */
export function redactSecret(text: string, secret?: string): string {
  if (secret === undefined || secret === "") return text;
  let out = text.split(secret).join("***");
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) out = out.split(encoded).join("***");
  return out;
}

/** Pull the useful fields out of an IMAP/SMTP/Node error into one line. */
export function errorDetail(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error || asRecord(error)) {
    const row = error as unknown as Record<string, unknown>;
    const parts: string[] = [];
    const message = typeof row.message === "string" ? row.message.trim() : "";
    if (message !== "") parts.push(message);
    const code = typeof row.code === "string" ? row.code : "";
    if (code !== "" && !message.includes(code)) parts.push(`code=${code}`);
    const responseCode = typeof row.responseCode === "number" ? String(row.responseCode) : "";
    if (responseCode !== "" && !message.includes(responseCode)) parts.push(`responseCode=${responseCode}`);
    const serverResponseCode = typeof row.serverResponseCode === "string" ? row.serverResponseCode : "";
    if (serverResponseCode !== "" && !message.includes(serverResponseCode)) {
      parts.push(`serverResponseCode=${serverResponseCode}`);
    }
    const responseText = typeof row.responseText === "string" ? row.responseText.trim() : "";
    if (responseText !== "" && !message.includes(responseText)) parts.push(responseText);
    const reason = typeof row.reason === "string" ? row.reason.trim() : "";
    if (reason !== "" && !message.includes(reason)) parts.push(reason);
    if (parts.length > 0) return parts.join("; ");
  }
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/** `scope: detail`, with the secret removed and the detail bounded. */
export function formatMailError(scope: string, error: unknown, secret?: string): string {
  const detail = redactSecret(errorDetail(error), secret).slice(0, MAX_DETAIL_CHARS).trim();
  return detail === "" ? scope : `${scope}: ${detail}`;
}

function errorField(error: unknown, field: string): string {
  const row = asRecord(error);
  if (!row) return "";
  const value = row[field];
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

/**
 * Group a connection failure into a readable reason without throwing. Covers the
 * common offline cases: bad authorization code, IMAP service disabled, network
 * unreachable, TLS/certificate failure. Anything else keeps the scrubbed detail.
 */
export function classifyConnectionError(error: unknown, secret?: string): string {
  const detailRaw = errorDetail(error);
  const code = errorField(error, "code").toUpperCase();
  const serverCode = errorField(error, "serverResponseCode").toUpperCase();
  const responseCode = errorField(error, "responseCode");
  const responseText = errorField(error, "responseText");
  const haystack = `${code} ${serverCode} ${responseCode} ${responseText} ${detailRaw}`;
  const authenticationFailed = asRecord(error)?.authenticationFailed === true;

  const isAuth =
    authenticationFailed ||
    code === "EAUTH" ||
    code === "AUTHENTICATIONFAILED" ||
    code === "AUTHORIZATIONFAILED" ||
    responseCode === "535" ||
    /authentication\s*(failed|failure)|authorization\s*failed|invalid\s+credentials|invalid\s+login|login\s+failed|bad\s+credentials|password\s+(is\s+)?(incorrect|invalid)|auth(?:enticate)?\s+failed|授权码|密码错误|登录失败/i.test(
      haystack,
    );
  if (isAuth) {
    return appendDetail("授权码或密码无效，请确认使用的是邮箱授权码而非登录密码", detailRaw, secret);
  }

  if (
    /imap\s+(?:is\s+)?(?:not\s+enabled|disabled|closed|off)|imap\s+service\s+(?:is\s+)?(?:not\s+enabled|disabled)|(?:not\s+enabled|disabled)\s*[:\-]?\s*imap|未开启\s*imap|imap\s*未开启|未启用\s*imap/i.test(
      haystack,
    )
  ) {
    return appendDetail("IMAP 服务未开启，请在邮箱设置中开启 IMAP/SMTP 服务", detailRaw, secret);
  }

  if (
    /^(?:ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS_CERT)/i.test(code) ||
    /certificate|self[- ]signed|tls\s+handshake|ssl\s+handshake|unable to verify/i.test(detailRaw)
  ) {
    return appendDetail("TLS/SSL 握手或证书校验失败", detailRaw, secret);
  }

  if (
    [
      "ECONNREFUSED",
      "ECONNRESET",
      "ENOTFOUND",
      "EAI_AGAIN",
      "ETIMEDOUT",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "ECONNECT",
      "ESOCKET",
      "ECONNECTION",
      "CONNECT_TIMEOUT",
      "GREETING_TIMEOUT",
      "ETIMEOUT",
    ].includes(code) ||
    /getaddrinfo|timed?\s*out|timeout|network\s+is\s+unreachable|connect\s+econnrefused|无法连接/i.test(detailRaw)
  ) {
    return appendDetail("网络不通或无法连接到邮件服务器", detailRaw, secret);
  }

  return appendDetail("连接邮件服务器失败", detailRaw, secret);
}

function appendDetail(label: string, detailRaw: string, secret?: string): string {
  const detail = redactSecret(detailRaw, secret).slice(0, MAX_DETAIL_CHARS).trim();
  return detail === "" ? label : `${label}（${detail}）`;
}
