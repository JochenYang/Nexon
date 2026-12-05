/**
 * Curated provider templates for the UI's "add provider" picker.
 *
 * The catalogue is a static snapshot of ZCode's built-in provider list:
 * `config/provider/zcode-builtin.json` in the ZCode repository, section
 * `config.providerConfigRules.templateRules` (34 entries, order preserved).
 * It is a snapshot only: it does not follow ZCode's remote config updates, so
 * a new catalogue is picked up by refreshing this file by hand.
 *
 * Static data only: no keys and no network. Protocol values are mapped from
 * ZCode's API types onto the protocols this harness speaks (`anthropic` from
 * `anthropic-messages`, `openai-chat` from `openai-chat-completions`,
 * `openai-responses` from `openai-responses`). `keyUrl` is the console page
 * where the user creates the API key.
 * `logoKey` names an icon owned by the provider (see `desktop/NOTICE.md`);
 * `models` prefills the model list when a profile is created from the
 * template. Account-type ZCode entries (`zhipu-account`, login entitlements)
 * are intentionally absent, as are entries whose API this harness cannot
 * speak.
 */

import type { ProviderProtocol } from "./store.js";

export interface ProviderTemplate {
  /** Stable template id, also usable as a UI key. */
  id: string;
  /** Provider name in the primary catalogue language (zh-CN). */
  name: string;
  /** Provider name as ZCode publishes it for English (en-US). */
  nameEn: string;
  protocol: ProviderProtocol;
  apiBase: string;
  /** Console page for creating an API key; absent when no official page is known. */
  keyUrl?: string;
  /** Key into the renderer's provider icon map. */
  logoKey: string;
  /** Model ids to prefill when creating a profile from this template. */
  models?: string[];
  /** Optional note about plan-only access or regional endpoints. */
  note?: string;
}

