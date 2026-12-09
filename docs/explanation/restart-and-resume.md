# Restart, lazy resume and seat health

When Nemo starts, it sends no model turn to an existing seat unless you turn on **Startup turn on restart** for it. Each seat resumes from its saved conversation on its first real message, and a free local health check tells you which seats may not resume cleanly.

## Context

Nemo used to send every seat the startup-check prompt on each restart. That made the provider read the seat's whole saved conversation again, which costs tokens that grow with the conversation, to learn nothing the provider's own session files do not already say.

## Design

**No restart turn.** `NemoRunner.start()` reopens only the seats whose saved status was working and that have a saved conversation, so Nemo can observe work the provider may still be doing. Idle seats stay closed. A seat that was marked working but has no saved conversation is set back to idle. New seats, **resurrect** and a runtime switch still send the startup-check prompt, which dashboard and history views hide.

**Lazy resume.** The first real message to a seat opens its native session from the stored `providerConversationId`, so its memory is unchanged. A message is anything delivered to the seat: yours, an agent message, a system notice, a reminder or a scheduled prompt. A seat with no saved conversation starts fresh on its first message. A failed resume is an ordinary delivery failure: the seat stays idle, the next message tries again, and the start breaker still stops repeated explicit start failures.

**Health check.** For every seat that is not stopped, Nemo runs these checks in parallel, with no model call, no network call and no long-lived process:

1. The provider CLI can be found.
2. If the seat has a saved conversation, its transcript exists and is readable. For Claude Code this is the computed transcript path. For Codex it is a `rollout-<timestamp>-<threadId>.jsonl` file under `sessions/YYYY/MM/DD/` or `archived_sessions/` in Nemo's `codex-home` (the `CODEX_HOME` Nemo gives Codex). Nemo's own archive rotation rewrites the rollout in place, so it does not move it. Antigravity is skipped.
3. A sign-in looks present, from local files and environment variables only. Claude Code: `CLAUDE_CODE_OAUTH_TOKEN`, an API key variable, or `.credentials.json` under `CLAUDE_CONFIG_DIR` or `~/.claude`. An expired access token is a warning only when no refresh token is saved, because Claude Code refreshes it itself. On macOS, where Claude Code keeps its sign-in in the Keychain, a missing file is not a failure. Codex: `auth.json` in `codex-home`, an API key variable, or a configured credential store, which counts as unknown. Antigravity is unknown. Unknown is never a warning.
4. The workspace folder exists.

The result is **ok**, or **warn** with a short reason per failed check. It lives in memory, so a restart recomputes it, and is shown in the seat list as a muted ✓ or an amber ⚠ whose tooltip lists the reasons. A failed resume re-runs that seat's check, and a successful turn clears its warning. A warning never blocks a message.

## What you see after a restart

**Conversation history needs no live session.** The conversation pane reads the saved native transcript, so a seat's earlier conversation shows right after a restart, before any turn. Reading opens no provider session and uses no tokens.

**The restart card.** At the bottom of Nemo Control's conversation Nemo shows "Nemo restarted at HH:MM". It has the seat health summary (`✓ n`, then `⚠ seat: reasons` for each seat that failed a check, with "checking…" until the start-up checks finish) and the seats that were working at restart. It is part of the dashboard state only: it is never sent to a model, costs no turn or token, and is built from live data. **Dismiss** hides it for this restart in this browser.

## Startup turn on restart (opt-in)

**Startup turn on restart** is off everywhere by default. Set it for a role under **Settings → Roles**, or for one seat under **Overview**. A seat's own value wins over its role's, and **Use role’s setting** clears the seat value. When it is on, `start()` sends that seat, and only that seat, the startup-check turn, which re-reads its whole conversation and costs tokens. A seat that was working at restart is restored as before and gets no extra turn.

## Trade-offs

- The health check can warn about something that would still work, such as a transcript in a location Nemo does not look. It prefers "ok" or "unknown" over a false warning where it cannot tell.
- A seat's first message after a restart is slower, because the session opens then rather than at start-up.
- Because no turn runs at start-up, a broken sign-in is found by the health check or by the first message, not by a startup turn.
