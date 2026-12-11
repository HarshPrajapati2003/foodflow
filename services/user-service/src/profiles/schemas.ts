import { z } from "@foodflow/config";

/**
 * Request contracts. Everything is `.strict()`: a client cannot smuggle
 * `userId` or `isAdmin` into a profile update because the key is refused,
 * not silently ignored. (Silently ignored is how mass-assignment bugs start.)
 */

const displayName = z.string().trim().min(1).max(80);
// E.164: "+" then 7..15 digits, no spaces or dashes. One canonical form.
const phone = z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "Phone must be E.164, e.g. +919876543210");

// PUT semantics: the body is the WHOLE representation. An omitted field means
// null, not "leave unchanged". One rule, no partial-merge surprises; a PATCH
// endpoint can be added later if a client needs field-level updates.
export const updateProfileSchema = z
  .object({
    displayName: displayName.nullable().default(null),
    phone: phone.nullable().default(null),
  })
  .strict();

const short = (max: number) => z.string().trim().min(1).max(max);

export const addressSchema = z
  .object({
    label: short(40),
    line1: short(120),
    line2: short(120).nullable().default(null),
    city: short(80),
    postalCode: short(16),
    country: z.string().trim().length(2).toUpperCase().default("IN"),
    latitude: z.number().min(-90).max(90).nullable().default(null),
    longitude: z.number().min(-180).max(180).nullable().default(null),
    isDefault: z.boolean().default(false),
  })
  .strict()
  // Half a coordinate is worse than none: a geocoder would place it on the equator.
  .refine((a) => (a.latitude === null) === (a.longitude === null), {
    message: "latitude and longitude must be given together",
    path: ["longitude"],
  });

export const idParams = z.object({ id: z.uuid() }).strict();

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type AddressInput = z.infer<typeof addressSchema>;
