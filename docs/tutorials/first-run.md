# First run with Nemo

Build Nemo, choose the workspace and role models, and open the local dashboard.

## Before you start

You need Node.js 22.23.5 (npm 10.9.9), a browser, and at least one installed and signed-in provider CLI: Claude Code or Codex. Nemo uses the provider's existing local sign-in and does not install or package either CLI.

## Steps

1. Clone the approved repository and enter it:

   ```sh
   git clone https://github.com/johanstromquist/nemo-public.git
   cd nemo-public
   ```

2. Confirm Node and install the locked dependencies:

   ```sh
   node --version
   npm ci
   npm run build
   ```

   Continue only when `node --version` prints `v22.23.5`.

3. Start Nemo:

   ```sh
   npm start
   ```

   Keep this terminal open. Nemo prints its local dashboard URL to stderr.

4. Open that URL. On an installation without a saved Nemo Control, the **Nemo setup** wizard asks you to choose a project root, models for Nemo Control, Team lead, and Default Worker, and a default provider for each role. Choose each required model and default harness, then review and save. Nemo creates Nemo Control using the selected root and role settings.

5. Use the dashboard to create a team and its lead, then add workers to that team. You can message an agent from its conversation view and inspect usage, artefacts, and settings in the inspector.

## What you should see

The dashboard opens on localhost. The agent list includes Nemo Control; its status becomes visible as the provider starts. Setup saves the project root and role choices for this Nemo data directory.

A cold Codex launch can take up to two minutes, especially on Windows. If the Codex setup card cannot confirm sign-in, read the diagnostic and select **Retry Codex check** after correcting the reported issue. If Codex is installed, **Sign in with Codex** is available while sign-in is unconfirmed or signed out. On Windows, Nemo can start Codex from a supported npm installation. If the diagnostic names a missing native executable, check the Codex npm install or set `NEMO_CODEX_PATH` to the full path of a working `codex.exe`, then restart Nemo.

## Next steps

- Read [Configure workspaces and data](../how-to/configure-workspaces-and-data.md) before using a separate root, read-only profile, or data directory.
- See [Nemo CLI](../reference/cli.md) for resume and guard commands.
- See [Nemo MCP tools](../reference/mcp-tools.md) for agent-to-agent operations.
