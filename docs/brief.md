# Nemo MVP brief

Nemo is a local browser dashboard for running small teams of Claude Code and Codex agents. The operator starts a master orchestrator, gives it a task, and watches it delegate to team leads and workers. Nemo runs locally on macOS or Windows 11 and uses the machine's provider accounts. Nemo is source software: the project does not build installers or packages.

## What Nemo takes from CCS

| Primitive | CCS today | Nemo MVP |
| --- | --- | --- |
| Session registry | CCS stores named managed seats, runtime and native session identity, host, roles and lifecycle state in its database. | Keep a local record of each agent’s name, provider, role, team, workspace, status and provider conversation ID. Derive the reporting relationship from its role and team. |
| Message delivery | CCS routes addressed messages and channel fan-out through the daemon and runtime-specific delivery paths, with queue and delivery records. | Store sender, recipient and text in SQLite. Direct messages and team broadcasts enqueue one copy per recipient. Run one turn per agent at a time, in order. Show pending, delivered and failed messages. After an interruption, flag uncertain deliveries for manual resend. |
| Channels and orchestrator flag | CCS tracks channel memberships and a flagged channel orchestrator under Master Control, with scoped visibility and communication. | One master orchestrator per installation and one flagged lead per team channel. Each worker belongs to one team. The master creates teams and manages leads. Leads manage their own workers. Agents can message teammates and their immediate lead, and leads can message the master. The operator can act across teams from the dashboard. |
| Spawn and stop | CCS manages seat launch and shutdown through runtime and host controls, with persistent and disposable profiles. | Create a named agent with a provider, role and local working directory. Stop only Nemo-owned work and confirm exit before releasing the slot. Keep provider conversation IDs between turns. The operator controls the master. |
| Idle and working detection | CCS combines native runtime status with seat and dispatch evidence. | Derive status from provider start, completion, error and exit events plus explicit agent completion. Queued or active work is Working. An agent available for messages is Idle. Explicit completion, stop or terminal failure is Finished, with the reason shown. Total counts all agents in the current run. A completed turn alone returns the agent to Idle. |
| Agent MCP tools | CCS exposes session and channel discovery, direct messaging, broadcast, result reporting and seat control through its Syndicate tools. | One local stdio MCP surface for `list_agents`, `list_channels`, `send_message`, `send_to_channel`, `create_team`, `spawn_agent`, `stop_agent`, `change_runtime`, `report_result` and `publish_artefact`. Bind caller identity at launch and check team and role permissions on the server. |
| Artefact surfacing | The CCS dashboard registers files and serves them through a list, viewers and open/download actions. | Publish a workspace file by path. Validate its resolved path inside the chosen workspace and copy it into Nemo’s local store. List it under the originating agent and team. Match CCS file support as specified below. |
| Usage readout | CCS records provider-specific token events and rolls them up for the dashboard. Codex accounting tracks thread and turn totals to avoid double counting. | Show separate Claude and Codex totals for Nemo work, with input, output and cache counts where reported. Deduplicate completed usage records by provider turn identity. Show provider-reported account limits beside Nemo’s token counts when available. |

CCS baseline inspected at `cb7bff7a`. Relevant source includes `src/db-sessions.ts`, `src/db-channels.ts`, `src/daemon-delivery.ts`, `src/session-liveness.ts`, `src/syndicate-mcp-policy.ts`, `src/dashboard-artifacts.ts`, `src/web/artefactModelViewer.ts`, `src/dashboard-daily-token-usage-route.ts` and `src/codex-token-usage.ts`.

## In

- One local Nemo installation per laptop, with one master orchestrator, team leads, team channels and local workers. Text prompts, messages and result reporting work across both providers.
- A local browser dashboard with agent and team lists, messages, spawn and stop controls, artefacts and provider usage. Keep Total agents, Working, Finished and Idle in a fixed top bar throughout the dashboard.
- Read-only artefact viewing and download. Match CCS eligibility and viewing behavior for images, audio, video, 3D models, PDF, Markdown, HTML, tables, plain text and code. Isolate HTML and active content from dashboard controls. Use browser playback where the codec is supported, with download available.
- Use the CCS extension table as the acceptance checklist. Images are PNG, JPG/JPEG, WebP, GIF, BMP and SVG. Audio includes MP3, WAV, OGG/OGA, Opus, M4A, AAC, FLAC and WEBA. Video includes MP4/M4V, WebM, MOV and OGV. Models are STL, 3MF, OBJ, GLB, GLTF and PLY. Include PDF, MD/Markdown, HTML/HTM, CSV/TSV, TXT/LOG and the code/config extensions in `CODE_ARTIFACT_EXTENSIONS`. DOC/DOCX, PPT/PPTX and XLS/XLSX are listed and downloadable, following CCS’s unsupported inline preview classification. Provide a download fallback for other registered files.

