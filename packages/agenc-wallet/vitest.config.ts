import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "tests-e2e/**/*.test.ts"],
    environment: "node",
    // These tests run the genuine program. Several need three to five seconds, and more on a computer that has other work.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
