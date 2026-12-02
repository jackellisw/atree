import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/cli.ts"],
  format: ["esm"],
  target: "node22",
  platform: "node",
  clean: true,
  // docs/lead.md, the lead session's rules, is built into the CLI as text.
  loader: { ".md": "text" },
});
