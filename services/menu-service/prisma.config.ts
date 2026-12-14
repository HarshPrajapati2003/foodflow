// Prisma 7 configuration. The CLI reads this file; the datasource URL lives here,
// NOT in schema.prisma, so the schema stays environment-free.
// Prisma 7 does not load .env on its own; dotenv does, without overriding
// variables that are already set (so "node --env-file=.env.test ..." wins).
import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: env("DATABASE_URL"),
  },
});
