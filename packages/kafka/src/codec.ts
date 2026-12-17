import type { FoodFlowEvent } from "@foodflow/event-contracts";
import type { IHeaders, KafkaMessage, Message } from "kafkajs";

/**
 * How an event becomes a Kafka record and back.
 *
 *   key      the envelope key, as UTF-8. The broker hashes these bytes to pick
 *            the partition, so key bytes must be identical across every
 *            producer of the same aggregate, in any language.
 *   value    the envelope as JSON. Human-readable in Kafka UI and the CLI,
 *            which is worth more to a learner (and an on-call engineer) than
 *            the bytes Avro or Protobuf would save. Phase 12 can revisit.
 *   headers  a copy of the routing fields, so a tool (or a DLQ in 6.7) can
 *            route or count without parsing the value.
 */
export const HEADER = {
  type: "event-type",
  id: "event-id",
  version: "event-version",
  source: "event-source",
  contentType: "content-type",
} as const;

export function encodeEvent(event: FoodFlowEvent): Message {
  return {
    key: event.key,
    value: JSON.stringify(event),
    headers: {
      [HEADER.type]: event.type,
      [HEADER.id]: event.id,
      [HEADER.version]: String(event.version),
      [HEADER.source]: event.source,
      [HEADER.contentType]: "application/json",
    },
  };
}

export class MessageCodecError extends Error {
  constructor(message: string, override readonly cause?: unknown) {
    super(message);
    this.name = "MessageCodecError";
  }
}

/** JSON-parse a record's value. Structure and contract checks are parseEvent's job; this only turns bytes into a value. */
export function decodeValue(message: KafkaMessage): unknown {
  if (message.value === null || message.value.length === 0) {
    throw new MessageCodecError("message has no value (tombstone or empty)");
  }
  try {
    return JSON.parse(message.value.toString("utf8"));
  } catch (err) {
    throw new MessageCodecError("message value is not JSON", err);
  }
}

export function decodeHeaders(headers: IHeaders | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined) out[name] = typeof first === "string" ? first : first.toString("utf8");
  }
  return out;
}
