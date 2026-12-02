import type { ChildProcess } from "node:child_process";
import { type Page, expect, test } from "@playwright/test";
import { freePort, ok, recordIn, startServe, startedIn, stopServe, tempRepo } from "../helpers.js";

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

/** Each drawn line's id and whether its stroke is dashed. */
async function dashes(page: Page): Promise<Record<string, boolean>> {
  const edges = page.locator(".react-flow__edge");
  const all = await edges.evaluateAll((els) =>
    els.map((e) => [e.getAttribute("data-testid")!.replace("rf__edge-", ""), getComputedStyle(e.querySelector("path")!).strokeDasharray]),
  );
  return Object.fromEntries(all.map(([id, dash]) => [id, dash !== "none"]));
}

test("only a running piece's lines are dashed: tree, step and dependency lines stay solid otherwise", async ({ page }) => {
  // h holds a (running), b (stacked under a) and c (done). Under k: d waits on a, e waits on c, and f waits on e.
  const root = tempRepo();
  await ok(root, ["init", "Lines"]);
  await ok(root, ["add", "h", "--kind", "head", "--title", "Head"]);
  await ok(root, ["add", "a", "--title", "Runs", "--mode", "build", "--parent", "h"]);
  await ok(root, ["add", "b", "--title", "After a", "--mode", "build", "--parent", "h"]);
  await ok(root, ["add", "c", "--title", "Finished", "--mode", "build", "--parent", "h"]);
  await ok(root, ["add", "k", "--kind", "head", "--title", "Other head"]);
  await ok(root, ["add", "d", "--title", "Waits on a", "--mode", "build", "--parent", "k"]);
  await ok(root, ["add", "e", "--title", "Waits on c", "--mode", "build", "--parent", "k"]);
  await ok(root, ["add", "f", "--title", "Waits on e", "--mode", "build"]);
  await ok(root, ["depends", "b", "a"]);
  await ok(root, ["depends", "d", "a"]);
  await ok(root, ["depends", "e", "c"]);
  await ok(root, ["depends", "f", "e"]);
  await ok(root, ["done", "c", "--summary", "Finished."]);
  await startedIn(root, "a", "ses_a1");

  const port = await freePort();
  server = await startServe(root, port);
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.getByTestId("status-a")).toHaveText("Building");

  const running = ["depends:a:d", "parent:h:a", "step:a:b"];
  await expect(page.locator(".react-flow__edge.link--flowing")).toHaveCount(running.length);
  const drawn = await dashes(page);
  expect(Object.keys(drawn)).toEqual(expect.arrayContaining(["depends:c:e", "depends:e:f", "parent:h:c", "parent:k:d", "parent:k:e"]));
  expect(Object.keys(drawn).filter((id) => drawn[id]).sort()).toEqual(running);

  await recordIn(root, "a", "ses_a1", { kind: "said", text: "Which key store?" });
  await expect(page.getByTestId("status-a")).toHaveText("Needs you");
  await expect(page.locator(".react-flow__edge.link--flowing")).toHaveCount(0);
  const still = await dashes(page);
  expect(Object.keys(still).filter((id) => still[id]), "no piece runs, so no line is dashed").toEqual([]);
});
