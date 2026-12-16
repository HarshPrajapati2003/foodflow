import { describe, expect, it } from "vitest";
import { MockPsp } from "./mock-psp.js";
import { PspUnavailableError } from "./provider.js";

const ctx = { requestId: "r1" };
const req = (paymentMethod: string, idempotencyKey = "pay-1") => ({ idempotencyKey, amountMinor: 27900, currency: "INR", paymentMethod });

describe("MockPsp", () => {
  it("decides from the payment method token", async () => {
    const psp = new MockPsp();
    expect(await psp.charge(req("pm_card_ok"), ctx)).toEqual({ outcome: "succeeded", providerRef: "ch_mock_pay1" });
    expect(await psp.charge(req("pm_card_declined", "k2"), ctx)).toMatchObject({ outcome: "declined", code: "card_declined" });
    expect(await psp.charge(req("pm_card_insufficient_funds", "k3"), ctx)).toMatchObject({ outcome: "declined", code: "insufficient_funds" });
    expect(await psp.charge(req("pm_whatever", "k4"), ctx)).toMatchObject({ outcome: "declined", code: "invalid_payment_method" });
    await expect(psp.charge(req("pm_psp_unavailable", "k5"), ctx)).rejects.toBeInstanceOf(PspUnavailableError);
    expect(psp.stats).toEqual({ calls: 5, charges: 1, refunds: 0 });
  });

  it("is idempotent on the key: a repeated call replays the stored answer and never charges twice", async () => {
    const psp = new MockPsp();
    const first = await psp.charge(req("pm_card_ok"), ctx);
    const again = await psp.charge(req("pm_card_ok"), ctx);
    expect(again).toEqual(first);
    expect(psp.stats).toEqual({ calls: 2, charges: 1, refunds: 0 });
  });

  it("refunds are idempotent on their key, and the refund-flaky token fails to answer exactly once", async () => {
    const psp = new MockPsp();
    const ok = await psp.charge(req("pm_card_ok"), ctx);
    const first = await psp.refund({ idempotencyKey: "refund:pay-1", providerRef: (ok as { providerRef: string }).providerRef, amountMinor: 27900, currency: "INR" }, ctx);
    expect(first).toMatchObject({ outcome: "refunded" });
    expect(await psp.refund({ idempotencyKey: "refund:pay-1", providerRef: "whatever", amountMinor: 27900, currency: "INR" }, ctx)).toEqual(first);
    const flaky = (await psp.charge(req("pm_card_ok_refund_flaky", "k2"), ctx)) as { providerRef: string };
    expect(flaky.providerRef).toMatch(/^ch_mockrf_/);
    await expect(psp.refund({ idempotencyKey: "refund:k2", providerRef: flaky.providerRef, amountMinor: 1, currency: "INR" }, ctx)).rejects.toBeInstanceOf(PspUnavailableError);
    expect(await psp.refund({ idempotencyKey: "refund:k2", providerRef: flaky.providerRef, amountMinor: 1, currency: "INR" }, ctx)).toMatchObject({ outcome: "refunded" });
    expect(psp.stats).toEqual({ calls: 2, charges: 2, refunds: 2 });
  });

  it("a failure to answer stores nothing, so the retry with the same key is a fresh decision (flaky: once)", async () => {
    const psp = new MockPsp();
    await expect(psp.charge(req("pm_psp_flaky"), ctx)).rejects.toBeInstanceOf(PspUnavailableError);
    expect(await psp.charge(req("pm_psp_flaky"), ctx)).toMatchObject({ outcome: "succeeded" });
    expect(await psp.charge(req("pm_psp_flaky"), ctx)).toMatchObject({ outcome: "succeeded" });
    expect(psp.stats).toEqual({ calls: 3, charges: 1, refunds: 0 });
  });
});
