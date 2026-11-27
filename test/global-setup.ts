import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Every CLI test runs dist/cli.js as a child process, so build it once up front.
export default function setup(): void {
  const root = fileURLToPath(new URL("..", import.meta.url));
  execFileSync("npm", ["run", "--silent", "build"], { cwd: root, stdio: "pipe" });
}
