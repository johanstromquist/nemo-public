# First run with Nemo

Build Nemo, choose the workspace and role models, and open the local dashboard.

## Before you start

You need Node.js 22.23.5 (npm 10.9.9), a browser, and at least one installed provider CLI: Claude Code, Codex, or Antigravity (`agy`). Nemo does not install or package provider CLIs. Claude Code uses its local sign-in; Codex signs in through Nemo's setup wizard; Antigravity must already be authenticated in its CLI.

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

5. Use the dashboard to create a team and its lead, then add workers to that team. In the Overview inspector, select an agent's model and, when its harness catalog supports them, its effort level. In **Settings → Roles**, you can set provider-specific model and effort defaults for built-in and custom roles. A blank effort uses the selected model's harness default, and agents without an effort override inherit their role setting.

## What you should see

The dashboard opens on localhost. The agent list includes Nemo Control; its status becomes visible as the provider starts. Setup saves the project root and role choices for this Nemo data directory.

A cold Codex launch can take up to two minutes, especially on Windows. If the Codex setup card cannot confirm sign-in, read the diagnostic and select **Retry Codex check** after correcting the reported issue. If Codex is installed, **Sign in with Codex** is available while sign-in is unconfirmed or signed out; selecting it opens the sign-in page in your default browser. If Nemo cannot open the browser, use the fallback sign-in link shown on the setup card. On Windows, Nemo can start Codex from a supported npm installation. If the diagnostic names a missing native executable, check the Codex npm install or set `NEMO_CODEX_PATH` to the full path of a working `codex.exe`, then restart Nemo.

Antigravity readiness uses `agy models`: Nemo treats a successful command with a non-empty model list as ready. Install `agy` on `PATH` or in `~/.local/bin` and authenticate it before choosing Antigravity. Nemo installs its MCP and guard configuration in a workspace-scoped `.agents/plugins` directory and does not change the global Gemini MCP configuration. Antigravity model choices come from the live CLI catalog. Its current Nemo integration accepts text and extracted document input; image attachments, transcript archiving, and runtime switching are unavailable.

Nemo stores Codex sign-in and rollout data under `<NEMO_DATA_DIR>/codex-home` and always launches Codex with that installation-specific home. Sign in once through the Nemo setup wizard. A different Nemo data directory has a separate Codex sign-in.

## Next steps

- Read [Configure workspaces and data](../how-to/configure-workspaces-and-data.md) before using a separate root, read-only profile, or data directory.
- See [Nemo CLI](../reference/cli.md) for resume and guard commands.
- See [Nemo MCP tools](../reference/mcp-tools.md) for agent-to-agent operations.
