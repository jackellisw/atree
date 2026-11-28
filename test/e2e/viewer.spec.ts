import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import {
  agentsReply,
  cli,
  backgroundAgent,
  freePort,
  hookArgs,
  hyprReply,
  interactiveAgent,
  launchStubs,
  node,
  ok,
  payload,
  psReply,
  readActivity,
  sessionStubs,
  startServe,
  stopServe,
  tempRepo,
  tmuxReply,
  worktreeDir,
} from "../helpers.js";

/** Runs every command hooks.json wires to a recorded hook payload, as Claude Code would, from the piece's worktree. */
async function hook(root: string, file: string, id: string): Promise<void> {
  const raw = JSON.parse(readFileSync(new URL(`../fixtures/hooks/${file}`, import.meta.url), "utf8"));
  const commands = hookArgs(raw);
  if (commands.length === 0) throw new Error(`hooks.json wires nothing for ${file}`);
  const input = JSON.stringify({ ...raw, cwd: worktreeDir(root, id) });
  for (const args of commands) await ok(root, args, input);
}

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

test("statuses and activity update live, drafts become threads, and the Needs-you queue is sorted by unblocks", async ({ page }) => {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "webhooks", "--kind", "head", "--title", "Webhooks"]);
  await ok(root, ["add", "schema", "--title", "Event schema", "--mode", "discuss", "--parent", "webhooks"]);
  await ok(root, ["add", "api", "--title", "Delivery API and signed retries", "--mode", "build", "--parent", "webhooks"]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await ok(root, ["depends", "worker", "schema"]);

  const port = await freePort();
  server = await startServe(root, port);
  await page.goto(`http://127.0.0.1:${port}/`);

  await expect(page.getByTestId("status-api")).toHaveText("Ready to launch");
  await expect(page.getByTestId("status-schema")).toHaveText("Ready to launch");
  await expect(page.getByTestId("status-worker")).toHaveText("Waiting on Event schema");
  await expect(page.getByTestId("status-webhooks")).toHaveText("Waiting 0/2");
  await expect(page.getByTestId("node-api")).toContainText("Draft");
  await expect(page.getByTestId("node-webhooks")).toContainText("Head");
  await expect(page.getByTestId("needs-you").getByRole("listitem")).toHaveCount(0);

  const map = (await page.locator(".react-flow").boundingBox())!;
  const head = (await page.getByTestId("node-webhooks").boundingBox())!;
  expect(Math.abs(head.y - map.y - 32)).toBeLessThan(2);

  await page.evaluate(() => ((window as unknown as { marker: string }).marker = "same page"));

  await hook(root, "tmux.UserPromptSubmit.2026-11-27T16-08-24-037Z.json", "api");
  await expect(page.getByTestId("status-api")).toHaveText("Building");
  await expect(page.getByTestId("node-api")).toContainText("Thread");
  await expect(page.getByTestId("node-api")).not.toContainText("Draft");
  await expect(page.getByTestId("activity-api")).toHaveText("Working on your message");

  await hook(root, "tmux.PreToolUse.2026-11-27T16-08-25-180Z.json", "api");
  await expect(page.getByTestId("activity-api")).toHaveText("Create empty spike.txt file");

  await hook(root, "tmux.PermissionRequest.2026-11-27T16-08-25-224Z.json", "api");
  await hook(root, "tmux.Notification.2026-11-27T16-08-31-223Z.json", "api");
  await expect(page.getByTestId("status-api")).toHaveText("Needs you");
  await expect(page.getByTestId("activity-api")).toHaveText("Wants permission: Create empty spike.txt file");
  await expect(page.getByTestId("needs-you-api")).toContainText("Wants permission: Create empty spike.txt file");

  // A two-line title leaves the activity one line, and all of it stays inside the fixed-size card.
  const card = (await page.getByTestId("node-api").boundingBox())!;
  const title = (await page.getByTestId("node-api").locator(".card__title").boundingBox())!;
  const doing = (await page.getByTestId("activity-api").boundingBox())!;
  const status = (await page.getByTestId("status-api").boundingBox())!;
  expect(title.height).toBeGreaterThan(1.5 * doing.height);
  expect(title.y + title.height).toBeLessThanOrEqual(doing.y);
  expect(doing.y + doing.height).toBeLessThanOrEqual(status.y);
  expect(status.y + status.height).toBeLessThanOrEqual(card.y + card.height);

  await hook(root, "p-permission.UserPromptSubmit.2026-11-27T13-28-02-291Z.json", "schema");
  await hook(root, "p-permission.Stop.2026-11-27T13-28-06-435Z.json", "schema");
  await expect(page.getByTestId("status-schema")).toHaveText("Needs you");
  const lastWords = readActivity(root, "schema")!.text;
  expect(lastWords).toMatch(/^I couldn't create `spike.txt`/);
  await expect(page.getByTestId("activity-schema")).toHaveText(lastWords);
  await expect(page.getByTestId("needs-you-schema").locator("button.chip")).toHaveAttribute("title", lastWords);
  const schemaTitle = (await page.getByTestId("node-schema").locator(".card__title").boundingBox())!;
  const schemaDoing = (await page.getByTestId("activity-schema").boundingBox())!;
  expect(schemaDoing.height, "a one-line title leaves the last words two lines").toBeGreaterThan(1.5 * schemaTitle.height);

  const items = page.getByTestId("needs-you").getByRole("listitem");
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toHaveAttribute("data-testid", "needs-you-schema");
  await expect(items.nth(1)).toHaveAttribute("data-testid", "needs-you-api");

  await hook(root, "p-tools.PreToolUse.2026-11-27T16-06-40-853Z.json", "worker");
  expect(readActivity(root, "worker")).not.toBeNull();
  await expect(page.getByTestId("status-worker")).toHaveText("Waiting on Event schema");
  await expect(page.getByTestId("activity-worker")).toHaveCount(0);

  await ok(root, ["done", "api"]);
  await expect(page.getByTestId("status-api")).toHaveText("Done");
  await expect(page.getByTestId("status-webhooks")).toHaveText("Waiting 1/2");
  await expect(items).toHaveCount(1);
  expect(readActivity(root, "api")).not.toBeNull();
  await expect(page.getByTestId("activity-api")).toHaveCount(0);

  expect(await page.evaluate(() => (window as unknown as { marker?: string }).marker)).toBe("same page");
});