## Out

- KOS, secret brokerage, shared credentials, account switching and credential delivery.
- Remote hosts, host agents, SSH fleets, remote control, LAN access, public dashboard, phone control, multi-user accounts and cloud workers.
- Daemon restart controls, fleet jumpstart and reconciliation, automatic crash recovery, host enrollment, unmanaged-session adoption and portfolio-wide decommissioning.
- Praxis, Herald, project boards and directives, Catalyst, Bit, Teams relay, integrations, notifications and phone handoffs.
- Transcript scrubs, transcript subscriptions and exports, context clearing, compaction, persistent seat curation and CCS retention or archival policies.
- Schedules, watchers, task dispatch automation, CCS fleet guards beyond the shared checks listed below, approval and escalation workflows, policy editing and audit ledgers. Provider-native permissions and sandbox settings still apply.
- Full CCS delivery ledger, remote delivery, message replay automation, image or voice messaging, artefact editing and version history, external office editors, provider billing dashboards, account-wide token reconciliation and quota management.
- Managed git worktrees, CI/deploy orchestration, fleet plugins, bundled agents or models and terminal or desktop automation.

## Architecture

Use Node and TypeScript for one foreground local application, a small browser UI and its MCP entry point. Pin Node.js 22.23.5. Clone the source and install its locked dependencies; the project does not produce installers or packages. Nemo itself has one runtime to install and maintain. Serve the browser on `127.0.0.1` with same-origin control requests and a per-launch local session. Use SQLite in the user's local app-data directory for agents, channels, messages, usage and artefact metadata; allow the operator to select an optional `NEMO_DATA_DIR`. Store artefact copies beside the database. The browser gets updates from the Node process over server-sent events.

