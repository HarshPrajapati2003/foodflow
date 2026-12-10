import { UnauthorizedError } from "@foodflow/common";
import type { Logger } from "@foodflow/logger";
import { hashPassword, verifyPassword } from "../password.js";
import type { IssuedRefreshToken, RefreshTokenRepository } from "../tokens/refresh-token-repository.js";
import type { IssuedToken, TokenService } from "../tokens/token-service.js";
import { type PublicUser, toPublicUser, type UserRepository } from "../users/user-repository.js";
import type { LoginInput, RegisterInput } from "./schemas.js";

export interface SessionResult extends IssuedToken {
  user: PublicUser;
  refreshToken: IssuedRefreshToken;
}

export interface AuthServiceOptions {
  refreshTokenTtlSeconds: number;
}

/**
 * Use cases. No Express, no Prisma: takes validated input, returns domain
 * results, throws AppErrors. Routes translate HTTP <-> this; the repositories
 * translate this <-> SQL. Each layer can be tested alone.
 */
export class AuthService {
  // A real hash, computed once, used when the email is unknown (see login()).
  private readonly dummyHash: Promise<string> = hashPassword("dummy-password-for-timing");

  constructor(
    private readonly users: UserRepository,
    private readonly refreshTokens: RefreshTokenRepository,
    private readonly tokens: TokenService,
    private readonly logger: Logger,
    private readonly opts: AuthServiceOptions,
  ) {}

  /**
   * "Who am I?" for an already-authenticated caller. The gateway verified the
   * token and forwarded `sub` as x-user-id; we only look the row up. A valid
   * token for a deleted account is still a dead session, hence 401 not 404.
   */
  async me(userId: string): Promise<PublicUser> {
    const user = await this.users.findById(userId);
    if (!user) {
      throw new UnauthorizedError("Account no longer exists");
    }
    return toPublicUser(user);
  }

  /** Admin only (enforced by the gateway AND the router). Hashes never leave the repository layer. */
  async listUsers(limit = 50): Promise<PublicUser[]> {
    const users = await this.users.list(limit);
    return users.map(toPublicUser);
  }

  async register(input: RegisterInput): Promise<PublicUser> {
    const passwordHash = await hashPassword(input.password);
    const user = await this.users.create({ email: input.email, passwordHash, role: input.role });
    return toPublicUser(user);
  }

  /**
   * Two security properties:
   *  1. One generic message for "no such email" and "wrong password". A
   *     precise message is a user-enumeration oracle: attackers would learn
   *     which emails have accounts and attack only those.
   *  2. Same TIMING for both. If we skipped the hash check when the user is
   *     unknown, that path would answer in ~1 ms instead of ~50 ms, and the
   *     response time becomes the oracle instead. So we always verify
   *     against a real hash.
   */
  async login(input: LoginInput): Promise<SessionResult> {
    const user = await this.users.findByEmail(input.email);
    const hashToCheck = user?.passwordHash ?? (await this.dummyHash);
    const passwordOk = await verifyPassword(hashToCheck, input.password);

    if (!user || !passwordOk) {
      throw new UnauthorizedError("Invalid email or password");
    }

    const [issued, refreshToken] = await Promise.all([
      this.tokens.issueAccessToken({ id: user.id, role: user.role }),
      this.refreshTokens.issue(user.id, this.opts.refreshTokenTtlSeconds),
    ]);
    return { user: toPublicUser(user), refreshToken, ...issued };
  }

  /**
   * Rotation with reuse detection (OAuth 2.0 Security BCP, section 4.14):
   *   - every refresh consumes the presented token and issues a new one
   *   - presenting a token that was ALREADY consumed means either the user or
   *     an attacker holds a copy; we cannot tell which, so the whole family
   *     (that device's session) is revoked and both must log in again
   */
  async refresh(rawToken: string): Promise<SessionResult> {
    const stored = await this.refreshTokens.findByRaw(rawToken);
    if (!stored) {
      throw new UnauthorizedError("Invalid refresh token");
    }

    if (stored.revokedAt !== null || stored.replacedById !== null) {
      const revoked = await this.refreshTokens.revokeFamily(stored.familyId);
      this.logger.warn(
        { userId: stored.userId, familyId: stored.familyId, revoked },
        "refresh token reuse detected, family revoked",
      );
      throw new UnauthorizedError("Session revoked, please sign in again");
    }

    if (stored.expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedError("Refresh token expired");
    }

    const next = await this.refreshTokens.rotate(stored, this.opts.refreshTokenTtlSeconds);
    if (!next) {
      // Lost the race to a concurrent refresh with the same token: same
      // treatment as reuse, because that is what it is.
      await this.refreshTokens.revokeFamily(stored.familyId);
      throw new UnauthorizedError("Session revoked, please sign in again");
    }

    const issued = await this.tokens.issueAccessToken({ id: stored.user.id, role: stored.user.role });
    return { user: toPublicUser(stored.user), refreshToken: next, ...issued };
  }

  /** Logout = revoke this device's family. Unknown token: nothing to do, still 204. */
  async logout(rawToken: string): Promise<void> {
    const stored = await this.refreshTokens.findByRaw(rawToken);
    if (stored) {
      await this.refreshTokens.revokeFamily(stored.familyId);
    }
  }
}
