import { z, type ZodType } from "zod";

/**
 * Environment variables every FoodFlow service must have.
 * Services extend this with their own (DATABASE_URL, KAFKA_BROKERS, ...).
 *
 * Why Zod for env?
 *  - process.env is Record<string, string | undefined>. Nothing stops PORT="abc".
 *  - We want the process to crash at startup with a readable message, not at
 *    request #4,000 when the bad value is finally used. "Fail fast" is a
 *    production principle: a service that cannot be configured must not
 *    pretend to be healthy.
 *  - z.coerce turns the string "3000" into the number 3000, so the rest of
 *    the code base never sees strings for numeric config.
 */
export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  SERVICE_NAME: z.string().min(1, "SERVICE_NAME is required"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
});

export type BaseEnv = z.infer<typeof baseEnvSchema>;

export class EnvValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "EnvValidationError";
  }
}

/**
 * Parse and validate an environment source against a schema.
 * Throws EnvValidationError listing every problem at once (not just the first),
 * so an operator fixes the whole .env in one go.
 */
export function loadEnv<T extends ZodType>(
  schema: T,
  source: Record<string, string | undefined> = process.env,
): z.infer<T> {
  const result = schema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
    );
    throw new EnvValidationError(issues);
  }
  return result.data as z.infer<T>;
}

export { z };
