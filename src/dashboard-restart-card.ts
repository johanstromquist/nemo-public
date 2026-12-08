import type { RestartCard } from "./types.js";

/** localStorage key holding the `restartedAt` of the card the user dismissed; a new restart has a new value, so its card shows again. */
export const RESTART_CARD_DISMISSED_KEY = "nemo-restart-card-dismissed";

/** "HH:MM" in the viewer's local time, used by the card title ("Nemo restarted at 14:05"). Empty for an unreadable time. */
export function restartTimeLabel(restartedAt: string): string {
  const date = new Date(restartedAt);
  return Number.isNaN(date.valueOf()) ? "" : `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * Builds the zero-token "Nemo restarted at HH:MM" card for the bottom of Nemo Control's conversation. It is a dashboard
 * element only: it is drawn from the state snapshot and never reaches a model. It shows the seat health summary
 * ("checking…" until the start-up checks finish, then `✓ n` and one `⚠ seat: reasons` per warning) and the seats
 * that were working at restart; `onDismiss` is called when the user selects Dismiss.
 */
export function buildRestartCard(card: RestartCard, onDismiss: () => void,
  node: <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => HTMLElementTagNameMap[K]): HTMLElement {
  const root = node("section"); root.className = "restart-card"; root.setAttribute("aria-label", "Nemo restart summary");
  const head = node("div"); head.className = "restart-card-head";
  const dismiss = node("button", "Dismiss"); dismiss.type = "button"; dismiss.className = "restart-card-dismiss";
  dismiss.addEventListener("click", onDismiss);
  head.append(node("strong", `Nemo restarted at ${restartTimeLabel(card.restartedAt)}`), dismiss);
  root.append(head);
  const line = (label: string, ...parts: Array<string | HTMLElement>): HTMLElement => {
    const row = node("p"); row.className = "restart-card-row"; const key = node("span", label); key.className = "restart-card-label";
    row.append(key, ...parts); return row;
  };
  if (card.health) {
    const health = card.health;
    const parts: Array<string | HTMLElement> = [node("span", `${health.pending ? "checking… " : ""}✓ ${health.ok}`)];
    for (const warning of health.warnings) {
      const item = node("span", `⚠ ${warning.seat}: ${warning.reasons.join("; ")}`); item.className = "restart-card-warn"; parts.push(item);
    }
    root.append(line("Seats", ...parts));
  }
  root.append(line("Working at restart", card.workingSeats.length ? card.workingSeats.join(", ") : "none"));
  const note = node("p", "Not sent to any model. Seats resume on their first message."); note.className = "restart-card-note"; root.append(note);
  return root;
}
