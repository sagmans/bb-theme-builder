/**
 * Keeps one bb agent thread open per AI chat so the user can refine a theme with follow-up messages.
 * The record lives in plugin kv so a page reload restores the chat; the sweeper and `close()` end sessions
 * so no agent thread outlives its page (deny by default: a session that is not proven alive is ended).
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { BbPluginApi, PluginKvStorage } from "@get-bb/plugin-sdk";
import { createSerialExecutor } from "../shared/serial.ts";
import { samePalette } from "../theme/schema.ts";
import {
  type ChatSendInput,
  type ChatStartInput,
  type ChatState,
  type GeneratedPalette,
  IDLE_MS,
  PAGE_CLOSED_MS,
  PING_INTERVAL_MS,
} from "./contract.ts";
import { chatFollowUpPrompt, chatOpeningPrompt } from "./palette.ts";
import {
  ChatSessionError,
  createRecordStore,
  type Deliver,
  failureCode,
  MESSAGES,
  type RecordStore,
  type SessionContext,
  type SessionMemory,
  type SessionRecord,
} from "./session-store.ts";
import { createTurnRunner, type TurnRunner } from "./session-turns.ts";
import { sendChatMessage, stopThread } from "./thread.ts";
import { settleWithin } from "./timeouts.ts";

// Shown as the user's line when the first message has only an accent and no brief.
const NO_BRIEF_TEXT = "Create a theme.";
// Bounds how long disposal and Stop wait for a turn task that the SDK may not abort promptly.
const SETTLE_TIMEOUT_MS = 15_000;

type SessionDeps = {
  context: SessionContext;
  store: RecordStore;
  runner: TurnRunner;
};

function startChatSession(
  deps: SessionDeps,
  input: ChatStartInput,
): Promise<ChatState> {
  const { context, store, runner } = deps;
  store.ensureOpen();
  return context.serial.run(async () => {
    const previous = await store.load();
    if (previous?.lastRequestId === input.requestId) return store.state();
    await store.endCurrent("replaced");
    const at = context.now();
    const next: SessionRecord = {
      sessionId: randomUUID(),
      threadId: null,
      selection: input.selection,
      accent: input.accent,
      // The Randomize palette the user asked to refine is kept on their line, like a hand edit.
      turns: [
        store.chatTurn(
          "user",
          input.description ?? NO_BRIEF_TEXT,
          input.palette,
        ),
      ],
      lastAgentPalette: null,
      lastRequestId: input.requestId,
      pendingRequestId: null,
      contextDirty: false,
      lastActivityAt: at,
      lastPingAt: at,
    };
    const prompt = chatOpeningPrompt(
      input.accent,
      input.requestId,
      input.description,
      input.palette,
    );
    return runner.beginTurn(
      next,
      input.requestId,
      runner.spawnDelivery(next, prompt),
    );
  });
}

function buildFollowUpDelivery(
  deps: SessionDeps,
  current: SessionRecord,
  input: ChatSendInput,
  handEdit: GeneratedPalette | null,
): Deliver {
  const { threadId } = current;
  // A failed first spawn left no thread; this message opens one, starting from the draft the user sees.
  if (threadId === null)
    return deps.runner.spawnDelivery(
      current,
      chatOpeningPrompt(
        current.accent,
        input.requestId,
        input.text,
        input.palette,
      ),
    );
  return async (signal) => {
    await sendChatMessage(
      deps.context.bb,
      threadId,
      chatFollowUpPrompt(input.requestId, input.text, handEdit),
      signal,
    );
    return threadId;
  };
}

function sendChatTurn(
  deps: SessionDeps,
  input: ChatSendInput,
): Promise<ChatState> {
  const { context, store, runner } = deps;
  store.ensureOpen();
  return context.serial.run(async () => {
    const current = await store.requireSession(input.sessionId);
    if (current.lastRequestId === input.requestId) return store.state();
    if (context.memory.turn?.sessionId === current.sessionId)
      throw new ChatSessionError("BUSY", MESSAGES.busy);
    const edited =
      current.lastAgentPalette !== null &&
      !samePalette(current.lastAgentPalette, input.palette);
    const handEdit = current.contextDirty || edited ? input.palette : null;
    const next: SessionRecord = {
      ...current,
      turns: [...current.turns, store.chatTurn("user", input.text, handEdit)],
      lastActivityAt: context.now(),
    };
    const deliver = buildFollowUpDelivery(deps, current, input, handEdit);
    return runner.beginTurn(next, input.requestId, deliver);
  });
}

async function stopChatTurn(
  deps: SessionDeps,
  sessionId: string,
): Promise<ChatState> {
  const { context, store } = deps;
  store.ensureOpen();
  const current = await context.serial.run(() =>
    store.requireSession(sessionId),
  );
  const entry = context.memory.turn;
  if (entry?.sessionId === sessionId) {
    entry.stopped = true;
    entry.controller.abort();
    if (current.threadId !== null)
      await stopThread(context.bb, context.threads, current.threadId, {
        sessionId,
      });
    await settleWithin(entry.task, SETTLE_TIMEOUT_MS);
  }
  return context.serial.run(async () => store.state());
}

function pingChatSession(
  deps: SessionDeps,
  sessionId: string,
): Promise<{ alive: boolean }> {
  const { context, store } = deps;
  store.ensureOpen();
  return context.serial.run(async () => {
    const current = await store.load();
    if (current?.sessionId !== sessionId) return { alive: false };
    context.memory.record = await store.persist({
      ...current,
      lastPingAt: context.now(),
    });
    return { alive: true };
  });
}

function sweepChatSession(deps: SessionDeps): Promise<void> {
  const { context, store } = deps;
  store.ensureOpen();
  return context.serial.run(async () => {
    const current = await store.load();
    if (current === null) return;
    const at = context.now();
    if (at - current.lastPingAt > PAGE_CLOSED_MS)
      await store.endCurrent("page_closed");
    else if (at - current.lastActivityAt > IDLE_MS)
      await store.endCurrent("idle");
  });
}

async function closeChatSessions(deps: SessionDeps): Promise<void> {
  const { context, store } = deps;
  const { memory, serial } = context;
  if (memory.closed) return;
  memory.closed = true;
  const entry = memory.turn;
  try {
    await serial.run(async () => {
      await store.load();
      await store.endCurrent("dispose");
    });
  } finally {
    await serial.close();
    if (entry !== null) await settleWithin(entry.task, SETTLE_TIMEOUT_MS);
  }
}

/**
 * Owns the single chat session of this plugin install. Every state change runs through one serial queue;
 * agent turns run outside it and re-enter it only to record their outcome, so Stop and end never wait on a turn.
 * Changes are built as a new record, persisted, and only then assigned, so a failed write leaves memory and kv agreeing.
 */
