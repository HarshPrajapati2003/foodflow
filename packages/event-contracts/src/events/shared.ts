import { z } from "zod";

/** Building blocks shared by several event schemas. Money is integer minor units, as everywhere in FoodFlow. */
export const uuid = z.uuid();
export const currency = z.string().length(3);
export const minorUnits = z.number().int().min(0);

/** Who caused a transition. Mirrors order-service's Actor: a role, or SYSTEM for a job or a reaction to another event. */
export const actor = z.enum(["CUSTOMER", "RESTAURANT_OWNER", "DELIVERY_PARTNER", "ADMIN", "SYSTEM"]);
export type EventActor = z.infer<typeof actor>;
