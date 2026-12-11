import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";

export type Db = PrismaClient;

/**
 * One PrismaClient per process. It owns a connection POOL (node-postgres under
 * the hood via the driver adapter): queries borrow a connection and return it.
 *
 * Why a driver adapter? Prisma 7 no longer ships a Rust query engine; the
 * generated client talks to the database through a JS driver you choose. That
 * means one binary less in the Docker image and no engine download at install.
 *
 * Pool size defaults to 10. Rule of thumb: (CPU cores * 2) + spindles per
 * instance, and the SUM across all instances must stay under Postgres'
 * max_connections (100 by default). PgBouncer solves this in Phase 7.
 */
export function createDb(connectionString: string): Db {
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}

/** Readiness probe body: the cheapest round trip that proves the pool works. */
export async function pingDb(db: Db): Promise<void> {
  await db.$queryRaw`SELECT 1`;
}
