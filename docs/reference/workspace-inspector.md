# Workspace inspector

Use the right-hand panel in the Nemo dashboard to inspect your workspace and manage the selected seat. Open it with the workspace button in the chat header. Select a seat in the sidebar to see its settings. Opening a seat scrolls its conversation to the latest reply. Each seat row shows two compact badges: the model in short form (for example `sonnet-5.5`) and the effort it runs at (for example `high`, or `default` when the model default applies). The effort is the seat’s own override when it has one and otherwise its role’s level for the seat’s harness.

While a save or similar request is in flight, its button shows the wait cursor. A disabled button that is not waiting on a request shows the not-allowed cursor.

## Overview

**Agent activity** shows counts for all seats. **Selected agent** shows the seat’s name, role, harness, model, permissions, workspace, and any recent error. **Permissions** is read-only: `command` appears as **Full access**, and `read-only` appears as **Read-only**. Use **Decommission agent** here to stop and hide the selected seat while preserving its conversation.

The **Role** selector offers the built-in role for the seat’s position in the chain and any custom worker roles. Changing role updates the seat’s inherited model unless it has an explicit model override. The **Model** selector uses the selected harness’s live catalog and shows the harness-reported model when available. Choose a catalog model and click **Save harness and model** to pin it, or choose **Use role’s model** to clear the override. An idle seat uses the saved model on its next turn. If the seat is busy, the running turn finishes with its current model and later turns use the saved choice. The overview updates from the saved response while preserving the focused control.

When the effective model supports effort levels, **Effort** appears directly below **Model**. Choose **Use role’s effort** to inherit the role default, or select a level supported by that model. A role change updates inherited effort unless the seat has an explicit effort override. A seat's supervisor can also set its effort through [`send_message`](mcp-tools.md#send_message), and a spawner can through [`spawn_agent`](mcp-tools.md#spawn_agent) when the role sets none; either appears here as an explicit override you can clear with **Use role’s effort**. Choose **Auto (agent decides)** to let the seat adjust its own effort through `set_effort` and its supervisor's requests; the row then shows **Auto**, the level in use, and any cap. Auto is off unless you choose it. A level you set above a configured cap stays as set and is flagged **above the … cap**. A change made while the seat is working applies from its next turn that starts while idle. Models without effort levels do not show this control.

To switch harnesses, wait until the seat is idle, choose a **Harness**, then choose from that harness’s model list and save. Nemo keeps the seat identity and earlier transcript history. [Change an agent runtime](../how-to/change-agent-runtime.md)

**Startup turn on restart** controls whether Nemo sends this seat a startup-check turn when Nemo starts. The default, **Use role’s setting**, follows the seat’s role, which is off unless you change it. Choose **On** or **Off** to override the role for this seat; the seat’s value wins. A seat that sends no startup turn resumes from its saved conversation on its first message. [Restart, lazy resume and seat health](../explanation/restart-and-resume.md)

In the seat list, a muted ✓ beside a seat means the free start-up health check passed. An amber ⚠ means it found a problem, such as a missing CLI, saved conversation file, sign-in or workspace folder; hover the row to read the reasons. A warning clears after the seat completes a turn. When Nemo restarts, Nemo Control’s conversation ends with a **Nemo restarted at HH:MM** card that summarizes seat health and the seats that were working; select **Dismiss** to hide it for this restart in this browser.

Select **Browse** beside **Workspace** to choose a folder with the native folder picker. Nemo resolves the selected path and requires it to exist as a directory. Browse is disabled while the selected seat is working; its tooltip says **Stop the agent's current turn first**. Stop the current turn before changing its workspace. Nemo stops an idle provider session, saves the new workspace, and starts a fresh provider session on the next turn. Earlier native-session history remains available under its original workspace.

## Artefacts

Select a published artefact to preview it. The list shows files published by agents into the workspace library.

## Usage

