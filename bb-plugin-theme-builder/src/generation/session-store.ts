/**
 * Record persistence and agent turn orchestration for a chat session.
 * Split from `session.ts` so storage recovery, turn lifecycle, and public RPC handlers stay concise and reviewable.
 */
import type { BbPluginApi, PluginKvStorage } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { createSerialExecutor } from "../shared/serial.ts";
import { idSchema } from "../theme/schema.ts";
import { upgradeSessionPalettes } from "../theme/sidebar.ts";
import {
  accentSchema,
  CHAT_ENDED_MESSAGE,
  type ChatState,
  type ChatTurn,
  chatTurnSchema,
  type GeneratedPalette,
  generatedPaletteSchema,
  MAX_CHAT_TURNS,
  selectionSchema,
} from "./contract.ts";
import { InvalidReplyError } from "./palette.ts";
import { ChatTurnError, cleanupThread, stopThread } from "./thread.ts";
import { withTimeout } from "./timeouts.ts";

// Versioned so a future record shape can migrate instead of misreading old rows.
const SESSION_KEY = "chat-session.v1";
// kv rows are capped at 256KB; staying well below leaves headroom for storage encoding.
const MAX_RECORD_BYTES = 192 * 1024;
// kv is local, so a call slower than this is hung; failing it frees the serial queue for every other chat RPC.
const KV_TIMEOUT_MS = 5_000;
const CORRUPT_RECORD = "chat_session_corrupt";

// User-facing texts in one place, so wording stays consistent and reviewable.
export const MESSAGES = {
  stopped: "Stopped. Send a message to continue.",
  timedOut: "The agent took too long. Send your message again.",
  failed:
    "The agent is unavailable. Check that the selected provider is signed in, then try again.",
  interrupted: "The last message was interrupted. Send it again.",
  missing: CHAT_ENDED_MESSAGE,
  busy: "The agent is still answering. Wait for it or press Stop.",
  closed: "Theme Builder is reloading. Reload the page and try again.",
  tooLarge: "The chat is too large to save. Start a new chat.",
  storage: "Theme Builder could not save the chat. Try again.",
} as const;

/** Reasons a chat operation is refused; `code` is safe to log and the message is safe to show. */
export class ChatSessionError extends Error {
  // A field rather than a parameter property, which Node's type stripping cannot run.
  readonly code:
    | "STORAGE_FAILED"
    | "MISSING"
    | "BUSY"
    | "CLOSED"
    | "TOO_LARGE"
    | "STORAGE_TIMEOUT";
  constructor(
    code: ChatSessionError["code"],
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ChatSessionError";
    this.code = code;
  }
}

const sessionRecordSchema = z.strictObject({
  sessionId: idSchema,
  // Null until the spawn returns, or after a failed spawn; the next message then spawns again.
  threadId: z.string().min(1).nullable(),
  selection: selectionSchema,
  accent: accentSchema.nullable(),
  turns: z.array(chatTurnSchema).max(MAX_CHAT_TURNS),
  lastAgentPalette: generatedPaletteSchema.nullable(),
  // Makes start/send idempotent when the page retries a request it never saw answered.
  lastRequestId: idSchema,
  // Set while a turn runs; finding it on load means a restart cut the turn off.
  pendingRequestId: idSchema.nullable(),
  // The thread may hold a palette the user never received (failed, stopped, or cut-off turn), so the next message must restate the draft.
  contextDirty: z.boolean(),
  lastActivityAt: z.number(),
  lastPingAt: z.number(),
});

// Loose shape used only to compensate the thread of a row that failed validation.
const threadReferenceSchema = z.object({ threadId: z.string().min(1) });

export type SessionRecord = z.infer<typeof sessionRecordSchema>;

export type Turn = {
  sessionId: string;
  controller: AbortController;
  task: Promise<void>;
  stopped: boolean;
};

export type Deliver = (signal: AbortSignal) => Promise<string>;

/**
 * Mutable state of one chat manager. It lives in a single object shared by reference, so the record store,
 * the turn runner, and the public API always read and write the same values and no copy can drift.
 */
