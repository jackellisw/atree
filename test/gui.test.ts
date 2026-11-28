import { describe, expect, test } from "vitest";
import gui from "../src/gui.ts";

/** A stand-in for Desktop's plugin context: an RPC client whose `open` events the test sends, and the tabs it opened. */
function desktop(pending: { sessionID?: string } = {}) {
  const listeners = new Set<(e: { data: { sessionID: string } }) => void>();
  const opened: string[] = [];
  const tabs: { server: string; id: string; focus?: boolean }[] = [];
  const rpcIds: string[] = [];
  const client = {
    rpc(definition: { id: string }) {
      rpcIds.push(definition.id);
      return {
        pending: async () => pending,
        opened: async ({ sessionID }: { sessionID: string }) => void opened.push(sessionID),
        events: {
          on(name: "open", fn: (e: { data: { sessionID: string } }) => void) {
            expect(name).toBe("open");
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
        },
      };
    },
  };
  const send = (sessionID: string) => listeners.forEach((fn) => fn({ data: { sessionID } }));
  return { client, send, listeners, opened, tabs, rpcIds };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("the Desktop part", () => {
  test("a window opens each requested session as a focused tab on Desktop's own server, and acknowledges it", async () => {
    const d = desktop();
    const stop = gui.setup({ client: d.client as never, tabs: { open: (s, o) => void d.tabs.push({ ...s, ...o }) } });
    expect(d.rpcIds.every((id) => id === "atree")).toBe(true);
    d.send("ses_one");
    await settle();
    expect(d.tabs).toEqual([{ server: "sidecar", id: "ses_one", focus: true }]);
    expect(d.opened).toEqual(["ses_one"]);
    stop();
    expect(d.listeners.size, "stopping the window stops listening").toBe(0);
  });

  test("a window that loads after a request opens it, once", async () => {
    const d = desktop({ sessionID: "ses_early" });
    gui.setup({ client: d.client as never, tabs: { open: (s, o) => void d.tabs.push({ ...s, ...o }) } });
    await settle();
    expect(d.tabs).toEqual([{ server: "sidecar", id: "ses_early", focus: true }]);
    expect(d.opened).toEqual(["ses_early"]);
  });

  test("the main process brings the focused window, else the first, to the front, restoring it when minimized", () => {
    const d = desktop();
    const calls: string[] = [];
    const win = (name: string, minimized: boolean) => ({
      isMinimized: () => minimized,
      restore: () => void calls.push(`${name}.restore`),
      show: () => void calls.push(`${name}.show`),
      focus: () => void calls.push(`${name}.focus`),
    });
    let focused: ReturnType<typeof win> | undefined;
    const first = win("first", true);
    const stop = gui.main({ client: d.client as never, windows: { focused: () => focused, list: () => [first, win("second", false)] } });
    d.send("ses_x");
    expect(calls).toEqual(["first.restore", "first.show", "first.focus"]);
    calls.length = 0;
    focused = win("other", false);
    d.send("ses_y");
    expect(calls).toEqual(["other.show", "other.focus"]);
    stop();
    expect(d.listeners.size).toBe(0);
  });
});
