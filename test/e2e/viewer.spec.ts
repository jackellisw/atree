import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { freePort, hookArgs, ok, readActivity, startServe, stopServe, tempRepo, worktreeDir } from "../helpers.js";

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
  await expect(page.getByTestId("needs-you-schema").getByRole("button")).toHaveAttribute("title", lastWords);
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
