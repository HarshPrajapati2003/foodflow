import { baseEnvSchema, loadEnv, z } from "@foodflow/config";

/**
 * This service's configuration = the base every service has + its own.
 * Later milestones add DATABASE_URL, REDIS_URL, KAFKA_BROKERS here.
 */
export const envSchema = baseEnvSchema.extend({
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
});

export type Env = z.infer<typeof envSchema>;

export function loadConfig(source?: Record<string, string | undefined>): Env {
  return loadEnv(envSchema, source);
}
