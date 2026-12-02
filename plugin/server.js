// src/plugin/index.ts
import { execFile as execFile3, execFileSync, spawn as spawn2 } from "child_process";
import { existsSync as existsSync2 } from "fs";
import { dirname, join as join5 } from "path";
import { fileURLToPath } from "url";

// src/notify.ts
import { spawn } from "child_process";
import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { delimiter, join } from "path";
var NOTIFY_ENV = "ATREE_NOTIFY";
function notifyEnv(options) {
  return options?.notify === false ? { [NOTIFY_ENV]: "0" } : {};
}

// src/plugin/reconcile.ts
import { execFile } from "child_process";
import { readFileSync as readFileSync2 } from "fs";
import { join as join2 } from "path";

// src/plugin/translate.ts
var str = (v) => typeof v === "string" ? v : void 0;
var obj = (v) => v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
var num = (v) => typeof v === "number" && Number.isFinite(v) ? v : void 0;
function tokens(v) {
  const t = obj(v);
  const cache = obj(t.cache);
  return { input: num(t.input) ?? 0, output: num(t.output) ?? 0, reasoning: num(t.reasoning) ?? 0, cache: { read: num(cache.read) ?? 0, write: num(cache.write) ?? 0 } };
}
function limitWindow(v) {
  const w = obj(v);
  const utilization = num(w.utilization);
  if (utilization === void 0) return void 0;
  const resetsAt = num(w.resetsAt);
  return { utilization, resets_at: resetsAt === void 0 ? null : new Date(resetsAt * 1e3).toISOString() };
}
function limitsOf(native) {
  const windows = obj(obj(obj(native).rateLimit).unifiedWindows);
  const five = limitWindow(windows.five_hour);
  const seven = limitWindow(windows.seven_day);
  if (five === void 0 && seven === void 0) return null;
  return { kind: "limits", ...five && { five_hour: five }, ...seven && { seven_day: seven } };
}
function subagentState(type) {
  if (type === "session.execution.started") return "running";
  if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") return "finished";
  return null;
}
var Translator = class {
  tools = /* @__PURE__ */ new Map();
  lastText = /* @__PURE__ */ new Map();
  translate(e) {
    const d = obj(e.data);
    const sessionID = str(d.sessionID) ?? str(obj(d.form).sessionID);
    if (sessionID === void 0) return null;
    const out = (event) => ({ sessionID, event });
    switch (e.type) {
      case "session.execution.started":
        this.lastText.delete(sessionID);
        return out({ kind: "working" });
      case "session.tool.input.started": {
        const id = str(d.id);
        if (id !== void 0) this.tools.set(id, { name: str(d.name) ?? "tool", input: {} });
        return null;
      }
      case "session.tool.called": {
        const id = str(d.id);
        const name = (id !== void 0 ? this.tools.get(id)?.name : void 0) ?? str(d.name) ?? "tool";
        const input = obj(d.input);
        if (id !== void 0) this.tools.set(id, { name, input });
        return out({ kind: "tool", tool: name, input });
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const id = str(d.id);
        if (id !== void 0) this.tools.delete(id);
        return null;
      }
      case "session.text.ended": {
        const text = str(d.text);
        if (text !== void 0 && text.trim() !== "") this.lastText.set(sessionID, text);
        return null;
      }
      case "permission.asked": {
        const call = this.tools.get(str(obj(d.source).id) ?? "");
        const resources = Array.isArray(d.resources) ? d.resources.filter((r) => typeof r === "string") : [];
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
      case "session.usage.updated": {
        const cost = num(d.cost);
        return cost === void 0 ? null : out({ kind: "usage", cost, tokens: tokens(d.tokens) });
      }
      case "session.step.ended": {
        const limits = limitsOf(d.native);
        return limits === null ? null : out(limits);
      }
      default:
        return null;
    }
  }
  takeLast(sessionID) {
    const text = this.lastText.get(sessionID) ?? "";
    this.lastText.delete(sessionID);
    return text;
  }
};
var LATEST_ONLY = /* @__PURE__ */ new Set(["tool", "usage", "limits"]);
var RecordQueue = class {
  constructor(run) {
    this.run = run;
  }
  run;
  pending = [];
  running = false;
  push(r) {
    const last = this.pending.at(-1);
    if (last && LATEST_ONLY.has(r.event.kind) && last.event.kind === r.event.kind && last.session_id === r.session_id) this.pending[this.pending.length - 1] = r;
    else this.pending.push(r);
    void this.drain();
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      for (let next = this.pending.shift(); next; next = this.pending.shift()) await this.run(next).catch(() => {
      });
    } finally {
      this.running = false;
    }
  }
};

