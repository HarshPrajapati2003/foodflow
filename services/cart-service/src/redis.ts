import { Redis } from "ioredis";

/**
 * Here Redis is the STORE, not a cache, so the posture differs from
 * menu-service in one way: errors are not swallowed. They surface as 503 so
 * the client retries, because "your cart was not saved" must never look like
 * success. Fail-fast settings are kept: a hung Redis must not hang the API.
 */
export function createRedis(url: string): Redis {
  return new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    commandTimeout: 500,
    lazyConnect: false,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
  });
}

export async function pingRedis(redis: Redis): Promise<void> {
  const pong = await redis.ping();
  if (pong !== "PONG") throw new Error(`unexpected PING reply: ${pong}`);
}
