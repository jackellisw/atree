import type { ChildProcess } from "node:child_process";
import { type Page, expect, test } from "@playwright/test";
import { freePort, ok, psReply, recordIn, sessionStubs, startServe, startedIn, stopServe, tempRepo, tmuxReply } from "../helpers.js";

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

const S_API = "ses_api1";
const PROMPT = "Use the shell tool to run: touch spike.txt. Then reply done.";
const TOOL_LINE = "Create spike.txt in the current worktree and confirm it exists";
const T0 = Date.parse("2026-11-28T10:00:00.000Z");
/** api's session so far, newest first, as GET /api/session/<id>/message lists it. */
const LISTED = [
  {
    id: "msg_2",
    type: "assistant",
    content: [
      { type: "reasoning", text: "The user wants an empty file." },
      { type: "tool", id: "call_1", name: "shell", state: { status: "running", input: { command: "touch spike.txt", description: TOOL_LINE } } },
    ],
    time: { created: T0 + 2000 },
  },
  { id: "msg_1", type: "user", text: PROMPT, time: { created: T0 } },
];

/** A brief in the planning skill's shape: plain words first, then headed lists with nesting and code. */
const BRIEF = [
  "Takes delivery requests and signs them.",
  "",
  "### Build",
  "- A `POST /deliveries` route.",
  "- Signing:",
  "  - one key per tenant",
  "  - sign every retry",
  "",
  "### Owns",
  "- `src/api.ts`",
].join("\n");

/**
 * Webhooks (head) holds schema (done, with a summary) and api (building, with a brief and a session the stub service
 * lists). api waits on schema; worker, a draft, waits on api.
 */
