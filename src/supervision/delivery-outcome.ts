/**
 * Thrown by a send whose failure happened after the provider may have accepted the message, so the caller cannot know
 * whether it was delivered. It is the complement of `DefiniteDeliveryError` (episode-gate.ts), which confirms the
 * recipient did not accept the message. The message carries `UNCERTAIN_DELIVERY_NOTE` so the caller knows what to do.
 */
export class DeliveryOutcomeUnknownError extends Error {
  constructor(public readonly causeError: unknown) {
    super(`Delivery outcome unknown: ${causeError instanceof Error ? causeError.message : String(causeError)}. ${UNCERTAIN_DELIVERY_NOTE}`);
    this.name = "DeliveryOutcomeUnknownError";
  }
}

/** Guidance returned with an uncertain send and with a repeat of a send whose outcome is unknown. */
export const UNCERTAIN_DELIVERY_NOTE = "Delivery outcome unknown; check list_messages, or resend with a new clientKey if it is missing.";