export type SessionMemory = {
  record: SessionRecord | null;
  loaded: boolean;
  turn: Turn | null;
  error: string | null;
  closed: boolean;
};

/** Everything the parts of one chat manager share: its dependencies, the one serial queue, and the one state holder. */
export type SessionContext = {
  bb: BbPluginApi;
  kv: PluginKvStorage;
  now: () => number;
  threads: BbPluginApi["sdk"]["threads"];
  serial: ReturnType<typeof createSerialExecutor>;
  memory: SessionMemory;
};

function recordBytes(record: SessionRecord): number {
  return new TextEncoder().encode(JSON.stringify(record)).byteLength;
}

/** Map thrown turn or session failures to bounded safe log codes without exposing prompt/upstream strings. */
export function failureCode(cause: unknown, timedOut: boolean): string {
  if (timedOut) return "TURN_TIMEOUT";
  if (cause instanceof InvalidReplyError) return "INVALID_REPLY";
  if (cause instanceof ChatTurnError || cause instanceof ChatSessionError)
    return cause.code;
  return "SDK_REJECTED";
}

/** Format a safe user-facing turn failure message without leaking internal driver text. */
export function failureMessage(
  stopped: boolean,
  timedOut: boolean,
  cause: unknown,
): string {
  if (stopped) return MESSAGES.stopped;
  if (timedOut) return MESSAGES.timedOut;
  if (cause instanceof InvalidReplyError || cause instanceof ChatSessionError)
    return cause.message;
  return MESSAGES.failed;
}

// A hung storage call fails fast instead of blocking the serial queue that every chat RPC and the sweeper share;
// any storage failure becomes a domain error (cause kept) so the page shows a save message, not raw driver text.
async function boundedKv<T>(promise: Promise<T>): Promise<T> {
  try {
    return await withTimeout(
      promise,
      KV_TIMEOUT_MS,
      () => new ChatSessionError("STORAGE_TIMEOUT", MESSAGES.storage),
    );
  } catch (cause) {
    if (cause instanceof ChatSessionError) throw cause;
    throw new ChatSessionError("STORAGE_FAILED", MESSAGES.storage, { cause });
  }
}

function logSession(
  bb: BbPluginApi,
  level: "info" | "warn",
  fields: Record<string, unknown>,
) {
  bb.log[level](JSON.stringify(fields));
}

function buildChatTurn(
  now: () => number,
  role: ChatTurn["role"],
  text: string,
  palette: GeneratedPalette | null,
): ChatTurn {
  return { role, text, palette, at: new Date(now()).toISOString() };
}

/**
 * Writes `next` and returns the stored copy. The size loop is a fail-closed guard: 40 full-palette turns measure
 * about 39KB, so it trips only if token or text caps grow; it drops the oldest turns so the newest checkpoints
 * survive, and TOO_LARGE refuses the write rather than letting kv reject a row mid-session.
 */
async function persistSessionRecord(
  kv: PluginKvStorage,
  next: SessionRecord,
): Promise<SessionRecord> {
  const fitted = { ...next, turns: next.turns.slice(-MAX_CHAT_TURNS) };
  while (recordBytes(fitted) > MAX_RECORD_BYTES && fitted.turns.length > 0)
    fitted.turns.shift();
  if (recordBytes(fitted) > MAX_RECORD_BYTES)
    throw new ChatSessionError("TOO_LARGE", MESSAGES.tooLarge);
  await boundedKv(kv.set(SESSION_KEY, fitted));
  return fitted;
}

// A restart cut the last turn off: stop whatever the thread still runs, and mark its context as diverged.
async function recoverInterruptedTurn(
  context: SessionContext,
  found: SessionRecord,
) {
  const { bb, kv, threads, memory } = context;
  if (found.threadId !== null)
    await stopThread(bb, threads, found.threadId, {
      sessionId: found.sessionId,
    });
  memory.record = await persistSessionRecord(kv, {
    ...found,
    pendingRequestId: null,
    contextDirty: true,
  });
  memory.error = MESSAGES.interrupted;
  logSession(bb, "warn", {
    event: "chat_turn_interrupted",
    operation: "load",
    sessionId: found.sessionId,
    threadId: found.threadId,
  });
}

