import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["test/global-setup.ts"],
    testTimeout: 30_000,
    // test/e2e is the Playwright check; `npm run test:e2e` runs it.
    exclude: [...configDefaults.exclude, "test/e2e/**", ".claude/**", ".atree/**"],
  },
});
