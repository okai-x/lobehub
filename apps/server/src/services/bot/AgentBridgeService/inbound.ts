import type { Message, Thread } from 'chat';
import debug from 'debug';

import { MessageModel } from '@/database/models/message';
import type { LobeChatDatabase } from '@/database/type';
import type { AttachmentSource } from '@/server/services/aiAgent/ingestAttachment';

import { getOriginMessageId, getSourceMessages } from '../mergeMessages';
import type { InboundConversationContextResult, PlatformClient } from '../platforms';
import type { DiscordChannelContext, ThreadState } from './types';

const log = debug('lobe-server:bot:agent-bridge');
const contextTelemetry = debug('lobe-server:bot:conversation-context');

const DEFAULT_CONVERSATION_CONTEXT_TIMEOUT_MS = 2500;

const raceWithDeadline = <T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> => {
  if (signal.aborted) return Promise.resolve({ aborted: true });
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve({ aborted: true });
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(signal.aborted ? { aborted: true } : { aborted: false, value });
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          resolve({ aborted: true });
          return;
        }
        reject(error);
      },
    );
  });
};

/**
 * Fetch channel context from the Chat SDK adapter.
 * Uses fetchThread to get channel name, and decodeThreadId to extract guild/channel IDs.
 */
export async function fetchChannelContext(
  thread: Thread<ThreadState>,
): Promise<DiscordChannelContext | undefined> {
  try {
    // Decode thread ID to get guild and channel IDs
    // Discord format: "discord:guildId:channelId[:threadId]"
    const decoded = thread.adapter.decodeThreadId(thread.id) as {
      channelId?: string;
      guildId?: string;
      threadId?: string;
    };

    if (!decoded?.guildId || !decoded?.channelId) {
      log('fetchChannelContext: could not decode guildId/channelId from thread %s', thread.id);
      return undefined;
    }

    // Fetch parent channel info
    const channelInfo = await thread.adapter.fetchThread(thread.id);
    const raw = channelInfo.metadata?.raw as { topic?: string; type?: number } | undefined;

    const context: DiscordChannelContext = {
      channel: {
        id: decoded.channelId,
        name: channelInfo.channelName,
        topic: raw?.topic,
        type: raw?.type,
      },
      guild: { id: decoded.guildId },
    };

    // When in a Discord thread, also fetch thread info.
    // Discord threads are channels, so we can fetch via /channels/{threadId}
    // by constructing a synthetic composite ID with threadId as the channelId slot.
    if (decoded.threadId) {
      try {
        const syntheticId = `discord:${decoded.guildId}:${decoded.threadId}`;
        const threadInfoResult = await thread.adapter.fetchThread(syntheticId);
        context.thread = {
          id: decoded.threadId,
          name: threadInfoResult.channelName,
        };
        log('fetchChannelContext: thread=%s (%s)', decoded.threadId, threadInfoResult.channelName);
      } catch (threadError) {
        log('fetchChannelContext: failed to fetch thread info: %O', threadError);
        // Still include thread ID even if name fetch fails
        context.thread = { id: decoded.threadId };
      }
    }

    log(
      'fetchChannelContext: guild=%s, channel=%s (%s), thread=%s',
      decoded.guildId,
      decoded.channelId,
      channelInfo.channelName,
      context.thread?.name ?? 'none',
    );

    return context;
  } catch (error) {
    log('fetchChannelContext: failed to fetch channel context: %O', error);
    return undefined;
  }
}

/**
 * Resolve attachments on an inbound message into `AttachmentSource[]` by
 * delegating to the platform client's own `extractFiles`. Each platform
 * owns its own attachment quirks (auth, file_id paths, mime/name
 * inference, quoted-msg handling, post-Redis refetch); the bridge stays
 * platform-agnostic.
 *
 * Returns undefined when no client is provided or the client returns no
 * attachments. (The legacy bridge fallback `extractFiles` was deleted
 * once all 6 platforms migrated to per-client extraction — see Step 2
 * of the per-platform extractFiles refactor.)
 */
