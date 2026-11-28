"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/gui.ts
var gui_exports = {};
__export(gui_exports, {
  default: () => gui_default
});
module.exports = __toCommonJS(gui_exports);

// src/rpc.ts
var Session = {
  type: "object",
  properties: { sessionID: { type: "string", minLength: 1 } },
  required: ["sessionID"],
  additionalProperties: false
};
var Empty = { type: "object", additionalProperties: false };
var ATREE_RPC = {
  id: "atree",
  methods: {
    /** Asks Desktop to open the session. */
    open: { input: Session, output: Empty },
    /** The last open request, if it is fresh: what a Desktop that just started should open. */
    pending: { input: Empty, output: { type: "object", properties: { sessionID: { type: "string" } }, additionalProperties: false } },
    /** Desktop opened the session, so a Desktop that starts later does not open it again. */
    opened: { input: Session, output: Empty }
  },
  events: {
    open: { schema: Session }
  }
};

// src/gui.ts
var SIDECAR = "sidecar";
var gui_default = {
  setup(ctx) {
    const atree = () => ctx.client.rpc(ATREE_RPC);
    const show = (sessionID) => {
      ctx.tabs.open({ server: SIDECAR, id: sessionID }, { focus: true });
      void atree().opened({ sessionID }).catch(() => {
      });
    };
    const stop = atree().events.on("open", (event) => show(event.data.sessionID));
    void atree().pending({}).then((r) => r.sessionID && show(r.sessionID)).catch(() => {
    });
    return stop;
  },
  main(ctx) {
    return ctx.client.rpc(ATREE_RPC).events.on("open", () => {
      const win = ctx.windows.focused() ?? ctx.windows.list()[0];
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    });
  }
};
