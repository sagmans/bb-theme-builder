import { useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CHAT_ENDED_MESSAGE,
  type ChatState,
  type ChatTurn,
  type GeneratedPalette,
  PING_INTERVAL_MS,
  POLL_INTERVAL_MS,
} from "../generation/contract.ts";
import { describeError } from "../shared/describe-error.ts";
import { paletteOf, samePalette } from "../theme/schema.ts";
import type { ThemeDraft } from "../theme/tokens.ts";
import type { rpcContract } from "../themes/contract.ts";
import { applyAgentPalette, useChatActions } from "./chat-actions.ts";
import { LOG_PREFIX } from "./log.ts";
import { useEditorField } from "./store.ts";

const NO_CHAT: ChatState = { kind: "none" };

/** Carries the failed operation, session, and cause so a log line explains itself; never includes prompt text. */
export class ChatError extends Error {
  readonly operation: string;
  readonly sessionId: string | null;
  constructor(operation: string, sessionId: string | null, cause: unknown) {
    super(`Chat ${operation} failed`, { cause });
    this.name = "ChatError";
    this.operation = operation;
    this.sessionId = sessionId;
  }
}

/** Identity of the newest turn already shown; `at` plus role, because the server drops old turns at the cap and an index or count would then drift. */
export type TurnMark = { at: string; role: ChatTurn["role"] };

/** Index of the first turn after the mark; when the marked turn was dropped, falls back to timestamps (ISO strings order by time). */
function firstUnseenIndex(turns: ChatTurn[], mark: TurnMark | null): number {
  if (mark === null) return 0;
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    if (turn?.at === mark.at && turn.role === mark.role) return index + 1;
  }
  const later = turns.findIndex((turn) => turn.at > mark.at);
  return later === -1 ? turns.length : later;
}

/** Mark of the newest turn, or null for an empty history. */
export function lastMark(turns: ChatTurn[]): TurnMark | null {
  const turn = turns[turns.length - 1];
  return turn === undefined ? null : { at: turn.at, role: turn.role };
}

/** Newest agent palette among turns after the mark, so a poll that delivers two replies still lands on the last one. */
export function latestUnseenAgentPalette(
  turns: ChatTurn[],
  mark: TurnMark | null,
): GeneratedPalette | null {
  const first = firstUnseenIndex(turns, mark);
  for (let index = turns.length - 1; index >= first; index--) {
    const turn = turns[index];
    if (turn?.role === "agent" && turn.palette !== null) return turn.palette;
  }
  return null;
}

/** Fallback for send/stop, which fail with one fixed message on an ended session; ping reports liveness as a typed result instead. */
export function isSessionGone(cause: unknown): boolean {
  return describeError(cause).includes(CHAT_ENDED_MESSAGE);
}

/** Watermark of what the draft already reflects, per session. */
export type Seen = { sessionId: string; mark: TurnMark | null };

/**
 * Turns the watermark and a new server state into the next watermark. It
 * only moves to a newer turn within a session, so a late response can never
 * make an old reply look new again.
 */
export function nextSeen(previous: Seen, next: ChatState): Seen {
  if (next.kind === "none") return { sessionId: "", mark: null };
  const known = previous.sessionId === next.sessionId ? previous.mark : null;
  return { sessionId: next.sessionId, mark: lastMark(next.turns) ?? known };
}

/** What `useChat` returns; the page holds one and hands it to the AI tab so the session outlives tab switches. */
export type Chat = ReturnType<typeof useChat>;

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

/**
 * Polling, heartbeat, and initial hydration effects for `useChat`. Kept apart
 * from action callbacks so each hook stays concise and readable.
 */
