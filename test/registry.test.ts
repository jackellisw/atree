import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { homePlans, readRegistry, registryFile, touch } from "../src/registry.js";
import { cli, freePort, launchStubs, post, recordIn, startServe, startedIn, stopServe, tempDir, tempRepo } from "./helpers.js";

/** Each test gets its own state folder, so it sees only the plans it made. */
const stateEnv = () => ({ XDG_STATE_HOME: tempDir() });

async function run(root: string, args: string[], env: Record<string, string>): Promise<void> {
  const r = await cli(root, args, undefined, env);
  if (r.code !== 0) throw new Error(`atree ${args.join(" ")} exited ${r.code}: ${r.stderr}`);
}

const entry = (env: Record<string, string>, root: string) => readRegistry(env).find((p) => p.root === root);

/** Waits a little, so a later change gets a later time. */
const tick = () => new Promise((r) => setTimeout(r, 5));

let servers: ChildProcess[] = [];
afterEach(async () => {
  await Promise.all(servers.map(stopServe));
  servers = [];
});

describe("the registry file", () => {
  test("lives under XDG_STATE_HOME, else ~/.local/state", () => {
    expect(registryFile({ XDG_STATE_HOME: "/s", HOME: "/h" })).toBe("/s/atree/plans.json");
    expect(registryFile({ HOME: "/h" })).toBe("/h/.local/state/atree/plans.json");
    expect(registryFile({ XDG_STATE_HOME: "", HOME: "/h" })).toBe("/h/.local/state/atree/plans.json");
  });

  test("a missing or broken file reads as no plans", () => {
    const env = stateEnv();
    expect(readRegistry(env)).toEqual([]);
    mkdirSync(join(env.XDG_STATE_HOME, "atree"));
    writeFileSync(registryFile(env), "{ not json");
    expect(readRegistry(env)).toEqual([]);
    writeFileSync(registryFile(env), JSON.stringify({ version: 1, plans: [{ root: 3 }] }));
    expect(readRegistry(env)).toEqual([]);
  });
});

describe("init, launch and done record the plan", () => {
  test("init adds the repo with its feature, and later changes move its time", async () => {
    const env = stateEnv();
    const root = tempRepo();
    await run(root, ["init", "Webhook delivery"], env);
    const first = entry(env, root);
    expect(first).toMatchObject({ root, feature: "Webhook delivery" });
    expect(first?.port).toBeUndefined();
    expect(Date.now() - Date.parse(first!.updated_at)).toBeLessThan(10_000);

    await run(root, ["add", "api", "--title", "API", "--mode", "build"], env);
    await run(root, ["add", "docs", "--title", "Docs", "--mode", "build"], env);
    await tick();
    const s = launchStubs();
    await run(root, ["launch", "api"], { ...env, ...s.env });
    const launched = entry(env, root)!;
    expect(launched.updated_at > first!.updated_at, "launch moved the time").toBe(true);

    await tick();
    await run(root, ["done", "docs"], env);
    const done = entry(env, root)!;
    expect(done.updated_at > launched.updated_at, "done moved the time").toBe(true);
    expect(readRegistry(env)).toHaveLength(1);
  });

  test("a second repo gets its own entry, and the newest change comes first", async () => {
    const env = stateEnv();
    const a = tempRepo();
    const b = tempRepo();
    await run(a, ["init", "Alpha"], env);
    await tick();
    await run(b, ["init", "Beta"], env);
    expect(readRegistry(env).map((p) => p.feature)).toEqual(["Beta", "Alpha"]);
    await tick();
    await run(a, ["add", "x", "--title", "X", "--mode", "build"], env);
    await run(a, ["done", "x"], env);
    expect(readRegistry(env).map((p) => p.feature)).toEqual(["Alpha", "Beta"]);
  });

  test("serve records its port, and later commands keep it", async () => {
    const env = stateEnv();
    const root = tempRepo();
    await run(root, ["init", "Alpha"], env);
    const port = await freePort();
    servers.push(await startServe(root, port, env));
    // serve records the port once it listens; /health answers just before.
    for (let i = 0; i < 50 && entry(env, root)?.port === undefined; i++) await tick();
    expect(entry(env, root)?.port).toBe(port);
    await run(root, ["add", "x", "--title", "X", "--mode", "build"], env);
    await run(root, ["done", "x"], env);
    expect(entry(env, root)?.port).toBe(port);
  });

  test("touch never throws: not a plan, or a registry it cannot write", async () => {
    const env = stateEnv();
    await expect(touch(tempDir(), { env })).resolves.toBeUndefined();
    expect(existsSync(registryFile(env))).toBe(false);

    const root = tempRepo();
    await run(root, ["init", "Alpha"], env);
    const blocked = stateEnv();
    writeFileSync(join(blocked.XDG_STATE_HOME, "atree"), "a file where the folder goes");
    await expect(touch(root, { env: blocked })).resolves.toBeUndefined();
    // And the command that changed the plan still succeeds.
    const r = await cli(root, ["add", "x", "--title", "X", "--mode", "build"], undefined, blocked);
    expect(r.code).toBe(0);
    const d = await cli(root, ["done", "x"], undefined, blocked);
    expect(d.code, d.stderr).toBe(0);
  });

  test("many repos touching at once all stay in the file", async () => {
    const env = stateEnv();
    const roots = Array.from({ length: 6 }, () => tempRepo());
    await Promise.all(roots.map((r, i) => run(r, ["init", `Plan ${i}`], env)));
    await Promise.all(roots.map((r) => touch(r, { env })));
    expect(readRegistry(env).map((p) => p.root).sort()).toEqual([...roots].sort());
  });
});

