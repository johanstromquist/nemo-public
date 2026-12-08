# Nemo MVP brief

Nemo is a local browser dashboard for running small teams of Claude Code, Codex, and Antigravity agents. The operator starts a master orchestrator, gives it a task, and watches it delegate to team leads and workers. Nemo runs locally on macOS or Windows 11 and uses the machine's provider accounts. Nemo is source software: the project does not build installers or packages.

## Nemo capabilities

| Primitive | Nemo MVP |
| --- | --- |
| Session registry | Keep a local record of each agent’s name, provider, role, team, workspace, status and provider conversation ID. Derive the reporting relationship from its role and team. |
| Message delivery | Store sender, recipient and text in SQLite. Direct messages and team broadcasts enqueue one copy per recipient. Run one turn per agent at a time, in order. Show pending, delivered and failed messages. After an interruption, flag uncertain deliveries for manual resend. |
| Channels and orchestrator flag | One master orchestrator per installation and one flagged lead per team channel. Each worker belongs to one team. The master creates teams and manages leads. Leads manage their own workers. Agents can message teammates and their immediate lead, and leads can message the master. The operator can act across teams from the dashboard. |
| Spawn and stop | Create a named agent with a provider, role and local working directory. Stop only Nemo-owned work and confirm exit before releasing the slot. Keep provider conversation IDs between turns. The operator controls the master. |
| Idle and working detection | Derive status from provider start, completion, error and exit events plus explicit agent completion. Queued or active work is Working. An agent available for messages is Idle. Explicit completion, stop or terminal failure is Finished, with the reason shown. Total counts all agents in the current run. A completed turn alone returns the agent to Idle. |
| Team idle notices | Wake Nemo Control once with a native input when a team with active work becomes all-idle. Cold-start idle teams do not notify. Persist episode state and apply cooldown and short-flap suppression. |
| Agent MCP tools | One local stdio MCP surface for `list_agents`, `list_channels`, `send_message`, `schedule_prompt`, `list_scheduled_prompts`, `cancel_scheduled_prompt`, `create_team`, `spawn_agent`, `stop_agent`, `change_runtime`, `report_result` and `publish_artefact`. Bind caller identity at launch and check team and role permissions on the server. |
| Scheduled prompts | Deliver one-shot or recurring prompts through the target harness. Advance the due cursor before delivery, retry only failures known to precede provider acceptance, and disable after three consecutive definite failures with a notice to Nemo Control. Enforce a minimum interval and a per-agent cap, and skip delivery while the target is busy. |
| Artefact surfacing | Publish a workspace file by path. Validate its resolved path inside the chosen workspace and copy it into Nemo’s local store. List it under the originating agent and team. Use the supported formats listed below. |
| Usage readout | Show per-harness totals for Nemo work, with input, output and cache counts where reported; Antigravity does not currently report usage. Deduplicate completed usage records by provider turn identity. Show provider-reported account limits beside Nemo’s token counts when available. |

## In

- One local Nemo installation per laptop, with one master orchestrator, team leads, team channels and local workers. Text prompts, messages and result reporting work across Claude Code, Codex, and Antigravity.
- A local browser dashboard with agent and team lists, messages, spawn and stop controls, artefacts and provider usage. Keep Total agents, Working, Finished and Idle in a fixed top bar throughout the dashboard.
- Read-only artefact viewing and download. Provide previews where supported for images, audio, video, 3D models, PDF, Markdown, HTML, tables, plain text and code. Isolate HTML and active content from dashboard controls. Use browser playback where the codec is supported, with download available.
- Images are PNG, JPG/JPEG, WebP, GIF, BMP and SVG. Audio includes MP3, WAV, OGG/OGA, Opus, M4A, AAC, FLAC and WEBA. Video includes MP4/M4V, WebM, MOV and OGV. Models are STL, 3MF, OBJ, GLB, GLTF and PLY. Include PDF, MD/Markdown, HTML/HTM, CSV/TSV, TXT/LOG and the code/config extensions in `CODE_ARTIFACT_EXTENSIONS`. DOC/DOCX, PPT/PPTX and XLS/XLSX are listed and downloadable when inline preview is unavailable. Provide a download fallback for other registered files.

## Out

