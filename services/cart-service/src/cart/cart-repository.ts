import { AppError, ServiceUnavailableError, isAppError } from "@foodflow/common";
import type { Redis } from "ioredis";

export interface CartLine {
  itemId: string;
  name: string;
  priceMinor: number;
  quantity: number;
}

/** The stored cart. `null` from get() means "no cart", which the API renders as an empty one. */
export interface StoredCart {
  restaurantId: string;
  currency: string;
  lines: CartLine[];
  updatedAt: string;
  /** Seconds until Redis forgets it; refreshed by every write. */
  ttlSeconds: number;
}

export interface LineSnapshot {
  id: string;
  name: string;
  priceMinor: number;
  currency: string;
}

export interface CartLimits {
  ttlSeconds: number;
  maxLines: number;
}

/**
 * One Redis HASH per user: `cart:<userId>`.
 *   restaurantId, currency, updatedAt   cart-level facts
 *   q:<itemId>  → "2"                   quantity, an integer field
 *   l:<itemId>  → {"name":..,"priceMinor":..}   snapshot of what the user saw
 *
 * Why a hash and not one JSON string? A JSON blob forces read-modify-write
 * for every change, and two tabs updating the same cart would overwrite each
 * other. A hash lets one line change without touching the others, HGETALL
 * reads the whole cart in one round trip, and small hashes are stored by
 * Redis in a compact listpack, cheaper than the JSON would be.
 *
 * Why Lua? "Add a line" is several commands (check restaurant, count lines,
 * HSET, EXPIRE) and the rules between them (one restaurant per cart, at most
 * N lines) are check-then-act. Redis runs a script atomically and
 * single-threaded, so the check and the act cannot interleave with another
 * request. Same reason the gateway's limiters are Lua.
 *
 * Why EXPIRE on every write? The TTL is a business rule ("an idle cart is
 * forgotten after a week"), and it slides: activity keeps the cart alive.
 */
const SET_LINE = `
local key = KEYS[1]
local rid, item, qty = ARGV[1], ARGV[2], tonumber(ARGV[3])
local qf, lf = "q:" .. item, "l:" .. item

local function lineCount()
  local n = 0
  for _, f in ipairs(redis.call("HKEYS", key)) do
    if string.sub(f, 1, 2) == "q:" then n = n + 1 end
  end
  return n
end

if qty == 0 then
  redis.call("HDEL", key, qf, lf)
  local n = lineCount()
  if n == 0 then
    redis.call("DEL", key)
    return {"EMPTY", "0"}
  end
  redis.call("HSET", key, "updatedAt", ARGV[7])
  redis.call("EXPIRE", key, tonumber(ARGV[5]))
  return {"OK", tostring(n)}
end

local current = redis.call("HGET", key, "restaurantId")
if current and current ~= rid then
  return {"MISMATCH", current}
end
if redis.call("HEXISTS", key, qf) == 0 then
  local n = lineCount()
  if n >= tonumber(ARGV[6]) then
    return {"LIMIT", tostring(n)}
  end
end
redis.call("HSET", key, "restaurantId", rid, "currency", ARGV[8], "updatedAt", ARGV[7], qf, ARGV[3], lf, ARGV[4])
redis.call("EXPIRE", key, tonumber(ARGV[5]))
return {"OK", tostring(lineCount())}
`;

type RedisWithScripts = Redis & {
  cartSetLine(key: string, ...args: string[]): Promise<[string, string]>;
};

export class CartRepository {
  private readonly redis: RedisWithScripts;

  constructor(
    redis: Redis,
    private readonly limits: CartLimits,
  ) {
    // ioredis loads the script once (SCRIPT LOAD) and calls it by hash
    // (EVALSHA), falling back to EVAL when Redis restarted and lost it.
    redis.defineCommand("cartSetLine", { numberOfKeys: 1, lua: SET_LINE });
    this.redis = redis as RedisWithScripts;
  }

  async get(userId: string): Promise<StoredCart | null> {
    const [hash, ttl] = await this.guard(async () => {
      const [[, h], [, t]] = (await this.redis.multi().hgetall(key(userId)).ttl(key(userId)).exec()) as [
        [null, Record<string, string>],
        [null, number],
      ];
      return [h, t] as const;
    });
    if (Object.keys(hash).length === 0) return null;
    const lines: CartLine[] = [];
    for (const [field, value] of Object.entries(hash)) {
      if (!field.startsWith("q:")) continue;
      const itemId = field.slice(2);
      const snapshot = JSON.parse(hash[`l:${itemId}`] ?? "{}") as { name: string; priceMinor: number };
      lines.push({ itemId, name: snapshot.name, priceMinor: snapshot.priceMinor, quantity: Number(value) });
    }
    lines.sort((a, b) => a.itemId.localeCompare(b.itemId)); // uuid v7 = order added
    return { restaurantId: hash["restaurantId"]!, currency: hash["currency"]!, lines, updatedAt: hash["updatedAt"]!, ttlSeconds: ttl };
  }

  /** Absolute quantity (idempotent). 0 removes the line; removing the last line removes the cart. */
  async setLine(userId: string, restaurantId: string, item: LineSnapshot, quantity: number): Promise<void> {
    const [status, detail] = await this.guard(() =>
      this.redis.cartSetLine(
        key(userId),
        restaurantId,
        item.id,
        String(quantity),
        JSON.stringify({ name: item.name, priceMinor: item.priceMinor }),
        String(this.limits.ttlSeconds),
        String(this.limits.maxLines),
        new Date().toISOString(),
        item.currency,
      ),
    );
    if (status === "MISMATCH") {
      throw new AppError(
        409,
        "CART_RESTAURANT_MISMATCH",
        "Your cart holds items from another restaurant; clear it to order from this one",
        { currentRestaurantId: detail, requestedRestaurantId: restaurantId },
      );
    }
    if (status === "LIMIT") {
      throw new AppError(422, "CART_LINE_LIMIT_REACHED", `A cart can hold at most ${this.limits.maxLines} different items`, {
        max: this.limits.maxLines,
      });
    }
  }

  async clear(userId: string): Promise<void> {
    await this.guard(() => this.redis.del(key(userId)));
  }

  /**
   * Redis is the store: a failure here is an outage of THIS service, so it
   * becomes a 503 (retryable) rather than a 500 (bug) or a silent miss.
   * Compare menu-service's cache, where the same error is swallowed.
   */
  private async guard<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      if (isAppError(err)) throw err;
      throw new ServiceUnavailableError("redis", `cart store unavailable: ${(err as Error).message}`);
    }
  }
}

const key = (userId: string) => `cart:${userId}`;
