import type { ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync } from "node:fs";
import { join } from "node:path";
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
  tempDir,
  tempRepo,
  tmuxReply,
  worktreeDir,
} from "../helpers.js";

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

const S_API = "44444444-4444-4444-8444-444444444444";
const JOB = "1a2b3c4d";
const FIXTURE = new URL("../fixtures/transcripts/bg-touch-spike.jsonl", import.meta.url);
const PROMPT = "Use the Bash tool to run: touch spike.txt. Then reply done.";
const TOOL_LINE = "Create spike.txt in the current worktree and confirm it exists";

/**
 * Webhooks (head) holds schema (done, with a summary) and api (building, with a brief and the captured transcript).
 * api waits on schema; worker, a draft, waits on api.
 */
async function plan(): Promise<{ root: string; transcript: string }> {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "webhooks", "--kind", "head", "--title", "Webhooks"]);
  await ok(root, ["add", "schema", "--title", "Event schema", "--mode", "discuss", "--parent", "webhooks"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build", "--parent", "webhooks", "--brief", "Owns src/api.ts.\n\nSign every retry."]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await ok(root, ["depends", "api", "schema"]);
  await ok(root, ["depends", "worker", "api"]);
  await ok(root, ["done", "schema", "--summary", "Events carry an id, a type and a payload."]);
  const transcript = join(tempDir(), "session.jsonl");
  copyFileSync(FIXTURE, transcript);
  const start = payload("UserPromptSubmit", S_API, worktreeDir(root, "api"), { transcript_path: transcript });
  await ok(root, ["mark", "building"], start);
  await ok(root, ["activity"], start);
  return { root, transcript };
}

/** goto runs against stubs only, so a click that wrongly opens a session shows up as a call and never reaches a real tool. */
async function serve(root: string) {
  const s = sessionStubs({ tmux: tmuxReply([]), claude: agentsReply([backgroundAgent("api", JOB, "working", 1, root)]), term: {} }, { ATREE_TERMINAL: "term -e" });
  const port = await freePort();
  server = await startServe(root, port, s.env);
  return { s, url: `http://127.0.0.1:${port}/` };
}

const panel = (page: Page) => page.getByTestId("details");

test("the card's details button opens the panel beside the graph, and its links switch the piece", async ({ page }) => {
  const { root } = await plan();
  const { s, url } = await serve(root);
  await page.goto(url);
  await expect(page.getByTestId("status-api")).toHaveText("Building");
  /** Where api sits relative to the other cards: the layout, which the panel must not change. */
  const layout = async () => {
    const api = (await page.getByTestId("node-api").boundingBox())!;
    const others = await Promise.all(["webhooks", "schema", "worker"].map(async (id) => (await page.getByTestId(`node-${id}`).boundingBox())!));
    return others.map((b) => [Math.round(b.x - api.x), Math.round(b.y - api.y)]);
  };
  const before = await layout();

  await page.getByRole("button", { name: "Details of Delivery API", exact: true }).click();
  const details = panel(page);
  await expect(details.getByRole("heading", { level: 2 })).toHaveText("Delivery API");
  await expect(details).toBeFocused();
  await expect(details).toContainText("Building");
  await expect(details).toContainText("api");
  await expect(details.getByTestId("brief")).toHaveText("Owns src/api.ts.\n\nSign every retry.");
  await expect(details.getByTestId("activity")).toHaveText("Working on your message");
  const conversation = details.getByTestId("conversation").getByRole("listitem");
  await expect(conversation).toHaveText([new RegExp(PROMPT.replace(/\./g, "\\.")), new RegExp(TOOL_LINE)]);
  expect(await layout()).toEqual(before);
  const shown = (await page.getByTestId("node-api").boundingBox())!;
  const side = (await details.boundingBox())!;
  expect(shown.x + shown.width, "the card on show is not under the panel").toBeLessThanOrEqual(side.x);
  await page.waitForTimeout(300);
  expect(s.calls("claude"), "the details button never opens the session").toEqual([]);

  await expect(details.getByTestId("waits-on").getByRole("button")).toHaveText([/Event schema/]);
  await expect(details.getByTestId("unblocks").getByRole("button")).toHaveText([/^Webhooks/, /^Retry worker/]);
  await details.getByTestId("waits-on").getByRole("button", { name: /Event schema/ }).click();
  await expect(details.getByRole("heading", { level: 2 })).toHaveText("Event schema");
  await expect(details.getByTestId("summary")).toHaveText("Events carry an id, a type and a payload.");
  await expect(details).toContainText("No conversation recorded yet");

  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  await expect(page.getByTestId("rf__node-schema")).toBeFocused();
});

test("the map pans, without moving any card, so the card on show is not under the panel", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 720 });
  const { root } = await plan();
  const { url } = await serve(root);
  await page.goto(url);
  const worker = page.getByTestId("node-worker");
  await expect(worker).toBeVisible();
  const gap = async () => {
    const [a, b] = [(await page.getByTestId("node-api").boundingBox())!, (await worker.boundingBox())!];
    return [Math.round(b.x - a.x), Math.round(b.y - a.y)];
  };
  const before = await gap();
  const side = 900 - 420;
  expect((await worker.boundingBox())!.x + 184, "the plan puts worker where the panel will be").toBeGreaterThan(side);

  await worker.hover();
  await page.getByRole("button", { name: "Details of Retry worker", exact: true }).click();
  await expect(panel(page)).toBeVisible();
  await expect.poll(async () => (await worker.boundingBox())!.x + 184).toBeLessThanOrEqual(side);
  expect(await gap()).toEqual(before);
});

