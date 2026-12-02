import type { ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { type Page, expect, test } from "@playwright/test";
import { freePort, ok, startServe, stopServe, tempRepo } from "../helpers.js";

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

/** h holds a and b, stacked under a. Under k, d waits on a. */
async function plan(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Pulses"]);
  await ok(root, ["add", "h", "--kind", "head", "--title", "Head"]);
  await ok(root, ["add", "a", "--title", "Schema", "--mode", "build", "--parent", "h"]);
  await ok(root, ["add", "b", "--title", "After a", "--mode", "build", "--parent", "h"]);
  await ok(root, ["add", "k", "--kind", "head", "--title", "Other head"]);
  await ok(root, ["add", "d", "--title", "Waits on a", "--mode", "build", "--parent", "k"]);
  await ok(root, ["depends", "b", "a"]);
  await ok(root, ["depends", "d", "a"]);
  return root;
}

function log(root: string, kind: string, id: string, to: string): void {
  const entry = { at: new Date().toISOString(), kind, id, to, text: `${id} ${kind} ${to}` };
  appendFileSync(join(root, ".atree", "log.jsonl"), JSON.stringify(entry) + "\n");
}

async function open(page: Page, root: string): Promise<void> {
  const port = await freePort();
  server = await startServe(root, port);
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.getByTestId("node-d")).toBeVisible();
}

/** Which drawn lines pass under the pulse's centre, the dot being where it is the moment this runs. */
async function linesUnder(page: Page): Promise<string[]> {
  return page.getByTestId("pulse").evaluate((dot) => {
    const box = dot.getBoundingClientRect();
    const at = new DOMPoint(box.x + box.width / 2, box.y + box.height / 2);
    return [...document.querySelectorAll<SVGGElement>(".react-flow__edge")].flatMap((edge) => {
      const path = edge.querySelector("path")!;
      const was = path.style.strokeWidth;
      path.style.strokeWidth = "6";
      const hit = path.isPointInStroke(at.matrixTransform(path.getScreenCTM()!.inverse()));
      path.style.strokeWidth = was;
      return hit ? [edge.getAttribute("data-testid")!.replace("rf__edge-", "")] : [];
    });
  });
}

test("a told entry runs one pulse along the line from the piece to the one it told, then goes", async ({ page }) => {
  const root = await plan();
  await open(page, root);
  await expect(page.getByTestId("pulse")).toHaveCount(0);

  log(root, "told", "a", "d");
  const pulse = page.getByTestId("pulse");
  await expect(pulse).toHaveCount(1);
  await expect(pulse).toHaveAttribute("data-from", "a");
  await expect(pulse).toHaveAttribute("data-to", "d");
  await expect(pulse).toHaveAttribute("data-links", "depends:a:d");
  // The dot sits on the a-to-d line on screen, and on no other.
  expect(await linesUnder(page)).toEqual(["depends:a:d"]);
  await expect(pulse).toHaveCount(0, { timeout: 4_000 });

  // A status entry is not a message, and the lead has no card: neither runs a pulse.
  log(root, "status", "a", "d");
  log(root, "told", "a", "lead");
  await page.waitForTimeout(1_000);
  await expect(pulse).toHaveCount(0);
});

test("no pulse to a card another root's filter hides, nor with reduced motion", async ({ page }) => {
  const root = await plan();
  await open(page, root);

  await page.locator(".filters select").selectOption("h");
  await expect(page.getByTestId("node-d")).toHaveCount(0);
  log(root, "told", "a", "d");
  await page.waitForTimeout(1_000);
  await expect(page.getByTestId("pulse")).toHaveCount(0);
  log(root, "answered", "b", "a");
  await expect(page.getByTestId("pulse")).toHaveAttribute("data-links", "step:a:b");
  await expect(page.getByTestId("pulse")).toHaveCount(0, { timeout: 4_000 });

  await page.emulateMedia({ reducedMotion: "reduce" });
  log(root, "asked", "a", "b");
  await page.waitForTimeout(1_000);
  await expect(page.getByTestId("pulse")).toHaveCount(0);
});
