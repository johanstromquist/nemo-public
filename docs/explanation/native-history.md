# Native conversation history

Nemo reads conversation entries from each agent's saved provider session references. The dashboard pages active native history and keeps legacy database history intact without using it as a fallback.

## Context

Claude Code and Codex persist conversations in different native formats. Antigravity writes a native `transcript.jsonl` that Nemo reads for its active conversation history. Nemo keeps the provider and native session ID for every session attached to an agent, then selects the matching provider reader for each page. This lets one Nemo agent retain readable history when its runtime changes.

## Design

The conversation view loads a bounded first page and offers **Load older history** when more records are available. The cursor continues within the current session and then across saved session references. Each session keeps its provider-native order; transcript timestamps are display metadata and do not reorder records across different native sessions. Nemo decodes conversation messages and tool activity while filtering provider bookkeeping that is not part of the visible conversation. Message cards that the seat sent to other seats are merged among its native records by send time, so each card sits before the reply that followed it. Native history never waits on those cards: Nemo reserves at least one provider read per request for the transcript, so after a restart the newest replies show at once and cards that need extra reads can fill in over the first few refreshes.

If Codex reports that a saved thread's rollout is missing, Nemo starts a replacement thread and records an inline notice at the start of that session's history. Other resume failures are reported without opening a replacement thread.

For messages sent with dashboard attachments, Nemo joins display metadata by the saved agent and native client-message ID. History pages contain opaque attachment IDs and display names, not file bytes or storage paths. Before decoding JSONL, the reader strips base64 image and document payload fields so those bytes do not become transcript strings. The original attachment remains in the agent's `NEMO_DATA_DIR` and can be opened through the authenticated local dashboard.

Agents can inspect their own active transcripts through the read-only MCP tool. Nemo Control can inspect any Nemo seat and team leads can inspect their own workers. The tool uses the same native transcript readers as the dashboard. [Read agent history](../reference/mcp-tools.md#read_agent_history)

A message sent between Nemo agents is shown once when it is correlated with the recipient's native user-message record. The assistant repeating marker text is not treated as a delivery. While a new submission is still live, Nemo can show its local entry until the native record is available.

A pre-existing chat with no saved native session reference has no native history source. Nemo reports that native history is unavailable; legacy SQLite rows remain stored and are not substituted into the conversation. No migration or backfill is performed for those chats.

After a turn, an oversized transcript becomes eligible for automatic rotation once the seat has been idle for five minutes. Rotation removes records before a usable native compaction checkpoint. Automatic archive rotation is supported for Claude Code and Codex; Antigravity history is not rotated. The dashboard continues to page the active transcript; older archived segments are available to the owning agent through the ordered archive index supplied in its session instructions. Read [Archive an agent conversation](../how-to/archive-agent-history.md) for the operation and its limits.

## Trade-offs

Native history keeps provider tool IDs, statuses, and message identity aligned with the running harness, but old chats without native session references cannot use this reader. Cross-session history follows saved session order rather than comparing provider timestamps, which may have different clocks or semantics.
