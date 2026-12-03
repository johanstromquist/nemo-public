# Nemo video series outline

Each clip covers one outcome and stands on its own. Keep each follow-up to one task. The first-run video takes about 80 seconds, while the other walkthroughs are roughly 20–35 seconds each. The [browser regression runbook](../how-to/run-browser-regression.md) supplies fixtures and observable checks. The case IDs below identify what to rehearse before recording.

## Episode plan

| Clip | What to show | End frame | Regression starting point |
| --- | --- | --- | --- |
| 1. Set up Nemo | Start from the first-run wizard with an installed, signed-in harness. Choose a disposable project root. Choose the model and default harness for Nemo Control, Team lead, and Default Worker. Review and save. | Nemo Control reaches **Ready to talk** in the chosen workspace. | SET-01, SET-03 |
| 2. Ask Nemo Control to build a team | In Nemo Control chat, ask for a **Release Review** team and a **Review Lead** seat. Show the team and lead appear. Then ask Review Lead to spawn **Release Notes**, its worker, with the initial task “Draft a three-point release checklist.” | The tree shows the team, lead, and worker, and the worker has its task. | TEAM-03 |
| 3. Build a team in the dashboard | Open **New team**, name it **Docs Review**, then add a team lead via **New agent**. Add a worker through the same form and choose **Create and start**. | The worker sits under the right lead and shows its initial task. | TEAM-01, TEAM-02 |
| 4. Get agents to use Nemo’s tools | Ask the lead to call `list_agents`, then use `send_message` with `expectsResult: true` to delegate a small task. Have the worker use `report_result`. Open the relevant tool chip and **Team activity**. | The worker received the task once and the result appears in the lead’s chat. | CHAT-04, CHAT-05 |
| 5. Publish and preview an artefact | Ask the worker to write a small CSV in its workspace and call `publish_artefact`. Open **Artefacts**, preview the table, and download it. | The preview shows the agent’s actual CSV and the browser has downloaded it. | PANEL-04 |
| 6. Set up your workspace and roles | Use **Settings → Open setup wizard** to show where the saved project root lives. In **Settings**, edit a default worker model or configure a dedicated worker role. Show the saved role in **New agent** and where an explicit workspace can be supplied. | The selected defaults are visible before creating a seat. | SET-04, PANEL-06 |
| 7. Change a seat’s harness and model | In **Overview**, select the other harness for an idle seat, choose a model from its catalog, and save. Show the seat’s previous chat and the new runtime. In a separate cut, save a model change during a working turn and show the next-turn notice. | The same seat displays its selected harness and model, with the prior chat still available. | PANEL-02, PANEL-03 |
| 8. Follow a chat through restart | Send a message that produces a short Markdown table and a tool call. Expand the tool result and use **Load older history** in a pre-seeded conversation. Restart Nemo with the same data directory and reopen the seat. | The same message and tool result return from the harness’s native transcript. | CHAT-03, CHAT-04, CHAT-07 |
| 9. Read a worker’s native history | Ask a supervising lead to call `read_agent_history` for its worker. Expand the result and continue with its cursor if present. Explain that the lead’s scope follows current supervision. | The lead can point to a specific prior worker action in the returned history. | CHAT-06 |
| 10. Read the Usage tab | After a short turn, open **Usage**. Point to input, output, cache totals, and the limit or reset fields when the provider supplies them. | Viewers can find usage and distinguish it from provider plan limits. | PANEL-05 |
| 11. Resume after harness compaction | Use a disposable Codex conversation. Show a completed turn and the harness producing a native compaction checkpoint. Resume the same conversation and send one follow-up. | The same session continues after the provider checkpoint. Explain that the checkpoint makes later rotation possible. | LIFE-03 |
| 12. Archive and recover older context | Use a checkpointed transcript with a known older marker. Show automatic rotation with a sped-up fixture and label the time compression. Mention production thresholds of 200 MB for Codex and 2 GB for Claude and five uninterrupted idle minutes. Briefly point out Nemo Control’s manual `archive_history` tool. Ask the seat to recover the marker using its archive guidance. | The seat continues on the same native session and retrieves its archived marker. | LIFE-03, LIFE-04 |

## Recording and publication

- Capture the real built dashboard in a disposable workspace. Use an approved live context for native Codex compaction and resume. Use deterministic fixtures for long transcripts, delayed turns, and idle timing. Label simulated provider behavior and time compression where shown.
- Start after provider sign-in. Use sample prompts and files, and frame the dashboard to keep account details, personal paths, and unrelated chat out of the recording.
- Use captions for every clip. Keep playback user-controlled and preserve legible UI text. Cut waiting time while showing the state before and after the wait.
- Name each compressed MP4, English WebVTT file, and JPG poster after its episode ID in [the page](../index.html). Keep the files in the videos directory beside [the video manifest](videos.js). Verify playback and captions on the published project URL.

The landing page entry point is `docs/index.html`. When the project is ready for public launch, configure GitHub Pages to deploy from `main` and `/docs`, then use `https://johanstromquist.github.io/Nemo/` as the repository website.
