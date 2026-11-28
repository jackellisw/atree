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
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Recorded, SessionEvent } from "./hooks.js";
import { ATREE_RPC, type OpenRequest, PENDING_MS } from "./rpc.js";

type Json = Record<string, unknown>;
export type ServiceEvent = { type: string; created?: number; location?: { directory?: string }; data?: Json };

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const obj = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

/**
 * Turns the service's events into atree's, one session at a time. It remembers each tool call's name, announced
 * before its input, and the session's last words, announced before its turn ends.
 */
export class Translator {
  private readonly tools = new Map<string, { name: string; input: Json }>();
  private readonly lastText = new Map<string, string>();

  translate(e: ServiceEvent): { sessionID: string; event: SessionEvent } | null {
    const d = obj(e.data);
    const sessionID = str(d.sessionID) ?? str(obj(d.form).sessionID);
    if (sessionID === undefined) return null;
    const out = (event: SessionEvent) => ({ sessionID, event });
    switch (e.type) {
      case "session.execution.started":
        this.lastText.delete(sessionID);
        return out({ kind: "working" });
      case "session.tool.input.started": {
        const id = str(d.id);
        if (id !== undefined) this.tools.set(id, { name: str(d.name) ?? "tool", input: {} });
        return null;
      }
      case "session.tool.called": {
        const id = str(d.id);
        const name = (id !== undefined ? this.tools.get(id)?.name : undefined) ?? str(d.name) ?? "tool";
        const input = obj(d.input);
        if (id !== undefined) this.tools.set(id, { name, input });
        return out({ kind: "tool", tool: name, input });
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const id = str(d.id);
        if (id !== undefined) this.tools.delete(id);
        return null;
      }
      case "session.text.ended": {
        const text = str(d.text);
        if (text !== undefined && text.trim() !== "") this.lastText.set(sessionID, text);
        return null;
      }
      case "permission.asked": {
        const call = this.tools.get(str(obj(d.source).id) ?? "");
        const resources = Array.isArray(d.resources) ? d.resources.filter((r): r is string => typeof r === "string") : [];
        return out({ kind: "permission", tool: call?.name ?? "", input: call?.input ?? {}, action: str(d.action) ?? "", resources });
      }
      case "form.created":
        return out({ kind: "question" });
      case "permission.replied":
      case "form.replied":
      case "form.cancelled":
        return out({ kind: "working", text: "Carrying on after your answer" });
      case "session.execution.succeeded":
        return out({ kind: "said", text: this.takeLast(sessionID) });
      case "session.execution.failed":
        this.takeLast(sessionID);
        return out({ kind: "said", text: `Stopped with an error: ${str(obj(d.error).message) ?? "no message"}` });
      case "session.execution.interrupted":
        return out({ kind: "said", text: this.takeLast(sessionID) || "Stopped" });
      default:
        return null;
    }
  }

  private takeLast(sessionID: string): string {
    const text = this.lastText.get(sessionID) ?? "";
    this.lastText.delete(sessionID);
    return text;
  }
}

/** Events that a subagent's own session raises and that still mean its piece needs the user, or carries on. */
const CHILD_EVENTS = new Set(["permission.asked", "form.created", "permission.replied", "form.replied", "form.cancelled"]);

/**
 * Runs records one at a time, in order. A tool record waiting behind another tool record replaces it: only the
 * latest tool call shows, and a busy session makes many.
 */
export class RecordQueue {
  private pending: Recorded[] = [];
  private running = false;

  constructor(private readonly run: (r: Recorded) => Promise<void>) {}

  push(r: Recorded): void {
    const last = this.pending.at(-1);
    if (last && last.event.kind === "tool" && r.event.kind === "tool" && last.session_id === r.session_id) this.pending[this.pending.length - 1] = r;
    else this.pending.push(r);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let next = this.pending.shift(); next; next = this.pending.shift()) await this.run(next).catch(() => {});
    } finally {
      this.running = false;
    }
  }
}

const RECORD_TIMEOUT_MS = 20_000;

