import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { SessionEvent } from "../src/hooks.js";
import { ok, recordIn, recorded, tempRepo } from "./helpers.js";

const S1 = "ses_1111aaaa";
const S2 = "ses_2222bbbb";
const T = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

const tokens = (input: number, output: number, read = 0) => ({ input, output, reasoning: 0, cache: { read, write: 0 } });
const usage = (cost: number, t: ReturnType<typeof tokens>): SessionEvent => ({ kind: "usage", cost, tokens: t });

async function repoWith(...ids: string[]): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  for (const id of ids) await ok(root, ["add", id, "--title", id, "--mode", "build"]);
  return root;
}

const readJson = (file: string): unknown => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
const pieceUsage = (root: string, id: string) => readJson(join(root, ".atree", "usage", `${id}.json`));
const limits = (root: string) => readJson(join(root, ".atree", "usage.json"));

describe("record usage", () => {
  test("a piece's session's running total lands in .atree/usage/<id>.json, each reading replacing the last", async () => {
    const root = await repoWith("a", "b");
    await recordIn(root, "a", S1, usage(0.5, tokens(100, 20)), T(1));
    await recordIn(root, "a", S1, usage(1.25, tokens(300, 50, 1000)), T(2));
    expect(pieceUsage(root, "a")).toEqual({ session_id: S1, at: T(2), cost: 1.25, tokens: tokens(300, 50, 1000) });
    expect(pieceUsage(root, "b")).toBeNull();
  });

  test("a reading older than the one kept is stale and changes nothing", async () => {
    const root = await repoWith("a");
    await recordIn(root, "a", S1, usage(1, tokens(10, 1)), T(5));
    await recordIn(root, "a", S1, usage(0.2, tokens(2, 1)), T(4));
    expect(pieceUsage(root, "a")).toMatchObject({ at: T(5), cost: 1 });
  });

  test("a piece that ran in two sessions costs both, under the session that reported last", async () => {
    const root = await repoWith("a");
    await recordIn(root, "a", S1, usage(1, tokens(100, 10)), T(1));
    await recordIn(root, "a", S2, usage(0.5, tokens(50, 5)), T(2));
    await recordIn(root, "a", S1, usage(2, tokens(200, 20)), T(3));
    expect(pieceUsage(root, "a")).toEqual({ session_id: S1, at: T(3), cost: 2.5, tokens: tokens(250, 25) });
  });

  test("usage from a session of no piece is not recorded", async () => {
    const root = await repoWith("a");
    await ok(root, ["record"], recorded(S1, root, usage(1, tokens(1, 1)), T(1)));
    expect(existsSync(join(root, ".atree", "usage"))).toBe(false);
  });
});

describe("record limits", () => {
  const five = (utilization: number, minute: number) => ({ utilization, resets_at: T(minute) });

  test("the latest reading lands in .atree/usage.json, from any session, piece or not", async () => {
    const root = await repoWith("a");
    await ok(root, ["record"], recorded(S2, root, { kind: "limits", five_hour: five(0.2, 50), seven_day: five(0.1, 59) }, T(1)));
    expect(limits(root)).toEqual({ at: T(1), five_hour: five(0.2, 50), seven_day: five(0.1, 59) });
    await recordIn(root, "a", S1, { kind: "limits", five_hour: five(0.4, 50), seven_day: five(0.15, 59) }, T(2));
    expect(limits(root)).toEqual({ at: T(2), five_hour: five(0.4, 50), seven_day: five(0.15, 59) });
  });

  test("a window a reading leaves out keeps its last value; an older reading changes nothing", async () => {
    const root = await repoWith("a");
    await recordIn(root, "a", S1, { kind: "limits", five_hour: five(0.2, 50), seven_day: five(0.1, 59) }, T(1));
    await recordIn(root, "a", S1, { kind: "limits", five_hour: five(0.3, 50) }, T(2));
    expect(limits(root)).toEqual({ at: T(2), five_hour: five(0.3, 50), seven_day: five(0.1, 59) });
    await recordIn(root, "a", S1, { kind: "limits", five_hour: five(0.9, 50) }, T(1));
    expect(limits(root)).toMatchObject({ at: T(2), five_hour: { utilization: 0.3 } });
  });

  test("GET /usage-shaped reading: a piece's usage folder of sessions does not show as a piece", async () => {
    const root = await repoWith("a");
    await recordIn(root, "a", S1, usage(1, tokens(1, 1)), T(1));
    const { listPieceUsage } = await import("../src/store.js");
    expect(listPieceUsage(root).map((p) => p.id)).toEqual(["a"]);
  });
});