export async function resolveFiles(
  message: Message,
  client?: PlatformClient,
): Promise<{
  files?: Array<{
    buffer?: Buffer;
    mimeType?: string;
    name?: string;
    size?: number;
    url?: string;
  }>;
  warnings?: string[];
}> {
  if (!client?.extractFiles) return {};

  // A merged message (Chat SDK queue/debounce `skipped` context, or a
  // deferred-message replay) carries only the LAST message's `raw`, but
  // every platform's `extractFiles` reads media descriptors from `raw`. Walk
  // each source message so an image that arrived one message before the
  // text is still downloaded.
  const sources = getSourceMessages(message);
  const files: AttachmentSource[] = [];
  const warnings: string[] = [];
  let sawResult = false;

  for (const source of sources) {
    const result = await client.extractFiles(source);
    if (!result) continue;
    sawResult = true;
    if (Array.isArray(result)) {
      files.push(...result);
      continue;
    }
    if (result.files) files.push(...result.files);
    if (result.warnings) warnings.push(...result.warnings);
  }

  if (!sawResult) return {};
  return {
    files,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

const parseTimestampMs = (value: unknown): number | undefined => {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
};

/**
 * Derive the inclusive upper timestamp bound (`upToTimestampMs`) for stateless
 * group context lookup from the newest source message of this turn.
 */
export function resolveTriggerTimestampMs(message: Message): number {
  let maxMs: number | undefined;
  for (const source of getSourceMessages(message)) {
    const raw = (source as { raw?: Record<string, unknown> }).raw;
    const candidate =
      parseTimestampMs(raw?.create_time) ??
      parseTimestampMs((source as { metadata?: { dateSent?: unknown } }).metadata?.dateSent) ??
      parseTimestampMs((source as { createdAt?: unknown }).createdAt);
    if (candidate !== undefined && (maxMs === undefined || candidate > maxMs)) {
      maxMs = candidate;
    }
  }
  return maxMs ?? Date.now();
}

/**
 * Load a stateless, trigger-bounded window of recent conversation messages for
 * group chats (skipping DMs) after `resolveFiles` has hydrated any quoted parent
 * messages onto `source.raw.referenced_message`.
 *
 * Enforces a single top-level cancellable deadline across BOTH the reused-topic
 * DB lookup and `client.fetchConversationContext` so a stalled database or
 * platform API never delays the user's reply.
 */
export async function loadInboundConversationContext(params: {
  agentId: string;
  client?: PlatformClient;
  db: LobeChatDatabase;
  historyResetAtMs?: number;
  platformThreadId?: string;
  thread: Pick<Thread<ThreadState>, 'isDM'>;
  timeoutMs?: number;
  topicId?: string;
  userId: string;
  userMessage: Message;
  workspaceId?: string;
}): Promise<InboundConversationContextResult | undefined> {
  const {
    agentId,
    client,
    db,
    historyResetAtMs,
    platformThreadId,
    thread,
    timeoutMs = DEFAULT_CONVERSATION_CONTEXT_TIMEOUT_MS,
    topicId,
    userId,
    userMessage,
    workspaceId,
  } = params;

  if (!client?.fetchConversationContext || !platformThreadId || thread.isDM === true) {
    return undefined;
  }

  const excludedMessageIds = new Set<string>();
  const sources = getSourceMessages(userMessage);
  for (const source of sources) {
    if (source.id) {
      const originId = getOriginMessageId(source).trim();
      if (originId) excludedMessageIds.add(originId);
    }

    // Exclude a quoted parent message ONLY when its text was actually hydrated
    // into `<referenced_message>`; if quote hydration failed, keep it eligible
    // so the conversation window can still surface it.
    const raw = (source as { raw?: Record<string, unknown> }).raw;
    const ref = raw?.referenced_message as { content?: string; id?: string } | undefined;
    if (ref?.content) {
      const hydratedId =
        (typeof ref.id === 'string' && ref.id) ||
        (typeof raw?.parent_id === 'string' && raw.parent_id) ||
        undefined;
      if (hydratedId) excludedMessageIds.add(hydratedId);
    }
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => {
    controller.abort(new DOMException('Conversation context lookup timed out', 'AbortError'));
  }, timeoutMs);

  try {
    if (topicId) {
      try {
        const messageModel = new MessageModel(db, userId, workspaceId);
        const racedBounds = await raceWithDeadline(
          messageModel.findBotTopicContextBounds(topicId),
          controller.signal,
        );
        if (racedBounds.aborted) {
          contextTelemetry('%O', {
            elapsedMs: Math.max(0, Date.now() - startedAt),
            messageCount: 0,
            outcome: 'timeout',
          });
          return { hasHistoryAccess: true };
        }
        for (const id of racedBounds.value.persistedPlatformMessageIds) {
          excludedMessageIds.add(id);
        }
      } catch (error) {
        console.error(
          '[bot:agent-bridge] Failed to read persisted topic context bounds for topic %s:',
          topicId,
          error,
        );
      }
    }

    const upToTimestampMs = resolveTriggerTimestampMs(userMessage);

    try {
      const racedContext = await raceWithDeadline(
        client.fetchConversationContext({
          afterTimestampMs: historyResetAtMs,
          callerAgentId: agentId,
          db,
          excludedMessageIds,
          platformThreadId,
          signal: controller.signal,
          upToTimestampMs,
          userId,
          workspaceId,
        }),
        controller.signal,
      );
      if (racedContext.aborted) {
        contextTelemetry('%O', {
          elapsedMs: Math.max(0, Date.now() - startedAt),
          messageCount: 0,
          outcome: 'timeout',
        });
        return { hasHistoryAccess: true };
      }
      return racedContext.value;
    } catch (error) {
      console.error(
        '[bot:agent-bridge] fetchConversationContext failed for thread %s:',
        platformThreadId,
        error,
      );
      return { hasHistoryAccess: true };
    }
  } finally {
    clearTimeout(timeoutHandle);
  }
}
