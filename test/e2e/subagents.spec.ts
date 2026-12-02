import type { ChildProcess } from "node:child_process";
import { expect, test } from "@playwright/test";
import type { SubagentEvent } from "../../src/hooks.js";
import type { SessionId } from "../../src/schema.js";
import { freePort, ok, psReply, recordIn, sessionStubs, startServe, startedIn, stopServe, tempRepo, tmuxReply } from "../helpers.js";

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

const S_API = "ses_api1";
const S_WORKER = "ses_worker1";
const sub = (id: string, title: string, state: SubagentEvent["state"]): SubagentEvent => ({ kind: "subagent", session_id: id as SessionId, title, state });

/** api and worker are building; worker then finishes. */
async function plan(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build"]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await startedIn(root, "api", S_API);
  await startedIn(root, "worker", S_WORKER);
  return root;
}

async function serve(root: string) {
  const s = sessionStubs({ tmux: tmuxReply([]), ps: psReply([]), term: {} }, { ATREE_TERMINAL: "term -e" });
  const port = await freePort();
  server = await startServe(root, port, s.env);
  return { s, url: `http://127.0.0.1:${port}/` };
}

test("a running subagent shows as a chip under its piece's card, and fades away once it finishes", async ({ page }) => {
  const root = await plan();
  const { url } = await serve(root);
  await page.goto(url);
  await expect(page.getByTestId("status-api")).toHaveText("Building");
  await expect(page.getByTestId("subagents-api")).toHaveCount(0);

  // Recorded while the page is open: the chip arrives without a reload.
  await recordIn(root, "api", S_API, sub("ses_explore1", "Find the callers", "running"));
  const chip = page.getByTestId("subagent-ses_explore1");
  await expect(chip).toHaveText("Find the callers", { timeout: 5000 });
  await expect(chip).toHaveAttribute("data-state", "running");
  await expect(page.getByTestId("subagents-worker")).toHaveCount(0);

  const card = (await page.getByTestId("node-api").boundingBox())!;
  const shown = (await chip.boundingBox())!;
  expect(shown.y, "under the card").toBeGreaterThanOrEqual(card.y + card.height);
  expect(shown.y - (card.y + card.height), "just under it").toBeLessThan(12);
  expect(shown.x).toBeGreaterThanOrEqual(card.x);
  expect(shown.x + shown.width).toBeLessThanOrEqual(card.x + card.width);

  await recordIn(root, "api", S_API, sub("ses_explore1", "Find the callers", "finished"));
  await expect(chip).toHaveAttribute("data-state", "finished", { timeout: 5000 });
  await expect.poll(() => chip.evaluate((el) => Number(getComputedStyle(el).opacity)), { timeout: 4000 }).toBeLessThan(0.9);
  await expect(chip, "gone once it has faded").toHaveCount(0, { timeout: 8000 });
  await expect(page.getByTestId("subagents-api")).toHaveCount(0);
});

test("a click on a chip opens the subagent's session, not its piece's", async ({ page }) => {
  const root = await plan();
  await recordIn(root, "api", S_API, sub("ses_explore1", "Find the callers", "running"));
  const { s, url } = await serve(root);
  await page.goto(url);

  await page.getByTestId("subagent-ses_explore1").click();
  await expect(page.getByRole("status").filter({ hasText: "Opened" })).toHaveText("Opened Find the callers in a new terminal.");
  await expect.poll(() => s.calls("term").map((c) => c.argv)).toEqual([["-e", "opencode", "-s", "ses_explore1", root]]);
  await page.waitForTimeout(300);
  expect(s.calls("term"), "the card's own click did not also fire").toHaveLength(1);
});

test("the newest running chip has its title, the next are dots, past four fold into a count; a piece no longer running shows none", async ({ page }) => {
  const root = await plan();
  for (const n of [1, 2, 3, 4, 5]) await recordIn(root, "api", S_API, sub(`ses_task${n}`, `Task ${n}`, "running"));
  await recordIn(root, "worker", S_WORKER, sub("ses_late1", "Late", "running"));
  await ok(root, ["done", "worker", "--summary", "Done."]);
  const { url } = await serve(root);
  await page.goto(url);

  const row = page.getByTestId("subagents-api");
  await expect(row.getByRole("button")).toHaveText(["Task 5", "", "", ""]);
  await expect(row.getByRole("button").nth(1)).toHaveAccessibleName("Open subagent Task 4, running");
  await expect(row.getByRole("button").nth(1)).toHaveAttribute("title", "Task 4: running. Open this subagent's session");
  await expect(page.getByTestId("subagents-more-api")).toHaveText("+1");
  await expect(row).toHaveAttribute("aria-label", "5 subagents running");
  const card = (await page.getByTestId("node-api").boundingBox())!;
  const all = (await row.boundingBox())!;
  const more = (await page.getByTestId("subagents-more-api").boundingBox())!;
  expect(more.x + more.width, "the row fits under the card").toBeLessThanOrEqual(card.x + card.width);
  expect(all.height).toBeLessThan(24);
  await expect(page.getByTestId("status-worker")).toHaveText("Done");
  await expect(page.getByTestId("subagents-worker")).toHaveCount(0);
});
