# Run Nemo’s browser regression

Use this runbook to test the built dashboard from first setup through restart. Exercise agent-only commands by asking the appropriate seat to call them from chat and inspecting the tool result in the browser. The runbook covers dashboard behavior. Use provider and storage tests for internal behavior that the dashboard cannot show.

## Before you start

- Record the commit, OS, browser version, Node version, harness versions, and fixture type. Build the pinned checkout with the Node version in the [README](../../README.md).
- Start Nemo on loopback with a fresh `NEMO_DATA_DIR`, an unused port, and a disposable project root. Retain the same data directory for reload and restart cases. Keep any older-install fixture separate.
- Run the core cases in Chrome on macOS and Windows 11 on each platform you intend to release. Use an owned browser session and browser DevTools for console, network, and event-stream evidence. Use the normal UI controls for user actions.
- Prepare two teams, two leads, and at least three workers across the two teams. Include both harnesses and a read-only seat in the live run. Give each test message a unique marker such as `REG-CHAT-03`.
- Use simulated providers for reproducible catalog responses, delayed turns, failures, and oversized transcripts. Use approved live contexts for sign-in, actual tool execution, reported model and usage, native resume, and checkpoint behavior. Record a provider quota or sign-in problem as **Blocked** with the affected cases and diagnostic.

## Steps

### 1. First run and setup

| Case | Action | Expected browser result |
| --- | --- | --- |
| SET-01 | Open an unconfigured installation. Try a blank project root, a nonexistent path, and an existing directory. | The provider setup wizard opens. The blank root blocks progress, the nonexistent path produces a clear error, and the existing directory is saved. Reload and verify the saved path. |
| SET-02 | Exercise a missing provider, a signed-out provider, and a signed-in provider. For live Codex, follow **Sign in with Codex** and the browser link when required. For Claude Code, sign in through its CLI and return. | Each provider shows the appropriate readiness state. The model step becomes usable once a signed-in provider has a catalog. Cancelled or failed sign-in gives a recoverable state. |
| SET-03 | Run once with only one signed-in provider and once with both. Leave a model dropdown unselected, then leave a role’s default harness unticked. Make each choice, use **Back**, inspect **Review**, and select **Save and finish**. | Review stays disabled until every required model and default is selected. Review shows the selected root, harnesses and models. Finishing creates one Nemo Control seat at the saved root and displays its startup outcome. |
| SET-04 | Reload and use **Settings → Open setup wizard**. Also open a disposable pre-upgrade installation that has Nemo Control but no saved project root. | Setup values remain available after reload. The legacy installation can use Nemo Control’s workspace as its effective root. No extra Nemo Control seat appears. |

### 2. Workspace and teams

| Case | Action | Expected browser result |
| --- | --- | --- |
| TEAM-01 | Open and cancel the new-team and new-agent dialogs. Create a team, then create its lead and workers using **Create and start**. Test blank fields, duplicate team names, duplicate seat names across teams, a worker before its lead, and a second lead. | Cancel leaves the sidebar intact. A duplicate team name shows “A team with that name already exists.” A duplicate seat name shows “A seat with that name already exists.” Other invalid requests surface useful errors. Valid seats appear under the correct team with their requested initial task. The first valid Codex session shows its workspace trust result. |
| TEAM-02 | Create one seat using role defaults and another using an explicit provider, model or workspace. Collapse and expand a team, alternate between seats, and switch appearance. | Workspace defaults and explicit choices are reflected in the seat. The tree preserves team placement and the chat header follows the selected seat. Both themes keep controls and status readable. |
| TEAM-03 | Through Nemo Control chat, exercise `list_agents`, `list_channels`, `create_team`, `spawn_agent`, `set_agent_team`, and `set_team_lead`. Move a worker, appoint a replacement lead, then remove a different worker from a team. | Tool results agree with the updated sidebar. The previous lead becomes a worker. Team membership and the current lead determine reporting relationships. The moved worker reports to the destination lead, and the unassigned worker has no team supervisor. |

### 3. Chat, tools, and history

| Case | Action | Expected browser result |
| --- | --- | --- |
| CHAT-01 | Type a draft in one chat, switch seats and type another, then switch back. Use Shift+Enter for a line break and Enter or **Send message** to submit. Submit on both harnesses. | Each seat keeps its own draft while navigating. The intended text is sent once. Working and ready states follow the turn, and assistant text appears in the conversation. |
| CHAT-02 | In a fault fixture, reject a submission before acceptance. Use **Show failed message**, then **Retry** after restoring the service. Reject a second submission and choose **Dismiss**. Separately fail a turn after acceptance. | The pre-acceptance failure retains the original text and the retry targets the original seat. Dismiss removes that failure card. A provider turn failure remains visible in the conversation with its diagnostic. |
| CHAT-03 | Ask each harness for headings, lists, emphasis, links, a fenced code block, and a pipe table. Include harmless raw HTML. In a long chat, scroll up while new output arrives. | Markdown renders in the appropriate structure, including table columns. Raw HTML stays inert. Reading older entries does not snap to the newest entry on every update. |
| CHAT-04 | Ask each harness to run a harmless tool. Exercise a successful call, a failed call, and a large result with synthetic output. Expand tool chips and use **Show all stored output** when present. | Chips show the correct tool, arguments, result, and completion state. The expanded result and truncation notice match stored output. A Codex assistant message appears as chat text. |
| CHAT-05 | Ask a lead to use `send_message` with `expectsResult: true`, then ask the worker to use `report_result`. Exercise `list_messages` paging. In a fixture, let a worker finish without reporting and check the reminder behavior. | Each delivery appears once in the recipient conversation. Results reach the current supervisor. Peer visibility follows the hierarchy and team rules. The reminder prompts a worker to report when applicable. |
| CHAT-06 | Ask Nemo Control and a lead to call `read_agent_history`. Read an own transcript, a supervised worker, then attempt a peer and a cross-team read. Pass a continuation cursor back with the same seat. | Permitted reads return up to 20 native entries per page in conversation order. Denied reads return a tool error. A non-null cursor continues older entries, including when a page is empty. |
| CHAT-07 | Use a transcript long enough to show **Load older history**. Page repeatedly, switch seats with a read in flight, then reload the browser and restart Nemo on the same data directory. | Older entries load once in native session order. A delayed response cannot replace another seat’s chat. Persisted messages and tool results return after restart. A legacy chat with no native history reference shows the unavailable-history message. |

