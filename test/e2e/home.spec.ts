import type { ChildProcess } from "node:child_process";
import { chmodSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { cli, freePort, recordIn, sessionStubs, startServe, startedIn, stopServe, tempDir, tempRepo, tmuxReply, psReply } from "../helpers.js";

let servers: ChildProcess[] = [];
test.afterEach(async () => {
  await Promise.all(servers.map(stopServe));
  servers = [];
});

async function run(root: string, args: string[], env: Record<string, string>): Promise<void> {
  const r = await cli(root, args, undefined, env);
  if (r.code !== 0) throw new Error(`atree ${args.join(" ")} exited ${r.code}: ${r.stderr}`);
}

async function serve(root: string, env: Record<string, string>): Promise<number> {
  const s = sessionStubs({ tmux: tmuxReply([]), ps: psReply([]), term: {}, opencode: { messages: {} } }, { ATREE_TERMINAL: "term -e" });
  const port = await freePort();
  servers.push(await startServe(root, port, { ...s.env, ...env }));
  return port;
}

test("home lists every plan with its counts and what needs the user, linking to running viewers", async ({ page }) => {
  // Its own state folder, so the page shows only these two plans.
  const env = { XDG_STATE_HOME: tempDir() };
  const webhooks = tempRepo();
  await run(webhooks, ["init", "Webhook delivery"], env);
  await run(webhooks, ["add", "api", "--title", "Delivery API", "--mode", "build"], env);
  await run(webhooks, ["add", "ui", "--title", "Dashboard", "--mode", "discuss"], env);
  await run(webhooks, ["add", "docs", "--title", "Docs", "--mode", "build"], env);
  await run(webhooks, ["done", "docs"], env);
  await startedIn(webhooks, "api", "ses_api1");
  await recordIn(webhooks, "ui", "ses_ui1", { kind: "said", text: "Which chart library should the dashboard use?" });

  const billing = tempRepo();
  await run(billing, ["init", "Billing export"], env);
  await run(billing, ["add", "csv", "--title", "CSV export", "--mode", "build"], env);

  const port = await serve(billing, env);
  await page.goto(`http://127.0.0.1:${port}/home`);

  const plans = page.getByTestId("plan");
  await expect(plans).toHaveCount(2);
  await expect(page.getByTestId("home-summary")).toHaveText("1 piece needs you across 2 plans");
  await expect(page).toHaveTitle("(1) atree plans");

  // The plan that needs the user comes first, with the piece and what its session said.
  const first = plans.nth(0);
  await expect(first.getByRole("heading")).toHaveText("Webhook delivery");
  await expect(first.getByTestId("plan-tally")).toContainText("1 need you");
  await expect(first.getByTestId("plan-tally")).toContainText("1 building");
  await expect(first.getByTestId("plan-tally")).toContainText("1 of 3 done");
  const needs = first.getByTestId("plan-needs-you");
  await expect(needs.getByRole("listitem")).toHaveCount(1);
  await expect(needs).toContainText("Dashboard");
  await expect(needs).toContainText("Which chart library should the dashboard use?");
  // No viewer runs for it, so it says how to start one instead of linking.
  await expect(first.getByRole("link")).toHaveCount(0);
  await expect(first).toContainText("atree open");

  const second = plans.nth(1);
  await expect(second.getByRole("heading")).toHaveText("Billing export");
  await expect(second.getByTestId("plan-tally")).toContainText("1 not started");
  await expect(second.getByTestId("plan-tally")).toContainText("0 of 1 done");
  await expect(second.getByTestId("plan-needs-you")).toHaveCount(0);
  const link = page.getByRole("link", { name: "Billing export" });
  await expect(link).toHaveAttribute("href", `http://127.0.0.1:${port}/`);

  // A change in another repo reaches the open page without a reload.
  await startedIn(billing, "csv", "ses_csv1", "needs_you");
  await expect(page.getByTestId("home-summary")).toHaveText("2 pieces need you across 2 plans");
  // Both need the user now, so the newer change comes first.
  await expect(plans.getByRole("heading")).toHaveText(["Billing export", "Webhook delivery"]);

  // The link opens that repo's own viewer.
  await link.click();
  await expect(page).toHaveURL(`http://127.0.0.1:${port}/`);
  await expect(page.getByTestId("needs-you-csv")).toBeVisible();
});

test("with no plans recorded, home says how to add one", async ({ page }) => {
  // A state folder no one can write, so even serve cannot record its repo.
  const env = { XDG_STATE_HOME: tempDir() };
  chmodSync(env.XDG_STATE_HOME, 0o500);
  try {
    const root = tempRepo();
    await run(root, ["init", "Unlisted"], env);
    const port = await serve(root, env);
    await page.goto(`http://127.0.0.1:${port}/home`);
    await expect(page.getByText("No plans yet.")).toBeVisible();
    await expect(page.getByTestId("plan")).toHaveCount(0);
  } finally {
    chmodSync(env.XDG_STATE_HOME, 0o700);
  }
});
