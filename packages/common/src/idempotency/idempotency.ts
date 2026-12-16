import type { RequestHandler, Response } from "express";
import { AppError, ConflictError } from "../errors.js";
import { fingerprint } from "./fingerprint.js";

export type Reservation =
  | { kind: "reserved"; id: string; leaseToken: string }
  | { kind: "in-progress" }
  | { kind: "mismatch" }
  | { kind: "completed"; status: number; body: unknown };

/**
 * Where reservations live. Each service brings its own (a Prisma table in its
 * own database, so a completion can join the service's transaction when it
 * must); tests use InMemoryIdempotencyStore. The PROTOCOL below is shared; the
 * persistence is not, because it is bound to each service's generated client.
 */
export interface IdempotencyStore {
  reserve(input: { customerId: string; key: string; fingerprint: string }): Promise<Reservation>;
  complete(id: string, leaseToken: string, status: number, body: unknown): Promise<boolean>;
  release(id: string, leaseToken: string): Promise<boolean>;
}

/** Tuning every store takes. */
export interface IdempotencyOptions {
  /** How long a completed key keeps replaying. Stripe uses 24 h; the client should mint a new key per attempt anyway. */
  ttlMs: number;
  /**
   * How long an IN_PROGRESS reservation is trusted. If the process that
   * reserved it died mid-request, the next retry takes the lease over after
   * this long instead of being told "in progress" until the key expires.
   * Must exceed the slowest honest request (all upstream timeouts x attempts).
   */
  leaseMs: number;
  now?: () => Date;
}

/** What a handler needs to complete the key inside its own transaction. */
export interface IdempotencyLease {
  id: string;
  leaseToken: string;
  /** Set by the handler once the key was completed inside the transaction; the middleware then leaves it alone. */
  completed: boolean;
}

const LOCALS_KEY = "idempotency";

/** The lease the middleware reserved for this request; throws if idempotent() did not run. */
export function leaseOf(res: Response): IdempotencyLease {
  const lease = res.locals[LOCALS_KEY] as IdempotencyLease | undefined;
  if (!lease) throw new AppError(500, "IDEMPOTENCY_NOT_RESERVED", "idempotent() must run before this handler", undefined, false);
  return lease;
}

export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";
export const IDEMPOTENCY_REPLAYED_HEADER = "Idempotency-Replayed";
/** Opaque, printable, bounded. A UUID is the expected shape; we do not insist on it. */
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

/**
 * Exactly-once for a POST that creates something, from the client's point of
 * view. The protocol (Stripe's, which became the IETF draft):
 *   - the client mints a key per ATTEMPT (not per order, not per session);
 *   - a retry sends the SAME key with the SAME body;
 *   - the server stores the first outcome and replays it to every retry.
 *
 * Born in order-service (5.2) for checkout; moved here in 5.4 when
 * payment-service became the second caller that must never run twice.
 *
 * Must run after requireUser (the key is scoped per customer) and after
 * validate (a 400 body should not burn a key). Outcomes:
 *   reserved     -> run the handler; afterwards store a 4xx outcome, or drop the
 *                   reservation on 5xx so the retry gets a real attempt
 *   completed    -> replay the stored status + body, header Idempotency-Replayed: true
 *   mismatch     -> 422: same key, different request (client bug, never guess)
 *   in-progress  -> 409 + Retry-After: the first attempt is still running
 */
export function idempotent(store: IdempotencyStore): RequestHandler {
  return async (req, res, next) => {
    const key = req.get(IDEMPOTENCY_KEY_HEADER);
    if (key === undefined) {
      throw new AppError(400, "IDEMPOTENCY_KEY_REQUIRED", `Send an ${IDEMPOTENCY_KEY_HEADER} header (a new UUID per attempt) so a retried checkout cannot create two orders`);
    }
    if (!KEY_PATTERN.test(key)) {
      throw new AppError(400, "IDEMPOTENCY_KEY_INVALID", `${IDEMPOTENCY_KEY_HEADER} must be 8-128 characters from A-Z a-z 0-9 - _ . :`);
    }
    const user = req.user;
    if (!user) throw new AppError(500, "IDEMPOTENCY_WITHOUT_USER", "idempotent() must run after requireUser()", undefined, false);

    const path = req.originalUrl.split("?")[0] ?? req.originalUrl;
    const reservation = await store.reserve({ customerId: user.id, key, fingerprint: fingerprint(req.method, path, req.body) });

    switch (reservation.kind) {
      case "mismatch":
        throw new AppError(422, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used for a different request; mint a new key per attempt");
      case "in-progress":
        res.set("Retry-After", "1");
        throw new ConflictError("IDEMPOTENCY_REQUEST_IN_PROGRESS", "A request with this Idempotency-Key is still being processed; retry in a moment");
      case "completed":
        req.log.info({ idempotencyKey: key, status: reservation.status }, "idempotent replay");
        res.set(IDEMPOTENCY_REPLAYED_HEADER, "true");
        res.set("Cache-Control", "no-store");
        res.status(reservation.status).json(reservation.body);
        return;
      case "reserved":
        break;
    }

    const lease: IdempotencyLease = { id: reservation.id, leaseToken: reservation.leaseToken, completed: false };
    res.locals[LOCALS_KEY] = lease;

    // Capture whatever body goes out (the handler's or the error handler's) so a 4xx can be stored.
    let sentBody: unknown;
    const json = res.json.bind(res);
    res.json = ((body: unknown) => {
      sentBody = body;
      return json(body);
    }) as typeof res.json;

    res.on("finish", () => {
      if (lease.completed) return; // completed inside the handler's own transaction
      const outcome = res.statusCode < 500 ? store.complete(lease.id, lease.leaseToken, res.statusCode, sentBody ?? null) : store.release(lease.id, lease.leaseToken);
      outcome.catch((err: unknown) => req.log.error({ err, idempotencyKey: key }, "idempotency key not finalised"));
    });

    next();
  };
}
