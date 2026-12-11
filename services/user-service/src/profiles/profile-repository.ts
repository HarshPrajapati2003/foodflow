import type { Db } from "../db.js";
import type { Prisma, Profile } from "../generated/prisma/client.js";
import type { UpdateProfileInput } from "./schemas.js";

type Client = Db | Prisma.TransactionClient;

/**
 * Idempotent, ATOMIC "make sure the row exists". Prisma's upsert is not: when
 * the row is missing it runs a SELECT and then an INSERT, and two concurrent
 * first touches both pass the SELECT, so one of them dies with P2002. The
 * test "enforces the per-user limit even under concurrent inserts" caught
 * exactly that. PostgreSQL's ON CONFLICT is decided inside the index insert,
 * so there is no window between the check and the write.
 */
export async function ensureProfile(client: Client, userId: string): Promise<void> {
  await client.$executeRaw`
    INSERT INTO profiles (user_id, created_at, updated_at)
    VALUES (${userId}::uuid, now(), now())
    ON CONFLICT (user_id) DO NOTHING`;
}

/**
 * The profile row is keyed by the id auth-service minted. Nothing here
 * checks that such a user exists: the gateway verified the token, and the
 * `sub` claim is the only proof of identity this service ever sees.
 */
export class ProfileRepository {
  constructor(private readonly db: Db) {}

  /** Lazy creation: the first authenticated touch creates the row; concurrent first touches are safe (see ensureProfile). */
  async getOrCreate(userId: string): Promise<Profile> {
    await ensureProfile(this.db, userId);
    return this.db.profile.findUniqueOrThrow({ where: { userId } });
  }

  async update(userId: string, data: UpdateProfileInput): Promise<Profile> {
    await ensureProfile(this.db, userId);
    return this.db.profile.update({ where: { userId }, data });
  }

  findById(userId: string): Promise<Profile | null> {
    return this.db.profile.findUnique({ where: { userId } });
  }
}
