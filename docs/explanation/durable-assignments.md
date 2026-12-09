# Durable assignments

A team lead who sends a worker a task with `expectsResult: true` expects a `report_result` back. Nemo saves each such task as an assignment in its SQLite database, so reminders and escalation continue across restarts and never depend on a timer.

## Context

Nemo used to remember these tasks in memory and send one reminder when the worker's turn ended. A restart forgot every open task, and a worker that ignored the reminder, failed its turn, or was stopped left the lead waiting without a word. A periodic sweep could have fixed that, but a sweep adds a clock to reason about and delivers notices when nothing has happened. Nemo instead reacts to the events themselves.

## Design

An assignment has a status: `open`, `turn_done`, `failed`, `reported`, `escalated` or `closed`. It also keeps its reminder count, the last failure it reported, and a short excerpt of the task. Nemo saves each change before it delivers the reminder or notice, so a restart cannot send either twice.

| Event | What happens |
| --- | --- |
| The lead's `send_message` with `expectsResult` is accepted, or its delivery is uncertain | Nemo saves an `open` assignment. A delivery that definitely failed saves none. |
| The worker turn that consumed the task ends and the worker is idle | The assignment becomes `turn_done` and Nemo sends reminder 1: "Your assigned task turn is complete. Report your result or blocker to your lead now using `report_result`." |
| A later worker turn ends, the worker is idle, and the assignment is still unreported | Nemo sends another reminder while the count is below `MAX_ASSIGNMENT_REMINDERS` (2). Otherwise the assignment becomes `escalated` and the lead gets one notice: "Worker X finished its turn but hasn't reported after N reminders." |
| The worker turn fails | The assignment becomes `failed` and the lead gets a notice with the safe diagnostic. The same diagnostic for the same assignment is not sent again. A later successful turn follows the reminder rules. |
| The worker is stopped | Its live assignments become `closed` and each lead is told the worker was stopped without a result. |
| Nemo starts | If the worker is missing or stopped, its live assignments close and the lead is told. If the worker is idle, Nemo treats it as a turn that ended without a result, so repeated restarts spend the reminders and then escalate. A working worker is handled when it next goes idle. Recovery sends an ordinary reminder; it does not start a turn just to check. |
| The worker calls `report_result` to the lead | Its live assignments from that lead become `reported` and no more reminders follow. |

Each reminder is a normal input to the worker. Its own turn ends like any other, which is what earns the next reminder. Startup-check turns do not count.

## Trade-offs

- **No waiting.** A worker that never finishes a turn gets no reminder, because nothing has happened. A hung provider is a separate problem the seat's status already shows.
- **Counting turns, not minutes.** Escalation can come quickly when turns are short. Raise `MAX_ASSIGNMENT_REMINDERS` in `src/supervision/assignments.ts` to be more patient.
- **A failed turn is not a final state.** The lead hears about it once, and the worker may still report later.
