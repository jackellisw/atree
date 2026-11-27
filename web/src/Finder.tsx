import { useReactFlow } from "@xyflow/react";
import { Fragment, type KeyboardEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { NodeId } from "../../src/schema.js";
import type { Kind, Tone } from "./marks.js";
import { clearArea } from "./clear.js";
import { CARD } from "./layout.js";
import { type Candidate, type Match, find } from "./match.js";
import "./finder.css";

/** One row of the finder: a piece's title, id, kind and status as the map shows them, and its status glyph. */
export type FinderItem = Candidate & {
  id: NodeId;
  kind: Kind;
  kindLabel: string;
  tone: Tone;
  status: string;
  icon: ReactNode;
  openable: boolean;
};

const MOD = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘" : "Ctrl";

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const JUMP_ZOOM = 1.25;

/**
 * Centres a piece's card in the part of the map the details panel leaves clear, and focuses it. A piece under a root
 * the filter hides first needs every root shown, which remounts the map and fits it to the window, so the centring
 * waits for the card to be on the map.
 */
export function useJump(shown: ReadonlySet<NodeId>, onShowAll: () => void): (id: NodeId) => void {
  const flow = useReactFlow();
  const [pending, setPending] = useState<NodeId | null>(null);
  useEffect(() => {
    if (pending === null || !shown.has(pending)) return;
    const frame = requestAnimationFrame(() => {
      setPending(null);
      const node = flow.getNode(pending);
      const map = document.querySelector(".react-flow")?.getBoundingClientRect();
      const area = clearArea();
      if (!node || !map || !area) return;
      const centre = { x: node.position.x + CARD.width / 2, y: node.position.y + CARD.height / 2 };
      const x = (area.left + area.right) / 2 - map.left - centre.x * JUMP_ZOOM;
      const y = (area.top + area.bottom) / 2 - map.top - centre.y * JUMP_ZOOM;
      void flow.setViewport({ x, y, zoom: JUMP_ZOOM }, { duration: reducedMotion() ? 0 : 400 }).then(() => {
        document.querySelector<HTMLElement>(`.react-flow__node[data-id="${pending}"]`)?.focus({ preventScroll: true });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [pending, shown, flow]);
  return (id) => {
    if (!shown.has(id)) onShowAll();
    setPending(id);
  };
}

/** The text with the matched characters marked, joined into runs so a matched word reads as one mark. */
function Marked({ text, at }: { text: string; at: readonly number[] }) {
  const hit = new Set(at);
  const runs: { text: string; hit: boolean }[] = [];
  Array.from(text).forEach((c, i) => {
    const last = runs.at(-1);
    if (last?.hit === hit.has(i)) last.text += c;
    else runs.push({ text: c, hit: hit.has(i) });
  });
  return runs.map((r, i) => (r.hit ? <mark key={i}>{r.text}</mark> : <Fragment key={i}>{r.text}</Fragment>));
}

type PanelProps = {
  items: readonly FinderItem[];
  onClose: () => void;
  onPick: (id: NodeId) => void;
  onOpen: (id: NodeId) => void;
  onDetails: (id: NodeId) => void;
};

function Panel({ items, onClose, onPick, onOpen, onDetails }: PanelProps) {
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<NodeId | null>(null);
  const matches = useMemo(() => find(items, query), [items, query]);
  // Tracked by id, so the row stays put when a live update reorders the list under it.
  const index = Math.max(0, matches.findIndex((m) => m.item.id === activeId));
  const active: Match<FinderItem> | undefined = matches[index];
  const base = useId();
  const optionId = (id: NodeId) => `${base}-${id}`;
  const activeOption = active && optionId(active.item.id);

  useEffect(() => {
    if (activeOption) document.getElementById(activeOption)?.scrollIntoView({ block: "nearest" });
  }, [activeOption]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const mod = event.ctrlKey || event.metaKey;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = matches[Math.min(matches.length - 1, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)))];
      if (next) setActiveId(next.item.id);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!active) return;
      if (mod && active.item.openable) onOpen(active.item.id);
      else if (event.shiftKey && !mod) onDetails(active.item.id);
      else onPick(active.item.id);
    } else if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "Tab") {
      event.preventDefault();
    }
  };

  const listId = `${base}-list`;
  return (
    <div className="finder" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="finder__panel" role="dialog" aria-modal="true" aria-label="Find a piece">
        <div className="finder__field">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="7" cy="7" r="4.75" />
            <path d="M10.5 10.5l3.75 3.75" />
          </svg>
          <input
            autoFocus
            role="combobox"
            aria-label="Find a piece by title or id"
            aria-expanded={matches.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={activeOption}
            placeholder="Find a piece by title or id"
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveId(null);
            }}
            onKeyDown={onKeyDown}
          />
          <kbd>Esc</kbd>
        </div>
        <ul className="finder__list" id={listId} role="listbox" aria-label="Pieces">
          {matches.map((m) => {
            const { id, title, kind, kindLabel, tone, status, icon } = m.item;
            const selected = m === active;
            return (
              <li
                key={id}
                id={optionId(id)}
                role="option"
                aria-selected={selected}
                aria-label={`${title}, ${kindLabel} ${id}, ${status}`}
                className={`finder__option kind--${kind} tone--${tone}`}
                onMouseMove={() => !selected && setActiveId(id)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPick(id)}
              >
                {icon}
                <span className="finder__title">
                  <Marked text={title} at={m.title} />
                </span>
                <span className="finder__status">{status}</span>
                <span className="finder__meta">
                  <span>{kindLabel}</span>
                  <span className="finder__id">
                    <Marked text={id} at={m.id} />
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
        {matches.length === 0 && (
          <p className="finder__empty">
            {items.length === 0 ? "This plan has no pieces yet." : `No piece matches “${query.trim()}”. Try a few letters of its title or its id.`}
          </p>
        )}
        <p className="finder__keys">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> move
          </span>
          <span>
            <kbd>Enter</kbd> show on the map
          </span>
          <span>
            <kbd>Shift</kbd>
            <kbd>Enter</kbd> details
          </span>
          {active?.item.openable && (
            <span>
              <kbd>{MOD}</kbd>
              <kbd>Enter</kbd> open its session
            </span>
          )}
        </p>
      </div>
    </div>
  );
}

type FinderProps = {
  items: readonly FinderItem[];
  /** The pieces whose cards are on the map now; the root filter hides the rest. */
  shown: ReadonlySet<NodeId>;
  onShowAll: () => void;
  onOpen: (id: NodeId) => void;
  onDetails: (id: NodeId) => void;
};

/** Ctrl-K or Cmd-K anywhere opens it; it closes on Esc, a click outside, or a second Ctrl-K, and gives focus back. */
export function Finder({ items, shown, onShowAll, onOpen, onDetails }: FinderProps) {
  const [open, setOpen] = useState(false);
  const isOpen = useRef(false);
  const back = useRef<HTMLElement | null>(null);
  const jump = useJump(shown, onShowAll);

  const show = (next: boolean) => {
    isOpen.current = next;
    setOpen(next);
  };
  const close = () => {
    show(false);
    back.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      if (isOpen.current) return close();
      back.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      show(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!open) return null;
  return (
    <Panel
      items={items}
      onClose={close}
      onPick={(id) => {
        show(false);
        jump(id);
      }}
      onOpen={(id) => {
        close();
        onOpen(id);
      }}
      onDetails={(id) => {
        close();
        if (!shown.has(id)) onShowAll();
        onDetails(id);
      }}
    />
  );
}
