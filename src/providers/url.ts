/**
 * Endpoint paths shared by the provider adapters.
 *
 * Anthropic serves both Messages and the model list under `/v1`. Most gateway
 * presets store the base without that segment (`https://open.bigmodel.cn/api/anthropic`),
 * while the official base already carries it (`https://api.anthropic.com/v1`).
 * Appending it only when absent keeps both correct, so every caller that builds
 * an Anthropic URL goes through this one function instead of repeating the rule.
 */
export function anthropicBaseUrl(apiBase: string): string {
  const base = apiBase.replace(/\/+$/, "");
  return /\/v1$/.test(base) ? base : `${base}/v1`;
}
