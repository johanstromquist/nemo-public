# Set effort caps

Limit how high agents can set effort: an agent on **Auto** that changes its own level, a supervisor that passes `effort` to `send_message`, and a spawner that passes `effort` to `spawn_agent`. A cap bounds what agents choose; it never changes a level you set yourself.

Auto is off unless you choose it. No role defaults to Auto, existing seats keep their effort, and no cap is set until you set one.

## Before you start

- Open the dashboard and choose **Settings**.
- Decide whether the limit should apply to every seat (a global cap) or to one role.

## Steps

1. Under **Global maximum agent-selected effort**, choose the highest level agents may select. The choice saves immediately. Choose **No cap** to remove it.
2. To limit one role, open **Roles**, edit the role, choose **Maximum agent-selected effort**, and save the role. Choose **No cap** to remove it.
3. To let a seat manage its own effort, select it in **Overview** and choose **Auto (agent decides)** under **Effort**, or choose **Auto** as the role's effort in **Settings**.

When both a global and a role cap exist, the lower one applies and a tie is attributed to the role. A model that lacks the capped level runs at the highest level it supports at or below the cap; if it supports none, Nemo uses the model default.

## Verify

- In **Overview**, an Auto seat shows **Auto**, the level it runs at, and the cap in force.
- A seat whose level you set above the cap shows the level flagged **above the … cap** and keeps running at that level. Nemo never lowers a level you chose.
- If a supervisor-selected fixed level is above a cap that is later lowered, Nemo clamps it on the next turn. Your dashboard-set override remains unchanged.
- Ask a lead to call `set_effort` or `send_message` with an effort above the cap. The reply reports `clamped: true`, the `cap`, and its `capSource` (`global` or `role`).

## Troubleshooting

- **The cap does not change a running turn.** A new level applies from the next turn that starts while the seat is idle. A message sent to a busy seat is delivered at once at the level the session already runs at.
- **A seat ignores a requested effort.** Only the recipient's supervisor can set a seat's effort through `send_message`, and `spawn_agent` never replaces an effort you fixed on a role. The reply carries `applied: false` and a `reason`; the message is still delivered.
- **The cap setting is not available on a phone.** The global cap can only be changed from the desktop dashboard.

See [Nemo MCP tools](../reference/mcp-tools.md) for the request and reply fields and [Workspace inspector](../reference/workspace-inspector.md) for the controls.
