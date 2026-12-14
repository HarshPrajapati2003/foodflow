import { baseEnvSchema, loadEnv, z } from "@foodflow/config";

export const envSchema = baseEnvSchema.extend({
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  DATABASE_URL: z.string().startsWith("postgresql://", "DATABASE_URL must be a postgresql:// URL"),
  REDIS_URL: z.string().startsWith("redis://", "REDIS_URL must be a redis:// URL"),
  /** How long a cached menu may be stale after a write slips past invalidation. Short on purpose. */
  MENU_CACHE_TTL_SECONDS: z.coerce.number().int().min(1).max(3_600).default(60),
  RESTAURANT_SERVICE_URL: z.url(),
  /** A dependency that answers slowly is treated as down; the caller must not hang on it. Per attempt. */
  INTERNAL_CALL_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2_000),
  /** Attempts per internal GET including the first. Retries are also capped by the client's retry budget. */
  INTERNAL_CALL_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),
  /** Consecutive failed calls that open the circuit; how long it stays open before one probe. */
  INTERNAL_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(100).default(5),
  INTERNAL_BREAKER_COOLDOWN_MS: z.coerce.number().int().min(100).max(300_000).default(10_000),
});

export type Env = z.infer<typeof envSchema>;

export function loadConfig(source?: Record<string, string | undefined>): Env {
  return loadEnv(envSchema, source);
}
