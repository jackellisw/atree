import { defineConfig, devices } from "@playwright/test";

// Run through `npm run test:e2e`, which builds dist/cli.js and dist/web first.
export default defineConfig({
  testDir: "test/e2e",
  timeout: 30_000,
  expect: { timeout: 5_000 },
  reporter: "list",
  use: { trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
