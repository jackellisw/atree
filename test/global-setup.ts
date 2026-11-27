import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export default function setup(): void {
  const root = fileURLToPath(new URL("..", import.meta.url));
  // vitest sets NODE_ENV=test and Vite would build the viewer in that mode; build what ships.
  const { NODE_ENV: _, ...env } = process.env;
  execFileSync("npm", ["run", "--silent", "build:dist"], { cwd: root, env, stdio: "pipe" });
}
