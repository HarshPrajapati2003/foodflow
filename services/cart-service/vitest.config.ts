import { defineConfig } from "vitest/config";

// Integration tests talk to the compose Redis (db 2). Load its URL before any
// test file is imported.
process.loadEnvFile(".env.test");

export default defineConfig({
  test: {
    // Test files share one Redis database; a parallel FLUSHDB would race.
    fileParallelism: false,
  },
});
