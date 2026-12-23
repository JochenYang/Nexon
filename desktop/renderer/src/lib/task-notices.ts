/** Whether an ended background task still owes the conversation a completion notice. */
export interface TaskNoticeState {
  status: string;
  notified?: boolean;
  delivered?: boolean;
  stopReason?: string;
}

/**
 * True only when the notice is genuinely owed: the task ended, the model neither read the
 * output (`delivered`) nor received the notice (`notified`), and the person did not stop it
 * (a user stop is never announced).
 */
export function taskNoticePending(row: TaskNoticeState): boolean {
  return row.status !== "running"
    && row.notified === false
    && row.delivered !== true
    && row.stopReason !== "stopped_by_user";
}
