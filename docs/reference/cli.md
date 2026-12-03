# Nemo CLI

Nemo's CLI starts the local dashboard and runner; it is not a one-shot provider command. Run commands from the Nemo repository.

## `npm start`

### Inputs

- Optional workspace path. Defaults to the current directory.
- Optional `--read-only` immediately after the workspace path.
- Optional prompt after the workspace and permission option. The remaining prompt arguments are joined with spaces.
- `NEMO_DATA_DIR` optionally selects the Nemo database and related local data directory. Without it, macOS uses `~/Library/Application Support/Nemo`; Windows uses `%LOCALAPPDATA%\Nemo`, falling back to `%APPDATA%\Nemo`.

### Result

Starts the runner and local dashboard, prints `Nemo dashboard: <url>` to stderr, then remains open until SIGINT or SIGTERM. Stop it with Ctrl+C in the terminal.

### Errors

A missing or invalid workspace, unavailable provider setup, or startup failure is printed to stderr and exits with status 1. `--read-only` is recognized only immediately after the workspace. The CLI does not accept `claude` or `codex` as a provider selector.

### Example

```sh
npm start -- "$PWD" --read-only "Summarize the files in this workspace."
```

## `npm run agent:turn -- --resume <agent-id> [prompt]`

### Inputs

- Required Nemo agent ID from the dashboard or `list_agents`.
- Optional prompt, joined from remaining arguments.
- Stop the currently running Nemo process before resuming the same installation. A provider may keep the native conversation open while Nemo is running.

### Result

Starts the dashboard and resumes the saved provider conversation for the agent. If a prompt is supplied, Nemo submits it as a turn before waiting. The process remains open until SIGINT or SIGTERM; Ctrl+C stops it.

### Errors

A missing ID prints usage and exits with status 2. A missing agent or saved provider conversation, or a stopped agent, is reported to stderr and exits with status 1. Nemo does not create a replacement conversation for a missing saved session.

### Example

```sh
npm run agent:turn -- --resume "<agent-id>" "Call Nemo list_agents and reply RESUMED."
```

## `npm run guard:uninstall -- <workspace>`

### Inputs

- Required workspace directory previously configured by Nemo's Codex project guard.
- Uses `NEMO_DATA_DIR` when set; otherwise uses the default Nemo data directory.
- Requires the Codex CLI to be available.

### Result

Removes the Nemo-owned project guard setup for that workspace and prints a status message. Existing hook and trust values that predate Nemo are restored or preserved according to the saved setup receipt.

### Errors

A missing workspace argument prints usage and exits with status 2. Provider, workspace, or uninstall failures are printed to stderr and exit with status 1. If no Nemo-owned setup is recorded, the command reports that fact without removing unrelated configuration.

### Example

```sh
npm run guard:uninstall -- "$PWD"
```

On Windows PowerShell, use `npm.cmd run guard:uninstall -- (Get-Location).Path` if `npm.ps1` is blocked.
