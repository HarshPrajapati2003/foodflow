import { AppError, NotFoundError } from "@foodflow/common";
import type { Db } from "../db.js";
import type { Address, Prisma } from "../generated/prisma/client.js";
import { ensureProfile } from "./profile-repository.js";
import type { AddressInput } from "./schemas.js";

type Tx = Prisma.TransactionClient;

/**
 * Every query carries `userId` in its WHERE clause. That is the ownership
 * check: a user cannot update or delete an address they do not own because,
 * from their point of view, it does not exist. No "load, compare owner,
 * then act" dance, and no window between the compare and the act.
 *
 * Two invariants need more than a WHERE clause:
 *   - at most MAX addresses per user
 *   - at most one default per user
 * Both are "read, then decide, then write", which races under concurrency.
 * The fix is a per-user mutex, and PostgreSQL already has one: a row lock on
 * the parent. `SELECT ... FOR UPDATE` on the profile row serialises every
 * address write for that user while leaving other users untouched.
 */
export class AddressRepository {
  constructor(
    private readonly db: Db,
    private readonly maxPerUser: number,
  ) {}

  list(userId: string): Promise<Address[]> {
    return this.db.address.findMany({
      where: { userId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    });
  }

  create(userId: string, input: AddressInput): Promise<Address> {
    return this.db.$transaction(async (tx) => {
      await this.lockProfile(tx, userId);
      const count = await tx.address.count({ where: { userId } });
      if (count >= this.maxPerUser) {
        throw new AppError(
          422,
          "ADDRESS_LIMIT_REACHED",
          `An account can keep at most ${this.maxPerUser} addresses`,
          { max: this.maxPerUser },
        );
      }
      // First address becomes the default whatever the client said: a cart
      // with "no delivery address" is a worse state than a guessed default.
      const isDefault = input.isDefault || count === 0;
      if (isDefault) await this.clearDefault(tx, userId);
      return tx.address.create({ data: { ...input, isDefault, userId } });
    });
  }

  update(userId: string, id: string, input: AddressInput): Promise<Address> {
    return this.db.$transaction(async (tx) => {
      await this.lockProfile(tx, userId);
      if (input.isDefault) await this.clearDefault(tx, userId);
      // updateMany, not update: `update` takes only the primary key in its
      // WHERE, so ownership would have to be a separate read. updateMany lets
      // the WHERE say "this id AND this owner" and reports 0 rows if either fails.
      const { count } = await tx.address.updateMany({ where: { id, userId }, data: input });
      if (count === 0) throw new NotFoundError("Address", id);
      return tx.address.findUniqueOrThrow({ where: { id } });
    });
  }

  async delete(userId: string, id: string): Promise<void> {
    const { count } = await this.db.address.deleteMany({ where: { id, userId } });
    if (count === 0) throw new NotFoundError("Address", id);
  }

  private async lockProfile(tx: Tx, userId: string): Promise<void> {
    // Ensure the parent exists (lazy creation) and take its row lock for the
    // rest of the transaction. Concurrent writers for the SAME user queue here.
    await ensureProfile(tx, userId);
    await tx.$executeRaw`SELECT user_id FROM profiles WHERE user_id = ${userId}::uuid FOR UPDATE`;
  }

  private async clearDefault(tx: Tx, userId: string): Promise<void> {
    await tx.address.updateMany({ where: { userId, isDefault: true }, data: { isDefault: false } });
  }
}
