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
  ...internal,
  /** Flat delivery fee in minor units. */
  DELIVERY_FEE_MINOR: z.coerce.number().int().min(0).max(100_000).default(3_000),
});

export type Env = z.infer<typeof envSchema>;

export function loadConfig(source?: Record<string, string | undefined>): Env {
  return loadEnv(envSchema, source);
}
