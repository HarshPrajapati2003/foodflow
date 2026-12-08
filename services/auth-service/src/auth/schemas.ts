import { z } from "@foodflow/config";

/**
 * Request contracts. Validation is the first line of defence: nothing past
 * this file sees an unvalidated shape. `.strict()` rejects unknown keys, so a
 * client cannot smuggle extra fields into a create.
 */

// Lower-case + trim so "Bob@Example.com " and "bob@example.com" are one account.
// The unique index is on the stored (normalised) value; normalising here keeps
// the database and the application agreeing on identity.
const email = z.email("A valid email is required").trim().toLowerCase().max(254);

// Length only. Composition rules ("one symbol, one digit") push people toward
// "Password1!" and are no longer recommended (NIST 800-63B). Length and breach
// checks are what matter; a breached-password check is a Phase 12 extra.
// The max exists so nobody can make argon2 chew on a 100 kB "password".
const password = z.string().min(8, "Password must be at least 8 characters").max(128);

// Self-registration can never produce an ADMIN. Admins are created out of band.
export const selfServiceRoles = z.enum(["CUSTOMER", "RESTAURANT_OWNER", "DELIVERY_PARTNER"]);

export const registerSchema = z
  .object({
    email,
    password,
    role: selfServiceRoles.default("CUSTOMER"),
  })
  .strict();

export const loginSchema = z.object({ email, password: z.string().min(1).max(128) }).strict();

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
