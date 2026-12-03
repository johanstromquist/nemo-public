/** Sender, recipient, and stable delivery identity embedded in native user input. */
export interface NemoMessageMarker {
  id: string;
  senderId: string;
  recipientId: string;
}

const markerLine = /^\[NEMO-MESSAGE v1 id=([A-Za-z0-9._:-]{1,128}) sender=([A-Za-z0-9._:-]{1,128}) recipient=([A-Za-z0-9._:-]{1,128})\]$/;

/** Formats the validated first-line marker used to identify a Nemo inter-agent delivery. */
export function formatNemoMessageMarker(marker: NemoMessageMarker): string {
  if (![marker.id, marker.senderId, marker.recipientId].every(value => /^[A-Za-z0-9._:-]{1,128}$/.test(value))) {
    throw new Error("Nemo message marker contains an invalid identifier.");
  }
  return `[NEMO-MESSAGE v1 id=${marker.id} sender=${marker.senderId} recipient=${marker.recipientId}]`;
}

/** Prefixes user text so native transcripts can reconcile delivery after restart. */
export function markNemoMessage(text: string, marker: NemoMessageMarker): string {
  return `${formatNemoMessageMarker(marker)}\n${text}`;
}

/** Accepts a delivery only when its first-line marker matches the native user-record ID. */
export function parseNemoInboundMessage(text: string, nativeMessageId: string): { text: string; marker: NemoMessageMarker } | null {
  const newline = text.indexOf("\n");
  if (newline < 0) return null;
  const match = markerLine.exec(text.slice(0, newline).replace(/\r$/, ""));
  if (!match || match[1] !== nativeMessageId) return null;
  return { text: text.slice(newline + 1), marker: { id: match[1], senderId: match[2]!, recipientId: match[3]! } };
}