- Credentials are handled outside Nemo. Secret brokerage, shared credentials, account switching and credential delivery are outside scope.
- Remote hosts, host agents, SSH management, remote control, LAN access, public dashboard, phone control, multi-user accounts and cloud workers.
- Daemon restart controls, multi-host startup and reconciliation, automatic crash recovery, host enrollment, unmanaged-session adoption and portfolio-wide decommissioning.
- Praxis, Herald, project boards and directives, Catalyst, Bit, Teams relay, integrations, notifications and phone handoffs.
- Transcript scrubs, transcript subscriptions and exports, context clearing, compaction, persistent seat curation and external retention policies.
- Watchers, task dispatch automation, operational guard policies beyond the local checks below, approval and escalation workflows, policy editing and audit ledgers. Provider-native permissions and sandbox settings still apply.
- External delivery ledger, remote delivery, message replay automation, image or voice messaging, artefact editing and version history, external office editors, provider billing dashboards, account-wide token reconciliation and quota management.
- Managed git worktrees, CI/deploy orchestration, external plugins, bundled agents or models and terminal or desktop automation.

## Architecture

Use Node and TypeScript for one foreground local application, a small browser UI and its MCP entry point. Pin Node.js 22.23.5. Clone the source and install its locked dependencies; the project does not produce installers or packages. Nemo itself has one runtime to install and maintain. Serve the browser on `127.0.0.1` with same-origin control requests and a per-launch local session. Use SQLite in the user's local app-data directory for agents, channels, messages, usage and artefact metadata; allow the operator to select an optional `NEMO_DATA_DIR`. Store artefact copies beside the database. The browser gets updates from the Node process over server-sent events.

