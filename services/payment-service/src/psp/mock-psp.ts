import type { CallContext } from "@foodflow/common";
import type { Logger } from "@foodflow/logger";
import { type ChargeRequest, type ChargeResult, type PaymentProvider, PspUnavailableError, type RefundRequest, type RefundResult } from "./provider.js";

/**
 * A PSP that lives in the process and decides from the payment method token.
 * It imitates the two properties of a real PSP that matter to us:
 *   - it is IDEMPOTENT on the key: a known key gets the stored answer back and
 *     is never charged again (this is what makes our retries safe);
 *   - it can FAIL TO ANSWER, after which nothing is stored, exactly like a
 *     real timeout: the next call with the same key is a fresh decision.
 * Why in-process and not a container: the boundary that matters is the
 * interface; a network hop would add latency, not lessons. Its memory is the
 * process, so a restart forgets every key, which a real PSP never would.
 */
export class MockPsp implements PaymentProvider {
  readonly name = "mock";
  /** For tests and drills: how often charge() was called vs how often money actually moved. */
  readonly stats = { calls: 0, charges: 0, refunds: 0 };
  private readonly seen = new Map<string, { attempts: number; result?: ChargeResult }>();
  private readonly refunded = new Map<string, { attempts: number; result?: RefundResult }>();

  constructor(private readonly logger?: Logger) {}

  async charge(req: ChargeRequest, ctx: CallContext): Promise<ChargeResult> {
    this.stats.calls += 1;
    const entry = this.seen.get(req.idempotencyKey) ?? { attempts: 0 };
    entry.attempts += 1;
    this.seen.set(req.idempotencyKey, entry);
    const log = { psp: this.name, idempotencyKey: req.idempotencyKey, paymentMethod: req.paymentMethod, amountMinor: req.amountMinor, attempt: entry.attempts, requestId: ctx.requestId };

    if (entry.result) {
      this.logger?.info(log, "psp replayed a known key (no second charge)");
      return entry.result;
    }
    const decision = decide(req, entry.attempts);
    if (decision === "unavailable") {
      this.logger?.warn(log, "psp did not answer");
      throw new PspUnavailableError(this.name, "simulated timeout");
    }
    entry.result = decision;
    if (decision.outcome === "succeeded") this.stats.charges += 1;
    this.logger?.info({ ...log, outcome: decision.outcome }, "psp charge decided");
    return decision;
  }
  /**
   * Refunds (5.6) follow the same two rules: idempotent on the key, and a
   * failure to answer stores nothing. A charge taken with
   * pm_card_ok_refund_flaky gets a providerRef the refund side recognises and
   * fails to answer once, so the compensation's retry path can be watched.
   */
  async refund(req: RefundRequest, ctx: CallContext): Promise<RefundResult> {
    const entry = this.refunded.get(req.idempotencyKey) ?? { attempts: 0 };
    entry.attempts += 1;
    this.refunded.set(req.idempotencyKey, entry);
    const log = { psp: this.name, idempotencyKey: req.idempotencyKey, providerRef: req.providerRef, amountMinor: req.amountMinor, attempt: entry.attempts, requestId: ctx.requestId };
    if (entry.result) {
      this.logger?.info(log, "psp replayed a known refund key (no second refund)");
      return entry.result;
    }
    if (req.providerRef.startsWith("ch_mockrf_") && entry.attempts === 1) {
      this.logger?.warn(log, "psp did not answer the refund");
      throw new PspUnavailableError(this.name, "simulated refund timeout");
    }
    entry.result = { outcome: "refunded", refundRef: `re_mock_${req.idempotencyKey.replace(/[^a-z0-9]/gi, "").slice(-16)}` };
    this.stats.refunds += 1;
    this.logger?.info({ ...log, refundRef: entry.result.refundRef }, "psp refund decided");
    return entry.result;
  }
}

function decide(req: ChargeRequest, attempt: number): ChargeResult | "unavailable" {
  const ref = `ch_mock_${req.idempotencyKey.replaceAll("-", "").slice(0, 16)}`;
  switch (req.paymentMethod) {
    case "pm_card_ok":
      return { outcome: "succeeded", providerRef: ref };
    case "pm_card_ok_refund_flaky":
      return { outcome: "succeeded", providerRef: ref.replace("ch_mock_", "ch_mockrf_") };
    case "pm_card_declined":
      return { outcome: "declined", code: "card_declined", message: "The card was declined" };
    case "pm_card_insufficient_funds":
      return { outcome: "declined", code: "insufficient_funds", message: "The card has insufficient funds" };
    case "pm_psp_unavailable":
      return "unavailable";
    case "pm_psp_flaky":
      return attempt === 1 ? "unavailable" : { outcome: "succeeded", providerRef: ref };
    default:
      return { outcome: "declined", code: "invalid_payment_method", message: `Unknown payment method ${req.paymentMethod}` };
  }
}
