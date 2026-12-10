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

  REDIS_URL: z.string().startsWith("redis://"),
  /** Default policy (token bucket) per caller: burst up to CAPACITY, sustained REFILL per second. */
  RATE_LIMIT_CAPACITY: z.coerce.number().int().min(1).default(60),
  RATE_LIMIT_REFILL_PER_SECOND: z.coerce.number().positive().default(2),
  /** Credential endpoints (login/register): exact sliding window per IP. */
  AUTH_RATE_LIMIT: z.coerce.number().int().min(1).default(10),
  AUTH_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
  /** Redis unreachable: allow requests (availability) or refuse them (strictness). */
  RATE_LIMIT_FAIL_OPEN: z.stringbool().default(true),
});

export type Env = z.infer<typeof envSchema>;

export function loadConfig(source?: Record<string, string | undefined>): Env {
  return loadEnv(envSchema, source);
}