function runRecord(atree: string, cwd: string): (r: Recorded) => Promise<void> {
  return (r) =>
    new Promise((resolve) => {
      const child = spawn("node", [atree, "record"], { cwd, stdio: ["pipe", "ignore", "ignore"] });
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

type SkillFile = { id: string; name: string; description: string; path: string; content: string; autoinvoke?: boolean };

/** The skills under `dir`, one SKILL.md per folder, with the name and description from its frontmatter. */
export function readSkills(dir: string): SkillFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((id) => {
    const path = join(dir, id, "SKILL.md");
    if (!existsSync(path)) return [];
    const text = readFileSync(path, "utf8");
    const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
    const field = (key: string) => (m ? new RegExp(`^${key}:\\s*(.+)$`, "m").exec(m[1]!)?.[1]?.trim() : undefined);
    const hidden = field("disable-model-invocation") === "true";
    return [{ id, name: field("name") ?? id, description: field("description") ?? "", path, content: m ? text.slice(m[0].length) : text, ...(hidden && { autoinvoke: false }) }];
  });
}

/** A command run: its session, what the user typed after the command, and how to deliver a prompt. */
type Prompt = { text: string; skills?: { id: string }[] } & Record<string, unknown>;
type Invocation = { sessionID: string; prompt: Prompt; delivery: "steer" | "queue" };

/** The planning skills that end with the atree step, unless the plugin's `extend` option names others. */
export const EXTENDED = ["architect", "grilling"];

/**
 * The section the planning skills end with: once the design is settled, record it as atree pieces. Its steps are the
 * atree-plan skill's own, so there is one copy of them, with each heading one level deeper so they sit under this
 * section. Lines inside code fences are left as written.
 */
export function planningStep(atreePlan: string): string {
  let fenced = false;
  const steps = atreePlan
    .split("\n")
    .flatMap((line) => {
      if (/^\s*```/.test(line)) fenced = !fenced;
      if (fenced || !/^#+\s/.test(line)) return [line];
      if (/^#\s/.test(line)) return [];
      return [`#${line}`];
    })
    .join("\n")
    .trim();
  return [
    "## Then, if the plan splits into pieces: record it in atree",
    "Do this once the user has agreed the design. Skip it when the work fits one session.",
    "The pieces come from what was just settled: one piece per module or boundary of the chosen design, keeping the files each one owns. Do not ask the user to restate the plan. If `atree status` already shows a plan for this repo, add the new pieces to it instead of running `atree init`.",
    steps,
  ].join("\n\n");
}

/** The plugin's `extend` option: the skill ids to end with the atree step. Absent means EXTENDED; false or [] means none. */
export function extendedSkills(option: unknown): string[] {
  if (option === undefined) return EXTENDED;
  if (option === false) return [];
  return Array.isArray(option) ? option.filter((x): x is string => typeof x === "string") : EXTENDED;
}

/** How long to wait for the planning skills to load before extending whatever has loaded. */
const SKILLS_WAIT_MS = 10_000;

/**
 * Ends each of `ids` with `step`. Transforms replay in the order they were registered, and the skills from the user's
 * folders register after plugins set up, so this registers only once one of them is listed; a transform registered
 * during setup would run before they exist. The editor's `get` does not find them either, so they are found by `list`.
 */
async function extendPlanning(ctx: Context, ids: string[], step: string): Promise<void> {
  const listed = async () => {
    const r = (await ctx.skill.list().catch(() => [])) as { id: string }[] | { data?: { id: string }[] };
    return (Array.isArray(r) ? r : (r.data ?? [])).map((x) => x.id);
  };
  for (const deadline = Date.now() + SKILLS_WAIT_MS; Date.now() < deadline; await new Promise((r) => setTimeout(r, 100))) {
    const now = await listed();
    if (ids.some((id) => now.includes(id))) break;
  }
  await ctx.skill.transform((editor) => {
    const present = new Set(editor.list().map((x) => x.id));
    for (const id of ids) {
      if (!present.has(id)) continue;
      editor.update(id, (skill) => {
        skill.content = `${skill.content.trimEnd()}\n\n${step}\n`;
      });
    }
  });
}

/** The parts of the plugin context atree uses, as OpenCode's Promise plugin API provides them. */
type Context = {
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

    await ctx.shell.hook("create.before", (e) => {
      const path = e.env.PATH ?? process.env.PATH ?? "";
      if (!path.split(delimiter).includes(bin)) e.env.PATH = path === "" ? bin : `${bin}${delimiter}${path}`;
      if (model !== undefined && !e.env.ATREE_MODEL) e.env.ATREE_MODEL = model;
    });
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
    const queue = new RecordQueue(runRecord(atree, loc));
    /**
     * Each session's owner, the top session a subagent belongs to, and whether that owner runs at this location. The
     * promise is kept, not its value, so every event of a session waits on one lookup and their records stay in order.
     */
    const owners = new Map<string, Promise<{ owner: string; here: boolean }>>();

    const ownerOf = (sessionID: string): Promise<{ owner: string; here: boolean }> => {
      let known = owners.get(sessionID);
      if (!known) {
        known = (async () => {
          let owner = sessionID;
          let info = obj(await ctx.session.get({ sessionID }));
          for (let hop = 0; hop < 8 && str(info.parentID); hop++) {
            owner = str(info.parentID)!;
            info = obj(await ctx.session.get({ sessionID: owner }));
          }
          return { owner, here: str(obj(info.location).directory) === loc };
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
          .then(({ owner, here: mine }) => {
            if (!mine || (owner !== t.sessionID && !CHILD_EVENTS.has(e.type))) return;
            const at = new Date(e.created ?? Date.now()).toISOString();
            queue.push({ session_id: owner as Recorded["session_id"], cwd: loc, at, event: t.event });
          })
          .catch(() => {});
      }
    })().catch(() => {});
    return () => controller.abort();
  },
};

/**
 * The RPC `atree goto --in desktop` calls. The request is kept in the plugin's storage, which every location's copy of
 * the plugin shares, so a Desktop that starts after the call still opens the session.
 */
async function registerOpen(ctx: Context): Promise<void> {
  const fresh = async (): Promise<OpenRequest | null> => {
    const r = (await ctx.storage.get("open")) as Partial<OpenRequest> | undefined;
    return typeof r?.sessionID === "string" && typeof r.at === "number" && Date.now() - r.at < PENDING_MS ? (r as OpenRequest) : null;
  };
  const registration = await ctx.rpc.register(ATREE_RPC, {
    open: async ({ sessionID }) => {
      await ctx.storage.set("open", { sessionID, at: Date.now() } satisfies OpenRequest);
      await registration.events.emit("open", { sessionID });
      return {};
    },
    pending: async () => {
      const r = await fresh();
      return r === null ? {} : { sessionID: r.sessionID };
    },
    opened: async ({ sessionID }) => {
      if ((await fresh())?.sessionID === sessionID) await ctx.storage.remove("open");
      return {};
    },
  });
}

async function sessionDirectory(ctx: Context, sessionID: string): Promise<string | undefined> {
  return str(obj(obj(await ctx.session.get({ sessionID })).location).directory);
}
