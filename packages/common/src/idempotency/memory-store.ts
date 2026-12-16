import { randomUUID } from "node:crypto";
import type { IdempotencyOptions, IdempotencyStore, Reservation } from "./idempotency.js";

interface Row {
  id: string;
  fingerprint: string;
  state: "IN_PROGRESS" | "COMPLETED";
  leaseToken: string;
  leasedAt: Date;
  expiresAt: Date;
  status?: number;
  body?: unknown;
}

/**
 * The protocol with a Map behind it. For tests and single-process experiments
 * ONLY: it forgets everything on restart and two instances never agree, which
 * is exactly what an idempotency store must never do. It exists so a service
 * can test its handlers against the real middleware without a database, and
 * so the middleware itself can be tested here without one. Same decisions as
 * the Postgres stores, in the same order; if the two ever disagree, the
 * Postgres one is right.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly rows = new Map<string, Row>();
  private readonly now: () => Date;

  constructor(private readonly opts: IdempotencyOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  async reserve(input: { customerId: string; key: string; fingerprint: string }): Promise<Reservation> {
    const now = this.now();
    const slot = `${input.customerId}\n${input.key}`;
    const existing = this.rows.get(slot);
    if (existing && existing.expiresAt > now) {
      if (existing.fingerprint !== input.fingerprint) return { kind: "mismatch" };
      if (existing.state === "COMPLETED") return { kind: "completed", status: existing.status ?? 500, body: existing.body };
      if (now.getTime() - existing.leasedAt.getTime() < this.opts.leaseMs) return { kind: "in-progress" };
      existing.leaseToken = randomUUID();
      existing.leasedAt = now;
      return { kind: "reserved", id: existing.id, leaseToken: existing.leaseToken };
    }
    const row: Row = {
      id: randomUUID(),
      fingerprint: input.fingerprint,
      state: "IN_PROGRESS",
      leaseToken: randomUUID(),
      leasedAt: now,
      expiresAt: new Date(now.getTime() + this.opts.ttlMs),
    };
    this.rows.set(slot, row);
    return { kind: "reserved", id: row.id, leaseToken: row.leaseToken };
  }

  async complete(id: string, leaseToken: string, status: number, body: unknown): Promise<boolean> {
    const row = this.find(id);
    if (!row || row.leaseToken !== leaseToken || row.state !== "IN_PROGRESS") return false;
    row.state = "COMPLETED";
    row.status = status;
    row.body = body;
    return true;
  }

  async release(id: string, leaseToken: string): Promise<boolean> {
    for (const [slot, row] of this.rows) {
      if (row.id === id && row.leaseToken === leaseToken && row.state === "IN_PROGRESS") {
        this.rows.delete(slot);
        return true;
      }
    }
    return false;
  }

  /** Test helper: how many keys are known (completed or in progress, expired or not). */
  get size(): number {
    return this.rows.size;
  }

  private find(id: string): Row | undefined {
    for (const row of this.rows.values()) if (row.id === id) return row;
    return undefined;
  }
}
