# Nemo

Run Claude Code, Codex, or Antigravity agents from one local workspace. Nemo gives you a choice of three harnesses in one dashboard, so teams can combine the tools that fit their work. Coordinate teams, inspect usage, and publish workspace artefacts. Nemo runs locally and uses provider CLIs installed separately.

## Quick start

[Watch episode 1: Install Nemo from source](https://johanstromquist.github.io/nemo-public/#install).

You need macOS or Windows 11, Node.js **22.23.5** (npm 10.9.9), a browser, and at least one installed Claude Code, Codex, or Antigravity CLI. Authenticate Claude Code and Codex, or have Antigravity (`agy`) ready with a non-empty model list. Install the Node.js version from the [22.23.5 archive](https://nodejs.org/en/download/archive/v22.23.5).

```sh
git clone https://github.com/johanstromquist/nemo-public.git
cd nemo-public
node --version   # must print v22.23.5
npm ci
npm run build
npm start
```

On Windows PowerShell, use `npm.cmd` if script execution blocks `npm.ps1`. Keep the terminal open, then open the localhost URL Nemo prints. Stop the running process with **Ctrl+C**.

On first setup, choose the project root, models, and default provider for Nemo Control, Team lead, and Default Worker. Nemo creates Nemo Control when setup finishes.

## Next steps

- [First run with Nemo](docs/tutorials/first-run.md) walks through setup and the dashboard.
- [Attach files to chat](docs/how-to/attach-files-to-chat.md) covers supported formats, limits, and local handling.
- [Handle a provider usage limit](docs/how-to/handle-provider-usage-limits.md) explains the hold, the Nemo Control notice, and **Mark available**.
- [Workspace inspector](docs/reference/workspace-inspector.md) covers the right-hand panel and its four tabs.
- [Configure workspaces and data](docs/how-to/configure-workspaces-and-data.md) covers `NEMO_DATA_DIR`, read-only startup, and workspace safety.
- [Nemo CLI](docs/reference/cli.md) documents start, long-running resume, and guard uninstall. Stop Nemo before resuming the same installation; a live Codex conversation can keep its writer open.
- [Nemo MCP tools](docs/reference/mcp-tools.md) documents agent-to-agent tools, inputs, permissions, and results.
- [Restart, lazy resume and seat health](docs/explanation/restart-and-resume.md) explains why a restart sends no startup turn, the health check, and the opt-in **Startup turn on restart** setting.
- [Native conversation history](docs/explanation/native-history.md), [archive an agent conversation](docs/how-to/archive-agent-history.md), and [change an agent runtime](docs/how-to/change-agent-runtime.md) explain history, archive, and switch behavior. [Durable assignments](docs/explanation/durable-assignments.md) explains how result reminders survive restarts.
- [Set effort caps](docs/how-to/set-effort-caps.md) limits the effort level agents choose for themselves on Auto.
- [Project brief](docs/brief.md) records approved product scope.

## Contributing

See [Contributing to Nemo](CONTRIBUTING.md) for the issue and pull request workflow.

Use the [browser regression runbook](docs/how-to/run-browser-regression.md) to verify the built dashboard.

Follow [AGENTS.md](AGENTS.md) and [Documenting Nemo](docs/documenting_nemo.md) when changing code or documentation. `CLAUDE.md` points to the same contributor instructions.
