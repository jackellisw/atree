import { pump } from "../queue.js";
import * as store from "../store.js";

export const now = () => new Date().toISOString();
export const repo = () => store.findRepoRoot(process.cwd());

export function command<A extends unknown[]>(fn: (...args: A) => void | Promise<void>): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (err) {
      console.error(`atree: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  };
}

/** Exits 0 on any error: the plugin that runs it has no one to show an error to. */
export function neverFail<A extends unknown[]>(fn: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await fn(...args);
    } catch {}
    process.exitCode = 0;
  };
}

/** Runs the build queue's pump and prints what it did. False when a piece failed to start. */
export async function printPump(root: string): Promise<boolean> {
  const { lines, errors } = await pump(root, process.env);
  for (const line of lines) console.log(line);
  for (const error of errors) console.error(error);
  return errors.length === 0;
}

/** The plugin pipes its record in. On a terminal there is none, so this returns "" rather than wait. */
export async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return input;
}
