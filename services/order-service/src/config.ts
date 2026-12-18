import { baseEnvSchema, loadEnv, z } from "@foodflow/config";

const internal = {
  INTERNAL_CALL_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2_000),
  INTERNAL_CALL_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),
  INTERNAL_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(100).default(5),
  INTERNAL_BREAKER_COOLDOWN_MS: z.coerce.number().int().min(100).max(300_000).default(10_000),
};

export const envSchema = baseEnvSchema.extend({
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  DATABASE_URL: z.string().startsWith("postgresql://", "DATABASE_URL must be a postgresql:// URL"),
  /** Checkout's four dependencies, all reached through their /internal endpoints. */
  CART_SERVICE_URL: z.url(),
  USER_SERVICE_URL: z.url(),
  RESTAURANT_SERVICE_URL: z.url(),
  MENU_SERVICE_URL: z.url(),
  /** The broker(s), comma-separated (6.3): order facts leave through here, payment facts arrive from here. */
  KAFKA_BROKERS: z
    .string()
    .min(1)
    .transform((s) => s.split(",").map((b) => b.trim()).filter(Boolean)),
  ...internal,
  /** Flat delivery fee in minor units. */
  DELIVERY_FEE_MINOR: z.coerce.number().int().min(0).max(100_000).default(3_000),
  /** How long a completed Idempotency-Key keeps replaying its response. */
  IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  /** How long an in-progress reservation is trusted before a retry may take it over. Must exceed the slowest honest checkout. */
  IDEMPOTENCY_LEASE_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  /** How long a restaurant has to accept a PAID order before SYSTEM rejects it (5.5). Minutes in production; seconds in the demo. */
  ACCEPT_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(86_400).default(600),
  /** How often the acceptance sweep runs. */
  ACCEPT_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(15_000),
  /** How often orders still owed a refund have their request published again (5.6; by event since 6.3). */
  REFUND_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(15_000),
});

export type Env = z.infer<typeof envSchema>;

export function loadConfig(source?: Record<string, string | undefined>): Env {
  return loadEnv(envSchema, source);
}
