import { defineConfig } from "vitest/config";

// Integration tests run against the real Kafka broker from docker-compose.
process.loadEnvFile(".env.test");

export default defineConfig({
  test: {
    // One broker, several consumer groups joining and leaving: keep files sequential
    // so a rebalance in one file does not add seconds to another's timeout.
    fileParallelism: false,
    testTimeout: 40_000,
    hookTimeout: 40_000,
  },
});
