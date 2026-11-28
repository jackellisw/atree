import { spawn } from "node:child_process";
import { z } from "zod";

/**
 * Talks to the OpenCode background service through `opencode api`, which finds the service, starts it when it is
 * down, and signs each request, so atree needs no client library or copy of the service's credentials.
 */

const API_TIMEOUT_MS = 30_000;
/** How long after `opencode api` exits to wait for the rest of its output, when something else holds it open. */
const EXIT_GRACE_MS = 200;

export class OpenCodeError extends Error {
  override name = "OpenCodeError";
}

/** Variables that tie a process to the session or terminal it was started from. A launched session must not inherit them. */
const NESTING = new Set(["TMUX", "TMUX_PANE", "OPENCODE_SESSION_ID", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]);

export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !NESTING.has(k)));
}

/** One request to the service. Resolves to the parsed JSON body; rejects with the service's own message when it fails. */
export function api(method: "get" | "post" | "patch" | "delete", path: string, data: unknown, cwd: string, env: NodeJS.ProcessEnv): Promise<unknown> {
  const args = ["api", method, path, ...(data === undefined ? [] : ["--data", JSON.stringify(data)])];
  return new Promise((resolve, reject) => {
    const child = spawn("opencode", args, { cwd, env: cleanEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.stderr.on("data", (c: Buffer) => (err += c.toString()));
    const timer = setTimeout(() => child.kill(), API_TIMEOUT_MS);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(new OpenCodeError(`could not run opencode: ${e.message}`));
    });
    // Settles on exit, not when its output closes: a service `opencode api` starts may inherit that output and hold it
    // open. What the CLI printed before it exited is still read, in the short wait for the output to close.
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      let settled = false;
      const once = () => {
        if (settled) return;
        settled = true;
        clearTimeout(grace);
        child.stdout.destroy();
        child.stderr.destroy();
        settle(code, signal);
      };
      const grace = setTimeout(once, EXIT_GRACE_MS);
      child.once("close", once);
    });
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        try {
          return resolve(out.trim() === "" ? null : JSON.parse(out));
        } catch {
          return reject(new OpenCodeError(`opencode api ${method} ${path} printed something that is not JSON`));
        }
      }
      if (signal === "SIGTERM") return reject(new OpenCodeError(`opencode api ${method} ${path} did not answer within ${API_TIMEOUT_MS / 1000}s`));
      reject(new OpenCodeError(`opencode api ${method} ${path} failed: ${serviceMessage(out, err)}`));
    };
  });
}

/** The service answers an error with a JSON body that has a message; the CLI adds an HTTP status line on stderr. */
function serviceMessage(out: string, err: string): string {
  for (const text of [out, err]) {
    const line = text.trim().split("\n")[0] ?? "";
    try {
      const body = JSON.parse(line) as { message?: unknown };
      if (typeof body.message === "string") return body.message.split("\n")[0]!;
    } catch {}
  }
  return (err.trim() || out.trim()).split("\n").at(-1) || "no message";
}

const Created = z.object({ data: z.object({ id: z.string() }) });

/** A model in `provider/model` or `provider/model#variant` form, as `opencode models` lists it. */
export function modelRef(spec: string): { providerID: string; id: string; variant?: string } {
  const m = /^([^/\s]+)\/([^#\s]+)(?:#(\S+))?$/.exec(spec.trim());
  if (!m) throw new OpenCodeError(`ATREE_MODEL must look like provider/model, as opencode models lists it, not "${spec}"`);
  return { providerID: m[1]!, id: m[2]!, ...(m[3] ? { variant: m[3] } : {}) };
}

export type NewSession = { directory: string; title: string; metadata: Record<string, unknown>; model?: string | undefined };

export async function createSession(s: NewSession, env: NodeJS.ProcessEnv): Promise<string> {
  const body = {
    title: s.title,
    location: { directory: s.directory },
    metadata: s.metadata,
    ...(s.model ? { model: modelRef(s.model) } : {}),
  };
  const created = Created.safeParse(await api("post", "/api/session", body, s.directory, env));
  if (!created.success) throw new OpenCodeError("the service created a session but did not say its id");
  return created.data.data.id;
}

/** `queue` waits for the session's current turn to end; on an idle session, both start a turn at once. */
export async function prompt(sessionId: string, text: string, delivery: "steer" | "queue", cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  await api("post", `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text, delivery }, cwd, env);
}

export async function deleteSession(sessionId: string, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  await api("delete", `/api/session/${encodeURIComponent(sessionId)}`, undefined, cwd, env);
}

/** The newest `limit` messages of a session, newest first, as the service stores them. */
export async function messages(sessionId: string, limit: number, cwd: string, env: NodeJS.ProcessEnv): Promise<unknown[]> {
  const body = await api("get", `/api/session/${encodeURIComponent(sessionId)}/message?limit=${limit}&order=desc`, undefined, cwd, env);
  const data = (body as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? data : [];
}
