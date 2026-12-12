import type { LarkApiClient } from './api';
import { larkErrorCode } from './api';

/** Lark OpenAPI error code returned when the target message of `/reply` was recalled or deleted. */
export const LARK_RECALLED_MESSAGE_ERROR_CODE = 230_110;

export interface LarkThreadReplyTarget {
  /** Fallback thread root message ID (`om_root`) if the live trigger message was recalled. */
  fallbackMessageId?: string;
  /** Primary reply target message ID (prefers live trigger `userMessageId`, else `rootMessageId`). */
  messageId?: string;
  /** Whether to set `reply_in_thread: true` on the Lark `/reply` call. */
  replyInThread?: boolean;
  /**
   * Lark topic thread ID (`omt_xxx`). When set, reply helpers never fall back to
   * parent `chat_id` sends and resolve a live message inside this thread via
   * `listMessages` if no target ID is present or all known targets were recalled (`230110`).
   */
  threadId?: string;
}

/**
 * Select the primary and fallback reply targets for a Lark thread (`omt_xxx`).
 * Always returns a defined target whenever `threadId` is non-empty — even for
 * rootless 5-segment thread IDs — so callers never fall back to parent `chat_id`.
 * Prefers the live triggering message ID so replies survive recall of `om_root`,
 * falling back to `rootMessageId` if the trigger message itself is recalled (`230110`).
 */
export function selectLarkThreadReplyTarget(params: {
  rootMessageId?: string;
  threadId?: string;
  triggerMessageId?: string;
}): LarkThreadReplyTarget | undefined {
  const threadId = params.threadId?.trim();
  if (!threadId) return undefined;
  const trigger = params.triggerMessageId?.trim() || undefined;
  const root = params.rootMessageId?.trim() || undefined;
  const primary = trigger || root;
  return {
    fallbackMessageId: primary && root && root !== primary ? root : undefined,
    messageId: primary,
    replyInThread: true,
    threadId,
  };
}

const LIVE_ANCHOR_MAX_PAGES = 3;
const LIVE_ANCHOR_PAGE_SIZE = 20;

/**
 * Look up the newest non-deleted message ID inside a Lark thread (`omt_xxx`)
 * to use as a `/reply` anchor when no root/trigger ID is known or all known IDs
 * were recalled (`230110`). Paginates up to 3 pages of 20 messages and chains
 * upstream list errors instead of disguising them as an empty thread.
 */
export async function resolveLiveThreadReplyMessageId(
  api: Partial<Pick<LarkApiClient, 'listMessages'>>,
  threadId: string,
  excludeMessageIds?: ReadonlySet<string>,
): Promise<string | undefined> {
  if (typeof api.listMessages !== 'function') return undefined;
  let pageToken: string | undefined;
  for (let page = 0; page < LIVE_ANCHOR_MAX_PAGES; page++) {
    let res: { hasMore: boolean; items: any[]; pageToken?: string };
    try {
      res = await api.listMessages(threadId, {
        containerIdType: 'thread',
        pageSize: LIVE_ANCHOR_PAGE_SIZE,
        ...(pageToken ? { pageToken } : {}),
        sortType: 'ByCreateTimeDesc',
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to resolve active reply target in Lark thread ${threadId}: ${errMsg}`,
        { cause: error },
      );
    }
    for (const item of res.items ?? []) {
      const id = typeof item?.message_id === 'string' ? item.message_id.trim() : '';
      if (!id || item?.deleted) continue;
      if (excludeMessageIds?.has(id)) continue;
      return id;
    }
    if (!res.hasMore || !res.pageToken) break;
    pageToken = res.pageToken;
  }
  return undefined;
}

/**
 * Ensure a `LarkThreadReplyTarget` has a concrete `messageId`, resolving a live
 * message from `listMessages(target.threadId)` once when the target is rootless.
 * Throws if a thread target has no active message ID rather than falling back to `chat_id`.
 */
export async function resolveLarkThreadReplyTarget(
  api: Partial<Pick<LarkApiClient, 'listMessages'>>,
  target: LarkThreadReplyTarget,
): Promise<LarkThreadReplyTarget> {
  const primary = target.messageId?.trim();
  const fallback = target.fallbackMessageId?.trim();
  if (primary || fallback) {
    return {
      ...target,
      fallbackMessageId: primary && fallback && fallback !== primary ? fallback : undefined,
      messageId: primary || fallback,
    };
  }
  const threadId = target.threadId?.trim();
  if (!threadId) {
    throw new Error('Cannot reply to Lark message: no reply target message ID provided');
  }
  const liveId = await resolveLiveThreadReplyMessageId(api, threadId);
  if (!liveId) {
    throw new Error(`Cannot post to Lark thread ${threadId}: no active reply target message found`);
  }
  return {
    ...target,
    messageId: liveId,
  };
}

/**
 * Run a Lark `/reply` call with fallback to `target.fallbackMessageId` and, when
 * `target.threadId` is set, a live message resolved via `listMessages(threadId)`
 * if no target ID was supplied or all known targets were recalled (`230110`).
 */
export async function withRecalledReplyFallback<T>(
  target: LarkThreadReplyTarget,
  send: (messageId: string, options: { replyInThread: boolean }) => Promise<T>,
  api?: Partial<Pick<LarkApiClient, 'listMessages'>>,
): Promise<T> {
  const options = { replyInThread: Boolean(target.replyInThread) };
  const candidates: string[] = [];
  const primary = target.messageId?.trim();
  const fallback = target.fallbackMessageId?.trim();
  if (primary) candidates.push(primary);
  if (fallback && fallback !== primary) candidates.push(fallback);

  const tried = new Set<string>();
  let lastRecalledError: unknown;

  for (const candidate of candidates) {
    tried.add(candidate);
    try {
      return await send(candidate, options);
    } catch (error) {
      if (larkErrorCode(error) === LARK_RECALLED_MESSAGE_ERROR_CODE) {
        lastRecalledError = error;
        continue;
      }
      throw error;
    }
  }

  const threadId = target.threadId?.trim();
  if (threadId) {
    const liveId = api ? await resolveLiveThreadReplyMessageId(api, threadId, tried) : undefined;
    if (liveId) {
      return await send(liveId, options);
    }
    throw new Error(
      `Cannot post to Lark thread ${threadId}: no active reply target message found`,
      lastRecalledError ? { cause: lastRecalledError } : undefined,
    );
  }

  if (lastRecalledError) throw lastRecalledError;
  throw new Error('Cannot reply to Lark message: no reply target message ID provided');
}

export async function replyLarkText(
  api: Pick<LarkApiClient, 'replyMessage'> & Partial<Pick<LarkApiClient, 'listMessages'>>,
  target: LarkThreadReplyTarget,
  text: string,
): Promise<{ messageId: string; raw: any }> {
  return withRecalledReplyFallback(
    target,
    (messageId, options) => api.replyMessage(messageId, text, options),
    api,
  );
}

export async function replyLarkMedia(
  api: Pick<LarkApiClient, 'replyMessageWithMsgType'> &
    Partial<Pick<LarkApiClient, 'listMessages'>>,
  target: LarkThreadReplyTarget,
  msgType: 'image' | 'file' | 'audio' | 'media',
  content: string,
): Promise<{ messageId: string; raw: any }> {
  return withRecalledReplyFallback(
    target,
    (messageId, options) => api.replyMessageWithMsgType(messageId, msgType, content, options),
    api,
  );
}
