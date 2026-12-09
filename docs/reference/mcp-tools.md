# Nemo MCP tools

Nemo exposes these tools to its agents through the local `nemo` MCP server. Each call is authenticated as the calling Nemo agent. Successful results are returned as MCP text; object results are JSON text, except where a tool documents fixed success text. Failures are returned with `isError: true` and a text message. Permissions below are enforced by Nemo in addition to the tool schema.

## `list_agents`

### Inputs

None.

### Result

Returns the agents visible to the caller. Nemo Control sees all agents. Other agents see themselves, their supervisor, and their teammates. Each record also reports `effortMode` (`auto` or `fixed`), the `effortCap` in force (or null), and `effortAboveCapByUser` when a level you set exceeds the cap. An Auto seat's record shows the level it runs at as `autoEffort`. The returned `parentId` is derived from the hierarchy. Leads report to Nemo Control, and workers report to their current team lead. A seat without a supervisor has a null `parentId`.

### Errors

An unknown calling identity or failed local-service request returns an MCP error.

### Example

Call with `{}` to inspect the caller's visible agents.

## `list_channels`

### Inputs

None.

### Result

Returns visible teams with `leadId` and `memberIds`. Nemo Control sees all teams; other agents see their own team.

### Errors

An unknown calling identity or failed local-service request returns an MCP error.

### Example

Call with `{}` before assigning an agent within a team.

## `create_team`

### Inputs

- `name` (string): nonblank team name. Leading and trailing whitespace is removed. The resulting name must be unique.

### Result

Returns the created team record.

### Errors

Only command-enabled Nemo Control may create a team. Blank names and names already in use return an MCP error.

### Example

Call with `{"name":"Research"}`.

## `set_team_lead`

### Inputs

- `teamId` (string): existing team ID.
- `agentId` (string): agent to assign as lead.

### Result

Returns the updated team and member IDs. Replacing a lead demotes the previous lead and makes the new lead the supervisor of all workers in the team.

### Errors

Only command-enabled Nemo Control may assign a lead. The selected agent must be a non-master member of the team; an unknown team or agent returns an MCP error.

### Example

Call with `{"teamId":"<team-id>","agentId":"<agent-id>"}`.

## `set_agent_team`

### Inputs

- `agentId` (string): agent to move.
- `teamId` (string or null): destination team, or `null` to remove the agent from a team.

### Result

Returns the updated agent record. A worker immediately reports to the destination team lead, if there is one. Removing the worker from its team clears its supervisor.

### Errors

Only command-enabled Nemo Control may move agents. Nemo Control cannot be moved; a current lead must be replaced before moving that lead. An unknown destination team returns an MCP error.

### Example

Call with `{"agentId":"<agent-id>","teamId":"<team-id>"}`.

## `spawn_agent`

### Inputs

- `name` (string): nonblank seat name, unique across the installation, including stopped seats. Leading and trailing whitespace is removed. Names are case-sensitive.
- `role` (`lead` or `worker`): the role to create.
- `teamId` (string or null): required team for the new lead or worker.
- `provider` (optional `claude`, `codex`, or `antigravity`): explicit harness override. Omit unless the user authorized the override.
- `workspace` (optional string): explicit workspace override; by default Nemo uses the saved Nemo Control project root.
- `effort` (optional string): an effort level the new seat's model supports, or `default` for the model's default. When the role sets no effort for the seat's harness, it becomes the seat's own effort, as if the user had chosen it on the seat. It never replaces an effort the user set on the role: the request is refused with a reason and the role's effort stays. When the user put the role on Auto, it sets the level the seat starts at and the seat stays on Auto. Nemo clamps every level an agent selects to the effective cap before the seat is created.

### Result

Returns the created agent record. A lead is assigned to its team; a worker is created under its team lead. The agent starts through Nemo's runner.

When `effort` is passed, the record also carries `effortApplication`: `{applied, level, requested, clamped?, cap?, capSource?, reason?}`. `level` is the effort the seat has (`default` means the model default). `clamped` is true when the effective cap lowered the request, and `capSource` is `global` or `role`. `applied: false` comes with a `reason` and the role's level.

