import { z } from "zod";

/**
 * Every FoodFlow event has the same outer shape, whatever is inside `data`.
 *
 * Why an envelope at all? A consumer that has not yet looked at `data` must
 * still be able to answer: which event is this (type), have I seen it (id),
 * which aggregate is it about (key), when did it happen in the producer's
 * clock (occurredAt), which shape does `data` follow (version), who produced it
 * (source) and which request started it (correlationId). Those answers drive
 * routing, deduplication (6.6), ordering checks (6.8) and tracing (10.x), and
 * none of them should require knowing the payload.
 *
 *   id            UUID minted by the producer. The same business fact republished
 *                 (a retry, an outbox resend in 6.5) keeps the same id, so
 *                 consumers can deduplicate on it.
 *   type          "<aggregate>.<fact in the past tense>": order.created,
 *                 payment.succeeded. Past tense because an event records what
 *                 happened; it is not a command to anyone.
 *   occurredAt    ISO-8601 with timezone. The producer's clock, which is the only
 *                 clock that knows when the fact happened.
 *   key           The Kafka partition key. Derived from data by the event's
 *                 definition, never typed by hand (see registry.ts).
 *   version       Schema version of `data`. Bumped only for an additive change;
 *                 a breaking change is a new type (see concepts, Phase 6.2).
 *   source        The producing service name, for logs and dashboards.
 *   correlationId The request id that started the chain, when there was one.
 */
export const EVENT_TYPE_PATTERN = /^[a-z]+\.[a-z_]+$/;

export const envelopeSchema = z.object({
  id: z.uuid(),
  type: z.string().regex(EVENT_TYPE_PATTERN, "type must look like aggregate.fact_happened"),
  occurredAt: z.iso.datetime({ offset: true }),
  key: z.string().min(1).max(128),
  version: z.number().int().min(1),
  source: z.string().min(1).max(40),
  correlationId: z.string().min(1).max(128).optional(),
  data: z.unknown(),
});

export type RawEnvelope = z.infer<typeof envelopeSchema>;

export type EventEnvelope<TType extends string = string, TData = unknown> = Omit<RawEnvelope, "type" | "data"> & {
  type: TType;
  data: TData;
};
