import { describe, expect, test } from "vitest";
import { find } from "../web/src/match.ts";

const piece = (id: string, title: string, at: number) => ({ id, title, at });

const api = piece("api", "Delivery API and signed retries", 3);
const policy = piece("retry-policy", "Retry policy", 1);
const worker = piece("worker", "Retry worker", 2);
const hooks = piece("webhooks", "Webhooks", 0);
const all = [hooks, policy, api, worker];

const ids = (query: string, items = all) => find(items, query).map((m) => m.item.id);

describe("find", () => {
  test("with no query it lists every piece, the most recent first", () => {
    expect(ids("")).toEqual(["api", "worker", "retry-policy", "webhooks"]);
    expect(ids("   ")).toEqual(["api", "worker", "retry-policy", "webhooks"]);
  });

  test("pieces changed at the same moment list by id", () => {
    expect(ids("", [piece("b", "B", 5), piece("a", "A", 5)])).toEqual(["a", "b"]);
  });

  test("a query matches its letters in order, in any case, in the title or the id", () => {
    expect(ids("RTRY")).toEqual(["worker", "retry-policy"]);
    expect(ids("hks")).toEqual(["webhooks"]);
    expect(ids("y-pol")).toEqual(["retry-policy"]);
    expect(ids("zebra")).toEqual([]);
  });

  test("with a query the better match comes first, even when a worse one changed more recently", () => {
    expect(ids("retr")).toEqual(["worker", "retry-policy", "api"]);
  });

  test("among equally good matches, the most recent comes first", () => {
    expect(ids("retr", [piece("a", "Retry policy", 1), piece("b", "Retry worker", 9)])).toEqual(["b", "a"]);
    const scattered = piece("a", "Rate limits for the trial", 9);
    const word = piece("b", "Retry policy", 1);
    expect(ids("retr", [scattered, word])).toEqual(["b", "a"]);
  });

  test("it highlights the tightest run of matched letters, not the first letters it meets", () => {
    const [match] = find([api], "retr");
    expect(match?.title).toEqual([24, 25, 26, 27]);
    expect(match?.id).toEqual([]);
  });

  test("it highlights the match in each field that matches", () => {
    const [match] = find([piece("retry", "Retry", 0)], "ret");
    expect(match?.title).toEqual([0, 1, 2]);
    expect(match?.id).toEqual([0, 1, 2]);
  });

  test("spaces in the query are ignored, so a title's words find its hyphenated id", () => {
    const [match] = find([piece("retry-worker", "Worker", 0)], "retry worker");
    expect(match?.id).toEqual([0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11]);
  });

  test("positions count characters, not UTF-16 units", () => {
    const [match] = find([piece("x", "🚀 Launch", 0)], "la");
    expect(match?.title).toEqual([2, 3]);
  });
});
