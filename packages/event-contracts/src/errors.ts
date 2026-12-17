export type EventContractErrorCode =
  | "INVALID_ENVELOPE"
  | "UNKNOWN_EVENT_TYPE"
  | "INVALID_EVENT_DATA"
  | "KEY_MISMATCH";

/**
 * Thrown when bytes on the wire (or an object a producer is about to put on
 * the wire) do not match the contract. On the producing side this is a bug and
 * should be loud. On the consuming side it is a poison message: the consumer
 * decides what to do with it (6.2: log and skip; 6.7: dead-letter it).
 */
export class EventContractError extends Error {
  constructor(
    readonly code: EventContractErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "EventContractError";
  }
}
