import { describe, expect, it } from "vitest";
import type { OrderStatus } from "../generated/prisma/client.js";
import { canTransition, TERMINAL_STATES, TRANSITIONS } from "./transitions.js";

const states = Object.keys(TRANSITIONS) as OrderStatus[];

describe("order state machine", () => {
  it("has exactly the terminal states the lifecycle document draws", () => {
    expect([...TERMINAL_STATES].sort()).toEqual(["DELIVERED", "PAYMENT_FAILED", "REFUNDED"]);
  });

  it("every state can reach a terminal state (no order gets stuck by design)", () => {
    const reachesTerminal = (s: OrderStatus, seen = new Set<OrderStatus>()): boolean => {
      if (TERMINAL_STATES.includes(s)) return true;
      if (seen.has(s)) return false;
      seen.add(s);
      return (Object.keys(TRANSITIONS[s]) as OrderStatus[]).some((next) => reachesTerminal(next, seen));
    };
    for (const s of states) expect(reachesTerminal(s), s).toBe(true);
  });

  it("customers cancel early states only; owners never cancel; nobody but SYSTEM moves money states", () => {
    expect(canTransition("CREATED", "CANCELLED", "CUSTOMER")).toBe(true);
    expect(canTransition("PAID", "CANCELLED", "CUSTOMER")).toBe(true);
    expect(canTransition("PREPARING", "CANCELLED", "CUSTOMER")).toBe(false);
    expect(canTransition("DELIVERED", "CANCELLED", "ADMIN")).toBe(false);
    expect(canTransition("CREATED", "CANCELLED", "RESTAURANT_OWNER")).toBe(false);
    expect(canTransition("PAYMENT_PENDING", "PAID", "CUSTOMER")).toBe(false);
    expect(canTransition("PAYMENT_PENDING", "PAID", "SYSTEM")).toBe(true);
    expect(canTransition("CANCELLED", "CANCELLED", "CUSTOMER")).toBe(false); // no self loops
  });
});
