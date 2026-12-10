import { Redis } from "ioredis";

/**
 * One connection for the gateway's rate limiters.
 *
 * The options are about FAILING FAST. A limiter that waits 30 s for Redis is
 * worse than no limiter: every request would hang. So:
 *   - enableOfflineQueue: false  → while disconnected, commands reject at
 *                                  once instead of queuing until reconnect
 *   - maxRetriesPerRequest: 1    → one retry, then the error surfaces
 *   - commandTimeout: 250 ms     → a slow Redis is treated as a down Redis
 * The middleware turns those errors into fail-open (see rateLimit()).
 */
export function createRedis(url: string): Redis {
  return new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    commandTimeout: 250,
    lazyConnect: false,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2_000), // reconnect forever, backing off to 2 s
  });
}

export async function pingRedis(redis: Redis): Promise<void> {
  const pong = await redis.ping();
  if (pong !== "PONG") throw new Error(`unexpected PING reply: ${pong}`);
}