- **Claude Code.** Launch the installed local CLI in print mode with streaming JSON output. Resume later turns using the exact Claude session ID and pass a Nemo MCP config when launching. Read result and usage events. Apply the per-agent permissions below and surface denied or blocked turns. [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)
- **Codex.** Launch the installed CLI’s local app server over stdio. Start or resume the recorded thread with the saved local workspace, send input as a turn and read completion and token usage events. Interrupt the owned turn on Stop and shut down Nemo’s own child process on exit. Use the CLI’s existing account and apply the per-agent permissions below. [Codex App Server source and protocol](https://github.com/openai/codex/tree/main/codex-rs/app-server)
- **Antigravity.** Launch the installed `agy` CLI with streamed JSON output. Read its native `transcript.jsonl` for conversation history. Nemo checks readiness with `agy models`; Antigravity has no token-usage reporting, archive rotation, or runtime switching. Nemo sends extracted document text, but does not support image or native-PDF input for Antigravity.
- **Nemo MCP.** Each runtime launches a local stdio MCP entry point bound to its agent. It calls the same Node service over an authenticated local IPC channel. All three harnesses receive the same agent-facing commands where supported. Each provider’s structured interface handles turn input, output and lifecycle. `change_runtime` previews an idle-seat switch by default and requires `dry_run=false` to perform it; switching is currently supported between Claude Code and Codex, and prior native sessions remain available in history.

### Default agent permissions

Nemo starts each agent in its selected workspace. The default **Full access** permission lets agents run commands, edit files, build and test without approval prompts. The workspace is the starting directory. Provider processes use the local user’s filesystem and network access, subject to OS and organisation policy and the checks below.

- **Claude Code.** Use `--dangerously-skip-permissions`. Enable normal command and tool use.
- **Codex.** Set `approvalPolicy: never` and `sandbox: danger-full-access` on thread start and resume. Use those same settings on Windows after verifying the hook works under the pinned app-server build. [Codex App Server source](https://github.com/openai/codex/tree/main/codex-rs/app-server)
- **Read-only.** The operator can select this permission per agent while it is idle. Claude gets read and search tools with shell and edit tools disabled. Codex uses its native `read-only` sandbox with `never`. Messaging and result reporting remain available. Apply the permission on the next turn. Show denials in the dashboard with the reason, without echoing sensitive input.

### Shared pre-tool-use guard

Install local guard adapters for Claude Code, Codex, and Antigravity. Each adapter checks the tools its harness exposes. Each adapter checks supported tool calls before execution, using the agent's selected workspace and the call's working directory. A denial returns a short reason. The guard checks recognizable tool inputs. Commands and their subprocesses still run with the user’s privileges under Full access. Verify on a Windows 11 test machine that each supported runtime blocks the named actions and allows ordinary commands before enabling Full access.

| Action | What Nemo carries |
| --- | --- |
| Recursive deletion | Block recursive deletion of the user home, drive roots and targets outside the workspace. Resolve paths case-insensitively on Windows and account for junctions and symlinks. Refuse recursive deletions whose targets cannot be resolved. |
| Disk operations | Block destructive disk and format operations, including Windows disk cleaning, partition removal and volume formatting. |
| Credential-store logout | Block explicit sign-out, logout and credential-store clearing commands for the provider CLIs and local credential stores. |
| Environment and credential dumps | Block bulk environment dumps, credential-store dumps and reads that emit stored credentials or process environment and command-line data. |

[Codex hooks](https://developers.openai.com/docs/hooks) · [Claude Code hooks](https://code.claude.com/docs/en/hooks)

### Provider plan status

Show account limit windows next to each provider’s Nemo token counts, for example `7d: 64% used`. Show reset time, last update and any explicit cap when the provider supplies them. Mark a missing or expired window unavailable. Nemo never estimates account quota from token counts.

- **Codex.** Read `account/rateLimits/read` and apply `account/rateLimits/updated` notifications. Show the reported window, usage percentage and reset time. If the sign-in or CLI returns no limit data, show that account status is unavailable. [Codex rate-limit notification schema](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/v2/AccountRateLimitsUpdatedNotification.ts)
- **Claude.** Read supported structured rate-limit events when the pinned CLI exposes them in print mode. Show reported allowed, warning or rejected status, utilization and reset when present. Label a window only when the source identifies it. Claude Code documents 5-hour and 7-day percentages in its interactive status line for supported subscriptions. Verify what the non-interactive stream actually supplies on a Windows 11 test machine. Where it lacks a window or account snapshot, show it as unavailable and direct the operator to Claude Code’s status line or `/usage`. [Claude rate-limit events](https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent) · [Claude status line](https://code.claude.com/docs/en/statusline)

### Platform validation

Support native macOS with zsh and Windows 11 with PowerShell as acceptance targets. Use native macOS and Windows 11 test machines for milestones 1–3. Check executable discovery and paths with spaces, MCP child startup, process cleanup, and path containment across platform-specific links. On Windows, cover drive letters, junctions and symlinks. Use the same OS environment for Nemo and both CLIs. WSL and Linux are outside the acceptance target. Agents execute on the laptop and use their providers’ online model services.

## Install and start

1. Install Node.js 22.23.5 and the Claude Code, Codex, and Antigravity (`agy`) CLIs you plan to use. Sign in to Claude Code and Codex. The Antigravity CLI must already be authenticated. Nemo does not store provider credentials. If Codex sign-in is needed, choose **Sign in with Codex** in setup to open the browser; use its fallback link only if Nemo cannot open the browser.
2. Clone `johanstromquist/nemo-public`. Optionally set `NEMO_DATA_DIR` to a local data folder, then run `npm ci` and `npm run build` in the clone as shown in README.md.
3. Start a provider by passing its name, a workspace path and a prompt to `npm start` (for example, `npm start -- claude "/path/to/workspace" "Call Nemo list_agents and reply READY."`). Open the printed localhost URL. Resume with `npm run agent:turn -- --resume "<agent-id>" "<prompt>"`; stop the foreground runner with Ctrl+C. Review README.md for PowerShell syntax, the first Codex guard prompt and workspace guard uninstall.

## Milestones and estimate

| Milestone | Acceptance | Builder time |
| --- | --- | --- |
| macOS and Windows provider integration | On macOS and Windows 11, launch, resume and stop one local conversation per harness. Each can call a Nemo MCP tool where supported. Verify ordinary command execution and pre-tool-use denials in all three launches, the Read-only option, token counts and which plan fields are available. | 2–3 days |
| Registry, teams and delivery | On macOS and Windows 11, a master delegates through a lead to workers on all three harnesses, workers report results back, unreported assignments are reminded and escalated by events and survive restarts, and role checks and busy queues behave as specified. | 3–4 days |
| Dashboard and artefacts | On macOS and Windows 11, fixed counts follow agent state, provider views show token counts and available plan status, and representative files in each supported format category open or download as specified. | 4–6 days |
| Pilot and handoff | A clean clone builds and runs from the README on macOS and Windows 11 using the operator's normal provider logins, followed by an operator demo. Interactive acceptance covers delegation, stop, usage and artefact viewing. No installer or package is produced. | 2–3 days |

Estimate **11–16 builder days**, about **2½–3½ working weeks** for one builder after approval. The estimate assumes the required provider sign-ins and Antigravity readiness work on the Windows 11 test environment and existing libraries cover the preview formats.

## Acceptance boundary

The MVP is ready for use when a clean clone builds and runs from the README on both macOS and Windows 11, followed by a working demo to Johan. Operators run Nemo from source with their own provider CLI sign-ins; the project does not distribute installers or packages.