View reported input, output, and cache tokens for Claude Code and Codex. Antigravity does not currently report usage totals, so Nemo shows that usage is unavailable for it. Provider limits, reset times, and the last update appear when the provider supplies them. Token totals are all-time for the Nemo data directory: Nemo stores one record per provider turn in its SQLite database, so the totals survive a restart and a repeated provider turn is counted once. The provider's last reported plan status is also saved and shown again after a restart until a newer report replaces it; a report that carries no plan data does not overwrite it.

When a provider has reached its usage limit, its card shows an amber banner with the reason and the reset time (or "unknown" with the time Nemo will recheck) and a **Mark available** button that ends the hold early. See [Handle a provider usage limit](../how-to/handle-provider-usage-limits.md).

## Settings

Settings contains Nemo-wide setup and role configuration. Reopen setup with **Open setup wizard**. Under **Roles**, configure model and effort choices and instructions for built-in roles and add or edit custom worker roles. Each role also has **Startup turn on restart**, which is off by default and saves as soon as you change it; it is the default for seats with that role. Effort choices are available only for models that support them. These choices apply to seats using the role’s model unless an agent has an explicit override. Use **Overview** to inspect or change an individual seat.

Under **Appearance**, **Accent** sets the interface colour: teal, blue, indigo (the default), violet, rose, amber, green or graphite. Each tone has a shade tuned for dark and light appearance and applies at once. Nemo saves the choice in its own settings, not in the browser, so it follows you to every window, browser profile and restart, and the page opens in it with no flash of another colour. The helmet in the sidebar and the page icon (also the app window's taskbar icon) take the same colour. The choice is saved with `POST /api/settings/accent` (body `{"accent": "rose"}`; `400` for any other value), which needs the dashboard session and is not available to paired remote sessions, though they see the saved accent. If you never choose one, Nemo looks as it always has.

Role effort selectors also offer **Auto**, and each role has **Maximum agent-selected effort**. **Global maximum agent-selected effort** caps every Auto seat and saves as soon as you change it; it is not available from a paired remote session. [Set effort caps](../how-to/set-effort-caps.md)

## Conversation tree context menu

Right-click a seat or team row, or focus it and press Shift+F10 or the Menu key. Arrow keys move through the items, Right opens a submenu, Left closes it, Enter chooses, Esc closes one level and returns focus to the row, and Tab closes the menu. Each action uses the same rules as the matching Overview control or Nemo Control tool. Messages have no menu.

Seat rows offer these items:

- **Open in Overview** selects the seat and opens its Overview.
- **Rename** edits the seat’s name in place. Press Enter to save. Names are trimmed, must be 1 to 200 characters, and must not match another seat: Nemo shows **A seat with that name already exists.** The seat keeps its identity, conversation and message cards, which show the new name.
- **Move to team** moves the seat to a team or to **No team**. Nemo Control cannot be moved, and a team lead cannot be moved until another lead is set.
- **Make team lead** appoints the seat lead of its team. The previous lead becomes a worker, as with `set_team_lead`.
- **Effort**, **Harness** and **Model** change the same settings as Overview. Changing the harness asks for confirmation in the menu.
- **Copy ID** and **Copy workspace path** copy the value to the clipboard.
- **Archive history** asks for confirmation, then rotates the seat’s transcript through Nemo Control, as `archive_history` does. [Archive agent history](../how-to/archive-agent-history.md)
- **Decommission** asks for confirmation, then stops and hides the seat while keeping its conversation.

Team rows offer **Collapse** or **Expand**, **Set team lead** and **Decommission team**, which stops the workers first and the lead last. Nemo Control’s row has no rename, move, lead, archive or decommission item.

The rename, move, lead and archive actions call `POST /api/agents/<id>/name`, `/team` and `/archive-history`, and `POST /api/teams/<id>/lead`. Like every dashboard change they need the dashboard’s same-origin session, and they are desktop-only: a paired remote session receives 403 and does not see these items.
