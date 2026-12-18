import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { envelopeSchema, type EventEnvelope } from "./envelope.js";
import { EventContractError } from "./errors.js";
import * as orders from "./events/orders.js";
import * as payments from "./events/payments.js";
import type { EventDefinition } from "./registry.js";
import type { Topic } from "./topics.js";

export { TOPICS, ALL_TOPICS, TOPIC_PARTITIONS, type Topic } from "./topics.js";
export { envelopeSchema, EVENT_TYPE_PATTERN, type EventEnvelope, type RawEnvelope } from "./envelope.js";
export { EventContractError, type EventContractErrorCode } from "./errors.js";
export { defineEvent, type EventDefinition } from "./registry.js";
export { type EventActor } from "./events/shared.js";

/**
 * The registry: every event FoodFlow knows, by type. Adding an event means
 * adding a definition in events/ and one line here; the type system then
 * carries it to every producer and consumer in the workspace.
 */
export const EVENTS = {
  "order.created": orders.orderCreated,
  "order.paid": orders.orderPaid,
  "order.payment_failed": orders.orderPaymentFailed,
  "order.accepted": orders.orderAccepted,
  "order.rejected": orders.orderRejected,
  "order.cancelled": orders.orderCancelled,
  "order.refunded": orders.orderRefunded,
  "payment.initiated": payments.paymentInitiated,
  "payment.succeeded": payments.paymentSucceeded,
  "payment.failed": payments.paymentFailed,
  "payment.refunded": payments.paymentRefunded,
} as const satisfies Record<string, EventDefinition<string, z.ZodType>>;

export type EventType = keyof typeof EVENTS;
export type EventData<T extends EventType> = z.output<(typeof EVENTS)[T]["schema"]>;
export type EventOf<T extends EventType> = EventEnvelope<T, EventData<T>>;
/** The discriminated union of every known event. `switch (event.type)` narrows `event.data`. */
export type FoodFlowEvent = { [T in EventType]: EventOf<T> }[EventType];

export function isEventType(type: string): type is EventType {
  return Object.hasOwn(EVENTS, type);
}

export function topicFor(type: EventType): Topic {
  return EVENTS[type].topic;
}

export interface CreateEventInput<T extends EventType> {
  data: EventData<T>;
  /** The producing service, e.g. "order-service". */
  source: string;
  /** The request id that started the chain, when there is one. */
  correlationId?: string;
  /** Supply to republish the SAME fact (outbox resend, 6.5). Defaults to a fresh UUID. */
  id?: string;
  /** Defaults to now. Supply when the fact happened earlier than the publish (outbox). */
  occurredAt?: Date;
}

/**
 * Build a valid event or throw. The producer never types the key or the
 * version: both come from the definition. Validation happens here, on the
 * producing side, because a contract violation is the producer's bug and the
 * cheapest place to find it is before the bytes leave the process.
 */
export function createEvent<T extends EventType>(type: T, input: CreateEventInput<T>): EventOf<T> {
  const def = EVENTS[type];
  const parsed = def.schema.safeParse(input.data);
  if (!parsed.success) {
    throw new EventContractError("INVALID_EVENT_DATA", `${type} data does not match its schema`, parsed.error.issues);
  }
  const data = parsed.data as EventData<T>;
  const event: EventOf<T> = {
    id: input.id ?? randomUUID(),
    type,
    occurredAt: (input.occurredAt ?? new Date()).toISOString(),
    key: (def.key as (d: EventData<T>) => string)(data),
    version: def.version,
    source: input.source,
    data,
  };
  if (input.correlationId !== undefined) event.correlationId = input.correlationId;
  return event;
}

/**
 * Turn whatever arrived (already JSON-parsed) into a typed event, or throw an
 * EventContractError saying exactly which rule it broke.
 *
 * Forward compatibility on purpose: `data` is parsed with the schema THIS
 * build knows. Unknown fields (a newer producer's additive change) are
 * stripped; a higher `version` is accepted as long as the known fields parse.
 * A producer that removes or renames a field breaks this, which is why that
 * is a new event type, never a version bump.
 */
export function parseEvent(raw: unknown): FoodFlowEvent {
  const env = envelopeSchema.safeParse(raw);
  if (!env.success) {
    throw new EventContractError("INVALID_ENVELOPE", "message is not a FoodFlow event envelope", env.error.issues);
  }
  const { type } = env.data;
  if (!isEventType(type)) {
    throw new EventContractError("UNKNOWN_EVENT_TYPE", `no definition for event type "${type}"`);
  }
  const def = EVENTS[type];
  const data = def.schema.safeParse(env.data.data);
  if (!data.success) {
    throw new EventContractError("INVALID_EVENT_DATA", `${type} data does not match its schema`, data.error.issues);
  }
  const expectedKey = (def.key as (d: unknown) => string)(data.data);
  if (env.data.key !== expectedKey) {
    throw new EventContractError("KEY_MISMATCH", `${type} must be keyed by "${expectedKey}", got "${env.data.key}"`);
  }
  return { ...env.data, type, data: data.data } as FoodFlowEvent;
}
