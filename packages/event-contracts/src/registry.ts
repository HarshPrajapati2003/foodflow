import type { z } from "zod";
import type { Topic } from "./topics.js";

/**
 * One definition per event. The definition is the contract: the type name, the
 * topic it travels on, the schema of `data`, and HOW THE KEY IS DERIVED from
 * the data. The last one matters most: ADR-034 says "payments are keyed by
 * orderId, not paymentId", and a rule that lives in a doc is a rule someone
 * will forget. Here the producer cannot choose a key at all; createEvent()
 * derives it, parseEvent() checks it.
 */
export interface EventDefinition<TType extends string, TSchema extends z.ZodType> {
  readonly type: TType;
  readonly topic: Topic;
  /** Schema version of `data`. Start at 1; bump on additive change only. */
  readonly version: number;
  readonly schema: TSchema;
  readonly key: (data: z.output<TSchema>) => string;
}

export function defineEvent<TType extends string, TSchema extends z.ZodType>(
  def: EventDefinition<TType, TSchema>,
): EventDefinition<TType, TSchema> {
  return def;
}
