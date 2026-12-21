/**
 * Chat user action hooks (`start`, `send`, `stop`, `end`, `checkpoint`) separated from `chat.ts`
 * so the main `useChat` hook and its polling/heartbeat orchestration remain concise.
 */
import type { useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback } from "react";
import {
  type ChatState,
  chatMessageSchema,
  type GeneratedPalette,
  type GenerationSelection,
} from "../generation/contract.ts";
import { paletteOf } from "../theme/schema.ts";
import type { ThemeDraft } from "../theme/tokens.ts";
import type { rpcContract } from "../themes/contract.ts";
import type { useEditorField } from "./store.ts";

const EMPTY_MESSAGE = "Write a message before sending.";
const NO_SESSION_MESSAGE = "There is no open conversation.";

/** First chat message; palette and request id are added by the hook. */
export type ChatStartRequest = {
  selection: GenerationSelection;
  accent: string | null;
  description: string | null;
};

/** The palette a user or agent turn would leave in the draft; fonts and name are never part of a checkpoint. */
export function applyAgentPalette(
  draft: ThemeDraft,
  palette: GeneratedPalette,
): ThemeDraft {
  return {
    ...draft,
    light: structuredClone(palette.light),
    dark: structuredClone(palette.dark),
  };
}

/** Null when the turn is missing or holds no palette, so a stale button cannot blank the draft. */
export function checkpointPalette(
  state: ChatState,
  turnIndex: number,
): GeneratedPalette | null {
  return state.kind === "open"
    ? (state.turns[turnIndex]?.palette ?? null)
    : null;
}

export type ChatActionsDeps = {
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>;
  guarded: (
    operation: string,
    id: string | null,
    call: () => Promise<ChatState>,
  ) => Promise<boolean>;
  sessionId: string | null;
  state: ChatState;
  draftRef: { current: ThemeDraft };
  sentPalette: { current: GeneratedPalette | null };
  setDraft: ReturnType<typeof useEditorField<"draft">>[1];
  setStarting: (value: boolean) => void;
  setHeld: (value: boolean) => void;
  setError: (value: string | null) => void;
};

/** Chat command callbacks wired to the guarded serial ticket flow in `useChat`. */
export function useChatActions(deps: ChatActionsDeps) {
  const {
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
  } = deps;

  const start = useCallback(
    async (input: ChatStartRequest) => {
      setStarting(true);
      setHeld(false);
      const palette = paletteOf(draftRef.current);
      sentPalette.current = structuredClone(palette);
      try {
        return await guarded("start", null, () =>
          rpc.call("chatStart", {
            requestId: crypto.randomUUID(),
            selection: input.selection,
            accent: input.accent,
            description: input.description,
            palette,
          }),
        );
      } finally {
        setStarting(false);
      }
    },
    [rpc, guarded, draftRef, sentPalette, setStarting, setHeld],
  );
  const send = useCallback(
    (text: string) => {
      const message = chatMessageSchema.safeParse(text);
      if (!message.success || sessionId === null) {
        setError(sessionId === null ? NO_SESSION_MESSAGE : EMPTY_MESSAGE);
        return Promise.resolve(false);
      }
      setHeld(false);
      const palette = paletteOf(draftRef.current);
      sentPalette.current = structuredClone(palette);
      return guarded("send", sessionId, () =>
        rpc.call("chatSend", {
          sessionId,
          requestId: crypto.randomUUID(),
          text: message.data,
          palette,
        }),
      );
    },
    [rpc, guarded, sessionId, draftRef, sentPalette, setError, setHeld],
  );
  const stop = useCallback(() => {
    if (sessionId === null) return Promise.resolve(false);
    return guarded("stop", sessionId, () =>
      rpc.call("chatStop", { sessionId }),
    );
  }, [rpc, guarded, sessionId]);
  const end = useCallback(() => {
    if (sessionId === null) return Promise.resolve(false);
    setHeld(false);
    return guarded("end", sessionId, () => rpc.call("chatEnd", { sessionId }));
  }, [rpc, guarded, sessionId, setHeld]);
  const checkpoint = useCallback(
    (turnIndex: number) => {
      const palette = checkpointPalette(state, turnIndex);
      if (palette === null) return;
      setHeld(false);
      setDraft((value) => applyAgentPalette(value, palette));
    },
    [state, setDraft, setHeld],
  );

  return { start, send, stop, end, checkpoint };
}

// Keep TypeScript file self-contained with zero unused re-exports.
