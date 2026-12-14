import { Redis } from "ioredis";

/**
 * Same fail-fast posture as the gateway's limiter connection. For a CACHE it
 * matters even more: a cache that blocks is slower than no cache. While Redis
 * is unreachable every command rejects immediately and the read path falls
 * through to PostgreSQL (see MenuCache).
 */
export function createRedis(url: string): Redis {
  return new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    commandTimeout: 250,
    lazyConnect: false,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
  });
}

export async function pingRedis(redis: Redis): Promise<void> {
  const pong = await redis.ping();
  if (pong !== "PONG") throw new Error(`unexpected PING reply: ${pong}`);
}