- **Claude Code.** Launch the installed local CLI in print mode with streaming JSON output. Resume later turns using the exact Claude session ID and pass a Nemo MCP config when launching. Read result and usage events. Apply the per-agent permissions below and surface denied or blocked turns. [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)
- **Codex.** Launch the installed CLI’s local app server over stdio. Start or resume the recorded thread with the saved local workspace, send input as a turn and read completion and token usage events. Interrupt the owned turn on Stop and shut down Nemo’s own child process on exit. Use the CLI’s existing account and apply the per-agent permissions below. [Codex App Server source and protocol](https://github.com/openai/codex/tree/main/codex-rs/app-server)
- **Nemo MCP.** Each runtime launches a local stdio MCP entry point bound to its agent. It calls the same Node service over an authenticated local IPC channel. MCP gives both providers the same agent-facing commands. Each provider’s structured interface handles turn input, output and lifecycle. Tool calls enqueue messages and return promptly so two agents sending to one another cannot block each other’s turns. `change_runtime` previews an idle-seat switch by default and requires `dry_run=false` to perform it; prior native sessions remain available in history.

### Default agent permissions

Nemo starts each agent in its selected workspace. The default **Command access** profile lets agents run commands, edit files, build and test without approval prompts. The workspace is the starting directory. Both runtimes have the Windows user’s filesystem and network access, subject to OS and organisation policy and the checks below.

- **Claude Code.** Use `--dangerously-skip-permissions`, matching the CCS Claude launcher in `src/interactive-launcher.ts`. Enable normal command and tool use.
- **Codex.** Set `approvalPolicy: never` and `sandbox: danger-full-access` on thread start and resume, matching the managed CCS seats in `src/codex-appserver-runtime.ts`. Use those same settings on Windows after verifying the hook works under the pinned app-server build. [Codex App Server source](https://github.com/openai/codex/tree/main/codex-rs/app-server)
- **Read only.** The operator can select this profile per agent while it is idle. Claude gets read and search tools with shell and edit tools disabled. Codex uses its native `read-only` sandbox with `never`. Both retain messaging and result reporting. Apply the profile on the next turn. Show denials in the dashboard with the reason, without echoing sensitive input.

### Shared pre-tool-use guard

Install one local guard with adapters for Claude Code and Codex. Each adapter checks supported tool calls before execution, using the agent's selected workspace and the call's working directory. A denial returns a short reason. The guard checks recognizable tool inputs. Commands and their subprocesses still run with the user’s privileges in Command access. Verify on Boulder that both runtimes block the named actions and allow ordinary commands before enabling that profile.

| Action | What CCS checks today | What Nemo carries |
| --- | --- | --- |
| Recursive deletion | The installed worktree guard recognizes recursive removals aimed at roots and user homes, including native Windows forms. | Block recursive deletion of the user home, drive roots and targets outside the workspace. Resolve paths case-insensitively on Windows and account for junctions and symlinks. Refuse recursive deletions whose targets cannot be resolved. |
| Disk operations | The inspected CCS deletion checks protect roots. They do not establish general disk-tool coverage. | Block destructive disk and format operations, including Windows disk cleaning, partition removal and volume formatting. |
| Credential-store logout | CCS handles credentials separately through KOS and fleet policy. The inspected shared guard does not establish logout coverage. | Block explicit sign-out, logout and credential-store clearing commands for the provider CLIs and local credential stores. |
| Environment and credential dumps | CCS Prohibition 13 blocks credential-bearing output, including Docker inspection and process command-line reads. Docker status uses a safe field list. | Block bulk environment dumps, credential-store dumps and reads that emit stored credentials or process environment and command-line data. Leave CCS-specific Docker status rules out. |
| Fleet and repository rules | CCS also checks worktree operations and protected force pushes. | Keep those fleet-specific rules out. |

CCS references include the installed `git-worktree-force-guard.py` and `enforce-boundaries.py` hooks and `docs/standing-prohibitions-record.md`. [Codex hooks](https://developers.openai.com/docs/hooks) · [Claude Code hooks](https://code.claude.com/docs/en/hooks)

### Provider plan status

Show account limit windows next to each provider’s Nemo token counts, for example `7d: 64% used`. Show reset time, last update and any explicit cap when the provider supplies them. Mark a missing or expired window unavailable. Nemo never estimates account quota from token counts.

- **Codex.** Read `account/rateLimits/read` and apply `account/rateLimits/updated` notifications. Show the reported window, usage percentage and reset time. If the sign-in or CLI returns no limit data, show that account status is unavailable. [Codex rate-limit notification schema](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/v2/AccountRateLimitsUpdatedNotification.ts)
- **Claude.** Read supported structured rate-limit events when the pinned CLI exposes them in print mode. Show reported allowed, warning or rejected status, utilization and reset when present. Label a window only when the source identifies it. Claude Code documents 5-hour and 7-day percentages in its interactive status line for supported subscriptions. Verify what the non-interactive stream actually supplies on Boulder. Where it lacks a window or account snapshot, show it as unavailable and direct the operator to Claude Code’s status line or `/usage`. [Claude rate-limit events](https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent) · [Claude status line](https://code.claude.com/docs/en/statusline)

### Platform validation

Support native macOS with zsh and Windows 11 with PowerShell as acceptance targets. Use the Studio for macOS validation and Boulder for Windows validation in milestones 1–3. Check executable discovery and paths with spaces, MCP child startup, process cleanup, and path containment across platform-specific links. On Windows, cover drive letters, junctions and symlinks. Use the same OS environment for Nemo and both CLIs. WSL and Linux are outside the acceptance target. Agents execute on the laptop and use their providers’ online model services.

## Install and start

1. Install Node.js 22.23.5, Claude Code and Codex CLI if missing. Sign in to each provider CLI with your own account. Nemo uses those normal CLI sign-ins and stores no provider credentials.
2. Clone `johanstromquist/nemo-public`. Optionally set `NEMO_DATA_DIR` to a local data folder, then run `npm ci` and `npm run build` in the clone as shown in README.md.
3. Start a provider by passing its name, a workspace path and a prompt to `npm start` (for example, `npm start -- claude "/path/to/workspace" "Call Nemo list_agents and reply READY."`). Open the printed localhost URL. Resume with `npm run agent:turn -- --resume "<agent-id>" "<prompt>"`; stop the foreground runner with Ctrl+C. Review README.md for PowerShell syntax, the first Codex guard prompt and workspace guard uninstall.

## Milestones and estimate

| Milestone | Acceptance | Builder time |
| --- | --- | --- |
| macOS and Windows provider integration | On the Studio and Boulder, launch, resume and stop one local conversation per provider. Both can call a Nemo MCP tool. Verify ordinary command execution and pre-tool-use denials in both default launches, the read-only option, token counts and which plan fields are available. | 2–3 days |
| Registry, teams and delivery | On the Studio and Boulder, a master delegates through a lead to workers on both providers, workers report results back, and role checks and busy queues behave as specified. | 3–4 days |
| Dashboard and artefacts | On the Studio and Boulder, fixed counts follow agent state, provider views show token counts and available plan status, and representative files in every CCS support class open or download as specified. | 4–6 days |
| Pilot and handoff | A clean clone builds and runs from the README on macOS and Windows 11 using the operator's normal provider logins, followed by a demo to Johan. Interactive acceptance covers delegation, stop, usage and artefact viewing. No installer or package is produced. | 2–3 days |

Estimate **11–16 builder days**, about **2½–3½ working weeks** for one builder after approval. The estimate assumes both individual provider logins work on the managed Windows image and existing libraries cover the preview formats.

## Acceptance boundary

The MVP is ready for use when a clean clone builds and runs from the README on both macOS and Windows 11, followed by a working demo to Johan. Operators run Nemo from source with their own provider CLI sign-ins; the project does not distribute installers or packages.