// src/plugin/reconcile.ts
var CARRY_ON = "OpenCode restarted and your turn stopped. Carry on with your piece from where you left off.";
var RECONCILE_TIMEOUT_MS = 2e4;
function readPlan(root) {
  let graph;
  try {
    graph = obj(JSON.parse(readFileSync2(join2(root, ".atree", "graph.json"), "utf8")));
  } catch {
    return null;
  }
  const nodes = Array.isArray(graph.nodes) ? graph.nodes.map(obj) : [];
  const held = nodes.flatMap((n) => {
    const id = str(n.id);
    const session = str(n.session_id);
    const status = str(n.status);
    if (n.kind !== "thread" || id === void 0 || session === void 0) return [];
    return status === "building" || status === "checking" ? [{ id, session }] : [];
  });
  return { held, autopilot: obj(graph.autopilot).on === true };
}
async function running(ctx, sessionID) {
  let info;
  try {
    info = obj(await ctx.session.get({ sessionID }));
  } catch {
    return null;
  }
  const time = obj(info.time);
  const num2 = (v) => typeof v === "number" && Number.isFinite(v) ? v : void 0;
  const busy = num2(time.busy);
  const idle = num2(time.idle);
  const updated = num2(time.updated) ?? num2(time.created);
  if (updated === void 0) return null;
  return { running: busy !== void 0 && (idle === void 0 || busy > idle), stamp: updated };
}
function markStopped(atree, root, piece, env) {
  return new Promise(
    (resolve) => execFile(
      "node",
      [atree, "reconcile", piece.id, piece.session],
      { cwd: root, env: { ...process.env, ...env }, timeout: RECONCILE_TIMEOUT_MS },
      () => resolve()
    )
  );
}
async function reconcile(ctx, atree, root) {
  const plan = readPlan(root);
  if (plan === null) return;
  await Promise.all(
    plan.held.map(async (piece) => {
      try {
        const state = await running(ctx, piece.session);
        if (state === null || state.running) return;
        if (!plan.autopilot) return await markStopped(atree, root, piece, notifyEnv(ctx.options));
        const key = `reconciled:${piece.session}`;
        if (await ctx.storage.get(key) === state.stamp) return;
        await ctx.storage.set(key, state.stamp);
        await ctx.session.prompt({ sessionID: piece.session, text: CARRY_ON, delivery: "queue" });
      } catch {
      }
    })
  );
}

// src/rpc.ts
var Session = {
  type: "object",
  properties: { sessionID: { type: "string", minLength: 1 } },
  required: ["sessionID"],
  additionalProperties: false
};
var Empty = { type: "object", additionalProperties: false };
var ATREE_RPC = {
  id: "atree",
  methods: {
    /** Asks Desktop to open the session. */
    open: { input: Session, output: Empty },
    /** The last open request, if it is fresh: what a Desktop that just started should open. */
    pending: { input: Empty, output: { type: "object", properties: { sessionID: { type: "string" } }, additionalProperties: false } },
    /** Desktop opened the session, so a Desktop that starts later does not open it again. */
    opened: { input: Session, output: Empty }
  },
  events: {
    open: { schema: Session }
  }
};
var PENDING_MS = 6e4;

// src/plugin/rpc.ts
async function registerOpen(ctx) {
  const fresh = async () => {
    const r = await ctx.storage.get("open");
    return typeof r?.sessionID === "string" && typeof r.at === "number" && Date.now() - r.at < PENDING_MS ? r : null;
  };
  const registration = await ctx.rpc.register(ATREE_RPC, {
    open: async ({ sessionID }) => {
      await ctx.storage.set("open", { sessionID, at: Date.now() });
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
    }
  });
}

// src/plugin/shell.ts
import { delimiter as delimiter2 } from "path";
var DONE_TIMEOUT_MS = 30 * 6e4;
var runsDone = (command) => /^\s*atree\s+done(\s|$)/.test(command);
async function hookShell(ctx, bin, model, extra = {}) {
  await ctx.shell.hook("create.before", (e) => {
    const path = e.env.PATH ?? process.env.PATH ?? "";
    if (!path.split(delimiter2).includes(bin)) e.env.PATH = path === "" ? bin : `${bin}${delimiter2}${path}`;
    if (model !== void 0 && !e.env.ATREE_MODEL) e.env.ATREE_MODEL = model;
    Object.assign(e.env, extra);
    if (e.command !== void 0 && runsDone(e.command) && (e.timeout === void 0 || e.timeout < DONE_TIMEOUT_MS)) e.timeout = DONE_TIMEOUT_MS;
  });
}

