import { z } from "@foodflow/config";

/**
 * Request contracts. All `.strict()`: `ownerId`, `status` and `slug` are
 * NOT in the body schema, so a client cannot set them. Ownership comes from
 * the token, the slug from the name, the status from its own endpoint.
 */

const short = (max: number) => z.string().trim().min(1).max(max);
const phone = z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "Phone must be E.164, e.g. +919876543210");
// "HH:MM", 24-hour. A string, not a Date: a restaurant's hours are local wall
// clock time, and a Date would drag a timezone into a value that has none.
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Must be HH:MM (24-hour)");

export const restaurantSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    description: short(500).nullable().default(null),
    // Lower-cased so "Indian" and "indian" are one cuisine in filters and facets.
    cuisines: z.array(short(30).toLowerCase()).max(5).default([]),
    phone: phone.nullable().default(null),
    addressLine1: short(120),
    city: short(80),
    postalCode: short(16),
    country: z.string().trim().length(2).toUpperCase().default("IN"),
    // Required here, unlike a delivery address: a restaurant without a pin
    // cannot be found by "near me", which is the only reason it is listed.
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    opensAt: clock.default("09:00"),
    closesAt: clock.default("22:00"),
  })
  .strict();

export const statusSchema = z
  .object({ status: z.enum(["DRAFT", "ACTIVE", "SUSPENDED"]) })
  .strict();

export const idParams = z.object({ id: z.uuid() }).strict();

// Public browsing. `cursor` is opaque to clients: it happens to be the last
// id of the previous page, but the contract is "pass back what you were given".
export const listQuery = z
  .object({
    city: short(80).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.uuid().optional(),
  })
  .strict();

export type RestaurantInput = z.infer<typeof restaurantSchema>;
export type StatusInput = z.infer<typeof statusSchema>;
export type ListQuery = z.infer<typeof listQuery>;