test("a new line in the transcript shows up after the session's next hook, without a reload", async ({ page }) => {
  const { root, transcript } = await plan();
  const { url } = await serve(root);
  await page.goto(url);
  await page.evaluate(() => ((window as unknown as { marker: string }).marker = "same page"));
  await page.getByRole("button", { name: "Details of Delivery API", exact: true }).click();
  const conversation = panel(page).getByTestId("conversation").getByRole("listitem");
  await expect(conversation).toHaveCount(2);
  // Past the panel's own follow-up fetch after it opens, so only the next hook's activity can bring the new line.
  await page.waitForTimeout(2500);

  const said = "Created spike.txt.\n\n```sh\nls -l spike.txt\n```";
  const line = { type: "assistant", isSidechain: false, timestamp: "2026-11-27T13:27:04.000Z", message: { content: [{ type: "text", text: said }] } };
  appendFileSync(transcript, JSON.stringify(line) + "\n");
  await ok(root, ["activity"], payload("Stop", S_API, worktreeDir(root, "api"), { transcript_path: transcript, last_assistant_message: "Created spike.txt." }));
  await expect(conversation).toHaveCount(3);
  await expect(conversation.nth(2)).toContainText("Created spike.txt.");
  await expect(conversation.nth(2).locator("pre")).toHaveText("ls -l spike.txt");
  expect(await page.evaluate(() => (window as unknown as { marker?: string }).marker)).toBe("same page");
});

test("Shift-Enter in the finder and the i key on a card open details; a draft says how to start it", async ({ page }) => {
  const { root } = await plan();
  const { url } = await serve(root);
  await page.goto(url);
  await expect(page.getByTestId("status-worker")).toHaveText("Waiting on Delivery API");

  await page.keyboard.press("Control+k");
  await page.keyboard.type("worker");
  await page.keyboard.press("Shift+Enter");
  const details = panel(page);
  await expect(details.getByRole("heading", { level: 2 })).toHaveText("Retry worker");
  await expect(details).toContainText("No session yet. Launch it with atree launch worker or atree build worker.");
  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  await expect(page.getByTestId("rf__node-worker")).toBeFocused();

  await page.getByTestId("rf__node-api").focus();
  await page.keyboard.press("i");
  await expect(details.getByRole("heading", { level: 2 })).toHaveText("Delivery API");
  await details.getByRole("button", { name: "Close details" }).click();
  await expect(details).toHaveCount(0);
  await expect(page.getByTestId("rf__node-api")).toBeFocused();
});