### 4. Workspace inspector

| Case | Action | Expected browser result |
| --- | --- | --- |
| PANEL-01 | Open and close the workspace inspector. Visit **Overview**, **Artefacts**, **Usage**, and **Settings**. Change seats while the inspector is open. | Tabs select the matching panel. Overview reflects seat selection, activity totals, workspace, and relevant errors. At a narrow viewport the inspector remains reachable and closable. |
| PANEL-02 | In **Overview**, change a model while idle, save, and send a message. Repeat while working. Then choose **Use role’s model**. | The idle save is used on the next turn. The busy save shows the timing notice, lets the running turn finish, and uses the new model on the next eligible turn. Clearing the override restores the role choice. Compare the selected and reported model when the provider supplies one. |
| PANEL-03 | In **Overview**, choose the other harness, inspect the model list, select a model, and save. Repeat in the reverse direction. Try a busy switch, then use a fault fixture to fail target startup. | The catalog follows the selected harness. A busy seat must become idle before switching. A successful switch retains the seat and old history and starts the target with the chosen model. A failed switch surfaces the cause and restores the source when it can reopen. |
| PANEL-04 | Through chat, publish disposable PNG, SVG, audio, video, PDF, HTML, CSV, TSV, text or Markdown, a GLB model, and a download-only file such as XLSX. Preview each in **Artefacts**, switch previews rapidly, and download a sample. Try publishing a file outside the seat workspace. | Previews match the type. HTML and SVG stay sandboxed, table cells render as text, and stale preview responses cannot replace the current preview. Check rotation and zoom for the 3D sample, playback controls for media, and byte equality for the downloaded sample. An outside-workspace publish is refused. |
| PANEL-05 | In **Usage**, inspect an empty state and then both providers after live turns or fixture usage events. Check limits with and without reset data, then restart Nemo. | Input, output, cache read and cache write reflect reported usage. Available provider limits show utilization and reset information. Missing limits have an unavailable state. This app run’s token totals reset on restart. |
| PANEL-06 | In **Settings**, edit a built-in role, add and edit a custom worker role, assign it in Overview, then test deletion while assigned and after reassignment. Save one provider model without changing the other. | Role edits show in the selectors and persist across reload. Role-managed seats follow the saved role model and pinned seats keep their override. Role deletion is refused while the role is assigned. |

### 5. Lifecycle, archiving, and recovery

| Case | Action | Expected browser result |
| --- | --- | --- |
| LIFE-01 | Decommission a disposable seat in **Settings**. Through an authorized seat’s chat, use `stop_agent` and `resurrect_agent` on a separate target. | A stopped seat stays in the tree with history, and its composer is disabled. Resurrecting restores the same seat and its saved conversation without replaying prior prompts. |
| LIFE-02 | From authorized chat, run `change_runtime` with its default preview, then explicitly switch an idle seat. Try the tool from a calling seat without management permission. | Preview reports its decision without changing the seat. An allowed live switch returns its target and model and retains earlier history. The unauthorized call is refused. |
| LIFE-03 | Create a native compaction checkpoint in a disposable provider session. From Nemo Control chat, use `archive_history` on the idle target. Repeat on a target with no eligible checkpoint. Ask the rotated seat to recover a distinct pre-checkpoint marker from its archive index. | The tool reports rotation and byte counts or returns a no-op. The same native session continues. The normal chat pages retained history. The target can retrieve the archived marker through its own archive guidance. |
| LIFE-04 | Use a sized transcript fixture for each harness at its threshold, one with a checkpoint and one without. Drive turns through chat. Interrupt a flagged seat with new work before five idle minutes, then let it stay idle for the full interval. | Rotation occurs only after an uninterrupted idle interval when a usable checkpoint exists. The seat can continue after rotation. Confirm the archive index and retained transcript in the disposable fixture, since the dashboard has no archive progress display. The documented thresholds are 200 MB for Codex and 2 GB for Claude. |
| LIFE-05 | Interrupt the dashboard connection, reconnect, and confirm state and chat recovery. In a disposable session, exercise a read-only seat’s allowed chat and history operations, then attempt a management action. | The event stream resumes or the dashboard refreshes without duplicate rows. Read-only access rules remain in force. The browser reports actionable errors for rejected operations. |
| LIFE-06 | In DevTools on the disposable dashboard, repeat a test mutation with its session header omitted. Send a test mutation from a separate browser origin. Then repeat through the normal dashboard control. | The invalid requests cannot change the fixture. The legitimate same-origin dashboard action succeeds. |

## Verify

Record **Pass**, **Fail**, **Blocked**, or **Not run** against each case and platform. For failures, include the first failed step, expected and actual UI state, the fixture or live harness, and a console or network diagnostic with secrets removed. Capture only the minimum test evidence needed to reproduce the issue.

Use the [MCP tools reference](../reference/mcp-tools.md) for precise command arguments and permissions and the [Workspace inspector reference](../reference/workspace-inspector.md) for panel labels. Keep fixture and live-provider results distinct. Stop the test-owned app and browser session after recording the results.
