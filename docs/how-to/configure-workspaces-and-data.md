# Configure workspaces and data

Choose the project root Nemo uses for new agents, give a separate Nemo installation its own data directory, or start an agent with **Read-only** permissions.

## Before you start

Start Nemo from its repository with Node.js 22.23.5. Workspace paths must name existing directories. Codex workspaces must be within Nemo's configured workspace root and pass its project guard; an outside-root path is refused.

## Steps

1. On first setup, choose the project root in the **Nemo setup** wizard. Nemo stores that path in its local settings. New MCP-spawned agents use this root unless a caller explicitly supplies a workspace override; the dashboard's new-agent form also starts with the saved root.
2. To isolate a local installation, set `NEMO_DATA_DIR` before starting Nemo. Each distinct data directory has its own database, runtime configuration, role settings, artefact library, and Codex sign-in under `codex-home`.

   ```sh
   export NEMO_DATA_DIR="$PWD/.nemo-data/dev"
   npm start
   ```

3. To start a new read-only Nemo Control, use a separate data directory and place `--read-only` between the workspace and the optional initial prompt:

   ```sh
   export NEMO_DATA_DIR="$PWD/.nemo-data/read-only"
   npm start -- "$PWD" --read-only "Summarize the files in this workspace."
   ```

   The **Read-only** permission applies to the starting agent. It does not change Nemo's stored project root or existing agents.

4. On Windows PowerShell, use `npm.cmd` if script execution blocks `npm.ps1`; environment variables use PowerShell syntax:

   ```powershell
   $env:NEMO_DATA_DIR = "$PWD/.nemo-data/dev"
   npm.cmd start
   ```

## Verify

The dashboard URL is printed by the process. The setup page shows the saved project root. To use a separate installation, confirm that you launched it with the intended `NEMO_DATA_DIR` before creating agents; existing data and Codex sign-in are not copied between directories.

## Troubleshooting

- **Workspace does not exist or cannot be accessed:** select an existing directory and verify filesystem permissions.
- **Codex refuses a workspace:** keep the selected workspace within Nemo's configured root and let Nemo establish and verify its project guard before a turn.
- **Automatic startup is paused after repeated provider failures:** Nemo allows five minutes for a cold provider start. Automatic startup covers a seat that was working at restart and a seat with **Startup turn on restart** on; other seats open on their first message. After three explicit start failures for one seat, its error explains that automatic startup has stopped. Send a new message or use **Retry** to clear the breaker and try again.
- **The agent needs broader permissions:** start or create an agent with **Full access** rather than assuming **Read-only** can be changed in place.
- **You need to remove Nemo's Codex guard setup:** use the `guard:uninstall` command in [Nemo CLI](../reference/cli.md). It uses the data directory active for that invocation.
