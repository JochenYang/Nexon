/**
 * One normalized reason a turn ended, beside the older `status` string so existing readers keep
 * working. The five values group every status the harness and controller emit.
 */
export type StopReason = "completed" | "cancelled" | "requires_action" | "limit_reached" | "error";

export function stopReasonFor(status: string): StopReason {
  switch (status) {
    case "done":
    case "replied":
    case "completed":
      return "completed";
    case "interrupted":
    case "cancelled":
    case "stopped":
      return "cancelled";
    case "approval":
    case "requires_action":
      return "requires_action";
    case "max_turns":
    case "max_cost":
    case "token_budget":
    case "goal_budget":
    case "stopped_max_turns":
    case "stopped_max_cost":
    case "stopped_token_budget":
    case "limit_reached":
      return "limit_reached";
    default:
      return "error";
  }
}
