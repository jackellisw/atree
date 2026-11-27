import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// `vite build web` writes the viewer to dist/web, which `agent-tree serve` serves.
// `vite web` runs it in dev against a `serve` on the default port.
export default defineConfig({
  root: import.meta.dirname,
  publicDir: "../assets",
  plugins: [react()],
  // React Flow and zod make one ~560 kB chunk; it loads from localhost, so splitting buys nothing.
  build: { outDir: "../dist/web", emptyOutDir: true, chunkSizeWarningLimit: 1000 },
  server: {
    proxy: { "/graph": "http://127.0.0.1:4317", "/events": "http://127.0.0.1:4317", "/health": "http://127.0.0.1:4317" },
  },
});
