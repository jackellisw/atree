import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { freePort, hookMarkArgs, ok, startServe, stopServe, tempRepo, worktreeDir } from "../helpers.js";

function fixture(file: string, root: string, id: string): { args: string[]; input: string } {
  const raw = JSON.parse(readFileSync(new URL(`../fixtures/hooks/${file}`, import.meta.url), "utf8"));
  const args = hookMarkArgs(raw);
  if (!args) throw new Error(`hooks.json wires nothing for ${file}`);
  return { args, input: JSON.stringify({ ...raw, cwd: worktreeDir(root, id) }) };
}

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

test("statuses update live, drafts become threads, and the Needs-you queue is sorted by unblocks", async ({ page }) => {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "webhooks", "--kind", "head", "--title", "Webhooks"]);
  await ok(root, ["add", "schema", "--title", "Event schema", "--mode", "discuss", "--parent", "webhooks"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build", "--parent", "webhooks"]);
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

  const prompt = fixture("p-worktree.UserPromptSubmit.2026-11-27T13-28-09-539Z.json", root, "api");
  await ok(root, prompt.args, prompt.input);
  await expect(page.getByTestId("status-api")).toHaveText("Building");
  await expect(page.getByTestId("node-api")).toContainText("Thread");
  await expect(page.getByTestId("node-api")).not.toContainText("Draft");

  const stop = fixture("p-worktree.Stop.2026-11-27T13-28-10-569Z.json", root, "api");
  await ok(root, stop.args, stop.input);
  await expect(page.getByTestId("status-api")).toHaveText("Needs you");
  await expect(page.getByTestId("needs-you").getByRole("listitem")).toHaveCount(1);

  const permission = fixture("tmux.Notification.2026-11-27T13-24-08-980Z.json", root, "schema");
  await ok(root, permission.args, permission.input);
  await expect(page.getByTestId("status-schema")).toHaveText("Needs you");

  const items = page.getByTestId("needs-you").getByRole("listitem");
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toHaveAttribute("data-testid", "needs-you-schema");
  await expect(items.nth(1)).toHaveAttribute("data-testid", "needs-you-api");

  await ok(root, ["done", "api"]);
  await expect(page.getByTestId("status-api")).toHaveText("Done");
  await expect(page.getByTestId("status-webhooks")).toHaveText("Waiting 1/2");
  await expect(items).toHaveCount(1);

  expect(await page.evaluate(() => (window as unknown as { marker?: string }).marker)).toBe("same page");
});
