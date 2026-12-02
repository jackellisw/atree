import type { ChildProcess } from "node:child_process";
import { expect, test } from "@playwright/test";
import { freePort, ok, psReply, recordIn, sessionStubs, startServe, startedIn, stopServe, tempRepo, tmuxReply } from "../helpers.js";

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

const S_API = "ses_api1";
const S_WORKER = "ses_worker1";
const HOUR = 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const tokens = (input: number, output: number, read: number) => ({ input, output, reasoning: 0, cache: { read, write: 0 } });

/** api and worker are building; draft has no session. */
async function plan(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build"]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await ok(root, ["add", "draft", "--title", "Dashboard", "--mode", "build"]);
  await startedIn(root, "api", S_API);
  await startedIn(root, "worker", S_WORKER);
  return root;
}

/** Stubs every outside program, so nothing reaches a real terminal or OpenCode service. */
async function serve(root: string): Promise<string> {
  const s = sessionStubs({ tmux: tmuxReply([]), ps: psReply([]), term: {}, opencode: { messages: {} } }, { ATREE_TERMINAL: "term -e" });
  const port = await freePort();
  server = await startServe(root, port, s.env);
  return `http://127.0.0.1:${port}/`;
}

test("before any session reports usage, the header and the cards show none", async ({ page }) => {
  const root = await plan();
  await page.goto(await serve(root));
  await expect(page.getByTestId("status-api")).toHaveText("Building");
  await page.waitForTimeout(500);
  await expect(page.getByTestId("usage-bar")).toHaveCount(0);
  await expect(page.getByTestId("usage-api")).toHaveCount(0);
});

test("recorded limits and usage show as the header's bars and cost, and on each piece's card and details", async ({ page }) => {
  const root = await plan();
  const now = Date.now();
  await recordIn(root, "api", S_API, { kind: "limits", five_hour: { utilization: 0.42, resets_at: iso(now + 2 * HOUR) }, seven_day: { utilization: 0.85, resets_at: iso(now + 72 * HOUR) } });
  await recordIn(root, "api", S_API, { kind: "usage", cost: 1.25, tokens: tokens(200_000, 12_000, 100_000) });
  await page.goto(await serve(root));

  const bar = page.getByTestId("usage-bar");
  const five = bar.getByRole("meter", { name: "5-hour limit" });
  const week = bar.getByRole("meter", { name: "Weekly limit" });
  await expect(five).toHaveAttribute("aria-valuenow", "42");
  await expect(week).toHaveAttribute("aria-valuenow", "85");
  await expect(bar.getByTestId("usage-five_hour")).toContainText(/42%\s*resets /);
  await expect(bar.getByTestId("usage-seven_day")).toHaveClass(/limit--high/);
  await expect(bar.getByTestId("usage-five_hour")).not.toHaveClass(/limit--high/);
  await expect(bar.getByTestId("usage-cost")).toHaveText("$1.25");

  const card = page.getByTestId("usage-api");
  await expect(card).toHaveText("$1.25 · 312K");
  await expect(page.getByTestId("usage-worker")).toHaveCount(0);
  await expect(page.getByTestId("usage-draft")).toHaveCount(0);
  const shown = (await card.boundingBox())!;
  const status = (await page.getByTestId("status-api").boundingBox())!;
  expect(Math.abs(shown.y - status.y), "on the status line").toBeLessThan(3);
  expect(shown.x, "right of the status").toBeGreaterThan(status.x + status.width);
  await page.getByTestId("node-api").hover();
  await expect(card, "it gives way to the Open session hint").toHaveCSS("opacity", "0");

  await page.getByRole("button", { name: "Details of Delivery API", exact: true }).click();
  const details = page.getByTestId("details-usage");
  await expect(details).toContainText("$1.25 · 312,000 tokens");
  await expect(details.getByRole("listitem")).toHaveText(["200K in", "12K out", "100K cache read"]);

  // A later reading reaches the open page without a reload.
  await recordIn(root, "worker", S_WORKER, { kind: "usage", cost: 0.5, tokens: tokens(1_000, 500, 0) });
  await recordIn(root, "worker", S_WORKER, { kind: "limits", five_hour: { utilization: 0.9, resets_at: iso(now + HOUR) } });
  await expect(page.getByTestId("usage-worker")).toHaveText("$0.50 · 1.5K", { timeout: 10_000 });
  await expect(bar.getByTestId("usage-cost")).toHaveText("$1.75");
  await expect(five).toHaveAttribute("aria-valuenow", "90");
  await expect(bar.getByTestId("usage-five_hour")).toHaveClass(/limit--high/);
  await expect(week, "a reading without the weekly window keeps the last one").toHaveAttribute("aria-valuenow", "85");
});
