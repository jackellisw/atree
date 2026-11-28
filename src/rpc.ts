/**
 * The plugin's RPC, shared by its server part and its OpenCode Desktop part. `atree goto --in desktop` calls `open`;
 * the server part keeps the request and tells every Desktop window, which opens the session as a tab. A Desktop that
 * was not running asks for `pending` once it loads. Written as plain JSON Schema, as `Rpc.define` accepts, so neither
 * bundle needs `@opencode/plugin` at run time.
 */
const Session = {
  type: "object",
  properties: { sessionID: { type: "string", minLength: 1 } },
  required: ["sessionID"],
  additionalProperties: false,
} as const;
const Empty = { type: "object", additionalProperties: false } as const;

export const ATREE_RPC = {
  id: "atree",
  methods: {
    /** Asks Desktop to open the session. */
    open: { input: Session, output: Empty },
    /** The last open request, if it is fresh: what a Desktop that just started should open. */
    pending: { input: Empty, output: { type: "object", properties: { sessionID: { type: "string" } }, additionalProperties: false } },
    /** Desktop opened the session, so a Desktop that starts later does not open it again. */
    opened: { input: Session, output: Empty },
  },
  events: {
    open: { schema: Session },
  },
} as const;

/** How long a request waits for a Desktop to start and pick it up. */
export const PENDING_MS = 60_000;

export type OpenRequest = { sessionID: string; at: number };
