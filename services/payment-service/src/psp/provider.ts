import type { CallContext } from "@foodflow/common";

/**
 * What FoodFlow needs from a payment service provider, and nothing more.
 * Stripe, Razorpay and the mock all fit behind it; swapping one for another
 * is a new adapter and a config value, never a change to PaymentService.
 */
export interface ChargeRequest {
  /**
   * OUR payment id, handed to the PSP as ITS idempotency key. Every real PSP
   * offers this for the same reason we built 5.2: a timed-out charge is an
   * unknown outcome, and the only safe retry is one the PSP can recognise.
   * Same key, same answer, one charge, however many times we ask.
   */
  idempotencyKey: string;
  amountMinor: number;
  currency: string;
  /** The token the client chose (a real PSP mints these from card details that never touch us). */
  paymentMethod: string;
}

export type ChargeResult =
  | { outcome: "succeeded"; providerRef: string }
  /** The PSP answered, and the answer is no. An answer: stored, replayed, final for this payment. */
  | { outcome: "declined"; code: string; message: string };

/** Give the money back (5.6). Keyed like a charge: a refund repeated with the same key is one refund. */
export interface RefundRequest {
  /** `refund:<paymentId>`: one refund per payment, by construction. */
  idempotencyKey: string;
  /** The PSP's id for the original charge. */
  providerRef: string;
  amountMinor: number;
  currency: string;
}

export interface RefundResult {
  outcome: "refunded";
  refundRef: string;
}

/** The PSP did not answer (timeout, 5xx, network). NOT an answer: the money may or may not have moved. */
export class PspUnavailableError extends Error {
  constructor(provider: string, reason: string) {
    super(`${provider} did not answer: ${reason}`);
    this.name = "PspUnavailableError";
  }
}

export interface PaymentProvider {
  /** Short name recorded on every payment row (which adapter took this money). */
  readonly name: string;
  charge(request: ChargeRequest, ctx: CallContext): Promise<ChargeResult>;
  refund(request: RefundRequest, ctx: CallContext): Promise<RefundResult>;
}
