import { UnauthorizedError } from "@foodflow/common";
import { hashPassword, verifyPassword } from "../password.js";
import type { IssuedToken, TokenService } from "../tokens/token-service.js";
import { type PublicUser, toPublicUser, type UserRepository } from "../users/user-repository.js";
import type { LoginInput, RegisterInput } from "./schemas.js";

export interface LoginResult extends IssuedToken {
  user: PublicUser;
}

/**
 * Use cases. No Express, no Prisma: takes validated input, returns domain
 * results, throws AppErrors. Routes translate HTTP <-> this; the repository
 * translates this <-> SQL. Each layer can be tested alone.
 */
export class AuthService {
  // A real hash, computed once, used when the email is unknown (see login()).
  private readonly dummyHash: Promise<string> = hashPassword("dummy-password-for-timing");

  constructor(
    private readonly users: UserRepository,
    private readonly tokens: TokenService,
  ) {}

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
  async login(input: LoginInput): Promise<LoginResult> {
    const user = await this.users.findByEmail(input.email);
    const hashToCheck = user?.passwordHash ?? (await this.dummyHash);
    const passwordOk = await verifyPassword(hashToCheck, input.password);

    if (!user || !passwordOk) {
      throw new UnauthorizedError("Invalid email or password");
    }

    const issued = await this.tokens.issueAccessToken({ id: user.id, role: user.role });
    return { user: toPublicUser(user), ...issued };
  }
}