const JOB = "1a2b3c4d";
const S_API = "44444444-4444-4444-8444-444444444444";
const S_SCHEMA = "77777777-7777-4777-8777-777777777777";

/** api needs you and runs as `claude --bg`; schema is building in a session that no longer runs; worker is a draft. */
async function goPlan(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build"]);
  await ok(root, ["add", "schema", "--title", "Event schema", "--mode", "discuss"]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await ok(root, ["mark", "needs_you"], payload("Stop", S_API, worktreeDir(root, "api")));
  await ok(root, ["mark", "building"], payload("UserPromptSubmit", S_SCHEMA, worktreeDir(root, "schema")));
  return root;
}

async function serveWith(root: string, env: Record<string, string>): Promise<number> {
  const port = await freePort();
  server = await startServe(root, port, env);
  return port;
}

test("with no terminal, a click on a card copies the command that opens its session", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const root = await goPlan();
  const s = sessionStubs({ tmux: tmuxReply([]), claude: agentsReply([backgroundAgent("api", JOB, "working", 1, root)]) });
  await page.goto(`http://127.0.0.1:${await serveWith(root, s.env)}/`);

  const card = page.getByTestId("rf__node-api");
  await expect(card).toHaveAttribute("role", "button");
  await expect(page.getByTestId("node-api")).toHaveAttribute("title", "Open this session (api)");
  await expect(page.getByTestId("node-worker")).toHaveAttribute("title", "Details of worker");
  expect(await card.evaluate((el) => getComputedStyle(el).cursor)).toBe("pointer");

  await card.click();
  await expect(page.getByRole("status").filter({ hasText: "Copied" })).toHaveText(`Copied: claude attach ${JOB}. Paste it in a terminal.`);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`claude attach ${JOB}`);
  expect(s.calls("claude").map((c) => c.argv)).toEqual([["agents", "--json", "--all"]]);
});

test("Enter on a focused card and a click on its Needs-you chip open the session; the chip's other button centres it", async ({ page }) => {
  const root = await goPlan();
  const s = sessionStubs({ tmux: tmuxReply([]), claude: agentsReply([backgroundAgent("api", JOB, "working", 1, root)]), term: {} }, { ATREE_TERMINAL: "term -e" });
  await page.goto(`http://127.0.0.1:${await serveWith(root, s.env)}/`);

  await page.getByTestId("rf__node-api").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Opened" })).toHaveText("Opened Delivery API in a new terminal.");
  await expect.poll(() => s.calls("term").map((c) => c.argv)).toEqual([["-e", "claude", "attach", JOB]]);

  await page.getByTestId("needs-you-api").getByRole("button", { name: "Show Delivery API on the map" }).click();
  await page.waitForTimeout(300);
  expect(s.calls("term")).toHaveLength(1);

  await page.getByTestId("needs-you-api").locator("button.chip").click();
  await expect.poll(() => s.calls("term").length).toBe(2);
});

