import type { ChildProcess } from "node:child_process";
import { expect, test } from "@playwright/test";
import { cli, freePort, startServe, stopServe, tempDir, tempRepo } from "../helpers.js";

let servers: ChildProcess[] = [];
test.afterEach(async () => {
  await Promise.all(servers.map(stopServe));
  servers = [];
});

async function run(root: string, args: string[], env: Record<string, string>): Promise<void> {
  const r = await cli(root, args, undefined, env);
  if (r.code !== 0) throw new Error(`atree ${args.join(" ")} exited ${r.code}: ${r.stderr}`);
}

test("home lists each repo's archived plans, also when no new plan has started", async ({ page }) => {
  const env = { XDG_STATE_HOME: tempDir() };
  const root = tempRepo();
  await run(root, ["init", "Webhook delivery"], env);
  await run(root, ["add", "api", "--title", "API", "--mode", "build"], env);
  await run(root, ["add", "docs", "--title", "Docs", "--mode", "build"], env);
  for (const id of ["api", "docs"]) await run(root, ["done", id], env);
  await run(root, ["archive"], env);

  const port = await freePort();
  servers.push(await startServe(root, port, env));
  await page.goto(`http://127.0.0.1:${port}/home`);

  const plan = page.getByTestId("plan");
  await expect(plan).toHaveCount(1);
  await expect(plan.getByRole("heading")).toHaveText("No plan now");
  await expect(plan.getByTestId("plan-tally")).toHaveCount(0);
  await expect(plan).toContainText("atree init");
  await expect(plan.getByTestId("plan-archived")).toContainText("Webhook delivery, 2 pieces, archived");
  await expect(page.getByTestId("home-summary")).toHaveText("Nothing needs you across 0 plans");

  // The next plan shows above its archived ones, without a reload.
  await run(root, ["init", "Billing export"], env);
  await run(root, ["add", "csv", "--title", "CSV", "--mode", "build"], env);
  await expect(plan.getByRole("heading")).toHaveText("Billing export");
  await expect(plan.getByTestId("plan-tally")).toContainText("0 of 1 done");
  await expect(plan.getByTestId("plan-archived").getByRole("listitem")).toHaveCount(1);
});
