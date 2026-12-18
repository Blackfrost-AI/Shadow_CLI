import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { EventBus } from './events.js';
import type { Context } from './context.js';
import { JobStore, type RoomMessage } from '../state/jobStore.js';
import type { SessionLog } from '../state/session.js';
import type { WorkerCompletion } from './workerCompletion.js';

export interface TaskNotificationLike {
  taskId?: string;
  attemptId?: string;
  notificationId?: string;
  fromSubagent?: string;
  answer?: string;
  completion?: WorkerCompletion;
  status?: string;
  stopReason?: string;
}

/** Text form of a background sub-agent's completion, as the model sees it. */
export function formatTaskNotification(e: TaskNotificationLike): string {
  const escaped = (value: string): string =>
    value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const attr = (key: string, value?: string): string =>
    value ? ` ${key}="${escaped(value.replace(/[\x00-\x1f\x7f-\x9f]/g, ''))}"` : '';
  // A sub-agent answer is model-authored. Neutralize this envelope's own tag so the body
  // cannot close it early and forge a second completion header.
  const answer = (e.answer || '').replace(/<\/?task-notification\b/gi, (tag) => `&lt;${tag.slice(1)}`);
  return `<task-notification${attr('task_id', e.taskId)}${attr('notification_id', e.notificationId)}${attr('subagent', e.fromSubagent)}${attr('status', e.status)}${attr('stop_reason', e.stopReason)}>\n${answer}\n</task-notification>`;
}

/**
 * Notifications waiting to be folded into the next user turn. drain() preserves the legacy
 * one-shot buffer contract. In durable mode acknowledge() is the transport ack; session-snapshot
 * observers call it only after the notification id is present in persisted context.
 */
export interface PendingNotifications {
  drain(): string[];
  /** Acknowledge the current drained batch. Legacy mode is a no-op. */
  acknowledge?(): void;
  size(): number;
}

export const BG_TASK_WAKE_LINE = '[wakeup: background task] pick up the task notification(s) and continue';

export interface DurableDeliveryOptions {
  workspaceRoot: string;
  sessionId: string;
  sessionLog?: SessionLog;
  /** Live holder for /resume, /new and /fork transitions. */
  getSession?: () => { sessionId: string; sessionLog: SessionLog };
  /** Test/recovery seam for the crash window between a durable snapshot and cursor ack. */
  autoAcknowledge?: boolean;
}

interface CompletionPayload {
  version: 1;
  notificationId: string;
  taskId: string;
  attemptId: string;
  answer: string;
  completion?: WorkerCompletion;
  completionRef?: { jobId: string; attemptId: string };
  fromSubagent?: string;
  status?: string;
  stopReason?: string;
}

interface Inflight {
  message: RoomMessage;
  room: string;
  payload?: CompletionPayload;
  malformed?: boolean;
}

const ROOM_PREFIX = 'completion:';

function completionRoom(sessionId: string): string {
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(sessionId)) throw new Error('Invalid session id for completion delivery');
  return `${ROOM_PREFIX}${sessionId}`;
}

function payloadFor(event: TaskNotificationLike): CompletionPayload | undefined {
  const taskId = event.taskId?.trim();
  if (!taskId) return undefined;
  const notificationId = event.notificationId ?? event.attemptId ?? taskId;
  const base: CompletionPayload = {
    version: 1, notificationId, taskId, attemptId: event.attemptId ?? taskId,
    answer: (event.answer ?? '').slice(0, 8_000),
    completionRef: { jobId: event.completion?.jobId ?? taskId, attemptId: event.attemptId ?? taskId },
    ...(event.fromSubagent ? { fromSubagent: event.fromSubagent } : {}),
    ...(event.status ? { status: event.status } : {}),
    ...(event.stopReason ? { stopReason: event.stopReason } : {}),
  };
  if (event.completion && JSON.stringify({ ...base, completion: event.completion }).length <= 30_000) base.completion = event.completion;
  return base;
}

export function completionMessage(sessionId: string, event: TaskNotificationLike): Omit<RoomMessage, 'id' | 'createdAt'> {
  const payload = payloadFor(event);
  if (!payload) throw new Error('A completion requires a task id');
  return {
    room: completionRoom(sessionId), from: payload.taskId, jobId: payload.completionRef?.jobId,
    body: JSON.stringify(payload),
  };
}