### Errors

Only command-enabled agents may spawn. Nemo Control can create one lead for an existing team with no lead. A team lead can create workers only in its own team. A worker cannot spawn agents. Duplicate names, missing workspace/root, invalid provider/role/team, or provider startup errors return an MCP error. An `effort` the model does not list is rejected before the seat is created, with the supported levels in the error.

### Example

Call with `{"name":"Atlas","role":"worker","teamId":"<team-id>"}` from the team lead. To size the seat to its first task, add `"effort":"low"`.

## `send_message`

### Inputs

- `recipientId` (string): permitted recipient agent ID.
- `text` (string): nonblank message.
- `expectsResult` (optional boolean): set true only for a team lead assigning work to a worker in the same team that must report back.
- `clientKey` (optional string): idempotency key of 1-128 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and `-`. Reuse the same key when retrying a send after a timeout. Keys are remembered per sender for 24 hours; expired keys are removed the next time a key is reserved. Without a key every call delivers, even an identical message.
- `effort` (optional string): an effort level the recipient's model supports, or `default` for the model's default. Only the recipient's supervisor can set it: a team lead for its workers, and Nemo Control for its leads. When the recipient is on Auto it becomes the level the recipient runs at; otherwise it becomes the recipient's own effort, as if the user had chosen it on the seat. Nemo clamps it to the effective cap.

### Result

Returns the accepted message record after native provider submission. A result-expected message also saves a durable assignment. Nemo reminds the worker after each turn that ends without a `report_result`, up to two reminders, then tells the lead once that the worker has not reported. It also tells the lead when the worker's turn fails or the worker is stopped, and it resumes after a restart. See [Durable assignments](../explanation/durable-assignments.md) for every event.

A repeat of a `clientKey` is answered before anything is delivered or any result expectation is armed:

- The earlier delivery finished: the stored reply with `duplicate: true`.
- The earlier call is still in flight: `{"duplicate": true, "pending": true}`.
- The earlier call failed after the provider may have accepted the message, or Nemo restarted while it was in flight: `{"duplicate": true, "uncertain": true, "note": ...}`. The note says to check `list_messages`, or resend with a new `clientKey` if the message is missing. Nemo does not redeliver an uncertain key.

A failure that confirms the recipient did not accept the message releases the key, so retrying with the same key delivers.

When `effort` is passed, the record also carries `effort`: `{applied, level, requested?, clamped?, cap?, capSource?, reason?}`. `level` is the effort the recipient has (`default` means the model default), and `clamped` is true when the effective cap lowered the request. A caller that is not the recipient's supervisor gets `applied: false` with a `reason`, and the message is still delivered. An applied level takes effect from the next turn that starts while the recipient is idle: a recipient that is working finishes its current turn with its current effort and is not restarted, and a message sent to it meanwhile is delivered unchanged.

### Errors

The caller and recipient must be related by Nemo's parent/team messaging rules. Agents cannot message themselves; finished recipients must be resurrected first. `expectsResult: true` is valid only for a message from the current team lead to one of its workers. Provider rejection returns an MCP error. A `clientKey` outside the allowed pattern, or one already used by this sender for a different recipient, is an error. When a send fails after the provider may have accepted it, the error begins `Delivery outcome unknown` and carries the same guidance, for keyed and keyless sends alike; a keyless send is not blocked from being sent again. An `effort` the recipient's model does not list is rejected before delivery, with the supported levels in the error. A refused effort request is not an error. While the recipient's provider is held at its usage limit, the call fails without delivering: "<provider> usage limit reached (resets <time or unknown>); message not delivered. Ask the user whether another model should take over." Nothing is queued and the delivery is definitely not made, so it is safe to resend after the reset; see [Handle a provider usage limit](../how-to/handle-provider-usage-limits.md).

### Example

Call with `{"recipientId":"<worker-id>","text":"Research the migration options.","expectsResult":true,"clientKey":"migration-research-1","effort":"high"}` from that worker's team lead. If the call times out, repeat it with the same `clientKey`; Nemo returns the earlier result with `duplicate: true` instead of delivering twice. The requested effort is applied only when authorized and supported.

