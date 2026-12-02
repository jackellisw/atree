import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { worktreePath } from "./hooks.js";
import { notifyNeedsYou } from "./notify.js";
import { prompt } from "./opencode.js";
import { type Ask, AskId, type Graph, GraphError, NodeId, type Recipient, type SessionId, type Thread, replaceNode } from "./schema.js";
import * as store from "./store.js";

/** Who asks: a piece's session or the lead session. */
export type Asker = Ask["from"];

const threadOf = (graph: Graph, id: NodeId): Thread | undefined => {
  const n = graph.nodes.find((x) => x.id === id);
  return n?.kind === "thread" ? n : undefined;
};

function needThread(graph: Graph, id: NodeId): Thread {
  const t = threadOf(graph, id);
  if (t === undefined) throw new GraphError(graph.nodes.some((n) => n.id === id) ? `"${id}" is a head; ask one of its pieces` : `unknown id "${id}"`);
  return t;
}

const inside = (dir: string, path: string) => {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/**
 * The session that runs `atree ask`: `from` when given, else the lead or piece whose session is `sessionId`
 * (OpenCode sets OPENCODE_SESSION_ID in an agent's shell), else the piece whose worktree `cwd` is in.
 */
export function findAsker(graph: Graph, root: string, cwd: string, sessionId: string | undefined, from?: string): Asker {
  if (from !== undefined) {
    if (from === "lead") return "lead";
    return needThread(graph, NodeId.parse(from)).id;
  }
  if (sessionId !== undefined && sessionId !== "") {
    if (graph.lead_session_id === sessionId) return "lead";
    const t = graph.nodes.find((n) => n.kind === "thread" && n.session_id === sessionId);
    if (t !== undefined) return t.id;
  }
  const real = existsSync(cwd) ? realpathSync(cwd) : cwd;
  const t = graph.nodes.find((n) => n.kind === "thread" && inside(worktreePath(root, n.id), real));
  if (t !== undefined) return t.id;
  throw new GraphError("cannot tell which piece is asking: run it from a piece's session or worktree, or say who asks with --from <piece|lead>");
}

const describe = (graph: Graph, who: Asker): string => (who === "lead" ? "the lead session" : `piece ${who} (${threadOf(graph, who)?.title ?? who})`);

/** The message the asked session receives. */
export function askText(graph: Graph, a: Ask): string {
  const about = a.about === undefined ? "" : ` about ${a.about}`;
  return [
    `atree: ${describe(graph, a.from)} asks you a question${about} (ask ${a.id}):`,
    a.question,
    `Answer it with \`atree answer ${a.id} "<your answer>"\`; the answer reaches ${a.from === "lead" ? "the lead" : a.from} as a message. Then carry on where you were.`,
  ].join("\n\n");
}

/** The message the asker receives once its question is answered. */
export function answerText(a: Ask, text: string): string {
  return [`atree: the answer to your question (ask ${a.id}).`, `You asked:\n${a.question}`, `Answer:\n${text}`, "Carry on with your work using it."].join("\n\n");
}

const newAskId = (from: Asker): AskId => AskId.parse(`${from}-${randomBytes(3).toString("hex")}`);

export type AskInput = { from: Asker; to: Recipient; question: string; about?: NodeId | undefined };

/**
 * Stores a question, sends it to the target's session as a queued message and logs `asked`. When the target is the
 * user, or the lead or piece has no session, or the message cannot be sent, the question goes to the user: the piece
 * it is about turns needs_you, with the question as its activity. Returns lines to print.
 */
export async function ask(root: string, input: AskInput, env: NodeJS.ProcessEnv, at = new Date().toISOString()): Promise<{ ask: Ask; lines: string[] }> {
  const question = input.question.trim();
  if (question === "") throw new GraphError("the question needs text");
  const { from, to, about } = input;
  if (to === from) throw new GraphError("a session cannot ask itself");
  if (about !== undefined && !(from === "lead" && to === "user")) throw new GraphError("--about is for the lead asking the user about a piece");
  const graph = store.load(root);
  if (from !== "lead") needThread(graph, from);
  if (about !== undefined) needThread(graph, about);

  let session: SessionId | null = null;
  let why = "";
  if (to === "lead") {
    session = graph.lead_session_id ?? null;
    if (session === null) why = "no lead session is running";
  } else if (to !== "user") {
    session = needThread(graph, to).session_id;
    if (session === null) why = `${to} has no session`;
  }

  const record: Ask = { id: newAskId(from), from, to, ...(about === undefined ? {} : { about }), question, at, answer: null };
  store.writeAsk(root, record);

  const lines: string[] = [];
  let reached: Recipient = "user";
  if (session !== null) {
    try {
      await prompt(session, askText(graph, record), "queue", root, env);
      reached = to;
    } catch (err) {
      why = `the question could not reach ${to}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const holder = about ?? (from === "lead" ? undefined : from);
  if (reached === "user" && holder !== undefined) holdForUser(root, graph, holder, record, env, at);

  const subject = from === "lead" ? (about ?? (to !== "user" && to !== "lead" ? to : undefined)) : from;
  store.appendLog(root, {
    at,
    kind: "asked",
    ...(subject === undefined ? {} : { id: subject }),
    to: reached,
    text: `${from === "lead" ? "The lead" : from} asked ${reached === "lead" ? "the lead" : reached}: ${oneLine(question)}`,
    data: { ask: record.id, asked: to, ...(about === undefined ? {} : { about }) },
  });

  if (reached !== "user") {
    lines.push(`atree: asked ${to} (ask ${record.id}). The answer reaches you here as a message; carry on with what does not depend on it, or end your turn to wait.`);
  } else {
    const where = holder === undefined ? "the user sees it in this session" : `${holder} now needs the user, with the question`;
    lines.push(`atree: ${why === "" ? "asked the user" : `${why}, so the user is asked`}; ${where} (ask ${record.id}).`);
    lines.push(`atree: end your turn and wait. The user answers here, or with atree answer ${record.id} "<answer>".`);
  }
  return { ask: record, lines };
}

/** Sets the piece the question is on to needs_you, with the question as its activity, and tells the user. */
function holdForUser(root: string, graph: Graph, id: NodeId, a: Ask, env: NodeJS.ProcessEnv, at: string): void {
  let moved: Thread | null = null;
  store.update(root, (g) => {
    const t = threadOf(g, id);
    if (t?.status !== "building") return g;
    moved = t;
    return replaceNode(g, { ...t, status: "needs_you", updated_at: at });
  });
  const t = threadOf(store.load(root), id);
  if (t === undefined || t.session_id === null) return;
  const activity = { session_id: t.session_id, at, kind: "said" as const, text: `Asks you (ask ${a.id}): ${a.question}` };
  store.writeActivity(root, id, activity);
  const before = moved as Thread | null;
  if (before !== null) {
    store.logStatus(root, before, "building", "needs_you", at);
    notifyNeedsYou(root, graph.feature, before, activity, env);
  }
}

/** Sends the answer to the asker's session as a queued message, stores it on the ask and logs `answered`. */
export async function answer(root: string, id: AskId, text: string, env: NodeJS.ProcessEnv, at = new Date().toISOString()): Promise<string> {
  const body = text.trim();
  if (body === "") throw new GraphError("the answer needs text");
  const a = store.readAsk(root, id);
  if (a === null) throw new GraphError(`no question "${id}"`);
  if (a.answer !== null) throw new GraphError(`ask ${id} was already answered at ${a.answer.at}`);
  const graph = store.load(root);
  const session = a.from === "lead" ? (graph.lead_session_id ?? null) : (threadOf(graph, a.from)?.session_id ?? null);
  const asker = a.from === "lead" ? "the lead" : a.from;
  if (session === null) throw new GraphError(`${asker} has no session to send the answer to`);
  await prompt(session, answerText(a, body), "queue", root, env);
  store.writeAsk(root, { ...a, answer: { text: body, at } });
  const subject = a.to === "lead" || a.to === "user" ? a.about : a.to;
  store.appendLog(root, {
    at,
    kind: "answered",
    ...(subject === undefined ? {} : { id: subject }),
    to: a.from,
    text: `${asker} got an answer: ${oneLine(body)}`,
    data: { ask: a.id, asked: a.to },
  });
  return `atree: sent the answer to ${asker} (ask ${id})`;
}

const oneLine = (s: string) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
};
