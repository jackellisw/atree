import type { ChildProcess } from "node:child_process";
import { type Page, expect, test } from "@playwright/test";
import {
  agentsReply,
  backgroundAgent,
  freePort,
  ok,
  payload,
  sessionStubs,
  startServe,
  stopServe,
  tempRepo,
  tmuxReply,
  worktreeDir,
} from "../helpers.js";

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

async function serve(root: string, env: Record<string, string> = {}): Promise<number> {
  const port = await freePort();
  server = await startServe(root, port, env);
  return port;
}

const S_API = "44444444-4444-4444-8444-444444444444";
const TOOL = { tool_name: "Bash", tool_input: { command: "npm test", description: "Run the test suite" } };

/**
 * Added in the order webhooks, api, retry-policy, worker, then api reports activity, so the newest first is
 * api, worker, retry-policy, webhooks: not the order they were added, nor by id. With the query "retr" the better
 * matches (Retry ...) come first, then the more recent.
 */
async function plan(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "webhooks", "--kind", "head", "--title", "Webhooks"]);
  await ok(root, ["add", "api", "--title", "Delivery API and signed retries", "--mode", "build", "--parent", "webhooks"]);
  await ok(root, ["add", "retry-policy", "--title", "Retry policy", "--mode", "discuss", "--parent", "webhooks"]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await ok(root, ["activity"], payload("PreToolUse", S_API, worktreeDir(root, "api"), TOOL));
  return root;
}

async function expectCentred(page: Page, id: string): Promise<void> {
  const map = (await page.locator(".react-flow").boundingBox())!;
  await expect
    .poll(async () => {
      const card = (await page.getByTestId(`node-${id}`).boundingBox())!;
      return Math.max(Math.abs(card.x + card.width / 2 - (map.x + map.width / 2)), Math.abs(card.y + card.height / 2 - (map.y + map.height / 2)));
    })
    .toBeLessThan(2);
}

test("Ctrl-K lists every piece newest first, narrows as you type, and Enter centres and focuses the card", async ({ page }) => {
  await page.goto(`http://127.0.0.1:${await serve(await plan())}/`);
  await expect(page.getByTestId("status-worker")).toHaveText("Ready to launch");
  const finder = page.getByRole("dialog", { name: "Find a piece" });
  await expect(finder).toHaveCount(0);

  const show = page.getByLabel("Show");
  await show.focus();
  await page.keyboard.press("Control+k");
  const input = finder.getByRole("combobox");
  await expect(input).toBeFocused();
  const options = finder.getByRole("option");
  await expect(options).toHaveText([/^Delivery API and signed retries/, /^Retry worker/, /^Retry policy/, /^Webhooks/]);
  await expect(options.nth(0)).toContainText("Draft");
  await expect(options.nth(0)).toContainText("api");
  await expect(options.nth(0)).toContainText("Ready to launch");
  await expect(options.nth(3)).toContainText("Head");

  await page.keyboard.press("Escape");
  await expect(finder).toHaveCount(0);
  await expect(show).toBeFocused();

  await page.keyboard.press("Meta+k");
  await expect(input).toBeFocused();
  await page.mouse.click(8, 8);
  await expect(finder).toHaveCount(0);

  await page.keyboard.press("Control+k");
  await page.keyboard.type("retr");
  await expect(options).toHaveText([/^Retry worker/, /^Retry policy/, /^Delivery API and signed retries/]);
  await expect(options.nth(0).locator("mark")).toHaveText(["Retr"]);
  await expect(options.nth(2).locator("mark")).toHaveText(["retr"]);
  await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(input).toHaveAttribute("aria-activedescendant", (await options.nth(0).getAttribute("id"))!);

  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(input).toHaveAttribute("aria-activedescendant", (await options.nth(1).getAttribute("id"))!);

  await page.keyboard.type("zz");
  await expect(options).toHaveCount(0);
  await expect(finder).toContainText("No piece matches");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");

  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(finder).toHaveCount(0);
  await expect(page.getByTestId("rf__node-retry-policy")).toBeFocused();
  await expectCentred(page, "retry-policy");
});

test("Enter on a piece under another root shows every root, then centres it", async ({ page }) => {
  await page.goto(`http://127.0.0.1:${await serve(await plan())}/`);
  await expect(page.getByTestId("status-worker")).toHaveText("Ready to launch");
  const show = page.getByLabel("Show");
  await show.selectOption("worker");
  await expect(page.getByTestId("node-api")).toHaveCount(0);

  await page.keyboard.press("Control+k");
  await page.keyboard.type("deliv");
  await page.keyboard.press("Enter");
  await expect(show).toHaveValue("all");
  await expect(page.getByTestId("rf__node-api")).toBeFocused();
  await expectCentred(page, "api");
});

test("Ctrl-Enter opens a thread's session, and on a draft shows it on the map instead", async ({ page }) => {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build"]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await ok(root, ["mark", "needs_you"], payload("Stop", S_API, worktreeDir(root, "api")));
  const job = "1a2b3c4d";
  const s = sessionStubs({ tmux: tmuxReply([]), claude: agentsReply([backgroundAgent("api", job, "working", 1, root)]), term: {} }, { ATREE_TERMINAL: "term -e" });
  await page.goto(`http://127.0.0.1:${await serve(root, s.env)}/`);
  await expect(page.getByTestId("status-api")).toHaveText("Needs you");
  const finder = page.getByRole("dialog", { name: "Find a piece" });

  await page.keyboard.press("Control+k");
  await page.keyboard.type("deliv");
  await page.keyboard.press("Control+Enter");
  await expect(finder).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Opened" })).toHaveText("Opened Delivery API in a new terminal.");
  await expect.poll(() => s.calls("term").map((c) => c.argv)).toEqual([["-e", "claude", "attach", job]]);

  await page.keyboard.press("Control+k");
  await page.keyboard.type("worker");
  await page.keyboard.press("Control+Enter");
  await expect(finder).toHaveCount(0);
  await expect(page.getByTestId("rf__node-worker")).toBeFocused();
  await page.waitForTimeout(300);
  expect(s.calls("term")).toHaveLength(1);
});