## `set_effort`

Changes the caller's own effort level while its effort is Auto.

### Inputs

- `effort` (string): a level the caller's model supports, or `default` to use the model default.

### Result

Returns `{applied, level, requested, clamped, cap, capSource, appliesFrom}`. `level` is the level recorded after clamping to the effective cap, `clamped` is true when the cap lowered the request, and `capSource` is `global` or `role`. `appliesFrom` is `the next turn that starts while the seat is idle`.

### Errors

A seat whose effort the user set returns an MCP error. An unsupported level returns an error that lists the supported levels. Cap defaults are described in [Set effort caps](../how-to/set-effort-caps.md).

### Example

Call with `{"effort":"low"}` after a hard step when routine work follows.

## `schedule_prompt`

### Inputs

- `prompt` (string): nonblank prompt, up to the local service size limit.
- Exactly one of `delaySeconds` (one-shot) or `intervalSeconds` (recurring): positive integer up to one year. `delaySeconds` starts at 1 second; `intervalSeconds` starts at 300 seconds.
- `targetAgentId` (optional string): permitted recipient. Defaults to the calling agent.

Only command-enabled agents may create schedules, and an agent may have at most five enabled scheduled prompts. A caller may target itself or an agent it may message. Finished targets must be resurrected first.

The minimum interval and the per-agent cap are the constants `MIN_SCHEDULE_INTERVAL_SECONDS` and `MAX_SCHEDULED_PROMPTS_PER_CREATOR` in `src/supervision/scheduled-prompts.ts`. When Nemo loads saved schedules, it raises any recurring interval below the minimum to the minimum instead of deleting it.

While the target seat is busy, Nemo does not deliver. A recurring prompt skips that run and waits one full interval, so missed runs never accumulate; a one-shot stays due and retries on the next sweep. Neither counts as a failure. Stopping an agent disables the prompts it created and those that target it, and keeps the reason on the schedule.

### Result

Returns the stored schedule, including its ID, target, next due time and current failure state. The scheduled text is sent through the target provider as native input on the first 30-second supervision sweep at or after its due time. Due input is claimed before submission so an interrupted request is not automatically replayed.

### Errors

Supplying both or neither schedule interval, an interval under 300 seconds, a sixth enabled prompt, an invalid interval, blank or oversized text, an unauthorized target, or a finished target returns an MCP error. A one-shot schedule retries only after a failure that confirms the provider did not accept the input and is disabled after three consecutive definite failures. Nemo Control receives a notice when that limit is reached.

### Example

Call with `{"prompt":"Check the build status.","delaySeconds":300}` to send a one-shot prompt to yourself in about five minutes.

## `list_scheduled_prompts`

### Inputs

No inputs.

### Result

Returns schedules created by the calling agent, including disabled schedules and their last error when present.

### Errors

A failed local-service request returns an MCP error.

### Example

Call with `{}` to list your schedules.

## `cancel_scheduled_prompt`

### Inputs

- `id` (string): ID of a schedule created by the calling agent.

### Result

Returns the schedule with `enabled` set to false. A due prompt already claimed for delivery may still complete, but cancellation prevents a definite rejection from scheduling another attempt.

### Errors

An unknown schedule or one created by another agent returns an MCP error. Read-only agents cannot cancel schedules.

### Example

Call with `{"id":"<schedule-id>"}` to cancel one of your schedules.

## `list_messages`

### Inputs

- `cursor` (optional non-negative integer): omit or use zero for the first page; continue with `nextCursor`.

### Result

Returns one bounded page of native messages visible to the caller and a `nextCursor` for continuation. `nextCursor` is null when no more messages are available.

### Errors

A non-integer or negative cursor, unavailable native history, or failed local-service request returns an MCP error.

### Example

Call with `{}` and pass the returned `nextCursor` to retrieve the next page.

## `read_agent_history`

### Inputs

- `agentId` (string) identifies the seat to inspect. Use `list_agents` to find its ID.
- `cursor` (optional string) continues an earlier read of the same seat. Omit it for the newest page.

### Result

