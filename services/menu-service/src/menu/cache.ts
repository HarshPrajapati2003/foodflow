import type { Logger } from "@foodflow/logger";
import type { Redis } from "ioredis";

/**
 * A cache is an OPTIMISATION, never a dependency. Every method here swallows
 * Redis errors: a failed read is a miss, a failed write is a no-op, and the
 * caller never learns the difference except through a warn log and a slower
 * response. The one error that matters is a failed invalidation (see del):
 * it leaves stale data behind, and only the TTL will clear it.
 */
export interface Cache {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
}

export class RedisCache implements Cache {
  constructor(
    private readonly redis: Redis,
    private readonly log: Logger,
  ) {}

  async get<T>(key: string): Promise<T | null> {
    try {
      const raw = await this.redis.get(key);
      return raw === null ? null : (JSON.parse(raw) as T);
    } catch (err) {
      this.log.warn({ err, key }, "cache read failed; treating as a miss");
      return null;
    }
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    try {
      await this.redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
    } catch (err) {
      this.log.warn({ err, key }, "cache write failed; next read will miss again");
    }
  }

  async del(key: string): Promise<void> {
    try {
      await this.redis.del(key);
    } catch (err) {
      // Louder than the others: the database already changed, and readers
      // may now see the old menu until the TTL expires.
      this.log.error({ err, key }, "cache invalidation failed; stale data possible until TTL");
    }
  }
}

/** Test double and "no Redis configured" fallback: always misses. */
export class NoopCache implements Cache {
  async get<T>(): Promise<T | null> {
    return null;
  }
  async set(): Promise<void> {}
  async del(): Promise<void> {}
}
