// Default index options. The host passes a complete config object to the
// indexer (its settings merged over these defaults); this module only holds the
// defaults and the budget bounds so the engine and the host agree on them
// without reading any file or environment variable.

export const DEFAULT_CONFIG = Object.freeze({
  autoIndex: true,
  minFilesToAutoIndex: 30,
  maxFiles: 30000,
  exclude: [],
  languages: null, // null = every language pack
  defaultBudgetTokens: Object.freeze({ lookup: 1500, map: 1200 }),
  frontload: false,
  maxIdleDays: 90,
  maxTotalMB: 0,
});

// Budget range of the tools; a default outside it could never be used.
export const BUDGET_TOKENS_MIN = 200;
export const BUDGET_TOKENS_MAX = 4000;
