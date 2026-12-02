import { ATREE_RPC, type OpenRequest, PENDING_MS } from "../rpc.js";
import type { Context } from "./index.js";

/**
 * The RPC `atree goto --in desktop` calls. The request is kept in the plugin's storage, which every location's copy of
 * the plugin shares, so a Desktop that starts after the call still opens the session.
 */
export async function registerOpen(ctx: Context): Promise<void> {
  const fresh = async (): Promise<OpenRequest | null> => {
    const r = (await ctx.storage.get("open")) as Partial<OpenRequest> | undefined;
    return typeof r?.sessionID === "string" && typeof r.at === "number" && Date.now() - r.at < PENDING_MS ? (r as OpenRequest) : null;
  };
  const registration = await ctx.rpc.register(ATREE_RPC, {
    open: async ({ sessionID }) => {
      await ctx.storage.set("open", { sessionID, at: Date.now() } satisfies OpenRequest);
      await registration.events.emit("open", { sessionID });
      return {};
    },
    pending: async () => {
      const r = await fresh();
      return r === null ? {} : { sessionID: r.sessionID };
    },
    opened: async ({ sessionID }) => {
      if ((await fresh())?.sessionID === sessionID) await ctx.storage.remove("open");
      return {};
    },
  });
}
