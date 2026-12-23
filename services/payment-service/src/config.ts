import { baseEnvSchema, loadEnv, z } from "@foodflow/config";

export const envSchema = baseEnvSchema.extend({
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  DATABASE_URL: z.string().startsWith("postgresql://", "DATABASE_URL must be a postgresql:// URL"),
  /** The broker(s), comma-separated (6.3). Orders arrive from here; payment outcomes leave through here. No HTTP upstream remains. */
  KAFKA_BROKERS: z
    .string()
    .min(1)
    .transform((s) => s.split(",").map((b) => b.trim()).filter(Boolean)),
  /** How long the outbox relay sleeps when the outbox is empty (6.5): the latency a fact gains on its way out. */
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60_000).default(500),
  IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  IDEMPOTENCY_LEASE_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  /** The provider behind the PaymentProvider interface. Only the mock exists; a real one is a new adapter, not a new service. */
  PSP_PROVIDER: z.enum(["mock"]).default("mock"),
});

export type Env = z.infer<typeof envSchema>;

export function loadConfig(source?: Record<string, string | undefined>): Env {
  return loadEnv(envSchema, source);
}
