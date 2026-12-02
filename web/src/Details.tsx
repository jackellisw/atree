import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { type Activity, Notes, type NodeId, type OpenIn, Transcript, type TranscriptMessage } from "../../src/schema.js";
import type { Piece } from "./App.js";
import { Doing, Glyph, KIND_LABEL, cls } from "./marks.js";
import { PieceUsage } from "./PieceUsage.js";
import "./details.css";
import { Prose } from "./prose.js";

/** At most one fetch in flight, and at most one start per GAP_MS; calls in between collapse into one more fetch. */
const GAP_MS = 750;
/**
 * An activity can arrive before what it reports is in the session's message list, so each activity also pulls once
 * more a little later.
 */
const FOLLOW_UP_MS = 2000;

function throttle(task: () => Promise<void>, gap: number): { pull: () => void; stop: () => void } {
  let busy = false;
  let again = false;
  let stopped = false;
  let last = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pull = () => {
    if (stopped || timer !== undefined) return;
    if (busy) {
      again = true;
      return;
    }
    const wait = last + gap - Date.now();
    if (wait > 0) {
      timer = setTimeout(() => {
        timer = undefined;
        pull();
      }, wait);
      return;
    }
    busy = true;
    last = Date.now();
    void task().finally(() => {
      busy = false;
      if (again) {
        again = false;
        pull();
      }
    });
  };
  return {
    pull,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

const ErrorBody = z.object({ error: z.string() });

type Conversation =
  | { state: "loading" }
  | { state: "missing" }
  | { state: "failed"; why: string }
  /** `failed`: why the latest refresh failed, while the messages it could not replace stay on show. */
  | { state: "shown"; messages: TranscriptMessage[]; failed: string | null };

async function fetchConversation(id: NodeId): Promise<Conversation> {
  let res: Response;
  try {
    res = await fetch(`/transcript/${id}`);
  } catch {
    return { state: "failed", why: "Couldn't reach atree serve. Run atree open to restart it." };
  }
  if (res.status === 404) return { state: "missing" };
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) return { state: "failed", why: `Couldn't load the conversation: ${ErrorBody.safeParse(body).data?.error ?? `HTTP ${res.status}`}.` };
  const parsed = Transcript.safeParse(body);
  if (!parsed.success) return { state: "failed", why: "atree serve sent a conversation this page doesn't understand." };
  return { state: "shown", messages: parsed.data.messages, failed: null };
}

/** The piece's conversation, fetched again whenever `pulse` (its latest activity) changes. */
function useConversation(id: NodeId, enabled: boolean, pulse: Activity | undefined): Conversation {
  const [conversation, setConversation] = useState<Conversation>({ state: "loading" });
  const gate = useRef<{ pull: () => void } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const t = throttle(async () => {
      const next = await fetchConversation(id);
      if (!alive) return;
      setConversation((before) => (next.state === "failed" && before.state === "shown" ? { ...before, failed: next.why } : next));
    }, GAP_MS);
    gate.current = t;
    return () => {
      alive = false;
      t.stop();
      gate.current = null;
    };
  }, [id, enabled]);
  useEffect(() => {
    const t = gate.current;
    if (t === null) return;
    t.pull();
    const later = setTimeout(t.pull, FOLLOW_UP_MS);
    return () => clearTimeout(later);
  }, [pulse, enabled]);
  return conversation;
}

