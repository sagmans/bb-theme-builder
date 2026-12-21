/**
 * Agent turn lifecycle for a chat session: attach newly spawned threads, deliver one turn with timeout
 * compensation, and settle outcomes back inside the serial queue without blocking Stop or close.
 */
import type { ChatState } from "./contract.ts";
import { TURN_TIMEOUT_MS } from "./contract.ts";
import type { ParsedReply } from "./palette.ts";
import {
  ChatSessionError,
  type Deliver,
  failureCode,
  failureMessage,
  MESSAGES,
  type RecordStore,
  type SessionContext,
  type SessionRecord,
  type Turn,
} from "./session-store.ts";
import {
  awaitTurn,
  cleanupThread,
  spawnChatThread,
  stopThread,
} from "./thread.ts";

type TurnOutcome =
  | { ok: true; reply: ParsedReply }
  | { ok: false; message: string };

// Records the thread ID only if the session still exists and the write succeeds; otherwise the fresh thread is compensated at once.
async function attachSessionThread(
  context: SessionContext,
  store: RecordStore,
  sessionId: string,
  threadId: string,
): Promise<void> {
  const { bb, threads, serial, memory } = context;
  let attached: boolean;
  try {
    attached = await serial.run(async () => {
      if (memory.record?.sessionId !== sessionId) return false;
      memory.record = await store.persist({ ...memory.record, threadId });
      return true;
    });
  } catch (cause) {
    // The record never referenced this thread, so archiving it cannot strand the session.
    await cleanupThread(bb, threads, threadId, false, { sessionId });
    throw cause;
  }
  if (attached) return;
  await cleanupThread(bb, threads, threadId, false, { sessionId });
  throw new ChatSessionError("MISSING", MESSAGES.missing);
}

// Delivers and awaits one turn. A failure that was not a user stop or session end also stops the thread, so it
// cannot keep working past the deadline or leave a pending permission request that would fail every later send.
async function runSessionTurn(
  context: SessionContext,
  store: RecordStore,
  entry: Turn,
  current: SessionRecord,
  requestId: string,
  deliver: Deliver,
): Promise<TurnOutcome> {
  const { bb, now, threads } = context;
  const deadline = AbortSignal.timeout(TURN_TIMEOUT_MS);
  const signal = AbortSignal.any([entry.controller.signal, deadline]);
  const started = now();
  let threadId = current.threadId;
  try {
    threadId = await deliver(signal);
    const reply = await awaitTurn(
      bb,
      threadId,
      requestId,
      current.accent,
      signal,
    );
    return { ok: true, reply };
  } catch (cause) {
    const cancelled = entry.controller.signal.aborted;
    const timedOut = deadline.aborted && !cancelled;
    if (!cancelled) {
      store.log("warn", {
        event: "chat_turn_failed",
        operation: "turn",
        sessionId: entry.sessionId,
        threadId,
        elapsedMs: now() - started,
        code: failureCode(cause, timedOut),
      });
      if (threadId !== null)
        await stopThread(bb, threads, threadId, {
          sessionId: entry.sessionId,
        });
    }
    return {
      ok: false,
      message: failureMessage(entry.stopped, timedOut, cause),
    };
  }
}

// Applies a turn outcome only if this turn is still the session's current one; a stale or ended turn changes nothing.
async function finishSessionTurn(
  context: SessionContext,
  store: RecordStore,
  entry: Turn,
  outcome: TurnOutcome,
): Promise<void> {
  const { serial, memory } = context;
  await serial.run(async () => {
    if (memory.turn !== entry) return;
    memory.turn = null;
    if (memory.record?.sessionId !== entry.sessionId) return;
    const base = { ...memory.record, pendingRequestId: null };
    const next: SessionRecord = outcome.ok
      ? {
          ...base,
          turns: [
            ...base.turns,
            store.chatTurn(
              "agent",
              outcome.reply.summary,
              outcome.reply.palette,
            ),
          ],
          lastAgentPalette: outcome.reply.palette,
          contextDirty: false,
        }
      : { ...base, contextDirty: true };
    try {
      memory.record = await store.persist(next);
      memory.error = outcome.ok ? null : outcome.message;
    } catch (cause) {
      memory.error = MESSAGES.storage;
      throw cause;
    }
  });
}

function logSettleFailure(
  context: SessionContext,
  store: RecordStore,
  sessionId: string,
  cause: unknown,
) {
  // A closed queue means disposal already ended the session; anything else lost a turn and must be visible.
  if (context.memory.closed) return;
  store.log("warn", {
    event: "chat_turn_settle_failed",
    operation: "settle",
    sessionId,
    code: failureCode(cause, false),
  });
}

// Shared by start and send: persist the user's line with the turn marked pending, then run the turn in the
// background; the RPC returns the running state at once and the page polls `get`.
async function beginSessionTurn(
  context: SessionContext,
  store: RecordStore,
  next: SessionRecord,
  requestId: string,
  deliver: Deliver,
): Promise<ChatState> {
  const { memory } = context;
  const current = await store.persist({
    ...next,
    lastRequestId: requestId,
    pendingRequestId: requestId,
  });
  memory.record = current;
  memory.error = null;
  const entry: Turn = {
    sessionId: current.sessionId,
    controller: new AbortController(),
    task: Promise.resolve(),
    stopped: false,
  };
  memory.turn = entry;
  entry.task = runSessionTurn(
    context,
    store,
    entry,
    current,
    requestId,
    deliver,
  )
    .then((outcome) => finishSessionTurn(context, store, entry, outcome))
    .catch((cause) => logSettleFailure(context, store, entry.sessionId, cause));
  return store.state();
}

/**
 * Agent turn lifecycle for one chat manager: spawn or reuse the thread, run the turn outside the serial queue,
 * and record its outcome back inside it. Shares the caller's `SessionContext`, so a Stop or end seen by the
 * API is the same state the running turn checks.
 */
export function createTurnRunner(context: SessionContext, store: RecordStore) {
  function spawnDelivery(current: SessionRecord, prompt: string): Deliver {
    const { sessionId, selection } = current;
    return async (signal) => {
      const threadId = await spawnChatThread(
        context.bb,
        { selection },
        prompt,
        signal,
      );
      await attachSessionThread(context, store, sessionId, threadId);
      return threadId;
    };
  }

  return {
    spawnDelivery,
    beginTurn: (next: SessionRecord, requestId: string, deliver: Deliver) =>
      beginSessionTurn(context, store, next, requestId, deliver),
  };
}

/** Turn orchestration helpers consumed by the public chat session API. */
export type TurnRunner = ReturnType<typeof createTurnRunner>;
