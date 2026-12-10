import { baseEnvSchema, loadEnv, z } from "@foodflow/config";

/**
 * The gateway knows three things: where public keys come from, which claims
 * to demand, and where each upstream lives. It has no database and no secrets:
 * verifying a signature needs only PUBLIC material.
 */
export const envSchema = baseEnvSchema.extend({
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),

  JWKS_URL: z.url(),
  JWT_ISSUER: z.string().min(1).default("foodflow-auth"),
  JWT_AUDIENCE: z.string().min(1).default("foodflow-api"),

  AUTH_SERVICE_URL: z.url(),
  RESTAURANT_SERVICE_URL: z.url(),

  /** How long to wait for an upstream before answering 504. Must be below nginx's proxy_read_timeout. */
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(30_000),
});

export type Env = z.infer<typeof envSchema>;

export function loadConfig(source?: Record<string, string | undefined>): Env {
  return loadEnv(envSchema, source);
}