function parsePayload(message: RoomMessage): CompletionPayload | undefined {
  try {
    const value = JSON.parse(message.body) as Partial<CompletionPayload>;
    if (value.version !== 1 || typeof value.notificationId !== 'string' || typeof value.taskId !== 'string'
      || typeof value.attemptId !== 'string' || typeof value.answer !== 'string') return undefined;
    return value as CompletionPayload;
  } catch { return undefined; }
}

function contextNotificationSpans(context: Context): Set<string> {
  const spans = new Set<string>();
  for (const message of context.messages()) for (const block of message.content) {
    if (block.type !== 'text') continue;
    for (const match of block.text.matchAll(/<task-notification\b[^>]*>[\s\S]*?<\/task-notification>/gi)) spans.add(match[0]);
  }
  return spans;
}
function hasInjectedEnvelope(context: Context, payload: CompletionPayload): boolean {
  return contextNotificationSpans(context).has(formatTaskNotification(payload));
}

/**
 * Buffer at safe turn boundaries; optionally persist first through the existing JobStore
 * messages/cursors primitives. No outbox table is needed: messages are the transport and the
 * per-reader cursor is the acknowledgement watermark.
 */
export function attachBgAgentDelivery(
  bus: EventBus,
  mainContext: Context,
  onTerminal?: () => boolean,
  durable?: DurableDeliveryOptions,
): PendingNotifications {
  // Persistence failures fall back to a per-recipient buffer. A later /new cannot
  // inherit even an in-memory result, and an explicit resume can still recover it.
  const pending = new Map<string, string[]>();
  const inflight: Inflight[] = [];
  const seenEvents = new Set<string>();
  const indexedRecipients = new Set<string>();
  let wakePending = false;
  let store: JobStore | undefined;
  let current = durable?.sessionId ?? '';
  let observedLog = durable?.sessionLog;
  let detachSnapshot: (() => void) | undefined;
  const activeRecipients = (): string[] => {
    const source = observedLog?.resumedFromSessionId;
    return source && source !== current && /^[A-Za-z0-9._-]{1,200}$/.test(source) ? [source, current] : [current];
  };

  const reportPersistenceError = (error: unknown): void => {
    bus.emit({ type: 'finding', severity: 'error', title: 'Completion delivery persistence failed',
      body: `${(error as Error).message}. The notification remains buffered and the job is inspectable.` });
  };
  const getStore = (): JobStore => {
    if (!durable) throw new Error('Durable delivery is not configured');
    if (!store) store = new JobStore(durable.workspaceRoot);
    return store;
  };
  // Worker completion and its targeted message now commit atomically. Only the
  // recipient's room is eligible for delivery. Project jobs (including foreground
  // results and old attempts without a known owner) are never a recovery queue.
  const readUnread = (): RoomMessage[] => {
    if (!durable || (!store && !existsSync(join(durable.workspaceRoot, '.shadow', 'jobs.sqlite')))) return [];
    return activeRecipients().flatMap((id) =>
      getStore().readMessages(completionRoom(id), 'lead', { unread: true, limit: 100 }));
  };

  // Compatibility for event-only producers. A repeated event after restart must
  // not enqueue a second copy, even when the original row is already acknowledged.
  const indexRecipient = (recipient: string): void => {
    if (indexedRecipients.has(recipient)) return;
    let after = 0;
    for (;;) {
      const page = getStore().readMessages(completionRoom(recipient), 'lead', { after, limit: 100 });
      for (const message of page) {
        after = message.id;
        const payload = parsePayload(message);
        if (payload) seenEvents.add(recipient + ':' + payload.notificationId);
      }
      if (page.length < 100) break;
    }
    indexedRecipients.add(recipient);
  };

  const acknowledgeSnapshot = (): void => {
    if (!durable || !inflight.length) return;
    const acknowledged = new Set<Inflight>();
    const throughByRoom = new Map<string, number>();
    const blockedRooms = new Set<string>();
    for (const item of inflight) {
      if (blockedRooms.has(item.room)) continue;
      if (!item.malformed && (!item.payload || !hasInjectedEnvelope(mainContext, item.payload))) {
        blockedRooms.add(item.room);
        continue;
      }
      throughByRoom.set(item.room, item.message.id);
      acknowledged.add(item);
    }
    if (!acknowledged.size) return;
    try {
      for (const [itemRoom, through] of throughByRoom) getStore().markRead(itemRoom, 'lead', through);
      inflight.splice(0, inflight.length, ...inflight.filter((item) => !acknowledged.has(item)));
    } catch (error) { reportPersistenceError(error); }
  };
  const observe = (): void => {
    detachSnapshot?.();
    if (durable?.autoAcknowledge !== false) {
      detachSnapshot = observedLog?.onContextSnapshot(mainContext, acknowledgeSnapshot);
    }
  };
  observe();
  const refreshSession = (): void => {
    if (!durable?.getSession) return;
    const next = durable.getSession();
    if (current === next.sessionId && observedLog === next.sessionLog) return;
    // The old journal's unacknowledged messages stay unread in its own room.
    // They must never be acknowledged by snapshots of a different conversation.
    inflight.length = 0;
    wakePending = false;
    current = next.sessionId;
    observedLog = next.sessionLog;
    observe();
  };

  bus.on((e) => {
    if (e.type === 'session_closed') {
      detachSnapshot?.();
      try { store?.close(); } catch { /* best effort */ }
      store = undefined;
      return;
    }
    if (e.type === 'task_notification') {
      refreshSession();
      const recipient = durable ? e.recipientSessionId ?? current : current;
      const payload = payloadFor(e);
      if (!payload) return;
      const key = recipient + ':' + payload.notificationId;
      if (seenEvents.has(key)) return;
      const buffer = (): void => {
        const queue = pending.get(recipient) ?? [];
        queue.push(formatTaskNotification({ ...e, notificationId: payload.notificationId }));
        pending.set(recipient, queue);
      };
      if (!durable) buffer();
      else if (!e.notificationPersisted) {
        try {
          indexRecipient(recipient);
          if (seenEvents.has(key)) return;
          getStore().postMessage(completionMessage(recipient, e));
        } catch (error) {
          reportPersistenceError(error);
          buffer();
        }
      }
      seenEvents.add(key);
      if (!activeRecipients().includes(recipient)) return;
      if (!wakePending && onTerminal) {
        wakePending = true;
        if (!onTerminal()) wakePending = false;
      }
    }
    if (e.type === 'bg_agent_launched') {
      const tasks = (mainContext as any)._subAgentTasks || ((mainContext as any)._subAgentTasks = []);
      tasks.push({
        taskId: e.taskId,
        prompt: typeof e.prompt === 'string' && e.prompt.length > 2000 ? `${e.prompt.slice(0, 2000)}…` : e.prompt,
        subagentType: e.subagentType,
        ts: new Date().toISOString(),
      });
      if (tasks.length > 100) tasks.splice(0, tasks.length - 100);
    }
  });

  const drainImplementation = (): string[] => {
    const output = activeRecipients().flatMap((id) => {
      const queue = pending.get(id) ?? [];
      pending.delete(id);
      return queue;
    });
    if (!durable) return output;
    try {
      const alreadyInFlight = new Set(inflight.map((item) => item.message.id));
      for (const message of readUnread()) {
        if (alreadyInFlight.has(message.id)) continue;
        const payload = parsePayload(message);
        if (!payload) {
          inflight.push({ message, room: message.room, malformed: true });
          reportPersistenceError(new Error(`Malformed completion message ${message.id} will be skipped`));
          continue;
        }
        inflight.push({ message, room: message.room, payload });
        if (hasInjectedEnvelope(mainContext, payload)) continue;
        output.push(formatTaskNotification({ ...payload, notificationId: payload.notificationId }));
      }
      // A duplicate whose id is already in persisted context needs no model message. The normal
      // snapshot ack can advance past it only after every earlier inflight item is also present.
      acknowledgeSnapshot();
    } catch (error) { reportPersistenceError(error); }
    return output;
  };

  return {
    drain: () => {
      refreshSession();
      wakePending = false;
      return drainImplementation();
    },
    acknowledge: () => {
      refreshSession();
      if (!durable || !inflight.length) return;
      try {
        for (const itemRoom of new Set(inflight.map((item) => item.room))) {
          const through = Math.max(...inflight.filter((item) => item.room === itemRoom).map((item) => item.message.id));
          getStore().markRead(itemRoom, 'lead', through);
        }
        inflight.splice(0, inflight.length);
      } catch (error) { reportPersistenceError(error); }
    },
    size: () => {
      refreshSession();
      const buffered = activeRecipients().reduce((n, id) => n + (pending.get(id)?.length ?? 0), 0);
      try {
        const inFlight = new Set(inflight.map((item) => item.message.id));
        return buffered + readUnread().filter((message) => !inFlight.has(message.id)).length;
      } catch { return buffered; }
    },
  };
}
