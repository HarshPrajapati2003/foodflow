import { defineConfig } from "vitest/config";

// Integration tests talk to a real PostgreSQL (restaurant_test_db). Load its URL
// before any test file is imported. Node 21+ has this built in; no dotenv needed.
process.loadEnvFile(".env.test");

export default defineConfig({
  test: {
    // Test files share one database. Running them in parallel would make
    // one file's TRUNCATE race another file's inserts.
    fileParallelism: false,
  },
});
