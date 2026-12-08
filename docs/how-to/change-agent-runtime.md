# Change an agent's runtime

Use the `change_runtime` MCP tool to preview or perform a switch between Claude Code and Codex while keeping the Nemo agent identity and prior provider histories.


In the dashboard, select the seat and open **Overview → Selected agent**. Choose a **Harness**, then a **Model** from that harness, and click **Save harness and model**. The seat must be idle to switch harnesses. The steps below cover the MCP workflow, including preview.

## Before you start

- The caller needs command permission and control access to the target.
- The target must be idle with no active or unresolved turn, pending input, or lifecycle operation. A stopped agent cannot be switched.
- Both provider CLIs must be available. A Codex target must also pass Nemo's workspace guard.
- A provider/model or account constraint can make the target unavailable; Nemo reports that instead of silently changing a pinned model.

## Steps

1. Preview the switch. Omit `dry_run` or set it to `true`:

   ```json
   {"agentId":"<agent-id>","to":"codex"}
   ```

   Review `safety_verdict`, the target model, and the saved native-history session count. A refusal explains which precondition failed.

2. If the preview says `would pass`, explicitly perform the switch:

   ```json
   {"agentId":"<agent-id>","to":"codex","dry_run":false}
   ```

3. If the agent is switching itself, include `allow_self_switch: true`. Self-switch is refused by default.

## Verify

A successful result reports `from`, `to`, the selected and reported model, and preserved identity fields. The Nemo agent ID, role, team, parent, workspace, and permission profile remain stable; the native provider session changes. Previous native sessions remain available to history paging. Nemo does not replay submitted messages into the target session. An effort level you chose for the seat in **Overview** carries over at the nearest level the target model supports, and the result's `effortChange` shows the previous and applied level. If the target model lists no effort levels, the seat returns to its role's effort. A seat that follows its role's effort uses the role's effort for the target harness. A seat on Auto stays on Auto: its level maps to the nearest level the target model supports and is then clamped to the effective cap, and `effortChange` reports `mode: "auto"` with the cap. A seat that inherits Auto stays Auto only if the role is also Auto for the target harness.

If target startup fails after the source has stopped, Nemo attempts to restore the saved source session. The returned error distinguishes target failure from source-session recovery failure; check Nemo's agent diagnostics before sending new work.

## Troubleshooting

- **Preview says the agent is active or unresolved:** wait until the turn and any startup/restore work are finished, then preview again.
- **Codex workspace is refused:** use a workspace inside Nemo's configured project root and resolve the existing project guard issue first.
- **Switch failed and source recovery also failed:** do not assume the previous provider is live. Read the sanitized diagnostic and confirm the agent's current status before retrying.