// A corrupt row is dropped after compensating its thread, so a bad write can never wedge the chat.
async function loadSessionRecord(
  context: SessionContext,
): Promise<SessionRecord | null> {
  const { bb, kv, threads, memory } = context;
  if (memory.loaded) return memory.record;
  const value = await boundedKv(kv.get<unknown>(SESSION_KEY));
  if (value !== undefined) {
    const parsed = sessionRecordSchema.safeParse(upgradeSessionPalettes(value));
    if (!parsed.success) {
      const reference = threadReferenceSchema.safeParse(value);
      const threadId = reference.success ? reference.data.threadId : null;
      logSession(bb, "warn", {
        event: CORRUPT_RECORD,
        operation: "load",
        threadId,
      });
      if (threadId !== null) await cleanupThread(bb, threads, threadId, false);
      await boundedKv(kv.delete(SESSION_KEY));
    } else if (parsed.data.pendingRequestId !== null)
      await recoverInterruptedTurn(context, parsed.data);
    else memory.record = parsed.data;
  }
  memory.loaded = true;
  return memory.record;
}

function formatChatState(memory: SessionMemory): ChatState {
  const { record } = memory;
  if (record === null) return { kind: "none" };
  return {
    kind: "open",
    sessionId: record.sessionId,
    selection: record.selection,
    accent: record.accent,
    turns: record.turns,
    running: memory.turn?.sessionId === record.sessionId,
    error: memory.error,
  };
}

// Must run inside the serial queue; deleting the row last keeps a crash mid-cleanup retryable by the sweeper.
async function endCurrentSession(
  context: SessionContext,
  reason: string,
): Promise<void> {
  const { bb, kv, now, threads, memory } = context;
  const current = memory.record;
  if (current === null) return;
  const started = now();
  const running = memory.turn?.sessionId === current.sessionId;
  if (running) memory.turn?.controller.abort();
  memory.record = null;
  memory.error = null;
  // An idle thread only needs archiving; stopping it too would just log a rejected stop.
  if (current.threadId !== null)
    await cleanupThread(bb, threads, current.threadId, !running, {
      sessionId: current.sessionId,
    });
  await boundedKv(kv.delete(SESSION_KEY));
  logSession(bb, "info", {
    event: "chat_session_ended",
    operation: "end",
    reason,
    sessionId: current.sessionId,
    threadId: current.threadId,
    elapsedMs: now() - started,
  });
}

/**
 * Record persistence and lifecycle for one chat manager: load (with crash recovery), save, view, and end.
 * Split from the turn runner so each half stays reviewable; both act on the caller's shared `SessionContext`.
 */
export function createRecordStore(context: SessionContext) {
  const { bb, kv, now, memory } = context;

  const load = () => loadSessionRecord(context);
  const ensureOpen = () => {
    if (memory.closed) throw new ChatSessionError("CLOSED", MESSAGES.closed);
  };
  const requireSession = async (sessionId: string): Promise<SessionRecord> => {
    const current = await load();
    if (current?.sessionId !== sessionId)
      throw new ChatSessionError("MISSING", MESSAGES.missing);
    return current;
  };

  return {
    log: (level: "info" | "warn", fields: Record<string, unknown>) =>
      logSession(bb, level, fields),
    chatTurn: (
      role: ChatTurn["role"],
      text: string,
      palette: GeneratedPalette | null,
    ) => buildChatTurn(now, role, text, palette),
    persist: (next: SessionRecord) => persistSessionRecord(kv, next),
    load,
    state: () => formatChatState(memory),
    ensureOpen,
    requireSession,
    endCurrent: (reason: string) => endCurrentSession(context, reason),
  };
}

/** Record operations the turn runner and the public API build on. */
export type RecordStore = ReturnType<typeof createRecordStore>;
