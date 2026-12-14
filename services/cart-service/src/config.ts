import { baseEnvSchema, loadEnv, z } from "@foodflow/config";

export const envSchema = baseEnvSchema.extend({
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  REDIS_URL: z.string().startsWith("redis://", "REDIS_URL must be a redis:// URL"),
  /** Business rule: an abandoned cart is forgotten after this long. Sliding: every write resets it. */
  CART_TTL_SECONDS: z.coerce.number().int().min(60).max(90 * 24 * 3600).default(7 * 24 * 3600),
  CART_MAX_LINES: z.coerce.number().int().min(1).max(200).default(30),
  CART_MAX_QUANTITY: z.coerce.number().int().min(1).max(999).default(20),
  MENU_SERVICE_URL: z.url(),
  /** Per-attempt timeout for internal GETs; slow is down. */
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
