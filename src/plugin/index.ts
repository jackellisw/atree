/**
 * The atree plugin for OpenCode. It runs inside the OpenCode service, once per location (a repo or a worktree), and
 * turns the session events of its location into the records `atree record` reads. It never touches .atree/ itself:
 * the graph's lock waits synchronously, and the service must never block on it, so each record runs in a child process,
 * one at a time per location so their order holds.
 *
 * It also puts the plugin's `atree` on PATH for the agent's shell, adds the atree and atree-plan skills, and adds
 * the /atree command, which opens the viewer without spending a model turn.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Recorded, SessionEvent } from "../hooks.js";
import { notifyEnv } from "../notify.js";
import type { ATREE_RPC } from "../rpc.js";
import { reconcile } from "./reconcile.js";
import { registerOpen } from "./rpc.js";
import { hookShell } from "./shell.js";
import { type SkillFile, extendPlanning, extendedSkills, planningStep, readSkills } from "./skills.js";
import { startTick } from "./tick.js";
import { RecordQueue, type ServiceEvent, Translator, obj, str, subagentState } from "./translate.js";

export { EXTENDED, extendedSkills, planningStep, readSkills } from "./skills.js";
export { RecordQueue, type ServiceEvent, Translator } from "./translate.js";

/** Events that a subagent's own session raises and that still mean its piece needs the user, or carries on. */
const CHILD_EVENTS = new Set(["permission.asked", "form.created", "permission.replied", "form.replied", "form.cancelled"]);

const RECORD_TIMEOUT_MS = 20_000;

function runRecord(atree: string, cwd: string, env: Record<string, string>): (r: Recorded) => Promise<void> {
  return (r) =>
    new Promise((resolve) => {
      const child = spawn("node", [atree, "record"], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "ignore", "ignore"] });
      const timer = setTimeout(() => child.kill(), RECORD_TIMEOUT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      child.once("error", done);
      child.once("close", done);
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(r));
    });
}

/** The main repo a location belongs to, as `git rev-parse --git-common-dir` gives it; null outside a repo. */
export function repoRoot(dir: string): string | null {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return dirname(common);
  } catch {
    return null;
  }
}

/** A command run: its session, what the user typed after the command, and how to deliver a prompt. */
type Prompt = { text: string; skills?: { id: string }[] } & Record<string, unknown>;
type Invocation = { sessionID: string; prompt: Prompt; delivery: "steer" | "queue" };

/** The parts of the plugin context atree uses, as OpenCode's Promise plugin API provides them. */
export type Context = {
  location: { directory: string };
  options?: Record<string, unknown>;
  event: { subscribe(o: { signal: AbortSignal }): AsyncIterable<ServiceEvent> };
  session: {
    get(i: { sessionID: string }): Promise<unknown>;
    synthetic(i: { sessionID: string; text: string; description?: string; resume?: boolean }): Promise<unknown>;
    prompt(i: Prompt & { sessionID: string; delivery: "steer" | "queue" }): Promise<unknown>;
  };
  shell: { hook(name: "create.before", fn: (e: { env: Record<string, string | undefined> }) => void): Promise<unknown> };
  rpc: {
    register(
      definition: typeof ATREE_RPC,
      handlers: {
        open(i: { sessionID: string }): Promise<Record<string, never>>;
        pending(i: Record<string, never>): Promise<{ sessionID?: string }>;
        opened(i: { sessionID: string }): Promise<Record<string, never>>;
      },
    ): Promise<{ events: { emit(name: "open", data: { sessionID: string }): Promise<void> } }>;
  };
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>; remove(key: string): Promise<void> };
  skill: {
    transform(
      fn: (editor: { add(s: SkillFile): void; list(): readonly SkillFile[]; update(id: string, fn: (s: SkillFile) => void): void }) => void,
    ): Promise<unknown>;
    list(): Promise<unknown>;
  };
  command: {
    transform(fn: (editor: { add(c: { name: string; description: string; execute(i: Invocation): Promise<void> }): void }) => void): Promise<unknown>;
  };
};

const here = dirname(fileURLToPath(import.meta.url));

