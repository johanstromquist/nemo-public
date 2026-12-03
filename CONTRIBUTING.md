# Contributing to Nemo

Thanks for helping improve Nemo. I maintain the project and handle merges. Contributions are welcome through GitHub issues and pull requests.

## Before you start

- **Small fixes and documentation improvements** can go straight to a pull request.
- **Bug reports** should include your OS, Nemo commit or release, which provider you used if relevant, and the steps to reproduce the problem.
- **New features or changes to existing behavior** should start with an issue. Describe what you’re trying to do and how the change would help. Wait for my feedback before investing in a large change.

Use synthetic examples or sanitized excerpts in public issues and pull requests. Keep credentials, private transcripts, and internal environment details out of them.

## Make and verify your change

Fork Nemo and create a branch from `main`. Follow the [README quick start](README.md#quick-start) to install and build it.

Run `npm test` for code changes. If you change the dashboard, test the affected workflow in the built app using the [browser regression guide](docs/how-to/run-browser-regression.md). If a change affects provider or platform behavior, say which providers and operating systems you tested.

## Open a pull request

Open the PR against `main` and keep it focused on one change. Describe the problem, what you changed, and how you verified it. Link the issue if there is one, and update the relevant documentation when behavior changes.

I’ll review the PR, ask for changes where needed, and merge it when it’s ready.