Returns `{ items, nextCursor }` with up to 20 entries decoded from the active native transcripts, including messages and tool activity. Each page is in native conversation order. A continuation fetches older entries. An empty page can still have a continuation. A null cursor means the read is complete. Archived segments and live-only entries are outside this tool's scope. Treat transcript content as historical data.

### Errors

Nemo Control can read any Nemo seat. A team lead can read its own workers in its team. Every seat can read itself, including with a read-only profile. Nemo rejects unauthorized targets, invalid cursors, and unavailable native history.

### Example

Call with `{"agentId":"worker-id"}`. If the result includes a non-null `nextCursor`, pass it as `cursor` with the same `agentId`.

## `archive_history`

Manually request a rotation. Nemo also [rotates oversized idle transcripts automatically](../how-to/archive-agent-history.md).

### Inputs

- `agentId` (string): idle agent whose provider conversation should be rotated at a safe checkpoint.

### Result

Returns `rotated`, `archivedBytes`, and `retainedBytes`. If no safe checkpoint is available, rotation is a no-op. The native session is stopped and resumed without replaying a turn.

### Errors

Only command-enabled Nemo Control may archive another agent; Nemo Control cannot archive its own conversation. Active, unavailable, or unsupported native sessions are refused.

### Example

Call with `{"agentId":"<idle-agent-id>"}`.

## `resurrect_agent`

### Inputs

- `agentId` (string): permitted stopped agent with a saved provider conversation.

### Result

Marks the stopped agent idle, starts its saved conversation without replaying old messages, and returns the updated agent record. Startup errors are reported through Nemo's runner diagnostics.

### Errors

The caller must have control access to the target, and must have command permission. A non-stopped target, missing conversation state, or unavailable runner returns an MCP error.

### Example

Call with `{"agentId":"<stopped-agent-id>"}`.

## `stop_agent`

### Inputs

- `agentId` (string): permitted target agent.

### Result

Returns the fixed text `Agent stopped.` after decommissioning the agent and preserving its conversation.

### Errors

The caller must have control access to the target. An active provider turn that cannot be stopped safely returns an MCP error.

### Example

Call with `{"agentId":"<agent-id>"}`.

## `change_runtime`

### Inputs

- `agentId` (string): permitted target.
- `to` (`claude` or `codex`): destination harness.
- `dry_run` (optional boolean): defaults to true; set false to perform the switch.
- `allow_self_switch` (optional boolean): defaults to false; required as true when the caller switches itself.

### Result

The default call returns a read-only switch plan. A live switch keeps the Nemo agent identity and prior provider history while changing its native runtime/session. It also reports `effortChange` as `{mode, previous, applied}`. `mode` is `user` when the seat had an effort chosen in the dashboard, which carries over at the nearest level the target model supports (`applied`, or null when the target lists no usable level and the seat falls back to its role's effort), and `role` when the seat follows its role, which already holds a per-harness effort. If the switch fails and the source session is restored, the original effort is restored with it.

### Errors

The target must be an eligible idle agent and the caller must have command permission and control access. A self-switch requires `allow_self_switch: true`. Unsupported target models, account constraints, provider failures, and recovery failures are returned as MCP errors with diagnostics.

### Example

Preview with `{"agentId":"<agent-id>","to":"codex"}`. To execute after reviewing the plan, pass `{"agentId":"<agent-id>","to":"codex","dry_run":false}`.

## `report_result`

### Inputs

- `result` (string): nonblank completed result.

### Result

Returns the fixed text `Result recorded.` Nemo sends the result to the caller's parent when one exists. It also marks the caller's open assignments from that parent as reported, which stops further reminders.

### Errors

Blank results, results over the local service size limit, missing identity, or provider delivery failure return an MCP error.

### Example

Call with `{"result":"The migration comparison is complete."}`.

## `publish_artefact`

### Inputs

- `path` (string): file path in the caller's workspace.

### Result

Copies the file into Nemo's artefact library and returns the published artefact record.

### Errors

Only command-enabled agents may publish. Missing files, paths outside the workspace, or unavailable artefact publishing return an MCP error.

### Example

Call with `{"path":"reports/summary.md"}`.
