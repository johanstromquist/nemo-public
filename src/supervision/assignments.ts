import type { AssignmentRecord } from "../types.js";

/**
 * Reminders a worker gets for one assignment before Nemo escalates to the assigner. The first reminder follows the turn that
 * consumed the task; each later turn that ends without a result earns one more until this count is reached, and the next such
 * turn escalates. This is the tunable: raise it to be more patient, lower it to escalate sooner. Counts events, never time.
 */
export const MAX_ASSIGNMENT_REMINDERS = 2;

/** Longest task excerpt kept on an assignment for notices. */
export const ASSIGNMENT_TASK_EXCERPT_LENGTH = 120;

/** Text of every reminder: a normal input to the worker. */
export const ASSIGNMENT_REMINDER_TEXT = "Your assigned task turn is complete. Report your result or blocker to your lead now using report_result.";

/*
 * What each event does to a worker's assignments. Every transition is triggered by the event itself (no timers or sweeps) and is
 * saved before any notice or reminder is delivered, so a restart can never repeat one.
 *
 * | Event | Effect |
 * | --- | --- |
 * | send_message with expectsResult accepted (or delivery uncertain) | Assignment is created as `open`. A delivery that definitely failed creates none. |
 * | Worker turn that consumed the task ends, worker idle | `open` becomes `turn_done`; reminder 1 is sent. |
 * | A later worker turn ends, worker idle, still unreported | Another reminder while the count is below MAX_ASSIGNMENT_REMINDERS; otherwise `escalated` and the assigner is told once. |
 * | Worker turn fails | `failed`; the assigner is told once per distinct diagnostic. A later successful turn follows the reminder rules. |
 * | Worker stopped | Live assignments become `closed`; each assigner is told once that the worker stopped without a result. |
 * | Runner restart | Worker missing or stopped: `closed` and the assigner is told. Worker idle: handled as a turn that ended without a result, so repeated restarts escalate. A working worker is handled when it next goes idle. |
 * | Worker calls report_result to the assigner | Its live assignments from that assigner become `reported`; no more reminders. |
 */

/** Splits a worker's live assignments into those owed another reminder and those that must escalate. */
export function planAssignmentReminders(assignments: readonly AssignmentRecord[]): { remind: AssignmentRecord[]; escalate: AssignmentRecord[] } {
  const remind: AssignmentRecord[] = []; const escalate: AssignmentRecord[] = [];
  for (const assignment of assignments) (assignment.reminderCount < MAX_ASSIGNMENT_REMINDERS ? remind : escalate).push(assignment);
  return { remind, escalate };
}

/** Condenses task text to a one-line excerpt for notices. */
export function assignmentTaskExcerpt(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > ASSIGNMENT_TASK_EXCERPT_LENGTH ? `${line.slice(0, ASSIGNMENT_TASK_EXCERPT_LENGTH - 1)}…` : line;
}
