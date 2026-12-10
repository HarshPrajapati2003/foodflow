import { ConflictError } from "@foodflow/common";
import type { Db } from "../db.js";
import { Prisma, type Role, type User } from "../generated/prisma/client.js";

export interface NewUser {
  email: string;
  passwordHash: string;
  role?: Role;
}

/** What the rest of the service is allowed to see. The hash never leaves this module except for login. */
export type PublicUser = Omit<User, "passwordHash">;

export function toPublicUser(user: User): PublicUser {
  const { passwordHash: _hash, ...rest } = user;
  return rest;
}

/**
 * Repository = the only place that knows Prisma. Routes call methods with
 * domain meaning (create, findByEmail); they never build queries.
 * Benefits: one place to add caching/metrics later, and tests can stub it.
 */
export class UserRepository {
  constructor(private readonly db: Db) {}

  async create(input: NewUser): Promise<User> {
    try {
      return await this.db.user.create({
        data: {
          email: input.email,
          passwordHash: input.passwordHash,
          ...(input.role !== undefined ? { role: input.role } : {}),
        },
      });
    } catch (err) {
      // P2002 = unique constraint violation. We let the DATABASE enforce
      // uniqueness instead of "check then insert", which has a race window.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new ConflictError("EMAIL_TAKEN", "An account with this email already exists");
      }
      throw err;
    }
  }

  findByEmail(email: string): Promise<User | null> {
    return this.db.user.findUnique({ where: { email } });
  }

  findById(id: string): Promise<User | null> {
    return this.db.user.findUnique({ where: { id } });
  }

  /** Newest first, hard-capped: an admin list must never become "SELECT * FROM users". */
  list(limit: number): Promise<User[]> {
    return this.db.user.findMany({ orderBy: { createdAt: "desc" }, take: Math.min(limit, 100) });
  }
}