/** The brief and summary, fetched on open and again when the piece changes, since a summary lands as it turns done. */
function useNotes(id: NodeId, changed: string): Notes {
  const [notes, setNotes] = useState<Notes>({ brief: null, summary: null });
  useEffect(() => {
    let alive = true;
    void fetch(`/notes/${id}`)
      .then((res) => res.json())
      .then((body: unknown) => {
        const parsed = Notes.safeParse(body);
        if (alive && parsed.success) setNotes(parsed.data);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [id, changed]);
  return notes;
}

const FENCE = /^```[^\n]*\n([\s\S]*?)\n?^```[^\n]*$/m;

/** Plain text with its line breaks; a fenced code block is the one thing drawn differently. */
function Said({ text }: { text: string }) {
  const parts = text.split(new RegExp(FENCE.source, "gm"));
  return parts.map((part, i) => {
    if (i % 2 === 1) {
      return (
        <pre key={i}>
          <code>{part}</code>
        </pre>
      );
    }
    const prose = part.replace(/^\n+|\n+$/g, "");
    return prose === "" ? null : (
      <p key={i} className="said">
        {prose}
      </p>
    );
  });
}

const SPEAKER = { user: "You", assistant: "Agent" } as const;
const time = (at: string) => {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

/** A tool call belongs to the agent's turn, so only a change between you and the agent starts a new turn. */
const turnOf = (m: TranscriptMessage) => (m.role === "user" ? "user" : "assistant");

/** Stays pinned to the newest message unless the reader has scrolled up to read. */
function Messages({ messages }: { messages: TranscriptMessage[] }) {
  const list = useRef<HTMLOListElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = list.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [messages]);
  return (
    <ol
      className="messages"
      data-testid="conversation"
      ref={list}
      tabIndex={0}
      aria-label="Conversation, newest last"
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {messages.map((m, i) => {
        const before = messages[i - 1];
        const starts = before === undefined || turnOf(before) !== turnOf(m);
        const speaker = turnOf(m);
        return (
          <li key={i} className={cls("message", `message--${m.role}`, starts && "message--starts")}>
            {starts && (
              <span className="message__who">
                <span>{SPEAKER[speaker]}</span>
                <time dateTime={m.at}>{time(m.at)}</time>
              </span>
            )}
            {m.role === "tool" ? <span className="message__tool">{m.text}</span> : <Said text={m.text} />}
          </li>
        );
      })}
    </ol>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="details__empty">{children}</p>;
}

function ConversationView({ piece, conversation }: { piece: Piece; conversation: Conversation }) {
  if (piece.kind === "head") return <Empty>A head has no session of its own. Each piece under it has one.</Empty>;
  if (piece.kind === "draft") {
    return <Empty>{piece.tone === "ready" ? "No session yet. Start it to begin." : "No session yet. It can start once the pieces it waits on are done."}</Empty>;
  }
  switch (conversation.state) {
    case "loading":
      return <Empty>Loading the conversation…</Empty>;
    case "missing":
      return <Empty>No conversation recorded yet. It shows up here after the session's next tool call or reply.</Empty>;
    case "failed":
      return <Empty>{conversation.why}</Empty>;
    case "shown":
      return (
        <>
          {conversation.failed !== null && (
            <p className="details__notice" data-testid="conversation-notice" role="status">
              {conversation.failed} Showing the last one loaded.
            </p>
          )}
          {conversation.messages.length === 0 ? <Empty>The session has not said anything yet.</Empty> : <Messages messages={conversation.messages} />}
        </>
      );
  }
}

function Links({ label, testId, pieces, onShow }: { label: string; testId: string; pieces: Piece[]; onShow: (id: NodeId) => void }) {
  if (pieces.length === 0) return null;
  return (
    <section className="details__links" data-testid={testId} aria-label={label}>
      <h3>{label}</h3>
      <ul>
        {pieces.map((p) => (
          <li key={p.node.id}>
            <button type="button" className={`link-chip tone--${p.tone}`} onClick={() => onShow(p.node.id)}>
              <Glyph tone={p.tone} head={p.kind === "head"} />
              <span className="link-chip__title">{p.node.title}</span>
              <span className="link-chip__status">{p.label}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export type DetailsProps = {
  piece: Piece;
  waitsOn: Piece[];
  unblocks: Piece[];
  /** The piece's latest activity, whatever its status: each new one means the transcript may have grown. */
  activity: Activity | undefined;
  canOpen: boolean;
  canStart: boolean;
  onShow: (id: NodeId) => void;
  /** Where a plain open goes; the panel offers both. */
  openIn: OpenIn;
  onOpen: (where: OpenIn) => void;
  onStart: () => void;
  onClose: () => void;
};

/** One piece's details beside the map. Mount it keyed by the piece, so switching pieces starts it afresh. */
export function Details({ piece, waitsOn, unblocks, activity, canOpen, canStart, openIn, onShow, onOpen, onStart, onClose }: DetailsProps) {
  const { node, kind, tone, label } = piece;
  const panel = useRef<HTMLElement>(null);
  const notes = useNotes(node.id, node.updated_at);
  const conversation = useConversation(node.id, kind === "thread", activity);

  useEffect(() => panel.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const titleId = `details-title-${node.id}`;
  return (
    <aside className={`details tone--${tone}`} data-testid="details" ref={panel} tabIndex={-1} aria-labelledby={titleId}>
      <header className="details__head">
        <div className="details__kind">
          <Glyph tone={tone} head={kind === "head"} />
          <span>{KIND_LABEL[kind]}</span>
          {node.kind === "thread" && <span className="details__mode">{node.mode === "discuss" ? "Discuss" : "Build"}</span>}
          <span className="details__id">{node.id}</span>
          <button type="button" className="details__close" aria-label="Close details" title="Close (Esc)" onClick={onClose}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
        <h2 id={titleId}>{node.title}</h2>
        <div className="details__status">
          <span className="details__label">{label}</span>
          {piece.unblocks > 0 && <span className="details__unblocks">unblocks {piece.unblocks}</span>}
          {canOpen && (
            <div className="details__opens" role="group" aria-label="Open session">
              {(["terminal", "desktop"] as const).map((where) => (
                <button
                  key={where}
                  type="button"
                  className={cls("details__open", where !== openIn && "details__open--quiet")}
                  data-testid={`details-open-${where}`}
                  onClick={() => onOpen(where)}
                >
                  {where === "terminal" ? "Open in terminal" : "Open in Desktop"}
                </button>
              ))}
            </div>
          )}
          {canStart && (
            <button type="button" className="details__open" data-testid="details-start" onClick={onStart}>
              Start session
            </button>
          )}
        </div>
        {piece.doing && <Doing activity={piece.doing} room={2} testId="activity" />}
      </header>
      <div className="details__about">
        {notes.summary !== null && (
          <section className="note note--summary" aria-label="Summary">
            <h3>Summary</h3>
            <Prose text={notes.summary} testId="summary" />
          </section>
        )}
        {notes.brief !== null && (
          <details className="note" open>
            <summary>Brief</summary>
            <Prose text={notes.brief} testId="brief" />
          </details>
        )}
        <Links label="Waits on" testId="waits-on" pieces={waitsOn} onShow={onShow} />
        <Links label="Directly unblocks" testId="unblocks" pieces={unblocks} onShow={onShow} />
        {kind === "thread" && <PieceUsage id={node.id} place="details" />}
      </div>
      <section className="details__conversation" aria-label="Conversation">
        <h3>
          Conversation
          {conversation.state === "shown" && conversation.messages.length >= 40 && <span>latest 40 messages</span>}
        </h3>
        <ConversationView piece={piece} conversation={conversation} />
      </section>
    </aside>
  );
}