export const PROVIDER_TEMPLATES: readonly ProviderTemplate[] = [
  {
    id: "zai-api",
    name: "Z.ai Coding Plan",
    nameEn: "Z.ai Coding Plan",
    protocol: "anthropic",
    apiBase: "https://api.z.ai/api/anthropic",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    logoKey: "zai",
    models: ["GLM-5.3", "GLM-5.3-Flash"],
    note: "Requires a Coding Plan key.",
  },
  {
    id: "zai-standard-api",
    name: "Z.ai API",
    nameEn: "Z.ai API",
    protocol: "openai-chat",
    apiBase: "https://api.z.ai/api/paas/v4",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    logoKey: "zai",
    models: [
      "GLM-5.3", "GLM-5.3-Flash", "glm-5.3-flashx", "GLM-5V-Turbo", "GLM-5.1", "GLM-5.1-Highspeed", "GLM-5",
      "GLM-5-Turbo", "GLM-4.7", "GLM-4.7-FlashX", "GLM-4.7-Flash", "GLM-4.6", "GLM-4.5-Air", "GLM-4.5",
      "GLM-4.6V", "GLM-4.6V-Flash", "GLM-4.6V-FlashX", "GLM-4.1V-Thinking-FlashX", "GLM-4.1V-Thinking-Flash",
      "GLM-4-FlashX-250414", "GLM-4-Flash-250414", "GLM-4V-Flash", "codegeex-4", "charglm-4", "emohaa",
    ],
  },
  {
    id: "bigmodel-api",
    name: "BigModel Coding Plan",
    nameEn: "BigModel Coding Plan",
    protocol: "anthropic",
    apiBase: "https://open.bigmodel.cn/api/anthropic",
    keyUrl: "https://bigmodel.cn/coding-plan/personal/overview",
    logoKey: "bigmodel",
    models: ["GLM-5.3", "GLM-5.3-Flash"],
    note: "Requires a Coding Plan key.",
  },
  {
    id: "bigmodel-standard-api",
    name: "BigModel API",
    nameEn: "BigModel API",
    protocol: "openai-chat",
    apiBase: "https://open.bigmodel.cn/api/paas/v4",
    keyUrl: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
    logoKey: "bigmodel",
    models: [
      "GLM-5.3", "GLM-5.3-Flash", "GLM-5V-Turbo", "GLM-5.1", "GLM-5.1-Highspeed", "GLM-5", "GLM-5-Turbo",
      "GLM-4.7", "GLM-4.7-FlashX", "GLM-4.7-Flash", "GLM-4.6", "GLM-4.5-Air", "GLM-4.5", "GLM-4.6V",
      "GLM-4.6V-Flash", "GLM-4.6V-FlashX", "GLM-4.1V-Thinking-FlashX", "GLM-4.1V-Thinking-Flash",
      "GLM-4-FlashX-250414", "GLM-4-Flash-250414", "GLM-4V-Flash", "codegeex-4", "charglm-4", "emohaa",
    ],
  },

  {
    id: "moonshot-kimi",
    name: "Kimi",
    nameEn: "Kimi",
    protocol: "anthropic",
    apiBase: "https://api.moonshot.cn/anthropic",
    keyUrl: "https://platform.kimi.com/console/api-keys",
    logoKey: "moonshot-kimi",
    models: [
      "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3", "kimi-k2.7-code", "kimi-k2.6",
      "kimi-k2.7-code-highspeed", "k3", "k3-256k",
    ],
  },
  {
    id: "kimi-code-cn",
    name: "Kimi Code（国内）",
    nameEn: "Kimi Code (China)",
    protocol: "openai-chat",
    apiBase: "https://api.kimi.com/coding/v1",
    keyUrl: "https://www.kimi.com/code/console",
    logoKey: "moonshot-kimi",
    models: ["k3.1-pro", "k3.1-pro-highspeed", "k3", "k3-256k", "kimi-for-coding", "kimi-for-coding-highspeed"],
  },
  {
    id: "kimi-code-intl",
    name: "Kimi Code（国际）",
    nameEn: "Kimi Code (International)",
    protocol: "openai-chat",
    apiBase: "https://api.kimi.ai/coding/v1",
    keyUrl: "https://www.kimi.com/code/console",
    logoKey: "moonshot-kimi",
    models: ["k3.1-pro", "k3.1-pro-highspeed", "k3", "k3-256k", "kimi-for-coding", "kimi-for-coding-highspeed"],
  },
  {
    id: "minimax",
    name: "MiniMax",
    nameEn: "MiniMax",
    protocol: "anthropic",
    apiBase: "https://api.minimaxi.com/anthropic",
    keyUrl: "https://platform.minimaxi.com/console/access?tab=api-keys",
    logoKey: "minimax",
    models: [
      "MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-M2.7", "MiniMax-M2.7-highspeed", "MiniMax-M2.5",
      "MiniMax-M2.5-highspeed",
    ],
  },
  {
    id: "minimax-m-plan-cn",
    name: "MiniMax M Plan（中国）",
    nameEn: "MiniMax M Plan (China)",
    protocol: "anthropic",
    apiBase: "https://api.minimax.cn/anthropic",
    keyUrl: "https://platform.minimax.cn/console/plan",
    logoKey: "minimax",
    models: ["MiniMax-M3.1-Flash", "MiniMax-M3.1-Flash-Preview"],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    nameEn: "DeepSeek",
    protocol: "anthropic",
    apiBase: "https://api.deepseek.com/anthropic",
    keyUrl: "https://platform.deepseek.com/api_keys",
    logoKey: "deepseek",
    models: ["deepseek-flash", "deepseek-v4-pro"],
  },
  {
    id: "qwen-alibaba-model-studio-cn",
    name: "阿里云百炼（中国）",
    nameEn: "Alibaba Cloud (China)",
    protocol: "anthropic",
    apiBase: "https://dashscope.aliyuncs.com/apps/anthropic",
    keyUrl: "https://bailian.console.aliyun.com/cn-beijing?tab=model",
    logoKey: "alibaba-model-studio",
    models: [
      "qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.7-flash", "qwen3.6-plus",
      "qwen3.6-flash", "qwen3.5-plus", "qwen3.5-flash", "qwen3-max", "qwen-plus", "qwen-flash",
      "qwen3-vl-plus",
    ],
  },
  {
    id: "qwen-alibaba-model-studio-intl",
    name: "阿里云百炼（国际）",
    nameEn: "Alibaba Cloud (Global)",
    protocol: "openai-chat",
    apiBase: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    keyUrl: "https://modelstudio.console.aliyun.com/ap-southeast-1?tab=dashboard",
    logoKey: "alibaba-model-studio",
    models: [
      "qwen3.8-max", "qwen3.8-flash", "qwen3.8-omni-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.7-flash",
      "qwen3.6-plus", "qwen3.6-flash", "qwen3.5-plus", "qwen3.5-flash", "qwen3-max", "qwen-plus",
      "qwen-flash", "qwen3-vl-plus",
    ],
  },
  {
    id: "qwen-coding-plan-cn",
    name: "阿里云百炼 Coding Plan（中国）",
    nameEn: "Alibaba Coding Plan (China)",
    protocol: "openai-chat",
    apiBase: "https://coding.dashscope.aliyuncs.com/v1",
    keyUrl: "https://bailian.console.aliyun.com/cn-beijing/?tab=coding-plan",
    logoKey: "alibaba-model-studio",
    models: ["qwen3.7-plus"],
  },
  {
    id: "qwen-token-plan-team-cn",
    name: "阿里云百炼 Token Plan 团队版（中国）",
    nameEn: "Alibaba Token Plan Team (China)",
    protocol: "openai-chat",
    apiBase: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    keyUrl: "https://bailian.console.aliyun.com/",
    logoKey: "alibaba-model-studio",
    models: ["qwen3.8-max", "qwen3.8-flash"],
  },
  {
    id: "xiaomi-mimo",
    name: "Xiaomi MiMo API",
    nameEn: "Xiaomi MiMo API",
    protocol: "anthropic",
    apiBase: "https://api.xiaomimimo.com/anthropic",
    keyUrl: "https://platform.xiaomimimo.com/",
    logoKey: "xiaomi-mimo",
    models: ["mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.5-pro", "mimo-v2.5"],
  },
  {
    id: "xiaomi-mimo-token-plan",
    name: "Xiaomi MiMo Token Plan",
    nameEn: "Xiaomi MiMo Token Plan",
    protocol: "anthropic",
    apiBase: "https://token-plan-cn.xiaomimimo.com/anthropic",
    keyUrl: "https://platform.xiaomimimo.com/",
    logoKey: "xiaomi-mimo",
    models: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
  },
  {
    id: "tencent-tokenhub-cn",
    name: "腾讯 TokenHub 广州 API（中国站）",
    nameEn: "Tencent TokenHub Guangzhou API (China account)",
    protocol: "openai-chat",
    apiBase: "https://tokenhub.tencentmaas.com/v1",
    keyUrl: "https://console.cloud.tencent.com/tokenhub",
    logoKey: "tencent-cloud",
    models: ["hy3", "hy4-preview"],
  },
  {
    id: "tencent-tokenhub-intl",
    name: "腾讯 TokenHub 新加坡 API（中国站）",
    nameEn: "Tencent TokenHub Singapore API (China account)",
    protocol: "openai-chat",
    apiBase: "https://tokenhub-intl.tencentmaas.com/v1",
    keyUrl: "https://console.cloud.tencent.com/tokenhub",
    logoKey: "tencent-cloud",
    models: ["hy3", "hy4-preview"],
  },
  {
    id: "volcengine-ark",
    name: "火山方舟 API",
    nameEn: "Volcano Ark API",
    protocol: "anthropic",
    apiBase: "https://ark.cn-beijing.volces.com/api/compatible",
    keyUrl: "https://ark.volcengine.com/region:cn-beijing/apikey",
    logoKey: "volcengine",
    models: [
      "doubao-seed-evolving", "doubao-seed-2-1-pro-260915", "doubao-seed-2-1-lite-260915",
      "doubao-seed-2-1-turbo-260628",
    ],
  },
  {
    id: "volcengine-coding-plan",
    name: "火山方舟 Coding Plan",
    nameEn: "Volcano Ark Coding Plan",
    protocol: "anthropic",
    apiBase: "https://ark.cn-beijing.volces.com/api/coding",
    keyUrl: "https://ark.volcengine.com/region:cn-beijing",
    logoKey: "volcengine",
    models: ["doubao-seed-2.1-pro", "doubao-seed-2.1-lite"],
  },
  {
    id: "volcengine-agent-plan",
    name: "火山方舟 Agent Plan",
    nameEn: "Volcano Ark Agent Plan",
    protocol: "anthropic",
    apiBase: "https://ark.cn-beijing.volces.com/api/plan",
    keyUrl: "https://ark.volcengine.com/region:cn-beijing",
    logoKey: "volcengine",
    models: ["doubao-seed-2.1-pro", "doubao-seed-2.1-lite"],
  },
  {
    id: "stepfun",
    name: "阶跃星辰 API",
    nameEn: "StepFun API",
    protocol: "anthropic",
    apiBase: "https://api.stepfun.com",
    keyUrl: "https://platform.stepfun.com/interface-key",
    logoKey: "stepfun",
    models: ["step-5-preview", "step-3.7-flash"],
  },
  {
    id: "stepfun-step-plan",
    name: "阶跃星辰 Step Plan",
    nameEn: "StepFun Step Plan",
    protocol: "anthropic",
    apiBase: "https://api.stepfun.com/step_plan",
    keyUrl: "https://platform.stepfun.com/interface-key",
    logoKey: "stepfun",
    models: ["step-5-preview", "step-3.7-flash"],
  },
  {
    id: "openai",
    name: "OpenAI",
    nameEn: "OpenAI",
    protocol: "openai-responses",
    apiBase: "https://api.openai.com/v1",
    keyUrl: "https://platform.openai.com/api-keys",
    logoKey: "openai",
    models: [
      "gpt-6-astra", "gpt-5.6-terra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.6-sol",
      "gpt-5.6-luna", "gpt-5.6", "gpt-5.4", "gpt-5.4-pro", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.3-codex",
    ],
  },
  {
    id: "anthropic",
    name: "Anthropic",
    nameEn: "Anthropic",
    protocol: "anthropic",
    apiBase: "https://api.anthropic.com/v1",
    keyUrl: "https://console.anthropic.com/settings/keys",
    logoKey: "anthropic",
    models: [
      "claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5",
      "claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5-20251001",
    ],
  },
  {
    id: "xai",
    name: "xAI",
    nameEn: "xAI",
    protocol: "openai-responses",
    apiBase: "https://api.x.ai/v1",
    keyUrl: "https://console.x.ai",
    logoKey: "xai",
    models: ["grok-build-0.1", "grok-4.7", "grok-4.6", "grok-4.3"],
  },
  {
    id: "siliconflow-cn",
    name: "硅基流动 API（中国）",
    nameEn: "SiliconFlow API (China)",
    protocol: "openai-chat",
    apiBase: "https://api.siliconflow.cn/v1",
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
    logoKey: "siliconflow",
    models: ["zai-org/GLM-5.3", "deepseek-ai/DeepSeek-V4-Flash", "moonshotai/Kimi-K2.7-Code"],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    nameEn: "OpenRouter",
    protocol: "anthropic",
    apiBase: "https://openrouter.ai/api",
    keyUrl: "https://openrouter.ai/keys",
    logoKey: "openrouter",
    models: [
      "minimax/minimax-m3.1-flash", "moonshotai/kimi-k3.1-pro", "anthropic/claude-fable-5.1", "openai/gpt-6-astra",
      "deepseek/deepseek-v4-pro", "moonshotai/kimi-k3", "z-ai/glm-5.3", "qwen/qwen3.8-max", "minimax/minimax-m3",
      "openai/gpt-6.1-sol", "openai/gpt-6-luna", "anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5",
      "anthropic/claude-haiku-5.5", "x-ai/grok-4.7", "z-ai/glm-5.3-flashx", "xiaomi/mimo-v2.6-pro",
      "xiaomi/mimo-v2.6-flash", "openai/gpt-5.6-sol", "anthropic/claude-opus-5", "xiaomi/mimo-v2.5-pro",
      "x-ai/grok-4.6", "deepseek/deepseek-v4.1-flash", "qwen/qwen3.8-max-0902", "openai/gpt-5.6-terra",
      "openai/gpt-5.6-luna", "openai/gpt-5.6", "openai/gpt-5.4", "openai/gpt-5.4-pro", "openai/gpt-5.4-mini",
      "openai/gpt-5.4-nano", "openai/gpt-5.3-codex", "anthropic/claude-sonnet-5", "anthropic/claude-haiku-4.5",
      "anthropic/claude-opus-4.8", "anthropic/claude-opus-4.7", "anthropic/claude-opus-4.6",
      "anthropic/claude-opus-4.5", "anthropic/claude-sonnet-4.6", "anthropic/claude-sonnet-4.5",
      "deepseek/deepseek-v4-flash", "moonshotai/kimi-k2.7-code", "moonshotai/kimi-k2.6", "moonshotai/kimi-k2.5",
      "z-ai/glm-5.3-flash", "z-ai/glm-5.2", "z-ai/glm-5.1", "z-ai/glm-5v-turbo", "z-ai/glm-5", "z-ai/glm-5-turbo",
      "z-ai/glm-4.7", "z-ai/glm-4.7-flash", "z-ai/glm-4.6", "z-ai/glm-4.6v", "z-ai/glm-4.5-air", "z-ai/glm-4.5",
      "qwen/qwen3.8-flash", "qwen/qwen3.7-max", "qwen/qwen3.7-plus", "qwen/qwen3.7-flash", "qwen/qwen3.6-plus",
      "qwen/qwen3.6-flash", "qwen/qwen3.5-plus-20260420", "qwen/qwen3-vl-plus", "qwen/qwen3-vl-flash",
      "minimax/minimax-m2.7", "minimax/minimax-m2.5", "xiaomi/mimo-v2.5", "x-ai/grok-build-0.1", "x-ai/grok-4.3",
    ],
  },
  {
    id: "opencode-go-responses",
    name: "OpenCode Go (Responses)",
    nameEn: "OpenCode Go (Responses)",
    protocol: "openai-responses",
    apiBase: "https://opencode.ai/zen/go/v1",
    keyUrl: "https://opencode.ai/auth",
    logoKey: "opencode",
    models: ["gpt-6-luna", "grok-4.7", "gpt-5.6-luna", "grok-4.6"],
  },
  {
    id: "opencode-go-messages",
    name: "OpenCode Go (Anthropic)",
    nameEn: "OpenCode Go (Anthropic)",
    protocol: "anthropic",
    apiBase: "https://opencode.ai/zen/go/v1",
    keyUrl: "https://opencode.ai/auth",
    logoKey: "opencode",
    models: [
      "minimax-m3", "qwen3.8-max", "qwen3.8-flash", "claude-haiku-5-5", "minimax-m2.7", "minimax-m2.5",
      "qwen3.7-max", "qwen3.7-plus", "qwen3.6-plus",
    ],
  },
  {
    id: "opencode-go-chat",
    name: "OpenCode Go (Chat)",
    nameEn: "OpenCode Go (Chat)",
    protocol: "openai-chat",
    apiBase: "https://opencode.ai/zen/go/v1",
    keyUrl: "https://opencode.ai/auth",
    logoKey: "opencode",
    models: [
      "minimax-m3.1-flash", "kimi-k3.1-pro", "glm-5.3-flash", "glm-5.3", "kimi-k3", "kimi-k2.7-code",
      "deepseek-v4.1-flash", "deepseek-v4-pro", "mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.5", "mimo-v2.5-pro",
      "glm-5.2", "glm-5.1", "kimi-k2.6", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "hy4-preview", "hy3",
    ],
  },
  {
    id: "opencode-zen-responses",
    name: "OpenCode Zen (Responses)",
    nameEn: "OpenCode Zen (Responses)",
    protocol: "openai-responses",
    apiBase: "https://opencode.ai/zen/v1",
    keyUrl: "https://opencode.ai/auth",
    logoKey: "opencode",
    models: [
      "gpt-6-astra", "gpt-6.1-sol", "gpt-6-luna", "grok-4.7", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
      "gpt-5.5", "gpt-5.5-pro", "gpt-5.4", "gpt-5.4-pro", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.3-codex",
      "gpt-5.3-codex-spark", "gpt-5.2", "gpt-5.1",
    ],
  },
  {
    id: "opencode-zen-messages",
    name: "OpenCode Zen (Anthropic)",
    nameEn: "OpenCode Zen (Anthropic)",
    protocol: "anthropic",
    apiBase: "https://opencode.ai/zen/v1",
    keyUrl: "https://opencode.ai/auth",
    logoKey: "opencode",
    models: [
      "claude-fable-5-1", "qwen3.7-max", "qwen3.6-plus", "qwen3.5-plus", "claude-opus-5-5", "claude-sonnet-5-5",
      "claude-haiku-5-5", "claude-fable-5", "claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5",
      "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-5", "claude-sonnet-4-6",
      "claude-sonnet-4-5", "qwen3.7-plus",
    ],
  },
  {
    id: "opencode-zen-chat",
    name: "OpenCode Zen (Chat)",
    nameEn: "OpenCode Zen (Chat)",
    protocol: "openai-chat",
    apiBase: "https://opencode.ai/zen/v1",
    keyUrl: "https://opencode.ai/auth",
    logoKey: "opencode",
    models: [
      "kimi-k3", "minimax-m3", "deepseek-v4-pro", "glm-5.2", "big-pickle", "mimo-v2.5-free", "hy3-free",
      "ling-3.0-flash-fin-free", "nemotron-3-ultra-free", "muse-spark-1.2-contributor-free",
      "mimo-v2.6-flash-free", "minimax-m2.7", "deepseek-v4-flash", "glm-5.1", "nemotron-3.5-lightning-free",
    ],
  },
];