async function plan(): Promise<{ root: string }> {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "webhooks", "--kind", "head", "--title", "Webhooks"]);
  await ok(root, ["add", "schema", "--title", "Event schema", "--mode", "discuss", "--parent", "webhooks"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build", "--parent", "webhooks", "--brief", "-"], BRIEF);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await ok(root, ["depends", "api", "schema"]);
  await ok(root, ["depends", "worker", "api"]);
  await ok(root, ["done", "schema", "--summary", "Events carry an id, a type and a payload."]);
  await startedIn(root, "api", S_API);
  return { root };
}

/**
 * goto and the conversation run against stubs only, so a click that wrongly opens a session shows up as a call and
 * never reaches a real tool, and the stub opencode answers for the OpenCode service.
 */
/** With `desktop`, OpenCode Desktop is running, so opening there needs no start. */
async function serve(root: string, desktop = false) {
  const ps = psReply(desktop ? [[500, 1, "?", "/usr/lib/opencode-desktop/ai.opencode"]] : []);
  const s = sessionStubs({ tmux: tmuxReply([]), ps, term: {}, opencode: { messages: { [S_API]: LISTED } } }, { ATREE_TERMINAL: "term -e" });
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
  // The brief is open from the start, even beside a conversation.
  const brief = details.getByTestId("brief");
  await expect(brief.locator("p").first()).toHaveText("Takes delivery requests and signs them.");
  await expect(brief.getByRole("heading")).toHaveText(["Build", "Owns"]);
  await expect(brief.locator(":scope > ul > li")).toHaveCount(3);
  await expect(brief.locator("ul ul > li")).toHaveText(["one key per tenant", "sign every retry"]);
  await expect(brief.locator("code")).toHaveText(["POST /deliveries", "src/api.ts"]);
  await expect(brief, "markdown marks are drawn, not shown").not.toContainText("###");
  await expect(details.getByTestId("activity")).toHaveText("Working on your message");
  const conversation = details.getByTestId("conversation").getByRole("listitem");
  await expect(conversation).toHaveText([new RegExp(PROMPT.replace(/\./g, "\\.")), new RegExp(TOOL_LINE)]);
  expect(await layout()).toEqual(before);
  const shown = (await page.getByTestId("node-api").boundingBox())!;
  const side = (await details.boundingBox())!;
  expect(shown.x + shown.width, "the card on show is not under the panel").toBeLessThanOrEqual(side.x);
  await page.waitForTimeout(300);
  expect(s.calls("term"), "the details button never opens the session").toEqual([]);
  expect(s.calls("tmux"), "nor looks for it").toEqual([]);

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

test("a new message in the session shows up after the session's next event, without a reload", async ({ page }) => {
  const { root } = await plan();
  const { s, url } = await serve(root);
  await page.goto(url);
  await page.evaluate(() => ((window as unknown as { marker: string }).marker = "same page"));
  await page.getByRole("button", { name: "Details of Delivery API", exact: true }).click();
  const conversation = panel(page).getByTestId("conversation").getByRole("listitem");
  await expect(conversation).toHaveCount(2);
  // Past the panel's own follow-up fetch after it opens, so only the next event's activity can bring the new line.
  await page.waitForTimeout(2500);

  const said = "Created spike.txt.\n\n```sh\nls -l spike.txt\n```";
  const reply = { id: "msg_3", type: "assistant", content: [{ type: "text", text: said }], time: { created: T0 + 4000 } };
  s.set({ messages: { [S_API]: [reply, ...LISTED] } });
  await recordIn(root, "api", S_API, { kind: "said", text: said });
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
  await expect(details).toContainText("No session yet. It can start once the pieces it waits on are done.");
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

test("the panel opens the session in a terminal or in OpenCode Desktop, whichever button is pressed", async ({ page }) => {
  const { root } = await plan();
  const { s, url } = await serve(root, true);
  await page.goto(url);
  await page.getByRole("button", { name: "Details of Delivery API", exact: true }).click();
  await panel(page).getByRole("button", { name: "Open in terminal" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Opened" })).toHaveText("Opened Delivery API in a new terminal.");
  await expect.poll(() => s.calls("term").map((c) => c.argv)).toEqual([["-e", "opencode", "-s", S_API, root]]);

  await panel(page).getByRole("button", { name: "Open in Desktop" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Desktop" })).toHaveText("Opened Delivery API in OpenCode Desktop.");
  expect(s.api().filter((c) => c.path === "/api/rpc/atree/open").map((c) => c.data)).toEqual([{ input: { sessionID: S_API } }]);
  expect(s.calls("term"), "Desktop opens no terminal").toHaveLength(1);
});

test("Open sessions in Desktop makes a card click open Desktop, and the choice lasts across reloads", async ({ page }) => {
  const { root } = await plan();
  const { s, url } = await serve(root, true);
  await page.goto(url);
  const choice = page.getByRole("radiogroup", { name: "Open sessions in" });
  await expect(choice.getByRole("radio", { name: "Terminal" })).toHaveAttribute("aria-checked", "true");
  await choice.getByRole("radio", { name: "Desktop" }).click();
  await expect(choice.getByRole("radio", { name: "Desktop" })).toHaveAttribute("aria-checked", "true");

  await page.getByTestId("node-api").click();
  await expect(page.getByRole("status").filter({ hasText: "Desktop" })).toHaveText("Opened Delivery API in OpenCode Desktop.");
  expect(s.calls("term")).toEqual([]);

  await page.reload();
  await expect(page.getByRole("radiogroup", { name: "Open sessions in" }).getByRole("radio", { name: "Desktop" })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("button", { name: "Details of Delivery API", exact: true }).click();
  await expect(panel(page).getByTestId("details-open-desktop"), "the chosen app's button leads").not.toHaveClass(/details__open--quiet/);
  await expect(panel(page).getByTestId("details-open-terminal")).toHaveClass(/details__open--quiet/);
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
  await startedIn(root, "api", S_API, "needs_you");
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
  const { root } = await plan();
  const { url } = await serve(root);
  await page.goto(url);
  await page.getByRole("button", { name: "Details of Delivery API", exact: true }).click();
  const details = panel(page);
  const conversation = details.getByTestId("conversation").getByRole("listitem");
  await expect(conversation).toHaveCount(2);
  await page.waitForTimeout(2500);

  await page.route("**/transcript/api", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "disk on fire" }) }));
  const nextEvent = () => recordIn(root, "api", S_API, { kind: "said", text: `Done ${Date.now()}.` });
  await nextEvent();
  const notice = details.getByTestId("conversation-notice");
  await expect(notice).toHaveText("Couldn't load the conversation: disk on fire. Showing the last one loaded.");
  await expect(conversation).toHaveCount(2);
  await expect(conversation.first()).toContainText(PROMPT);

  await page.unroute("**/transcript/api");
  await page.waitForTimeout(2500);
  await nextEvent();
  await expect(notice).toHaveCount(0);
  await expect(conversation).toHaveCount(2);
});

test("a running piece's lines flow, in colour, towards what waits on it; other lines stay still", async ({ page }) => {
  // Head h waits on its child a, which runs; b waits on a; c, under h after a, is a draft.
  const root = tempRepo();
  await ok(root, ["init", "Flow"]);
  await ok(root, ["add", "h", "--kind", "head", "--title", "Head"]);
  await ok(root, ["add", "a", "--title", "Runs", "--mode", "build", "--parent", "h"]);
  await ok(root, ["add", "c", "--title", "Later", "--mode", "build", "--parent", "h"]);
  await ok(root, ["add", "b", "--title", "Waits", "--mode", "build"]);
  await ok(root, ["depends", "b", "a"]);
  await startedIn(root, "a", S_API);
  const { url } = await serve(root);
  await page.goto(url);
  await expect(page.getByTestId("status-a")).toHaveText("Building");

  const flowing = page.locator(".react-flow__edge.link--flowing");
  await expect(flowing).toHaveCount(2);
  const ids = await flowing.evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")).sort());
  expect(ids).toEqual(["rf__edge-depends:a:b", "rf__edge-parent:h:a"]);
  // h waits on a, so the line down to a carries a's work up to h.
  await expect(page.locator(".react-flow__edge.link--upstream")).toHaveAttribute("data-testid", "rf__edge-parent:h:a");
  const path = page.getByTestId("rf__edge-depends:a:b").locator("path");
  expect(await path.evaluate((p) => getComputedStyle(p).animationName)).toBe("flow");
  expect(await path.evaluate((p) => getComputedStyle(p).strokeDasharray)).not.toBe("none");
  const still = page.locator(".react-flow__edge:not(.link--flowing) path");
  await expect(still).not.toHaveCount(0);
  expect(await still.evaluateAll((ps) => ps.map((p) => getComputedStyle(p).animationName))).not.toContain("flow");

  await recordIn(root, "a", S_API, { kind: "said", text: "Which key store?" });
  await expect(page.getByTestId("status-a")).toHaveText("Needs you");
  await expect(flowing, "a piece waiting for you is not running").toHaveCount(0);
});
