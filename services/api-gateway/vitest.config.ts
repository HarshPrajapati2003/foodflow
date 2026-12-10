import { defineConfig } from "vitest/config";

// Unit + in-process integration tests only: no database, no network beyond
// a throwaway local upstream the tests start themselves.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