describe("homePlans reads each plan fresh", () => {
  test("counts threads by status and lists what needs the user, needs-you plans first", async () => {
    const env = stateEnv();
    const a = tempRepo();
    const b = tempRepo();
    await run(a, ["init", "Alpha"], env);
    await run(a, ["add", "one", "--title", "One", "--mode", "build"], env);
    await run(a, ["add", "two", "--title", "Two", "--mode", "build"], env);
    await run(a, ["add", "goal", "--kind", "head", "--title", "Goal"], env);
    await run(a, ["done", "two"], env);
    await tick();
    await run(b, ["init", "Beta"], env);
    await run(b, ["add", "api", "--title", "Delivery API", "--mode", "build"], env);
    await run(b, ["add", "ui", "--title", "Dashboard", "--mode", "discuss"], env);
    await startedIn(b, "api", "ses_api1");
    await recordIn(b, "ui", "ses_ui1", { kind: "said", text: "Which chart library should the dashboard use?" });
    // A newer change in a plan that needs nothing still sorts after one that needs the user.
    await tick();
    await touch(a, { env });

    const plans = await homePlans(env);
    expect(plans.map((p) => p.feature)).toEqual(["Beta", "Alpha"]);
    const [beta, alpha] = plans;
    expect(beta).toMatchObject({ root: b, viewer: null, counts: { queued: 0, building: 1, needs_you: 1, checking: 0, done: 0 } });
    expect(beta!.needs_you).toEqual([{ id: "ui", title: "Dashboard", text: "Which chart library should the dashboard use?" }]);
    expect(alpha).toMatchObject({ root: a, counts: { queued: 1, building: 0, needs_you: 0, checking: 0, done: 1 }, needs_you: [] });
  });

  test("the plan's own changes count as its last change", async () => {
    const env = stateEnv();
    const root = tempRepo();
    await run(root, ["init", "Alpha"], env);
    await run(root, ["add", "api", "--title", "API", "--mode", "build"], env);
    const before = entry(env, root)!.updated_at;
    await tick();
    await startedIn(root, "api", "ses_api1", "needs_you");
    const [plan] = await homePlans(env);
    expect(plan!.updated_at > before).toBe(true);
  });

  test("leaves out repos whose plan or folder is gone", async () => {
    const env = stateEnv();
    const kept = tempRepo();
    const gone = tempRepo();
    const archived = tempRepo();
    for (const [r, f] of [[kept, "Kept"], [gone, "Gone"], [archived, "Archived"]] as const) await run(r, ["init", f], env);
    rmSync(gone, { recursive: true, force: true });
    rmSync(join(archived, ".atree", "graph.json"));
    expect((await homePlans(env)).map((p) => p.feature)).toEqual(["Kept"]);
    expect(readRegistry(env)).toHaveLength(3);
  });

  test("links a viewer only while one answers for that repo", async () => {
    const env = stateEnv();
    const a = tempRepo();
    const b = tempRepo();
    await run(a, ["init", "Alpha"], env);
    await run(b, ["init", "Beta"], env);
    const port = await freePort();
    const server = await startServe(a, port, env);
    servers.push(server);
    for (let i = 0; i < 50 && entry(env, a)?.port === undefined; i++) await tick();
    // Beta claims a port that serves another repo: not its viewer.
    await touch(b, { env, port });

    const byFeature = async () => Object.fromEntries((await homePlans(env)).map((p) => [p.feature, p.viewer]));
    expect(await byFeature()).toEqual({ Alpha: `http://127.0.0.1:${port}/`, Beta: null });
    await stopServe(server);
    expect(await byFeature()).toEqual({ Alpha: null, Beta: null });
  });
});

describe("GET /plans", () => {
  test("answers the viewer's own page with every plan, and refuses other hosts", async () => {
    const env = stateEnv();
    const a = tempRepo();
    const b = tempRepo();
    await run(a, ["init", "Alpha"], env);
    await run(b, ["init", "Beta"], env);
    const port = await freePort();
    servers.push(await startServe(a, port, env));
    const mine = await post(port, "/plans", { host: `127.0.0.1:${port}` }, "GET");
    expect(mine.status).toBe(200);
    expect((mine.body as { feature: string }[]).map((p) => p.feature).sort()).toEqual(["Alpha", "Beta"]);
    const rebound = await post(port, "/plans", { host: `evil.example:${port}` }, "GET");
    expect(rebound.status).toBe(403);
  });
});

// A registry folder the user cannot write must not stop init either.
test("init succeeds when the registry cannot be written", async () => {
  const env = stateEnv();
  chmodSync(env.XDG_STATE_HOME, 0o500);
  try {
    const root = tempRepo();
    const r = await cli(root, ["init", "Alpha"], undefined, env);
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(join(root, ".atree", "graph.json"), "utf8")).toContain("Alpha");
  } finally {
    chmodSync(env.XDG_STATE_HOME, 0o700);
  }
});
