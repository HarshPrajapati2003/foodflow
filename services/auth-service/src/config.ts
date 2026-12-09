import { baseEnvSchema, loadEnv, z } from "@foodflow/config";

export const envSchema = baseEnvSchema.extend({
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  // Validated at boot: a missing or malformed URL fails here, not on the first query.
  DATABASE_URL: z
    .string()
    .startsWith("postgresql://", "DATABASE_URL must be a postgresql:// URL"),

  // --- tokens ---
  // Path to a PKCS#8 PEM. A FILE, not an env value: multi-line PEMs in env vars
  // get mangled, and secret managers / Kubernetes / compose all mount secrets as files.
  JWT_PRIVATE_KEY_FILE: z.string().min(1, "JWT_PRIVATE_KEY_FILE is required"),
  JWT_ISSUER: z.string().min(1).default("foodflow-auth"),
  JWT_AUDIENCE: z.string().min(1).default("foodflow-api"),
  // 15 minutes. Short on purpose: a stolen access token is useful only briefly.
  // Longevity comes from refresh tokens (3.3), which CAN be revoked.
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  // 30 days. Long-lived because it CAN be revoked (database row), unlike the access token.
  REFRESH_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(3600)
    .max(90 * 24 * 3600)
    .default(30 * 24 * 3600),
  // Secure cookies are only sent over HTTPS. Defaults to "production => true".
  // Set to false ONLY for the local compose stack, which is production-mode behind plain-http nginx until Phase 11 (TLS).
  COOKIE_SECURE: z.stringbool().optional(),
});

export type Env = z.infer<typeof envSchema>;

export function loadConfig(source?: Record<string, string | undefined>): Env {
  return loadEnv(envSchema, source);
}