// src/plugin/skills.ts
import { existsSync, readFileSync as readFileSync3, readdirSync } from "fs";
import { join as join3 } from "path";
function readSkills(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((id) => {
    const path = join3(dir, id, "SKILL.md");
    if (!existsSync(path)) return [];
    const text = readFileSync3(path, "utf8");
    const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
    const field = (key) => m ? new RegExp(`^${key}:\\s*(.+)$`, "m").exec(m[1])?.[1]?.trim() : void 0;
    const hidden = field("disable-model-invocation") === "true";
    return [{ id, name: field("name") ?? id, description: field("description") ?? "", path, content: m ? text.slice(m[0].length) : text, ...hidden && { autoinvoke: false } }];
  });
}
var EXTENDED = ["architect", "grilling"];
function planningStep(atreePlan) {
  let fenced = false;
  const steps = atreePlan.split("\n").flatMap((line) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced || !/^#+\s/.test(line)) return [line];
    if (/^#\s/.test(line)) return [];
    return [`#${line}`];
  }).join("\n").trim();
  return [
    "## Then, if the plan splits into pieces: record it in atree",
    "Do this once the user has agreed the design. Skip it when the work fits one session.",
    "The pieces come from what was just settled: one piece per module or boundary of the chosen design, keeping the files each one owns. Do not ask the user to restate the plan. If `atree status` already shows a plan for this repo, add the new pieces to it instead of running `atree init`.",
    steps
  ].join("\n\n");
}
function extendedSkills(option) {
  if (option === void 0) return EXTENDED;
  if (option === false) return [];
  return Array.isArray(option) ? option.filter((x) => typeof x === "string") : EXTENDED;
}
var SKILLS_WAIT_MS = 1e4;
async function extendPlanning(ctx, ids, step) {
  const listed = async () => {
    const r = await ctx.skill.list().catch(() => []);
    return (Array.isArray(r) ? r : r.data ?? []).map((x) => x.id);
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
        skill.content = `${skill.content.trimEnd()}

${step}
`;
      });
    }
  });
}