function useChatEffects({
  rpc,
  running,
  sessionId,
  issued,
  seen,
  adopt,
  fail,
  setLoaded,
}: {
  rpc: Rpc;
  running: boolean;
  sessionId: string | null;
  issued: { current: number };
  seen: { current: Seen };
  adopt: (ticket: number, next: ChatState, replay: boolean) => void;
  fail: (
    ticket: number,
    operation: string,
    id: string | null,
    cause: unknown,
  ) => void;
  setLoaded: (value: boolean) => void;
}) {
  // A reload mid-conversation reattaches to the server session; its history is shown but never replayed into the draft.
  useEffect(() => {
    let active = true;
    const ticket = ++issued.current;
    void rpc.call("chatGet", {}).then(
      (value) => {
        if (!active) return;
        adopt(ticket, value, false);
        setLoaded(true);
      },
      (cause) => {
        if (!active) return;
        fail(ticket, "get", null, cause);
        setLoaded(true);
      },
    );
    return () => {
      active = false;
    };
  }, [rpc, issued, adopt, fail, setLoaded]);

  // Chained timeouts rather than an interval so a slow poll can never overlap the next one.
  useEffect(() => {
    if (!running) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let active = true;
    const tick = () => {
      timer = setTimeout(async () => {
        const ticket = ++issued.current;
        try {
          const next = await rpc.call("chatGet", {});
          if (active) adopt(ticket, next, true);
        } catch (cause) {
          if (active) fail(ticket, "poll", sessionId, cause);
        }
        if (active) tick();
      }, POLL_INTERVAL_MS);
    };
    tick();
    return () => {
      active = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, [rpc, issued, adopt, fail, running, sessionId]);

  // Without pings the server treats the page as closed and ends the session to avoid an orphan agent thread.
  useEffect(() => {
    if (sessionId === null) return;
    const timer = setInterval(() => {
      const ticket = ++issued.current;
      void rpc.call("chatPing", { sessionId }).then(
        (result) => {
          // Only the session that was pinged may be closed; a late answer must not close a newer chat.
          if (!result.alive && seen.current.sessionId === sessionId)
            adopt(ticket, NO_CHAT, true);
        },
        (cause) => fail(ticket, "ping", sessionId, cause),
      );
    }, PING_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [rpc, issued, seen, adopt, fail, sessionId]);
}

function applyReceivedPalette(
  next: Extract<ChatState, { kind: "open" }>,
  seen: { current: Seen },
  sentPalette: { current: GeneratedPalette | null },
  draftRef: { current: ThemeDraft },
  setDraft: ReturnType<typeof useEditorField<"draft">>[1],
  setHeld: (held: boolean) => void,
  replay: boolean,
) {
  const known =
    seen.current.sessionId === next.sessionId ? seen.current.mark : null;
  const palette = latestUnseenAgentPalette(
    next.turns,
    replay ? known : lastMark(next.turns),
  );
  if (palette === null) return;
  const sent = sentPalette.current;
  if (sent === null || samePalette(draftRef.current, sent)) {
    draftRef.current = applyAgentPalette(draftRef.current, palette);
    sentPalette.current = paletteOf(draftRef.current);
    setDraft((value) => applyAgentPalette(value, palette));
    setHeld(false);
  } else {
    setHeld(true);
  }
}

type ChatGuardsDeps = {
  issued: { current: number };
  applied: { current: number };
  seen: { current: Seen };
  sentPalette: { current: GeneratedPalette | null };
  draftRef: { current: ThemeDraft };
  setDraft: ReturnType<typeof useEditorField<"draft">>[1];
  setHeld: (value: boolean) => void;
  setState: (value: ChatState) => void;
  setError: (value: string | null) => void;
};

function useChatGuards(deps: ChatGuardsDeps) {
  const {
    issued,
    applied,
    seen,
    sentPalette,
    draftRef,
    setDraft,
    setHeld,
    setState,
    setError,
  } = deps;

  const adopt = useCallback(
    (ticket: number, next: ChatState, replay: boolean) => {
      if (ticket < applied.current) return;
      applied.current = ticket;
      if (next.kind === "none" || next.sessionId !== seen.current.sessionId) {
        setHeld(false);
        if (next.kind === "none") sentPalette.current = null;
      }
      if (next.kind === "open") {
        applyReceivedPalette(
          next,
          seen,
          sentPalette,
          draftRef,
          setDraft,
          setHeld,
          replay,
        );
      }
      seen.current = nextSeen(seen.current, next);
      setState(next);
    },
    [applied, seen, sentPalette, draftRef, setDraft, setHeld, setState],
  );

  const fail = useCallback(
    (ticket: number, operation: string, id: string | null, cause: unknown) => {
      if (ticket < applied.current) return;
      const failure = new ChatError(operation, id, cause);
      console.warn(`${LOG_PREFIX} chat operation failed`, {
        operation: failure.operation,
        sessionId: failure.sessionId,
        cause: describeError(cause),
      });
      setError(describeError(cause));
      if (isSessionGone(cause)) adopt(ticket, NO_CHAT, true);
    },
    [applied, setError, adopt],
  );

  const guarded = useCallback(
    async (
      operation: string,
      id: string | null,
      call: () => Promise<ChatState>,
    ): Promise<boolean> => {
      const ticket = ++issued.current;
      setError(null);
      try {
        adopt(ticket, await call(), true);
        return true;
      } catch (cause) {
        fail(ticket, operation, id, cause);
        return false;
      }
    },
    [issued, setError, adopt, fail],
  );

  return { adopt, fail, guarded };
}

/**
 * One agent conversation that refines the draft. The server owns the session,
 * so the page only mirrors it, polls while a turn runs, and keeps it alive.
 */
export function useChat() {
  const rpc = useRpc<typeof rpcContract>();
  const [draft, setDraft] = useEditorField("draft");
  const [state, setState] = useState<ChatState>(NO_CHAT);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [starting, setStarting] = useState(false);
  const seen = useRef<Seen>({ sessionId: "", mark: null });
  const issued = useRef(0);
  const applied = useRef(0);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const sentPalette = useRef<GeneratedPalette | null>(null);
  const [held, setHeld] = useState(false);
  const sessionId = state.kind === "open" ? state.sessionId : null;
  const running = state.kind === "open" && state.running;

  const { adopt, fail, guarded } = useChatGuards({
    issued,
    applied,
    seen,
    sentPalette,
    draftRef,
    setDraft,
    setHeld,
    setState,
    setError,
  });

  useChatEffects({
    rpc,
    running,
    sessionId,
    issued,
    seen,
    adopt,
    fail,
    setLoaded,
  });

  const actions = useChatActions({
    rpc,
    guarded,
    sessionId,
    state,
    draftRef,
    sentPalette,
    setDraft,
    setStarting,
    setHeld,
    setError,
  });

  return { state, error, loaded, starting, held, ...actions };
}
