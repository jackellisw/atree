import type { ChildProcess } from "node:child_process";
import { expect, test } from "@playwright/test";
import { cli, freePort, launchStubs, ok, psReply, sessionStubs, startServe, stopServe, tempRepo, tmuxReply, worktreeDir } from "../helpers.js";

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

test("the lead shows as its own card above the plan while it runs, with the latest question it got", async ({ page }) => {
  const s = launchStubs();
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build"]);
  expect((await cli(root, ["launch", "api"], undefined, s.env)).code).toBe(0);

  const stubs = sessionStubs({ tmux: tmuxReply([]), ps: psReply([]), term: {}, opencode: { messages: {} } }, { ATREE_TERMINAL: "term -e" });
  const port = await freePort();
  server = await startServe(root, port, stubs.env);
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.getByTestId("status-api")).toHaveText("Building");
  await expect(page.getByTestId("lead")).toHaveCount(0);

  expect((await cli(root, ["lead", "start"], undefined, s.env)).code).toBe(0);
  const card = page.getByTestId("lead");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("lead-status")).toHaveText("Running");
  await expect(card).toContainText("ses_test2");
  // The card sits above the plan, not on it.
  const cardBox = (await card.boundingBox())!;
  const mapBox = (await page.locator("main.map").boundingBox())!;
  expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(mapBox.y + 1);

  const asked = await cli(worktreeDir(root, "api"), ["ask", "lead", "Who owns the schema?"], undefined, s.env);
  expect(asked.code, asked.stderr).toBe(0);
  await expect(card.getByTestId("lead-latest")).toContainText("api asked the lead: Who owns the schema?");

  expect((await cli(root, ["lead", "stop"], undefined, s.env)).code).toBe(0);
  await expect(page.getByTestId("lead")).toHaveCount(0);
});
