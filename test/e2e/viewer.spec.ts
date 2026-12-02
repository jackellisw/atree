import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import {
  type SessionEvent,
  cli,
  freePort,
  graphPath,
  hyprReply,
  launchStubs,
  node,
  ok,
  psReply,
  readActivity,
  readGraph,
  recordIn,
  sessionStubs,
  startServe,
  startedIn,
  stopServe,
  tempRepo,
  tmuxReply,
  worktreeDir,
} from "../helpers.js";

/** What the plugin records for a session, as `atree record` gets it, from the piece's worktree. */
const record = (root: string, id: string, sessionId: string, event: SessionEvent) => recordIn(root, id, sessionId, event);
const TOUCH = { command: "touch spike.txt", description: "Create empty spike.txt file" };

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

  await record(root, "api", "ses_api1", { kind: "working" });
  await expect(page.getByTestId("status-api")).toHaveText("Building");
  await expect(page.getByTestId("node-api")).toContainText("Thread");
  await expect(page.getByTestId("node-api")).not.toContainText("Draft");
  await expect(page.getByTestId("activity-api")).toHaveText("Working on your message");

  await record(root, "api", "ses_api1", { kind: "tool", tool: "shell", input: TOUCH });
  await expect(page.getByTestId("activity-api")).toHaveText("Create empty spike.txt file");

  await record(root, "api", "ses_api1", { kind: "permission", tool: "shell", input: TOUCH, action: "bash", resources: ["touch spike.txt"] });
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

  await record(root, "schema", "ses_schema1", { kind: "working" });
  const said =
    "I couldn't create `spike.txt`. The shell call `touch spike.txt` needs your approval, because it would create a file inside the working directory. Approve it and I will run it again.";
  await record(root, "schema", "ses_schema1", { kind: "said", text: said });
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

  await record(root, "worker", "ses_worker1", { kind: "tool", tool: "glob", input: { pattern: "**/*.md" } });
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

const S_API = "ses_api1";

/** api needs you in its session; schema was claimed but its session has not started; worker is a draft. */
async function goPlan(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build"]);
  await ok(root, ["add", "schema", "--title", "Event schema", "--mode", "discuss"]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await startedIn(root, "api", S_API, "needs_you");
  const graph = readGraph(root);
  graph.nodes = graph.nodes.map((n) => (n.id === "schema" ? { ...n, status: "building", session_id: null } : n));
  writeFileSync(graphPath(root), JSON.stringify(graph, null, 2) + "\n");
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
  const s = sessionStubs({ tmux: tmuxReply([]), ps: psReply([]) });
  await page.goto(`http://127.0.0.1:${await serveWith(root, s.env)}/`);
  const command = `opencode -s ${S_API} ${root}`;

  const card = page.getByTestId("rf__node-api");
  await expect(card).toHaveAttribute("role", "button");
  await expect(page.getByTestId("node-api")).toHaveAttribute("title", "Open this session (api)");
  await expect(page.getByTestId("node-worker")).toHaveAttribute("title", "Details of worker");
  expect(await card.evaluate((el) => getComputedStyle(el).cursor)).toBe("pointer");

  await card.click();
  await expect(page.getByRole("status").filter({ hasText: "Copied" })).toHaveText(`Copied: ${command}. Paste it in a terminal.`);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
  expect(s.calls("tmux").map((c) => c.argv[0]).sort()).toEqual(["list-clients", "list-windows"]);
});

test("Enter on a focused card and a click on its Needs-you chip open the session; the chip's other button centres it", async ({ page }) => {
  const root = await goPlan();
  const s = sessionStubs({ tmux: tmuxReply([]), ps: psReply([]), term: {} }, { ATREE_TERMINAL: "term -e" });
  await page.goto(`http://127.0.0.1:${await serveWith(root, s.env)}/`);

  await page.getByTestId("rf__node-api").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Opened" })).toHaveText("Opened Delivery API in a new terminal.");
  await expect.poll(() => s.calls("term").map((c) => c.argv)).toEqual([["-e", "opencode", "-s", S_API, root]]);

  await page.getByTestId("needs-you-api").getByRole("button", { name: "Show Delivery API on the map" }).click();
  await page.waitForTimeout(300);
  expect(s.calls("term")).toHaveLength(1);

  await page.getByTestId("needs-you-api").locator("button.chip").click();
  await expect.poll(() => s.calls("term").length).toBe(2);
});

