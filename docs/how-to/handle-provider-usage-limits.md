# Handle a provider usage limit

When a provider reports that its usage limit is reached, Nemo holds agent messages to that provider's seats until the limit resets and tells Nemo Control once. Nemo never switches a seat to another provider on its own.

## Before you start

You need the dashboard open to see the hold and to clear it early. Nothing else is required; Nemo detects the limit by itself.

## What Nemo does

1. **Recognises the limit.** A failed turn or start whose message is a known usage-limit report (for example Claude Code's "You've hit your limit" or Codex's "You've hit your usage limit"), or a finished turn whose provider plan status is `rejected`, starts a hold. Generic rate limits (HTTP 429), sign-in problems and network errors do not. The recognised wording lives in one table, `USAGE_LIMIT_PATTERNS` in `src/supervision/usage-limit.ts`.
2. **Holds the provider** until its reset time. The reset time comes from the plan's windows, else from the error text ("resets 3pm", "try again in 2 hours"). A relative wait longer than `MAX_USAGE_LIMIT_WAIT_MS` (31 days, in `src/supervision/usage-limit.ts`) or a time that can't be represented counts as no reset time. When neither gives one, the hold lasts `USAGE_LIMIT_RECHECK_MS` (15 minutes, in `src/supervision/provider-hold.ts`), after which Nemo lets agent traffic try the provider again; if it fails again, a new hold starts.
3. **Saves the hold** with the dashboard data, so it survives a restart. Expiry is checked when the hold is read; no timer runs.
4. **Notifies Nemo Control once per hold**, naming the provider, reset time and affected seats. If Nemo Control runs on the held provider, Nemo skips the notice; use the dashboard.
5. **Refuses agent-originated input** to seats on that provider: `send_message` and system notices such as scheduled prompts. The result-reminder nudge to a worker is not blocked. The sender gets "<provider> usage limit reached (resets <time or unknown>); message not delivered. Ask the user whether another model should take over." Nothing is queued, and the refusal counts as a definite non-delivery.
6. **Defers scheduled prompts** instead of failing them: a recurring prompt waits one more interval and a one-shot prompt stays due. A held target never counts toward the three-failure disable.
7. **Allows your messages.** Messages you send from the dashboard still go through, so you can test the provider. A successful turn ends the hold.

## Clear the hold early

1. Open the **Usage** tab in the workspace inspector.
2. Find the provider's card; the amber banner shows the reason and reset time.
3. Choose **Mark available**.

The same action is `POST /api/providers/<provider>/available`. It needs the dashboard session and is not available to paired remote sessions.

## Verify

The banner disappears and agent messages to the provider's seats are accepted again. If the provider is still limited, the next failed turn starts a new hold and Nemo Control is told again.

## Decide on a replacement

If the work cannot wait, change the seat's runtime yourself; see [Change an agent's runtime](change-agent-runtime.md).
