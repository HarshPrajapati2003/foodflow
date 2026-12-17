import { describe, expect, it } from "vitest";
import {
  ALL_TOPICS,
  EVENTS,
  EVENT_TYPE_PATTERN,
  EventContractError,
  createEvent,
  parseEvent,
  topicFor,
  type EventType,
} from "./index.js";

const ids = {
  order: "0193c1f0-7c3e-7c9a-9d2e-3f4b5a6c7d8e",
  customer: "0193c1f0-7c3e-7c9a-9d2e-3f4b5a6c7d8f",
  restaurant: "0193c1f0-7c3e-7c9a-9d2e-3f4b5a6c7d90",
  payment: "0193c1f0-7c3e-7c9a-9d2e-3f4b5a6c7d91",
  item: "0193c1f0-7c3e-7c9a-9d2e-3f4b5a6c7d92",
};

const createdData = {
  orderId: ids.order,
  customerId: ids.customer,
  restaurantId: ids.restaurant,
  currency: "INR",
  subtotalMinor: 45000,
  deliveryFeeMinor: 3000,
  totalMinor: 48000,
  items: [{ itemId: ids.item, name: "Paneer tikka", priceMinor: 22500, quantity: 2, lineTotalMinor: 45000 }],
};

function expectContractError(fn: () => unknown, code: EventContractError["code"]) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EventContractError);
    expect((err as EventContractError).code).toBe(code);
    return err as EventContractError;
  }
  throw new Error(`expected EventContractError ${code}`);
}

describe("createEvent", () => {
  it("fills the envelope from the definition: key derived from data, version from the schema", () => {
    const event = createEvent("order.created", { data: createdData, source: "order-service", correlationId: "req-1" });

    expect(event.type).toBe("order.created");
    expect(event.key).toBe(ids.order);
    expect(event.version).toBe(1);
    expect(event.source).toBe("order-service");
    expect(event.correlationId).toBe("req-1");
    expect(event.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Date.parse(event.occurredAt)).toBeGreaterThan(Date.now() - 5_000);
    expect(event.data.items[0]?.name).toBe("Paneer tikka");
  });

  it("payments are keyed by orderId, not paymentId (ADR-034)", () => {
    const event = createEvent("payment.succeeded", {
      data: {
        paymentId: ids.payment,
        orderId: ids.order,
        customerId: ids.customer,
        amountMinor: 48000,
        currency: "INR",
        provider: "mock",
        providerRef: "ch_mock_1",
      },
      source: "payment-service",
    });
    expect(event.key).toBe(ids.order);
    expect(topicFor(event.type)).toBe("foodflow.payments");
  });

  it("rejects data that breaks the schema before anything is sent", () => {
    const err = expectContractError(
      () => createEvent("order.created", { data: { ...createdData, totalMinor: -1 }, source: "order-service" }),
      "INVALID_EVENT_DATA",
    );
    expect(JSON.stringify(err.details)).toContain("totalMinor");
  });

  it("keeps a supplied id and occurredAt so a republished fact stays the same fact", () => {
    const when = new Date("2026-12-17T10:00:00.000Z");
    const event = createEvent("order.accepted", {
      data: { orderId: ids.order, customerId: ids.customer, restaurantId: ids.restaurant, actor: "RESTAURANT_OWNER" },
      source: "order-service",
      id: "11111111-1111-4111-8111-111111111111",
      occurredAt: when,
    });
    expect(event.id).toBe("11111111-1111-4111-8111-111111111111");
    expect(event.occurredAt).toBe("2026-12-17T10:00:00.000Z");
  });
});

describe("parseEvent", () => {
  it("round-trips through JSON", () => {
    const event = createEvent("order.created", { data: createdData, source: "order-service" });
    const parsed = parseEvent(JSON.parse(JSON.stringify(event)));
    expect(parsed).toEqual(event);
    if (parsed.type === "order.created") expect(parsed.data.totalMinor).toBe(48000);
  });

  it("rejects something that is not an envelope", () => {
    expectContractError(() => parseEvent({ hello: "world" }), "INVALID_ENVELOPE");
    expectContractError(() => parseEvent("not even an object"), "INVALID_ENVELOPE");
    expectContractError(() => parseEvent(null), "INVALID_ENVELOPE");
  });

  it("rejects a type this build does not know", () => {
    const event = createEvent("order.created", { data: createdData, source: "order-service" });
    expectContractError(() => parseEvent({ ...event, type: "order.teleported" }), "UNKNOWN_EVENT_TYPE");
  });

  it("rejects a key that does not match the data: the partition rule is checked, not trusted", () => {
    const event = createEvent("order.created", { data: createdData, source: "order-service" });
    expectContractError(() => parseEvent({ ...event, key: ids.payment }), "KEY_MISMATCH");
  });

  it("is forward compatible: strips unknown fields and accepts a higher version", () => {
    const event = createEvent("order.created", { data: createdData, source: "order-service" });
    const fromNewerProducer = { ...event, version: 2, data: { ...event.data, tipMinor: 500 } };
    const parsed = parseEvent(fromNewerProducer);
    expect(parsed.version).toBe(2);
    expect((parsed.data as Record<string, unknown>)["tipMinor"]).toBeUndefined();
  });

  it("rejects data that lost a required field", () => {
    const event = createEvent("order.created", { data: createdData, source: "order-service" });
    const { totalMinor: _dropped, ...rest } = event.data;
    expectContractError(() => parseEvent({ ...event, data: rest }), "INVALID_EVENT_DATA");
  });
});

describe("the registry", () => {
  const types = Object.keys(EVENTS) as EventType[];

  it("every definition's type matches its registry key and the naming pattern", () => {
    for (const type of types) {
      expect(EVENTS[type].type).toBe(type);
      expect(type).toMatch(EVENT_TYPE_PATTERN);
    }
  });

  it("every event lives on the topic of its own aggregate", () => {
    for (const type of types) {
      const aggregate = type.split(".")[0];
      expect(ALL_TOPICS).toContain(EVENTS[type].topic);
      expect(EVENTS[type].topic).toBe(`foodflow.${aggregate}s`);
    }
  });

  it("every schema version starts at 1 or above", () => {
    for (const type of types) expect(EVENTS[type].version).toBeGreaterThanOrEqual(1);
  });
});
