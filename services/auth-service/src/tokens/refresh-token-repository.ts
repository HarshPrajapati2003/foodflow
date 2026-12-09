import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Db } from "../db.js";
import type { RefreshToken, User } from "../generated/prisma/client.js";

/**
 * Refresh tokens are OPAQUE: 32 random bytes, no claims, no signature. The
 * database row is the source of truth, which is exactly why they can be
 * revoked while access tokens cannot.
 *
 * Stored as SHA-256, never raw. If the table leaks, the hashes are useless.
 * Why SHA-256 and not argon2 here? Passwords are low-entropy (humans), so they
 * need a slow hash. A 256-bit random token cannot be brute-forced; a fast hash
 * is enough, and it keeps the lookup cheap (unique index on the hash).
 */
export function generateRawRefreshToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashRefreshToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export interface IssuedRefreshToken {
  raw: string; // goes to the client (cookie) once, never stored
  record: RefreshToken;
}

export type StoredRefreshToken = RefreshToken & { user: User };

export class RefreshTokenRepository {
  constructor(private readonly db: Db) {}

  /** First token of a new family (login). */
  async issue(userId: string, ttlSeconds: number): Promise<IssuedRefreshToken> {
    const raw = generateRawRefreshToken();
    const record = await this.db.refreshToken.create({
      data: {
        tokenHash: hashRefreshToken(raw),
        userId,
        familyId: randomUUID(),
        expiresAt: new Date(Date.now() + ttlSeconds * 1000),
      },
    });
    return { raw, record };
  }

  findByRaw(raw: string): Promise<StoredRefreshToken | null> {
    return this.db.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(raw) },
      include: { user: true },
    });
  }

  /**
   * Rotate: mark `current` as replaced and create its successor, atomically.
   *
   * Returns null if someone else rotated it first. The conditional
   * `updateMany({ where: { replacedById: null, revokedAt: null } })` is an
   * optimistic lock: two concurrent refreshes with the same token both read
   * "unused", but only one UPDATE matches a row. The loser gets count 0 and
   * the caller treats that as reuse. No SELECT ... FOR UPDATE needed.
   */
  async rotate(current: RefreshToken, ttlSeconds: number): Promise<IssuedRefreshToken | null> {
    const raw = generateRawRefreshToken();
    const successorId = randomUUID();

    const record = await this.db.$transaction(async (tx) => {
      const claimed = await tx.refreshToken.updateMany({
        where: { id: current.id, replacedById: null, revokedAt: null },
        data: { replacedById: successorId },
      });
      if (claimed.count === 0) return null;

      return tx.refreshToken.create({
        data: {
          id: successorId,
          tokenHash: hashRefreshToken(raw),
          userId: current.userId,
          familyId: current.familyId,
          expiresAt: new Date(Date.now() + ttlSeconds * 1000),
        },
      });
    });

    return record ? { raw, record } : null;
  }

  /** Kill every token of one login session (reuse detected, or logout). */
  async revokeFamily(familyId: string): Promise<number> {
    const result = await this.db.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return result.count;
  }

  /** Housekeeping for a scheduled job (Phase 7): rows nobody can use any more. */
  async deleteExpired(): Promise<number> {
    const result = await this.db.refreshToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    return result.count;
  }
}
