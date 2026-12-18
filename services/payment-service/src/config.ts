import { baseEnvSchema, loadEnv, z } from "@foodflow/config";

export const envSchema = baseEnvSchema.extend({
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  DATABASE_URL: z.string().startsWith("postgresql://", "DATABASE_URL must be a postgresql:// URL"),
  /** The broker(s), comma-separated (6.3). Orders arrive from here; payment outcomes leave through here. No HTTP upstream remains. */
  KAFKA_BROKERS: z
    .string()
    .min(1)
    .transform((s) => s.split(",").map((b) => b.trim()).filter(Boolean)),
  /** How often settled payments whose outcome was never published are retried (6.3). */
  OUTCOME_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(15_000),
  IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  IDEMPOTENCY_LEASE_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  /** The provider behind the PaymentProvider interface. Only the mock exists; a real one is a new adapter, not a new service. */
  PSP_PROVIDER: z.enum(["mock"]).default("mock"),
});

export type Env = z.infer<typeof envSchema>;

export function loadConfig(source?: Record<string, string | undefined>): Env {
  return loadEnv(envSchema, source);
}
