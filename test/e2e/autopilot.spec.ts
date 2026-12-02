import type { ChildProcess } from "node:child_process";
import { expect, test } from "@playwright/test";
import { freePort, launchStubs, node, ok, readGraph, startServe, stopServe, tempRepo } from "../helpers.js";

let server: ChildProcess | undefined;
test.afterEach(async () => {
  if (server) await stopServe(server);
  server = undefined;
});

test("the header's switch turns autopilot on, which starts the ready build piece and leaves the discuss piece, and off again", async ({ page }) => {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  await ok(root, ["add", "store", "--title", "Delivery store", "--mode", "build"]);
  await ok(root, ["add", "policy", "--title", "Retry policy", "--mode", "discuss"]);
  await ok(root, ["add", "worker", "--title", "Retry worker", "--mode", "build"]);
  await ok(root, ["depends", "worker", "store"]);
  const s = launchStubs({ TMUX: "" });
  const port = await freePort();
  server = await startServe(root, port, s.env);
  await page.goto(`http://127.0.0.1:${port}/`);

  const toggle = page.getByRole("switch", { name: "Autopilot" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(toggle).toHaveText("Autopilot off");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect(toggle).toHaveText("Autopilot on · 80%");
  await expect(page.getByTestId("status-store")).toHaveText("Building");
  expect(readGraph(root)).toMatchObject({ autopilot: { on: true, budget: 0.8 } });
  // The card shows Building once the piece is claimed, a moment before its session is created.
  await expect.poll(() => s.api().filter((c) => c.path === "/api/session").map((c) => (c.data as { title: string }).title)).toEqual(["store"]);
  expect(node(root, "policy").status).toBe("queued");
  expect(node(root, "worker").status).toBe("queued");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(readGraph(root)).toMatchObject({ autopilot: { on: false, budget: 0.8 } });
});

test("a page on another site cannot turn autopilot on", async ({ request }) => {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery"]);
  const port = await freePort();
  server = await startServe(root, port, launchStubs().env);
  const res = await request.post(`http://127.0.0.1:${port}/autopilot?on=true`, { headers: { Origin: "http://evil.example", "X-Atree": "autopilot" } });
  expect(res.status()).toBe(403);
  expect(readGraph(root)).not.toHaveProperty("autopilot");
});