test("Open session in the panel runs goto", async ({ page }) => {
  const { root } = await plan();
  const { s, url } = await serve(root);
  await page.goto(url);
  await page.getByRole("button", { name: "Details of Delivery API", exact: true }).click();
  await panel(page).getByRole("button", { name: "Open session" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Opened" })).toHaveText("Opened Delivery API in a new terminal.");
  await expect.poll(() => s.calls("term").map((c) => c.argv)).toEqual([["-e", "claude", "attach", JOB]]);
});

test("in a narrow window the panel is a drawer along the bottom", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { root } = await plan();
  const { url } = await serve(root);
  await page.goto(url);
  await page.getByTestId("rf__node-api").focus();
  await page.keyboard.press("i");
  await panel(page).evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const box = (await panel(page).boundingBox())!;
  expect(box.x).toBe(0);
  expect(box.width).toBe(390);
  expect(Math.abs(box.y + box.height - 844)).toBeLessThan(1);
  expect(box.height / 844).toBeGreaterThan(0.6);
  expect(box.height / 844).toBeLessThan(0.8);
});

/** The card's right edge is left of the panel, so the panel does not cover it. */
async function clearOfPanel(page: Page, id: string) {
  await expect
    .poll(async () => {
      const [card, side] = [(await page.getByTestId(`node-${id}`).boundingBox())!, (await panel(page).boundingBox())!];
      return card.x + card.width <= side.x;
    }, `${id} is not under the panel`)
    .toBe(true);
}

test("Enter in the finder while the panel is open puts the card clear of the panel", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 720 });
  const { root } = await plan();
  const { url } = await serve(root);
  await page.goto(url);
  await page.getByRole("button", { name: "Details of Delivery API", exact: true }).click();
  await expect(panel(page)).toBeVisible();

  await page.keyboard.press("Control+k");
  await page.keyboard.type("worker");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("rf__node-worker")).toBeFocused();
  await page.waitForTimeout(500);
  await clearOfPanel(page, "worker");
  await expect(panel(page).getByRole("heading", { level: 2 })).toHaveText("Delivery API");
});

test("a chip's Show on the map button puts the card clear of the open panel and focuses it", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 720 });
  const { root } = await plan();
  await ok(root, ["mark", "needs_you"], payload("Stop", S_API, worktreeDir(root, "api")));
  const { url } = await serve(root);
  await page.goto(url);
  await page.getByRole("button", { name: "Details of Retry worker", exact: true }).click();
  await expect(panel(page)).toBeVisible();

  await page.getByTestId("needs-you-api").getByRole("button", { name: "Show Delivery API on the map" }).click();
  await expect(page.getByTestId("rf__node-api")).toBeFocused();
  await page.waitForTimeout(500);
  await clearOfPanel(page, "api");
  await expect(panel(page).getByRole("heading", { level: 2 })).toHaveText("Retry worker");
});

test("Shift-Enter in the finder on a piece under another root shows every root, then its details", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 720 });
  const { root } = await plan();
  const { url } = await serve(root);
  await page.goto(url);
  const show = page.getByLabel("Show");
  await show.selectOption("webhooks");
  await expect(page.getByTestId("node-worker")).toHaveCount(0);

  await page.keyboard.press("Control+k");
  await page.keyboard.type("worker");
  await page.keyboard.press("Shift+Enter");
  await expect(panel(page).getByRole("heading", { level: 2 })).toHaveText("Retry worker");
  await expect(show).toHaveValue("all");
  await expect(page.getByTestId("node-worker")).toBeVisible();
  await clearOfPanel(page, "worker");
});

test("the panel names the pieces it lists as the ones it unblocks directly, beside the count of all it unblocks", async ({ page }) => {
  const { root } = await plan();
  const { url } = await serve(root);
  await page.goto(url);
  await page.getByTestId("rf__node-schema").focus();
  await page.keyboard.press("i");
  const details = panel(page);
  await expect(details.getByRole("heading", { level: 2 })).toHaveText("Event schema");
  await expect(details).toContainText("unblocks 3");
  const direct = details.getByRole("region", { name: "Directly unblocks" });
  await expect(direct.getByRole("heading", { level: 3 })).toHaveText("Directly unblocks");
  await expect(direct.getByRole("button")).toHaveText([/^Webhooks/, /^Delivery API/]);
});

test("a failed refresh keeps the conversation on show and says so beside it", async ({ page }) => {
  const { root, transcript } = await plan();
  const { url } = await serve(root);
  await page.goto(url);
  await page.getByRole("button", { name: "Details of Delivery API", exact: true }).click();
  const details = panel(page);
  const conversation = details.getByTestId("conversation").getByRole("listitem");
  await expect(conversation).toHaveCount(2);
  await page.waitForTimeout(2500);

  await page.route("**/transcript/api", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "disk on fire" }) }));
  const hook = () => ok(root, ["activity"], payload("Stop", S_API, worktreeDir(root, "api"), { transcript_path: transcript, last_assistant_message: `Done ${Date.now()}.` }));
  await hook();
  const notice = details.getByTestId("conversation-notice");
  await expect(notice).toHaveText("Couldn't load the conversation: disk on fire. Showing the last one loaded.");
  await expect(conversation).toHaveCount(2);
  await expect(conversation.first()).toContainText(PROMPT);

  await page.unroute("**/transcript/api");
  await page.waitForTimeout(2500);
  await hook();
  await expect(notice).toHaveCount(0);
  await expect(conversation).toHaveCount(2);
});