export function createChatSessions(
  bb: BbPluginApi,
  kv: PluginKvStorage,
  now: () => number = Date.now,
) {
  // Captured cleanup methods remain usable after BB invalidates fresh SDK access during disposal.
  const threads = bb.sdk.threads;
  const serial = createSerialExecutor();
  const memory: SessionMemory = {
    record: null,
    loaded: false,
    turn: null,
    error: null,
    closed: false,
  };
  const context: SessionContext = { bb, kv, now, threads, serial, memory };
  const store = createRecordStore(context);
  const runner = createTurnRunner(context, store);
  const deps: SessionDeps = { context, store, runner };

  return {
    /** Ends any open chat and starts a new one; a retried request with the same ID returns the existing chat. */
    start: (input: ChatStartInput) => startChatSession(deps, input),
    /** Sends a follow-up; the draft palette rides along when it differs from the agent's last reply or the thread context diverged. */
    send: (input: ChatSendInput) => sendChatTurn(deps, input),
    /** Current chat for the page; also how a reload restores the transcript. */
    get: () => {
      store.ensureOpen();
      return serial.run(async () => {
        await store.load();
        return store.state();
      });
    },
    /** Stops the running turn and keeps the session, so the user can send another message. */
    stop: ({ sessionId }: { sessionId: string }) =>
      stopChatTurn(deps, sessionId),
    /** Ends the chat (stop + archive the thread, drop the record); ending an unknown session is a no-op. */
    end: ({ sessionId }: { sessionId: string }) => {
      store.ensureOpen();
      return serial.run(async () => {
        if ((await store.load())?.sessionId === sessionId)
          await store.endCurrent("user");
        return { kind: "none" as const };
      });
    },
    /** Heartbeat from the open page; a missing heartbeat lets the sweeper end the chat. */
    ping: ({ sessionId }: { sessionId: string }) =>
      pingChatSession(deps, sessionId),
    /** Ends a chat whose page stopped pinging or whose user stopped writing; run on start and on every ping interval. */
    sweep: () => sweepChatSession(deps),
    /** Disposal: ends the chat so no agent thread outlives the plugin, then waits a bounded time for the turn task. */
    close: () => closeChatSessions(deps),
  };
}

/** Chat session manager as wired into the server. */
export type ChatSessions = ReturnType<typeof createChatSessions>;

/**
 * Background service that sweeps at once (so sessions left past their limits by a restart are archived on start)
 * and then on every ping interval. One failed pass is logged, not thrown, so it cannot crash-loop the service.
 */
export function chatSweeperService(bb: BbPluginApi, chat: ChatSessions) {
  return {
    async start(signal: AbortSignal) {
      while (!signal.aborted) {
        try {
          await chat.sweep();
        } catch (cause) {
          bb.log.warn(
            JSON.stringify({
              event: "chat_sweep_failed",
              operation: "sweep",
              code: failureCode(cause, false),
            }),
          );
        }
        // Abort ends the wait early; the loop condition then exits, so the rejection carries no failure.
        await delay(PING_INTERVAL_MS, undefined, { signal }).catch(
          () => undefined,
        );
      }
    },
  };
}
