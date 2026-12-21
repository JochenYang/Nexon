/**
 * Capability-based tool suppression: when the model or provider already offers a capability that
 * duplicates a harness tool, that tool is left out of the request instead of being offered twice.
 * Every rule lives in one deterministic table and an absent flag suppresses nothing, so existing
 * sessions keep the same tool surface byte for byte.
 */

export interface ModelCapabilityFlags {
  /** The provider runs web search on its own side for this model. */
  nativeSearch?: boolean;
  /** The model/provider edits files natively, so the harness `edit` tool is redundant. */
  nativeEditing?: boolean;
  /** The model/provider executes code natively, so the harness `code` orchestrator is redundant. */
  nativeCodeExecution?: boolean;
}

export interface CapabilitySuppressionRule {
  capability: keyof ModelCapabilityFlags;
  suppress: readonly string[];
  reason: string;
}

/** Deterministic policy table: the only place a capability decides which tool is hidden. */
export const CAPABILITY_SUPPRESSION_TABLE: readonly CapabilitySuppressionRule[] = [
  { capability: "nativeSearch", suppress: ["websearch"], reason: "provider searches the web natively" },
  { capability: "nativeEditing", suppress: ["edit"], reason: "model edits files natively" },
  { capability: "nativeCodeExecution", suppress: ["code"], reason: "model executes code natively" },
];

export interface CapabilitySuppression {
  tool: string;
  capability: keyof ModelCapabilityFlags;
  reason: string;
}

export interface CapabilitySurfacePlan {
  /** Tools that remain offered, in the input order. */
  tools: string[];
  /** Tools left out by a capability, with the rule that named them. */
  suppressed: CapabilitySuppression[];
}

/** Flags derived from what the resolved model/provider declares today. */
export function capabilityFlagsFromModel(input: {
  nativeSearch?: boolean;
  nativeEditing?: boolean;
  nativeCodeExecution?: boolean;
}): ModelCapabilityFlags {
  return {
    ...(input.nativeSearch === true ? { nativeSearch: true } : {}),
    ...(input.nativeEditing === true ? { nativeEditing: true } : {}),
    ...(input.nativeCodeExecution === true ? { nativeCodeExecution: true } : {}),
  };
}

/** Every tool name suppressed by the active flags, with the rule that suppressed it. */
export function suppressedCapabilities(flags?: ModelCapabilityFlags | null): CapabilitySuppression[] {
  if (!flags) return [];
  const out: CapabilitySuppression[] = [];
  const seen = new Set<string>();
  for (const rule of CAPABILITY_SUPPRESSION_TABLE) {
    if (flags[rule.capability] !== true) continue;
    for (const tool of rule.suppress) {
      if (seen.has(tool)) continue;
      seen.add(tool);
      out.push({ tool, capability: rule.capability, reason: rule.reason });
    }
  }
  return out;
}

/**
 * Apply the table to a concrete tool surface. Unknown tools are kept untouched; a tool suppressed
 * by more than one rule is reported once by the first rule in table order.
 */
export function planCapabilitySurface(
  offered: readonly string[],
  flags?: ModelCapabilityFlags | null,
): CapabilitySurfacePlan {
  const suppressed = suppressedCapabilities(flags);
  const byTool = new Map(suppressed.map((row) => [row.tool, row]));
  const tools: string[] = [];
  const applied: CapabilitySuppression[] = [];
  const seen = new Set<string>();
  for (const tool of offered) {
    const rule = byTool.get(tool);
    if (rule) {
      if (!seen.has(tool)) {
        seen.add(tool);
        applied.push(rule);
      }
      continue;
    }
    tools.push(tool);
  }
  return { tools, suppressed: applied };
}