// src/plugin/tick.ts
import { execFile as execFile2 } from "child_process";
import { readFileSync as readFileSync4, statSync as statSync2, writeFileSync as writeFileSync2 } from "fs";
import { join as join4 } from "path";
var PUMP_TIMEOUT_MS = 5 * 6e4;
function autopilotOn(root) {
  try {
    return obj(obj(JSON.parse(readFileSync4(join4(root, ".atree", "graph.json"), "utf8"))).autopilot).on === true;
  } catch {
    return false;
  }
}
function claimTick(root, everyMs, now) {
  const file = join4(root, ".atree", "tick");
  const last = statSync2(file, { throwIfNoEntry: false })?.mtimeMs;
  if (last !== void 0 && now - last < everyMs * 0.9) return false;
  try {
    writeFileSync2(file, new Date(now).toISOString() + "\n");
    return true;
  } catch {
    return false;
  }
}
function startTick(ctx, atree, root, everyMs = 6e4) {
  const model = str(ctx.options?.model)?.trim() || void 0;
  const env = { ...process.env, ...model ? { ATREE_MODEL: model } : {} };
  let pumping = false;
  const timer = setInterval(() => {
    if (pumping || !autopilotOn(root) || !claimTick(root, everyMs, Date.now())) return;
    pumping = true;
    execFile2("node", [atree, "pump"], { cwd: root, timeout: PUMP_TIMEOUT_MS, env }, () => {
      pumping = false;
    });
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

// src/plugin/index.ts
var CHILD_EVENTS = /* @__PURE__ */ new Set(["permission.asked", "form.created", "permission.replied", "form.replied", "form.cancelled"]);
var RECORD_TIMEOUT_MS = 2e4;
function runRecord(atree, cwd, env) {
  return (r) => new Promise((resolve) => {
    const child = spawn2("node", [atree, "record"], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill(), RECORD_TIMEOUT_MS);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once("error", done);
    child.once("close", done);
    child.stdin.on("error", () => {
    });
    child.stdin.end(JSON.stringify(r));
  });
}
function repoRoot(dir) {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return dirname(common);
  } catch {
    return null;
  }
}
var here = dirname(fileURLToPath(import.meta.url));
var plugin_default = {
  id: "atree",
  async setup(ctx) {
    const loc = ctx.location.directory;
    const bin = join5(here, "bin");
    const atree = join5(bin, "atree");
    const model = str(ctx.options?.model)?.trim() || void 0;
    const notify = notifyEnv(ctx.options);
    await hookShell(ctx, bin, model, notify);
    await registerOpen(ctx).catch(() => {
    });
    const skills = readSkills(join5(here, "skills"));
    await ctx.skill.transform((editor) => skills.forEach((s) => editor.add(s)));
    const plan = skills.find((s) => s.id === "atree-plan");
    const extend = extendedSkills(ctx.options?.extend);
    if (plan !== void 0 && extend.length > 0) void extendPlanning(ctx, extend, planningStep(plan.content));
    await ctx.command.transform(
      (editor) => editor.add({
        name: "atree",
        description: "Open the atree viewer for this repo's plan",
        execute: async ({ sessionID }) => {
          const dir = await sessionDirectory(ctx, sessionID).catch(() => loc);
          const text = await new Promise(
            (resolve) => execFile3(
              "node",
              [atree, "open"],
              { cwd: dir ?? loc, timeout: 15e3, env: { ...process.env, ...model ? { ATREE_MODEL: model } : {} } },
              (err, stdout, stderr) => resolve(err ? `atree open failed: ${(stderr || err.message).trim()}` : `atree viewer: ${stdout.trim()}`)
            )
          );
          await ctx.session.synthetic({ sessionID, text, description: "atree", resume: false });
        }
      })
    );
    await ctx.command.transform(
      (editor) => editor.add({
        name: "atree-plan",
        description: "Plan a feature as atree pieces: /atree-plan <the feature>",
        // Sends the user's words as a prompt with the atree-plan skill attached, so the agent plans with its rules.
        execute: async ({ sessionID, prompt, delivery }) => {
          const feature = prompt.text.trim();
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: feature === "" ? "Plan a feature with atree. Ask me which feature first." : `Plan this feature with atree:

${feature}`,
            skills: [...prompt.skills ?? [], { id: "atree-plan" }],
            delivery
          });
        }
      })
    );
    const root = repoRoot(loc);
    if (root === null) return;
    const graph = join5(root, ".atree", "graph.json");
    const translator = new Translator();
    const queue = new RecordQueue(runRecord(atree, loc, notify));
    const owners = /* @__PURE__ */ new Map();
    const ownerOf = (sessionID) => {
      let known = owners.get(sessionID);
      if (!known) {
        known = (async () => {
          let owner = sessionID;
          let info = obj(await ctx.session.get({ sessionID }));
          const title = str(info.title) ?? "";
          for (let hop = 0; hop < 8 && str(info.parentID); hop++) {
            owner = str(info.parentID);
            info = obj(await ctx.session.get({ sessionID: owner }));
          }
          return { owner, here: str(obj(info.location).directory) === loc, title };
        })();
        known.catch(() => owners.delete(sessionID));
        owners.set(sessionID, known);
      }
      return known;
    };
    const controller = new AbortController();
    void (async () => {
      for await (const e of ctx.event.subscribe({ signal: controller.signal })) {
        const dir = e.location?.directory;
        if (dir !== void 0 && dir !== loc) continue;
        if (!existsSync2(graph)) continue;
        const t = translator.translate(e);
        if (t === null) continue;
        void ownerOf(t.sessionID).then(({ owner, here: mine, title }) => {
          if (!mine) return;
          const at = new Date(e.created ?? Date.now()).toISOString();
          const push = (event) => queue.push({ session_id: owner, cwd: loc, at, event });
          if (owner === t.sessionID) return push(t.event);
          const state = subagentState(e.type);
          if (state !== null) return push({ kind: "subagent", session_id: t.sessionID, title, state });
          if (CHILD_EVENTS.has(e.type) || t.event.kind === "limits") push(t.event);
        }).catch(() => {
        });
      }
    })().catch(() => {
    });
    void reconcile(ctx, atree, root).catch(() => {
    });
    const stopTick = startTick(ctx, atree, root);
    return () => {
      controller.abort();
      stopTick();
    };
  }
};
async function sessionDirectory(ctx, sessionID) {
  return str(obj(obj(await ctx.session.get({ sessionID })).location).directory);
}
export {
  EXTENDED,
  RecordQueue,
  Translator,
  plugin_default as default,
  extendedSkills,
  planningStep,
  readSkills,
  repoRoot
};
