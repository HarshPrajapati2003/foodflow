import { z } from "@foodflow/config";

/** All `.strict()`: `restaurantId` is never in a body; it comes from the URL and is checked against the owner. */

const name = (max: number) => z.string().trim().min(1).max(max);
const sortOrder = z.number().int().min(0).max(10_000).default(0);

export const categorySchema = z.object({ name: name(60), sortOrder }).strict();

export const itemSchema = z
  .object({
    categoryId: z.uuid(),
    name: name(80),
    description: name(300).nullable().default(null),
    // Integer minor units: 24900 = ₹249.00. Clients format, servers never do arithmetic on floats.
    priceMinor: z.number().int().min(0).max(10_000_000),
    currency: z.string().trim().length(3).toUpperCase().default("INR"),
    isVeg: z.boolean().default(false),
    isAvailable: z.boolean().default(true),
    sortOrder,
  })
  .strict();

export const availabilitySchema = z.object({ isAvailable: z.boolean() }).strict();

export const restaurantParams = z.object({ restaurantId: z.uuid() }).strict();
export const childParams = z.object({ restaurantId: z.uuid(), id: z.uuid() }).strict();

export type CategoryInput = z.infer<typeof categorySchema>;
export type ItemInput = z.infer<typeof itemSchema>;
export type AvailabilityInput = z.infer<typeof availabilitySchema>;