export default {
  id: "atree",
  async setup(ctx: Context) {
    const loc = ctx.location.directory;
    const bin = join(here, "bin");
    const atree = join(bin, "atree");
    // The plugin's `model` option picks the model atree starts sessions with, wherever atree runs from an OpenCode shell.
    const model = str(ctx.options?.model)?.trim() || undefined;

    // The plugin's `notify: false` turns off desktop notifications, for records and for atree run from the agent's shell.
    const notify = notifyEnv(ctx.options);
    await hookShell(ctx, bin, model, notify);
    await registerOpen(ctx).catch(() => {});
    const skills = readSkills(join(here, "skills"));
    await ctx.skill.transform((editor) => skills.forEach((s) => editor.add(s)));
    // Appends to the planning skills as they load, so their files, and an update that rewrites them, are never touched.
    const plan = skills.find((s) => s.id === "atree-plan");
    const extend = extendedSkills(ctx.options?.extend);
    if (plan !== undefined && extend.length > 0) void extendPlanning(ctx, extend, planningStep(plan.content));
    await ctx.command.transform((editor) =>
      editor.add({
        name: "atree",
        description: "Open the atree viewer for this repo's plan",
        execute: async ({ sessionID }) => {
          const dir = await sessionDirectory(ctx, sessionID).catch(() => loc);
          const text = await new Promise<string>((resolve) =>
            execFile("node", [atree, "open"], { cwd: dir ?? loc, timeout: 15_000, env: { ...process.env, ...(model ? { ATREE_MODEL: model } : {}) } }, (err, stdout, stderr) =>
              resolve(err ? `atree open failed: ${(stderr || err.message).trim()}` : `atree viewer: ${stdout.trim()}`),
            ),
          );
          // resume: false shows the message without starting a turn, so /atree never spends the user's usage.
          await ctx.session.synthetic({ sessionID, text, description: "atree", resume: false });
        },
      }),
    );
    await ctx.command.transform((editor) =>
      editor.add({
        name: "atree-plan",
        description: "Plan a feature as atree pieces: /atree-plan <the feature>",
        // Sends the user's words as a prompt with the atree-plan skill attached, so the agent plans with its rules.
        execute: async ({ sessionID, prompt, delivery }) => {
          const feature = prompt.text.trim();
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: feature === "" ? "Plan a feature with atree. Ask me which feature first." : `Plan this feature with atree:\n\n${feature}`,
            skills: [...(prompt.skills ?? []), { id: "atree-plan" }],
            delivery,
          });
        },
      }),
    );

    const root = repoRoot(loc);
    if (root === null) return;
    const graph = join(root, ".atree", "graph.json");
    const translator = new Translator();
    const queue = new RecordQueue(runRecord(atree, loc, notify));
    /**
     * Each session's owner, the top session a subagent belongs to, whether that owner runs at this location, and the
     * session's own title. The promise is kept, not its value, so every event of a session waits on one lookup and
     * their records stay in order.
     */
    type Owner = { owner: string; here: boolean; title: string };
    const owners = new Map<string, Promise<Owner>>();

    const ownerOf = (sessionID: string): Promise<Owner> => {
      let known = owners.get(sessionID);
      if (!known) {
        known = (async () => {
          let owner = sessionID;
          let info = obj(await ctx.session.get({ sessionID }));
          const title = str(info.title) ?? "";
          for (let hop = 0; hop < 8 && str(info.parentID); hop++) {
            owner = str(info.parentID)!;
            info = obj(await ctx.session.get({ sessionID: owner }));
          }
          return { owner, here: str(obj(info.location).directory) === loc, title };
        })();
        // A lookup that failed, perhaps while the service was busy, is tried again with the session's next event.
        known.catch(() => owners.delete(sessionID));
        owners.set(sessionID, known);
      }
      return known;
    };

    const controller = new AbortController();
    void (async () => {
      for await (const e of ctx.event.subscribe({ signal: controller.signal })) {
        const dir = e.location?.directory;
        if (dir !== undefined && dir !== loc) continue;
        if (!existsSync(graph)) continue;
        const t = translator.translate(e);
        if (t === null) continue;
        void ownerOf(t.sessionID)
          .then(({ owner, here: mine, title }) => {
            if (!mine) return;
            const at = new Date(e.created ?? Date.now()).toISOString();
            const push = (event: SessionEvent) => queue.push({ session_id: owner as Recorded["session_id"], cwd: loc, at, event });
            if (owner === t.sessionID) return push(t.event);
            // A subagent's own turn starting or ending is its piece's subagent running or finishing.
            const state = subagentState(e.type);
            if (state !== null) return push({ kind: "subagent", session_id: t.sessionID as Recorded["session_id"], title, state });
            // Model limits are the user's whichever session reports them; the subagent's cost is its own, not its piece's.
            if (CHILD_EVENTS.has(e.type) || t.event.kind === "limits") push(t.event);
          })
          .catch(() => {});
      }
    })().catch(() => {});
    void reconcile(ctx, atree, root).catch(() => {});
    const stopTick = startTick(ctx, atree, root);
    return () => {
      controller.abort();
      stopTick();
    };
  },
};

async function sessionDirectory(ctx: Context, sessionID: string): Promise<string | undefined> {
  return str(obj(obj(await ctx.session.get({ sessionID })).location).directory);
}
