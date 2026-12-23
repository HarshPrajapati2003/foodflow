import { createLogger } from "@foodflow/logger";
import type { Kafka } from "kafkajs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventConsumer } from "./consumer.js";

/**
 * No broker here: a fake kafkajs consumer lets the test fire the CRASH
 * instrumentation event on demand. What is under test is what EventConsumer
 * does AFTER kafkajs has given up (restart=false): the real case in the 6.5
 * drill was a broker restart surfacing KafkaJSGroupCoordinatorNotFound.
 */
const logger = createLogger({ serviceName: "kafka-tests", level: "silent", pretty: false });

type Listener = (ev: { payload: unknown }) => void;

function fakeKafka() {
  const listeners = new Map<string, Listener[]>();
  const calls: string[] = [];
  let connectFailures = 0;
  const consumer = {
    events: { GROUP_JOIN: "consumer.group_join", REBALANCING: "consumer.rebalancing", CRASH: "consumer.crash" },
    on(name: string, fn: Listener) {
      listeners.set(name, [...(listeners.get(name) ?? []), fn]);
      return () => {};
    },
    async connect() {
      calls.push("connect");
      if (connectFailures > 0) {
        connectFailures -= 1;
        throw new Error("connect ECONNREFUSED");
      }
    },
    async subscribe() {
      calls.push("subscribe");
    },
    async run() {
      calls.push("run");
    },
    async disconnect() {
      calls.push("disconnect");
    },
  };
  return {
    kafka: { consumer: () => consumer } as unknown as Kafka,
    calls,
    failNextConnects(n: number) {
      connectFailures = n;
    },
    crash(restart: boolean) {
      for (const fn of listeners.get("consumer.crash") ?? []) fn({ payload: { error: new Error("Failed to find group coordinator"), restart, groupId: "g" } });
    },
  };
}

const START = ["connect", "subscribe", "run"];

describe("EventConsumer revives itself after a crash kafkajs abandoned", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a crash with restart=false is restarted by us after 1 s; one kafkajs restarts itself is left alone", async () => {
    const f = fakeKafka();
    const c = new EventConsumer(f.kafka, { groupId: "g", topics: ["t"], logger });
    await c.start(async () => {});
    expect(f.calls).toEqual(START);

    f.crash(true); // retriable: kafkajs restarts it, we must not double up
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.calls).toEqual(START);

    f.crash(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(f.calls).toEqual(START);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.calls).toEqual([...START, ...START]);
    expect(c.assignment).toEqual({}); // the old assignment is gone until the group answers again
  });

  it("backs off 1 s, 2 s, 4 s while the restart keeps failing, and starts over at 1 s after a success", async () => {
    const f = fakeKafka();
    const c = new EventConsumer(f.kafka, { groupId: "g", topics: ["t"], logger });
    await c.start(async () => {});
    f.failNextConnects(2);

    f.crash(false);
    await vi.advanceTimersByTimeAsync(1_000); // attempt 1 fails
    expect(f.calls.filter((x) => x === "connect")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(f.calls.filter((x) => x === "connect")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1); // attempt 2 at +2 s fails
    expect(f.calls.filter((x) => x === "connect")).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(4_000); // attempt 3 at +4 s succeeds
    expect(f.calls.filter((x) => x === "run")).toHaveLength(2);

    f.crash(false); // a later crash waits 1 s again, not 8 s
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.calls.filter((x) => x === "run")).toHaveLength(3);
  });

  it("stop() cancels a pending restart", async () => {
    const f = fakeKafka();
    const c = new EventConsumer(f.kafka, { groupId: "g", topics: ["t"], logger });
    await c.start(async () => {});
    f.crash(false);
    await c.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.calls).toEqual([...START, "disconnect"]);
  });
});
