import type { Role } from "@foodflow/common";
import type { OrderStatus } from "../generated/prisma/client.js";

/** Who may cause a transition. SYSTEM = a reaction to another service's event or a job, never an HTTP caller. */
export type Actor = Role | "SYSTEM";

/**
 * The order state machine as one table: from -> to -> who may do it.
 * Everything docs/architecture/order-lifecycle.md draws is here, including
 * the transitions no code performs yet (payment is 5.4, kitchen and delivery
 * are later phases). Declaring them now means those milestones add callers,
 * not rules, and the test below can prove the graph has the shape we drew:
 * every state reaches a terminal one, terminals have no exits.
 *
 * Why a table and not ifs in the service: the table IS the policy, it is
 * reviewable in one screen, and a wrong edge is a one-line diff.
 */
export const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, readonly Actor[]>>> = {
  CREATED: { PAYMENT_PENDING: ["SYSTEM"], CANCELLED: ["CUSTOMER", "ADMIN"] },
  PAYMENT_PENDING: { PAID: ["SYSTEM"], PAYMENT_FAILED: ["SYSTEM"], CANCELLED: ["CUSTOMER", "ADMIN"] },
  PAID: { ACCEPTED: ["RESTAURANT_OWNER"], REJECTED: ["RESTAURANT_OWNER", "SYSTEM"], CANCELLED: ["CUSTOMER", "ADMIN"] },
  PAYMENT_FAILED: {},
  ACCEPTED: { PREPARING: ["RESTAURANT_OWNER"], PARTNER_ASSIGNED: ["SYSTEM"], CANCELLED: ["CUSTOMER", "ADMIN"] },
  REJECTED: { REFUND_PENDING: ["SYSTEM"] },
  PREPARING: { READY_FOR_PICKUP: ["RESTAURANT_OWNER"], PARTNER_ASSIGNED: ["SYSTEM"] },
  READY_FOR_PICKUP: { PARTNER_ASSIGNED: ["SYSTEM"] },
  PARTNER_ASSIGNED: { PICKED_UP: ["SYSTEM"] },
  PICKED_UP: { DELIVERED: ["SYSTEM"] },
  DELIVERED: {},
  CANCELLED: { REFUND_PENDING: ["SYSTEM"] },
  REFUND_PENDING: { REFUNDED: ["SYSTEM"] },
  REFUNDED: {},
};

export const TERMINAL_STATES: readonly OrderStatus[] = (Object.keys(TRANSITIONS) as OrderStatus[]).filter(
  (s) => Object.keys(TRANSITIONS[s]).length === 0,
);

export function canTransition(from: OrderStatus, to: OrderStatus, actor: Actor): boolean {
  return TRANSITIONS[from][to]?.includes(actor) ?? false;
}