test("a click says where a focused session is, and says so when a piece has no live session", async ({ page }) => {
  const root = await goPlan();
  const s = sessionStubs(
    {
      tmux: tmuxReply([]),
      claude: agentsReply([interactiveAgent(S_API, 500)]),
      ps: psReply([
        [6909, 1, "?", "/usr/lib/t3code-nightly/t3code --ozone-platform=wayland"],
        [500, 6909, "?", "claude --output-format stream-json"],
      ]),
      hyprctl: hyprReply([[6909, "com.t3tools.T3Code"]]),
    },
    { HYPRLAND_INSTANCE_SIGNATURE: "test-signature" },
  );
  await page.goto(`http://127.0.0.1:${await serveWith(root, s.env)}/`);

  await page.getByTestId("rf__node-api").click();
  await expect(page.getByRole("status").filter({ hasText: "T3 Code" })).toHaveText("Focused T3 Code. Open the Delivery API thread there.");
  expect(s.calls("hyprctl").map((c) => c.argv).at(-1)).toEqual(["dispatch", "focuswindow", "class:com.t3tools.T3Code"]);

  await page.getByTestId("rf__node-schema").click();
  await expect(page.getByRole("status").filter({ hasText: "live session" })).toHaveText("No live session for schema.");

  await page.getByTestId("rf__node-worker").click();
  await page.waitForTimeout(300);
  expect(s.calls("claude")).toHaveLength(2);
});

test("a thread split into children shows what it waits on, then how many of its pieces are done", async ({ page }) => {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "policy", "--title", "Retry policy", "--mode", "discuss"]);
  await ok(root, ["add", "backoff", "--title", "Backoff curve", "--mode", "build", "--parent", "policy"]);
  await ok(root, ["add", "drops", "--title", "When to drop", "--mode", "build", "--parent", "policy"]);

  const port = await freePort();
  server = await startServe(root, port);
  await page.goto(`http://127.0.0.1:${port}/`);

  await expect(page.getByTestId("status-policy")).toHaveText("Waiting on 2");
  await expect(page.getByTestId("status-backoff")).toHaveText("Ready to launch");
  const parent = (await page.getByTestId("node-policy").boundingBox())!;
  const child = (await page.getByTestId("node-backoff").boundingBox())!;
  expect(child.y).toBeGreaterThan(parent.y + parent.height);

  await hook(root, "tmux.UserPromptSubmit.2026-11-27T16-08-24-037Z.json", "policy");
  await expect(page.getByTestId("status-policy")).toHaveText("Building · 0/2 pieces done");
  await ok(root, ["done", "backoff"]);
  await expect(page.getByTestId("status-policy")).toHaveText("Building · 1/2 pieces done");
});

test("a draft in the build queue shows its place, or what it waits on and that it is queued", async ({ page }) => {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "store", "--title", "Delivery store", "--mode", "build"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build"]);
  await ok(root, ["add", "policy", "--title", "Retry policy", "--mode", "discuss"]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await ok(root, ["depends", "worker", "policy"]);
  await hook(root, "tmux.UserPromptSubmit.2026-11-27T16-08-24-037Z.json", "store");

  const port = await freePort();
  server = await startServe(root, port);
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.getByTestId("status-api")).toHaveText("Ready to launch");

  // store holds the one build slot and policy waits on nothing the queue holds, so this build starts nothing.
  const s = sessionStubs({ claude: {}, tmux: {} });
  const r = await cli(root, ["build", "worker", "api"], undefined, s.env);
  expect(r.code, r.stderr).toBe(0);
  expect(s.calls("claude")).toEqual([]);
  expect(s.calls("tmux")).toEqual([]);
  await expect(page.getByTestId("status-worker")).toHaveText("Waiting on Retry policy · in queue");
  await expect(page.getByTestId("status-api")).toHaveText("In build queue · #2");
  await expect(page.getByTestId("status-policy")).toHaveText("Ready to launch");
});

test("Start on a ready card starts its session, a click on a draft only shows its details, and a blocked draft has no Start", async ({ page }) => {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "store", "--title", "Delivery store", "--mode", "build"]);
  await ok(root, ["add", "policy", "--title", "Retry policy", "--mode", "discuss"]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await ok(root, ["depends", "worker", "store"]);
  const s = launchStubs({ TMUX: "" });
  await page.goto(`http://127.0.0.1:${await serveWith(root, s.env)}/`);

  await expect(page.getByTestId("start-store")).toBeVisible();
  await expect(page.getByTestId("start-worker")).toHaveCount(0);

  await page.getByTestId("rf__node-store").click({ position: { x: 20, y: 40 } });
  await expect(page.getByTestId("details")).toContainText("Delivery store");
  expect(s.calls("claude")).toEqual([]);

  await page.getByTestId("start-store").click();
  await expect(page.getByRole("status").filter({ hasText: "Started" })).toHaveText(
    "Started Delivery store in the background. Click its card to watch it.",
  );
  await expect(page.getByTestId("status-store")).toHaveText("Building");
  await expect(page.getByTestId("start-store")).toHaveCount(0);
  expect(s.calls("claude").map((c) => c.argv.slice(0, 3))).toEqual([["--bg", "-w", "store"]]);
  expect(node(root, "store").status).toBe("building");

  await page.getByTestId("rf__node-policy").focus();
  await page.keyboard.press("Enter");
  await page.getByTestId("details-start").click();
  await expect(page.getByRole("status").filter({ hasText: "Started Retry policy" })).toBeVisible();
  expect(s.calls("tmux").some((c) => c.argv.includes("claude"))).toBe(true);
  expect(node(root, "policy").status).toBe("building");
});
