import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Every CLI test runs dist/cli.js as a child process, so build it once up front. Only dist:
// the plugin bundle test compares the committed plugin/bin with a fresh build, so the tests
// must not rewrite plugin/bin first.
export default function setup(): void {
  const root = fileURLToPath(new URL("..", import.meta.url));
  // vitest sets NODE_ENV=test and Vite would build the viewer in that mode; build what ships.
  const { NODE_ENV: _, ...env } = process.env;
  execFileSync("npm", ["run", "--silent", "build:dist"], { cwd: root, env, stdio: "pipe" });
}
