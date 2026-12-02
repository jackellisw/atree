import type { ChildProcess } from "node:child_process";
import { expect, test } from "@playwright/test";
import { cli, freePort, launchStubs, node, ok, psReply, recordIn, sessionStubs, startServe, stopServe, tempRepo, tmuxReply } from "../helpers.js";

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

/** api started, built and now needs the user; worker started and is building. */
async function plan(): Promise<{ root: string; env: NodeJS.ProcessEnv; api: string }> {
  const s = launchStubs();
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build"]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  expect((await cli(root, ["launch", "api"], undefined, s.env)).code).toBe(0);
  const api = node(root, "api").session_id as string;
  await recordIn(root, "api", api, { kind: "said", text: "Done for now." });
  expect((await cli(root, ["launch", "worker"], undefined, s.env)).code).toBe(0);
  return { root, env: s.env, api };
}

async function serve(root: string): Promise<string> {
  const s = sessionStubs({ tmux: tmuxReply([]), ps: psReply([]), term: {}, opencode: { messages: {} } }, { ATREE_TERMINAL: "term -e" });
  const port = await freePort();
  server = await startServe(root, port, s.env);
  return `http://127.0.0.1:${port}/`;
}

test("scrubbing back shows a piece's earlier status, and Back to live shows the plan as it is", async ({ page }) => {
  const { root, api } = await plan();
  await page.goto(await serve(root));
  const status = page.getByTestId("status-api");
  await expect(status).toHaveText("Needs you");

  const timeline = page.getByTestId("timeline");
  const scrubber = timeline.getByTestId("timeline-scrubber");
  const live = timeline.getByTestId("timeline-live");
  // launch logs the status change, then the start: api building, started api, api needs you, worker building, started worker.
  await expect(scrubber).toHaveAttribute("max", "5");
  await expect(timeline.getByTestId("timeline-position")).toHaveText("Live");
  await expect(live).toBeDisabled();

  await scrubber.fill("2");
  await expect(status).toHaveText("Building");
  await expect(page.getByTestId("status-worker")).toHaveText("Ready to launch");
  await expect(timeline.getByTestId("timeline-position")).toContainText("Started Delivery API");
  await expect(page.getByTestId("needs-you")).not.toContainText("Delivery API");

  await scrubber.fill("0");
  await expect(status).toHaveText("Ready to launch");
  await expect(timeline.getByTestId("timeline-position")).toHaveText("Before the first event");

  // What happens while scrubbed back is kept for later; the point on show stays put.
  await recordIn(root, "api", api, { kind: "working" });
  await expect(scrubber).toHaveAttribute("max", "6");
  await expect(status).toHaveText("Ready to launch");

  await live.click();
  await expect(status).toHaveText("Building");
  await expect(timeline.getByTestId("timeline-position")).toHaveText("Live");
  await expect(live).toBeDisabled();
});

test("the panel lists events newest last, filters by piece, and a click on an event shows the plan as it stood after it", async ({ page }) => {
  const { root } = await plan();
  await page.goto(await serve(root));
  await expect(page.getByTestId("status-api")).toHaveText("Needs you");

  const timeline = page.getByTestId("timeline");
  await expect(timeline.getByTestId("timeline-list")).toHaveCount(0);
  await timeline.getByTestId("timeline-toggle").click();
  const items = timeline.getByTestId("timeline-list").getByRole("listitem");
  await expect(items).toHaveCount(5);
  await expect(items.first()).toContainText("Delivery API is building");
  await expect(items.last()).toContainText("Started Retry worker");

  await timeline.getByTestId("timeline-filter").selectOption("worker");
  await expect(items).toHaveCount(2);
  await expect(items.first()).toContainText("Retry worker is building");

  await timeline.getByTestId("timeline-filter").selectOption("api");
  await expect(items).toHaveCount(3);
  await items.nth(1).getByRole("button").click();
  await expect(page.getByTestId("status-api")).toHaveText("Building");
  await expect(items.nth(1).getByRole("button")).toHaveAttribute("aria-current", "step");
  await expect(items.nth(2)).toHaveClass(/is-later/);

  await timeline.getByTestId("timeline-live").click();
  await expect(page.getByTestId("status-api")).toHaveText("Needs you");
});

test("before anything has happened the strip says so and there is nothing to scrub", async ({ page }) => {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build"]);
  await page.goto(await serve(root));
  await expect(page.getByTestId("status-api")).toHaveText("Ready to launch");
  const timeline = page.getByTestId("timeline");
  await expect(timeline.getByTestId("timeline-position")).toHaveText("No events yet");
  await expect(timeline.getByTestId("timeline-scrubber")).toBeDisabled();
  await expect(timeline.getByTestId("timeline-live")).toBeDisabled();
});