test("a click says where a focused session is, and says so when a piece has no session yet", async ({ page }) => {
  const root = await goPlan();
  const s = sessionStubs(
    {
      tmux: tmuxReply([]),
      ps: psReply([
        [9693, 1, "?", "/usr/bin/ghostty --gtk-single-instance=true"],
        [200, 9693, "pts/2", "/usr/bin/zsh"],
        [500, 200, "pts/2", `opencode -s ${S_API}`],
      ]),
      hyprctl: hyprReply([[9693, "com.mitchellh.ghostty"]]),
    },
    { HYPRLAND_INSTANCE_SIGNATURE: "test-signature" },
  );
  await page.goto(`http://127.0.0.1:${await serveWith(root, s.env)}/`);

  await page.getByTestId("rf__node-api").click();
  await expect(page.getByRole("status").filter({ hasText: "ghostty" })).toHaveText("Focused ghostty. The session is open on pts/2.");
  expect(s.calls("hyprctl").map((c) => c.argv).at(-1)).toEqual(["dispatch", "focuswindow", "pid:9693"]);

  await page.getByTestId("rf__node-schema").click();
  await expect(page.getByRole("status").filter({ hasText: "No session" })).toHaveText("No session for schema yet.");

  await page.getByTestId("rf__node-worker").click();
  await page.waitForTimeout(300);
  expect(s.calls("tmux").filter((c) => c.argv[0] === "list-windows")).toHaveLength(2);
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

  await record(root, "policy", "ses_policy1", { kind: "working" });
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
  await record(root, "store", "ses_store1", { kind: "working" });

  const port = await freePort();
  server = await startServe(root, port);
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.getByTestId("status-api")).toHaveText("Ready to launch");

  // store holds the one build slot and policy waits on nothing the queue holds, so this build starts nothing.
  const s = sessionStubs({ opencode: {}, tmux: {} });
  const r = await cli(root, ["build", "worker", "api"], undefined, s.env);
  expect(r.code, r.stderr).toBe(0);
  expect(s.calls("opencode")).toEqual([]);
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
  expect(s.calls("opencode")).toEqual([]);

  await page.getByTestId("start-store").click();
  await expect(page.getByRole("status").filter({ hasText: "Started" })).toHaveText(
    "Started Delivery store in the background. Click its card to watch it.",
  );
  await expect(page.getByTestId("status-store")).toHaveText("Building");
  await expect(page.getByTestId("start-store")).toHaveCount(0);
  expect(s.api().filter((c) => c.path === "/api/session").map((c) => (c.data as { title: string }).title)).toEqual(["store"]);
  expect(node(root, "store")).toMatchObject({ status: "building", session_id: "ses_test1" });

  await page.getByTestId("rf__node-policy").focus();
  await page.keyboard.press("Enter");
  await page.getByTestId("details-start").click();
  // A discuss piece opens in tmux, then the viewer brings its session up: here in a new terminal.
  await expect(page.getByRole("status").filter({ hasText: "Started Retry policy" })).toHaveText("Started Retry policy. Opened Retry policy in a new terminal.");
  const wt = worktreeDir(root, "policy");
  expect(s.calls("tmux").find((c) => c.argv[0] === "new-session")!.argv).toEqual(["new-session", "-d", "-s", "atree", "-n", "policy", "-c", wt, "--", "opencode", "-s", "ses_test2", wt]);
  await expect.poll(() => s.calls("xdg-terminal-exec").map((c) => c.argv)).toEqual([["opencode", "-s", "ses_test2", wt]]);
  expect(node(root, "policy")).toMatchObject({ status: "building", session_id: "ses_test2" });
});

test("a piece being checked has its own tone on its card and in the tally, and is not in Needs you", async ({ page }) => {
  const root = tempRepo();
  await ok(root, ["init", "Checks"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build"]);
  await startedIn(root, "api", "ses_check1", "building");
  const graph = readGraph(root);
  graph.nodes = graph.nodes.map((n) => (n.id === "api" ? { ...n, status: "checking" } : n));
  writeFileSync(graphPath(root), JSON.stringify(graph, null, 2) + "\n");

  const port = await freePort();
  server = await startServe(root, port);
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.getByTestId("status-api")).toHaveText("Checking");
  await expect(page.getByTestId("node-api")).toHaveClass(/tone--checking/);
  await expect(page.locator(".tally")).toContainText("1 checking");
  await expect(page.getByTestId("needs-you").getByRole("listitem")).toHaveCount(0);
});
