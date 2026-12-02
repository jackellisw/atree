import react from "@vitejs/plugin-react";
import { type ProxyOptions, defineConfig } from "vite";

// `vite build web` writes the viewer to dist/web, which `atree serve` serves.
// `vite web` runs it in dev against a `serve` on ATREE_PORT, or the default port.
const target = `http://127.0.0.1:${process.env.ATREE_PORT || 4317}`;
// serve answers only its own Host, so each request goes on with serve's Host, as the built viewer's would.
const toServe: ProxyOptions = { target, changeOrigin: true };

export default defineConfig({
  root: import.meta.dirname,
  publicDir: "../assets",
  plugins: [react()],
  // React Flow and zod make one ~560 kB chunk; it loads from localhost, so splitting buys nothing.
  build: { outDir: "../dist/web", emptyOutDir: true, chunkSizeWarningLimit: 1000 },
  server: {
    proxy: {
      "/graph": toServe,
      "/events": toServe,
      "/health": toServe,
      "/activity": toServe,
      "/notes": toServe,
      "/transcript": toServe,
      "/log": toServe,
      "/usage": toServe,
      "/subagents": toServe,
      // goto also wants the Origin of serve's own page. Vite's CORS check already limits who can send this to local pages.
      "/goto": { ...toServe, configure: (proxy) => proxy.on("proxyReq", (req) => req.setHeader("origin", target)) },
    },
  },
});
