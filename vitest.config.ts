import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // The CLI's build loads .md files as text (docs/lead.md); tests that import src/ see them the same way.
  plugins: [{ name: "md-text", transform: (code, id) => (id.endsWith(".md") ? `export default ${JSON.stringify(code)};` : null) }],
  test: {
    globalSetup: ["test/global-setup.ts"],
    setupFiles: ["test/cleanup.ts"],
    testTimeout: 30_000,
    // test/e2e is the Playwright check; `npm run test:e2e` runs it.
    exclude: [...configDefaults.exclude, "test/e2e/**", ".claude/**", ".atree/**"],
  },
});
