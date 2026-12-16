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
  /** The one upstream: what to charge, and where the money stands, over /internal. */
  ORDER_SERVICE_URL: z.url(),
  ...internal,
  IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  IDEMPOTENCY_LEASE_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  /** The provider behind the PaymentProvider interface. Only the mock exists; a real one is a new adapter, not a new service. */
  PSP_PROVIDER: z.enum(["mock"]).default("mock"),
});

export type Env = z.infer<typeof envSchema>;

export function loadConfig(source?: Record<string, string | undefined>): Env {
  return loadEnv(envSchema, source);
}
