/**
 * The atree plugin's OpenCode Desktop part, built to plugin/gui-experimental.cjs. It has no UI: when `atree goto --in
 * desktop` asks for a session, each window opens it as a tab and the main process brings a window to the front.
 * Desktop provides the client; the RPC is plain JSON Schema, so the bundle imports nothing.
 */
import { ATREE_RPC } from "./rpc.js";

type Unsubscribe = () => void;
type AtreeClient = {
  pending(input: Record<string, never>): Promise<{ sessionID?: string }>;
  opened(input: { sessionID: string }): Promise<unknown>;
  events: { on(name: "open", fn: (event: { data: { sessionID: string } }) => void): Unsubscribe };
};
type Client = { rpc(definition: typeof ATREE_RPC): AtreeClient };

type WindowContext = {
  client: Client;
  tabs: { open(session: { server: string; id: string }, options?: { focus?: boolean }): void };
};

type BrowserWindow = { isMinimized(): boolean; restore(): void; show(): void; focus(): void };
type MainContext = {
  client: Client;
  windows: { focused(): BrowserWindow | undefined; list(): BrowserWindow[] };
};

/** Desktop's own server, which runs this plugin, has this id. */
const SIDECAR = "sidecar";

export default {
  setup(ctx: WindowContext) {
    // Read the client each time: a restarted server gets a new one.
    const atree = () => ctx.client.rpc(ATREE_RPC);
    const show = (sessionID: string) => {
      ctx.tabs.open({ server: SIDECAR, id: sessionID }, { focus: true });
      void atree().opened({ sessionID }).catch(() => {});
    };
    const stop = atree().events.on("open", (event) => show(event.data.sessionID));
    // A request made while Desktop was starting arrived before this window listened.
    void atree()
      .pending({})
      .then((r) => r.sessionID && show(r.sessionID))
      .catch(() => {});
    return stop;
  },
  main(ctx: MainContext) {
    return ctx.client.rpc(ATREE_RPC).events.on("open", () => {
      const win = ctx.windows.focused() ?? ctx.windows.list()[0];
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    });
  },
};
