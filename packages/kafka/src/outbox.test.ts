import { randomUUID } from "node:crypto";
import { createEvent, type FoodFlowEvent } from "@foodflow/event-contracts";
import { createLogger } from "@foodflow/logger";
import { describe, expect, it } from "vitest";
import { OutboxRelay, type OutboxRow, type OutboxStore } from "./outbox.js";
import type { EventPublisher, PublishReceipt } from "./producer.js";

/** No broker here: the relay's rules (order, stop-on-failure, lease, poison) are tested against fakes. */
const logger = createLogger({ serviceName: "outbox-tests", level: "silent", pretty: false });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class MemoryStore implements OutboxStore {
  rows: Array<OutboxRow & { publishedAt: Date | null }> = [];
  heldElsewhere = false;
  private seq = 0n;
  add(payload: unknown, type = "order.accepted", key = randomUUID(), createdAt = new Date()) {
    this.seq += 1n;
    this.rows.push({ id: this.seq, eventId: randomUUID(), type, key, payload, createdAt, publishedAt: null });
    return this.seq;
  }
  addEvent(e: FoodFlowEvent) {
    return this.add(e, e.type, e.key);
  }
  async withLease<T>(work: (batch: { fetch(limit: number): Promise<OutboxRow[]>; markPublished(ids: OutboxRow["id"][]): Promise<void> }) => Promise<T>) {
    if (this.heldElsewhere) return { held: false as const };
    const result = await work({
      fetch: async (limit) => this.rows.filter((r) => r.publishedAt === null).slice(0, limit),
      markPublished: async (ids) => {
        for (const r of this.rows) if (ids.includes(r.id)) r.publishedAt = new Date();
      },
    });
    return { held: true as const, result };
  }
  async prunePublished(olderThan: Date) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => r.publishedAt === null || r.publishedAt >= olderThan);
    return before - this.rows.length;
  }
  unpublished() {
    return this.rows.filter((r) => r.publishedAt === null).map((r) => r.id);
  }
}

class FakeBus implements EventPublisher {
  published: FoodFlowEvent[] = [];
  failOn: ((e: FoodFlowEvent) => boolean) | null = null;
  async publish(event: FoodFlowEvent): Promise<PublishReceipt> {
    if (this.failOn?.(event)) throw new Error("broker unreachable");
    this.published.push(event);
    return { topic: "fake", partition: 0, offset: String(this.published.length - 1) };
  }
}

const orderIds = new Map<string, string>();
/** "A", "B": readable labels for orders, mapped to stable uuids (the contract wants uuids). */
const orderOf = (label: string) => orderIds.get(label) ?? (orderIds.set(label, randomUUID()), orderIds.get(label)!);
const accepted = (label: string) => createEvent("order.accepted", { source: "outbox-tests", data: { orderId: orderOf(label), customerId: randomUUID(), restaurantId: randomUUID(), actor: "RESTAURANT_OWNER" } });
const setup = (opts: { pollIntervalMs?: number; batchSize?: number; keepPublishedMs?: number } = {}) => {
  const store = new MemoryStore();
  const bus = new FakeBus();
  const relay = new OutboxRelay({ store, publisher: bus, logger, ...opts });
  return { store, bus, relay };
};

describe("OutboxRelay", () => {
  it("publishes the oldest rows first, marks them, and reports the counts", async () => {
    const { store, bus, relay } = setup();
    const [a, b, c] = [accepted("A"), accepted("B"), accepted("A")];
    for (const e of [a, b, c]) store.addEvent(e);
    expect(await relay.runOnce()).toMatchObject({ held: true, published: 3, remaining: 0, oldestWaitingMs: 0 });
    expect(bus.published.map((e) => e.id)).toEqual([a.id, b.id, c.id]);
    expect(store.unpublished()).toEqual([]);
    expect(await relay.runOnce()).toMatchObject({ published: 0, remaining: 0 }); // nothing left: no publish, no mark
  });

  it("stops at the first failure so one order's facts never overtake each other; the next tick resumes in order", async () => {
    const { store, bus, relay } = setup();
    const [first, stuck, later] = [accepted("A"), accepted("B"), accepted("B")];
    for (const e of [first, stuck, later]) store.addEvent(e);
    bus.failOn = (e) => e.id === stuck.id;
    const tick = await relay.runOnce();
    expect(tick).toMatchObject({ published: 1, remaining: 2 });
    expect(tick.failed).toBeInstanceOf(Error);
    expect(tick.oldestWaitingMs).toBeGreaterThanOrEqual(0);
    expect(bus.published.map((e) => e.id)).toEqual([first.id]); // "later" (same order as "stuck") did NOT jump the queue
    expect(store.unpublished()).toEqual([2n, 3n]);

    bus.failOn = null;
    expect(await relay.runOnce()).toMatchObject({ published: 2, remaining: 0 });
    expect(bus.published.map((e) => e.id)).toEqual([first.id, stuck.id, later.id]);
  });

  it("does nothing while another instance holds the lease, and takes over when it is free", async () => {
    const { store, bus, relay } = setup();
    store.addEvent(accepted("A"));
    store.heldElsewhere = true;
    expect(await relay.runOnce()).toEqual({ held: false, published: 0, remaining: 0, oldestWaitingMs: 0 });
    expect(bus.published).toEqual([]);
    store.heldElsewhere = false;
    expect(await relay.runOnce()).toMatchObject({ held: true, published: 1 });
  });

  it("skips a row that is not a valid event (our own bug) instead of blocking everything behind it", async () => {
    const { store, bus, relay } = setup();
    store.add({ not: "an event" }, "garbage", "x");
    const good = accepted("A");
    store.addEvent(good);
    expect(await relay.runOnce()).toMatchObject({ published: 2, remaining: 0 }); // the skip counts as handled: the row is marked, never retried
    expect(bus.published.map((e) => e.id)).toEqual([good.id]);
    expect(store.unpublished()).toEqual([]);
  });

  it("a full batch is followed by another tick at once; an empty table waits pollIntervalMs; stop() waits for the tick in flight", async () => {
    const { store, bus, relay } = setup({ pollIntervalMs: 30, batchSize: 2 });
    for (let i = 0; i < 5; i++) store.addEvent(accepted(`O${i}`));
    relay.start();
    await sleep(100);
    expect(bus.published).toHaveLength(5);
    store.addEvent(accepted("late"));
    await sleep(100);
    expect(bus.published).toHaveLength(6);
    await relay.stop();
    store.addEvent(accepted("after stop"));
    await sleep(80);
    expect(bus.published).toHaveLength(6);
  });

  it("prunes published rows older than keepPublishedMs and keeps unpublished ones whatever their age", async () => {
    const { store, relay } = setup({ keepPublishedMs: 1_000 });
    const old = store.addEvent(accepted("old"));
    store.rows[0]!.publishedAt = new Date(Date.now() - 5_000);
    store.add(accepted("never left"), "order.accepted", "k", new Date(Date.now() - 86_400_000)); // a day old, unpublished
    await relay.runOnce(); // publishes the waiting row and runs the first prune
    expect(store.rows.map((r) => r.id)).not.toContain(old);
    expect(store.rows).toHaveLength(1);
  });
});
